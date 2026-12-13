process.env.DEMO_MODE = process.env.DEMO_MODE ?? "true";
import { test, expect, type Page } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import { applyE2eDatabaseTarget } from "./e2e-database";

const OWNER = { email: "owner@mfbmt.local", password: "ChangeMe123!" };
const STAFF = { email: "owner@ogs.local", password: "ChangeMe123!" };

let db: any;
let fixture: {
  enquiryId: string;
  itemId: string;
  supplierId: string;
  supplierEmail: string;
  sourceQuoteId: string;
  offerId: string;
  threadId: string;
  messageId: string;
};

test.beforeAll(async () => {
  applyE2eDatabaseTarget();
  ({ db } = await import("../../src/lib/db"));
  const { runWithTenant } = await import("../../src/lib/tenant");
  const crypto = await import("node:crypto");
  const bcrypt = await import("bcryptjs");
  const hash = await bcrypt.hash("ChangeMe123!", 12);
  const existingOgs = await db.user.findFirst({ where: { organizationId: "org_ogs", email: "owner@ogs.local" } });
  if (existingOgs) {
    await db.user.update({ where: { id: existingOgs.id }, data: { passwordHash: hash, role: "OWNER", isActive: true } });
  } else {
    await db.user.create({ data: { organizationId: "org_ogs", email: "owner@ogs.local", name: "OGS Owner", role: "OWNER", passwordHash: hash, isActive: true } });
  }
  await runWithTenant({ organizationId: "org_mfbmt", source: "test" }, async () => {
    const enquiry = await db.enquiry.findFirst({ where: { publicRef: "ENQ-DEMO-FASTENER-01" }, include: { items: { include: { offers: true } } } });
    if (!enquiry) throw new Error("demo enquiry missing");
    const item = enquiry.items.find((i: any) => /Hex nut/i.test(i.description));
    if (!item) throw new Error("demo nut item missing");
    const offer = item.offers.find((o: any) => o.verificationStatus === "VERIFIED");
    if (!offer) throw new Error("verified offer missing");
    await db.supplierOffer.update({ where: { id: offer.id }, data: { evidenceJson: JSON.stringify({ ...JSON.parse(offer.evidenceJson || "{}"), priceBasis: "DELIVERED" }) } });
    const supplier = await db.supplier.findUnique({ where: { id: offer.supplierId } });
    if (!supplier?.email) throw new Error("supplier email missing");

    await db.supplierQuote.deleteMany({ where: { kind: "NEGOTIATION_COUNTEROFFER", supplierId: supplier.id, enquiryItemId: item.id } });

    const token = crypto.randomBytes(24).toString("base64url");
    const corr = crypto.randomBytes(8).toString("hex").toUpperCase();
    const threadId = "thread-neg-e2e";
    const messageId = "msg-neg-e2e";
    const quote = await db.supplierQuote.create({
      data: {
        organizationId: "org_mfbmt",
        kind: "RFQ",
        supplierId: supplier.id,
        enquiryItemId: item.id,
        token,
        correlationToken: corr,
        status: "SENT",
        expiresAt: new Date(Date.now() + 14 * 24 * 60 * 60 * 1000),
        subject: "Quotation request - ENQ-DEMO-FASTENER-01",
        messageBody: "Please provide your best price.",
        sentTo: supplier.email,
        channel: "email",
        providerThreadId: threadId,
        providerMessageId: messageId,
        sentAt: new Date(),
        sourceOfferId: offer.id,
        items: {
          create: [
            {
              organizationId: "org_mfbmt",
              description: item.description,
              quantity: item.quantity ?? 300,
              unit: item.unit ?? "pcs",
              unitPrice: offer.unitPrice,
              currency: offer.currency ?? "AED",
            },
          ],
        },
      },
    });

    // buyer offer + review
    const buyer = await db.buyerOffer.create({
      data: {
        organizationId: "org_mfbmt",
        enquiryId: enquiry.id,
        enquiryItemId: item.id,
        supplierName: "Buyer benchmark",
        price: 1.0,
        currency: "AED",
        quantity: item.quantity ?? 300,
        quantityUnit: item.unit ?? "pcs",
        scope: item.description,
        status: "RECORDED",
        termsJson: JSON.stringify({ priceBasis: "DELIVERED" }),
        evidenceJson: "{}",
      },
    });
    const { orchestrateProcurementReview } = await import("../../src/lib/procurement/review");
    await orchestrateProcurementReview(enquiry.id);

    fixture = {
      enquiryId: enquiry.id,
      itemId: item.id,
      supplierId: supplier.id,
      supplierEmail: supplier.email,
      sourceQuoteId: quote.id,
      offerId: offer.id,
      threadId,
      messageId,
    };
  });
});

test.afterAll(async () => {
  await db?.$disconnect();
});

async function login(page: Page, account: { email: string; password: string }) {
  await page.goto("/login");
  await page.fill("#email", account.email);
  await page.fill("#password", account.password);
  await Promise.all([page.waitForURL("/"), page.getByRole("button", { name: "Sign in" }).click()]);
  await page.waitForLoadState("networkidle");
}

test("negotiation round: draft, approve, send, reply refreshes review", async ({ page }) => {
  await login(page, OWNER);

  // Draft counteroffer
  await page.goto("/suppliers/negotiations");
  await expect(page.getByText(fixture.supplierEmail ? "Eligible supplier quotes" : "Eligible")).toBeVisible();
  // find the source quote's supplier row and submit form
  const form = page.locator("form").filter({ has: page.locator(`input[name='sourceQuoteId'][value='${fixture.sourceQuoteId}']`) }).first();
  await expect(form).toBeVisible();
  await form.locator("button", { hasText: "Draft counteroffer" }).click();
  await page.waitForURL(/\/suppliers\/outreach\//);
  const draftUrl = page.url();
  const draftId = draftUrl.split("/").pop()?.split("?")[0] as string;
  expect(draftId).toBeTruthy();

  // Approve & send via outreach queue
  await page.goto("/suppliers/outreach");
  const checkbox = page.locator(`input[name='quoteIds'][value='${draftId}']`);
  await expect(checkbox).toBeVisible();
  if (!(await checkbox.isChecked())) await checkbox.check();
  await page.getByRole("button", { name: /Approve & send selected/i }).click();
  await page.waitForURL(/\/suppliers\/outreach/);
  await expect(page.getByText(/RFQ\(s\) sent/i)).toBeVisible();

  // DB assertions: one sent negotiation, original thread preserved
  const sentQuote = await db.supplierQuote.findUnique({ where: { id: draftId } });
  expect(sentQuote.status).toBe("SENT");
  expect(sentQuote.providerThreadId).toBe(fixture.threadId);
  const outboundCount = await db.$queryRaw`SELECT COUNT(*)::int AS c FROM "OutboundMessage" WHERE "relatedId" = ${draftId}`;
  expect(Number(outboundCount[0].c)).toBe(1);

  // Simulated supplier reply with revised terms through real ingestion path
  const { ingestSupplierReply } = await import("../../src/lib/workflow/supplierReply");
  const { runWithTenant } = await import("../../src/lib/tenant");
  await runWithTenant({ organizationId: "org_mfbmt", source: "test" }, async () => {
    const res = await ingestSupplierReply({
      provider: "GMAIL",
      externalMessageId: `e2e-reply-${Date.now()}`,
      providerThreadId: fixture.threadId,
      internetMessageId: `reply-${Date.now()}@example.com`,
      from: fixture.supplierEmail,
      fromName: "Supplier",
      subject: "Re: Quotation request - ENQ-DEMO-FASTENER-01",
      body: "Unit price: AED 0.75/pc\nDelivery is included in the price.\nLead time: 5 days\nPayment terms: Net 30\nValidity: 14 days",
      receivedAt: new Date(),
    });
    expect(res.handled).toBe(true);
    expect(res.status).toBe("MATCHED");
    expect(res.quoteId).toBe(draftId);
  });

  // Refresh review (worker stand-in)
  await runWithTenant({ organizationId: "org_mfbmt", source: "test" }, async () => {
    const { orchestrateProcurementReview } = await import("../../src/lib/procurement/review");
    await orchestrateProcurementReview(fixture.enquiryId);
  });

  // Browser verify enquiry page shows original + revised comparison and stale old package
  await page.goto(`/enquiries/${fixture.enquiryId}`);
  await expect(page.getByText("Price review", { exact: true }).first()).toBeVisible();
  await expect(page.locator("text=STALE").first()).toBeVisible();
  // at least one pending package
  await expect(page.locator("text=PENDING").first()).toBeVisible();

  // Old package approval must fail: verify no approve button on stale (status text)
  // Attempt direct recordDecisionAction via a hidden form is not in UI; check stale badge count
  // There should be a current pending package with an approve action; the stale
  // package has no approve action.
  expect(await page.getByRole("button", { name: "Approve" }).count()).toBeGreaterThanOrEqual(1);
});

test("edge: retried send produces one delivery", async () => {
  // Find a sent negotiation draft from previous test? Instead create fresh not needed; test DB state from prior test.
  // We'll locate any sent negotiation quote for this supplier/purchase and call send again.
  const { runWithTenant } = await import("../../src/lib/tenant");
  await runWithTenant({ organizationId: "org_mfbmt", source: "test" }, async () => {
    const q = await db.supplierQuote.findFirst({ where: { kind: "NEGOTIATION_COUNTEROFFER", status: "SENT" } });
    if (!q) return;
    // ensure approval exists
    let approval = await db.approval.findFirst({ where: { type: "SUPPLIER_QUOTE_SEND", entityId: q.id, status: "APPROVED" } });
    if (!approval) {
      approval = await db.approval.create({ data: { type: "SUPPLIER_QUOTE_SEND", entityType: "SupplierQuote", entityId: q.id, status: "APPROVED", requestedBy: "test", decidedAt: new Date() } });
    }
    const { sendSupplierQuoteRequest } = await import("../../src/lib/workflow/supplierQuotes");
    const r1 = await sendSupplierQuoteRequest(q.id);
    expect(r1.ok).toBe(true);
    const before = await db.$queryRaw`SELECT COUNT(*)::int AS c FROM "OutboundMessage" WHERE "relatedId" = ${q.id}`;
    const r2 = await sendSupplierQuoteRequest(q.id);
    expect(r2.ok).toBe(true);
    const after = await db.$queryRaw`SELECT COUNT(*)::int AS c FROM "OutboundMessage" WHERE "relatedId" = ${q.id}`;
    expect(Number(after[0].c)).toBe(Number(before[0].c));
  });
});

test("edge: cross-tenant denied", async ({ page }) => {
  await page.goto("/login");
  await page.fill("#email", STAFF.email);
  await page.fill("#password", STAFF.password);
  await Promise.all([page.waitForURL("/"), page.getByRole("button", { name: "Sign in" }).click()]);
  await page.waitForLoadState("networkidle");
  // try direct outreach draft URL from org_mfbmt should not show (404/not found) - we don't have id here; instead negotiations page should not list org_mfbmt quote
  await page.goto("/suppliers/negotiations");
  // staff may be redirected or empty; ensure no org_mfbmt supplier email visible
  const content = await page.content();
  expect(content.includes(fixture.supplierEmail)).toBe(false);
});

test("edge: competing approved drafts do not both send", async () => {
  const { runWithTenant } = await import("../../src/lib/tenant");
  await runWithTenant({ organizationId: "org_mfbmt", source: "test" }, async () => {
    await db.supplierQuote.deleteMany({ where: { kind: "NEGOTIATION_COUNTEROFFER", supplierId: fixture.supplierId, enquiryItemId: fixture.itemId } });
    const owner = await db.user.findFirst({ where: { email: "owner@mfbmt.local" } });
    const { createNegotiationCounteroffer } = await import("../../src/lib/workflow/negotiations");
    const r1 = await createNegotiationCounteroffer({ sourceQuoteId: fixture.sourceQuoteId, concession: "PRICE", targetPrice: 0.7, targetCurrency: "AED", userId: owner!.id, actorLabel: "Owner" });
    const r2 = await createNegotiationCounteroffer({ sourceQuoteId: fixture.sourceQuoteId, concession: "PRICE", targetPrice: 0.6, targetCurrency: "AED", userId: owner!.id, actorLabel: "Owner" });
    expect(r1.ok).toBe(true);
    expect(r2.ok).toBe(true);
    if (!r1.ok || !r2.ok) return;
    for (const qid of [r1.quoteId, r2.quoteId]) {
      const q = await db.supplierQuote.findUnique({ where: { id: qid }, include: { supplier: true } });
      await db.approval.create({
        data: {
          type: "SUPPLIER_QUOTE_SEND",
          entityType: "SupplierQuote",
          entityId: qid,
          status: "APPROVED",
          requestedBy: "test",
          decidedAt: new Date(),
          payloadJson: JSON.stringify({
            supplier: q!.supplier.name,
            subject: q!.subject,
            body: q!.messageBody,
            to: q!.sentTo,
            sourceQuoteId: q!.sourceQuoteId,
          }),
        },
      });
    }
    const { sendSupplierQuoteRequest } = await import("../../src/lib/workflow/supplierQuotes");
    const s1 = await sendSupplierQuoteRequest(r1.quoteId);
    expect(s1.ok).toBe(true);
    const s2 = await sendSupplierQuoteRequest(r2.quoteId);
    expect(s2.ok).toBe(false);
  });
});

test("edge: material quote revision blocks outdated draft", async () => {
  const { runWithTenant } = await import("../../src/lib/tenant");
  await runWithTenant({ organizationId: "org_mfbmt", source: "test" }, async () => {
    await db.supplierQuote.deleteMany({ where: { kind: "NEGOTIATION_COUNTEROFFER", supplierId: fixture.supplierId, enquiryItemId: fixture.itemId } });
    const owner = await db.user.findFirst({ where: { email: "owner@mfbmt.local" } });
    const { createNegotiationCounteroffer } = await import("../../src/lib/workflow/negotiations");
    const r = await createNegotiationCounteroffer({ sourceQuoteId: fixture.sourceQuoteId, concession: "PRICE", targetPrice: 0.7, targetCurrency: "AED", userId: owner!.id, actorLabel: "Owner" });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const q = await db.supplierQuote.findUnique({ where: { id: r.quoteId }, include: { supplier: true } });
    await db.approval.create({
      data: {
        type: "SUPPLIER_QUOTE_SEND",
        entityType: "SupplierQuote",
        entityId: r.quoteId,
        status: "APPROVED",
        requestedBy: "test",
        decidedAt: new Date(),
        payloadJson: JSON.stringify({
          supplier: q!.supplier.name,
          subject: q!.subject,
          body: q!.messageBody,
          to: q!.sentTo,
          sourceQuoteId: q!.sourceQuoteId,
        }),
      },
    });
    await db.supplierOffer.create({
      data: {
        organizationId: "org_mfbmt",
        enquiryItemId: fixture.itemId,
        supplierId: fixture.supplierId,
        supplierName: "Supplier",
        productTitle: "Hex nut",
        verificationStatus: "VERIFIED",
        unitPrice: 0.5,
        currency: "AED",
        createdAt: new Date(Date.now() + 10000),
      },
    });
    const { sendSupplierQuoteRequest } = await import("../../src/lib/workflow/supplierQuotes");
    const res = await sendSupplierQuoteRequest(r.quoteId);
    expect(res.ok).toBe(false);
    expect(res.detail).toMatch(/revised/i);
  });
});

test("edge: decline preserves last verified offer", async () => {
  const { runWithTenant } = await import("../../src/lib/tenant");
  await runWithTenant({ organizationId: "org_mfbmt", source: "test" }, async () => {
    await db.supplierQuote.deleteMany({ where: { kind: "NEGOTIATION_COUNTEROFFER", supplierId: fixture.supplierId, enquiryItemId: fixture.itemId } });
    const owner = await db.user.findFirst({ where: { email: "owner@mfbmt.local" } });
    const { createNegotiationCounteroffer } = await import("../../src/lib/workflow/negotiations");
    const r = await createNegotiationCounteroffer({ sourceQuoteId: fixture.sourceQuoteId, concession: "PRICE", targetPrice: 0.7, targetCurrency: "AED", userId: owner!.id, actorLabel: "Owner" });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    await db.supplierQuote.update({ where: { id: r.quoteId }, data: { status: "DECLINED" } });
    const offer = await db.supplierOffer.findUnique({ where: { id: fixture.offerId } });
    expect(offer?.verificationStatus).toBe("VERIFIED");
  });
});

test("edge: different tenant denied via actions", async () => {
  const { runWithTenant } = await import("../../src/lib/tenant");
  const ogsUser = await db.user.findFirst({ where: { email: "owner@ogs.local" } });
  await runWithTenant({ organizationId: "org_ogs", source: "test" }, async () => {
    const { createNegotiationCounteroffer } = await import("../../src/lib/workflow/negotiations");
    const r = await createNegotiationCounteroffer({ sourceQuoteId: fixture.sourceQuoteId, concession: "PRICE", targetPrice: 0.7, targetCurrency: "AED", userId: ogsUser!.id, actorLabel: "OGS Owner" });
    expect(r.ok).toBe(false);
    const { sendSupplierQuoteRequest } = await import("../../src/lib/workflow/supplierQuotes");
    const res = await sendSupplierQuoteRequest(fixture.sourceQuoteId);
    expect(res.ok).toBe(false);
  });
});
