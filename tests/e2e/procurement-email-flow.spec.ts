process.env.DEMO_MODE = process.env.DEMO_MODE ?? "true";
import { test, expect, type Page } from "@playwright/test";
import { applyE2eDatabaseTarget } from "./e2e-database";

let db: any;
const stamp = Date.now();
const ref = `ENQ-FLOW-${stamp}`;
const refApproval = `${ref}-A`;
let sourceEnquiryId = "";
let sourceItemId = "";
let approvalEnquiryId = "";
let approvalItemId = "";
let revisedOfferId = "";
let revisedNegotiationQuoteId = "";
let approvalQuoteId = "";
let decisionPackageId = "";
let multiLineEnquiryId = "";

test.beforeAll(async () => {
  applyE2eDatabaseTarget();
  ({ db } = await import("../../src/lib/db"));
  const { runWithTenant } = await import("../../src/lib/tenant");
  await runWithTenant({ organizationId: "org_mfbmt", source: "test" }, async () => {
    const owner = await db.user.findFirst({ where: { organizationId: "org_mfbmt", email: "owner@mfbmt.local" } });
    if (!owner) throw new Error("Demo owner is required for the browser proof.");
    const sourceSupplier = await db.supplier.create({
      data: {
        organizationId: "org_mfbmt",
        name: "Flow Source Supplier",
        email: `flow-source-${stamp}@supplier.example`,
        status: "ACTIVE",
        identityStatus: "VERIFIED",
        lastQuotedAt: new Date(Date.now() + 60_000),
      },
    });
    const independentSupplier = await db.supplier.create({
      data: {
        organizationId: "org_mfbmt",
        name: "Flow Independent Supplier",
        email: `flow-independent-${stamp}@supplier.example`,
        status: "ACTIVE",
        identityStatus: "VERIFIED",
        lastQuotedAt: new Date("2030-01-01T00:00:00Z"),
      },
    });
    await db.supplier.updateMany({
      where: { organizationId: "org_mfbmt", name: { contains: "(sample)" } },
      data: { doNotContact: true },
    });
    const approvalSupplier = await db.supplier.create({
      data: {
        organizationId: "org_mfbmt",
        name: "Flow Approval Supplier",
        email: `flow-approval-${stamp}@supplier.example`,
        status: "ACTIVE",
        identityStatus: "VERIFIED",
        lastQuotedAt: new Date(Date.now() + 180_000),
      },
    });

    const purchase = await db.enquiry.create({
      data: {
        organizationId: "org_mfbmt",
        publicRef: ref,
        channel: "MANUAL",
        rawText: "Buyer email flow: ball valve",
        customerName: "Email Flow Buyer",
        currency: "AED",
        status: "SOURCING",
      },
    });
    sourceEnquiryId = purchase.id;
    const item = await db.enquiryItem.create({
      data: {
        organizationId: "org_mfbmt",
        enquiryId: purchase.id,
        description: "Ball valve 2 inch SS316 Class 150",
        category: "Valves",
        size: "2 inch",
        material: "SS316",
        pressureRating: "Class 150",
        quantity: 10,
        unit: "pcs",
        quantityToSource: 10,
        missingFields: "[]",
        reviewStatus: "CONFIRMED",
      },
    });
    sourceItemId = item.id;

    const approvalPurchase = await db.enquiry.create({
      data: {
        organizationId: "org_mfbmt",
        publicRef: refApproval,
        channel: "MANUAL",
        rawText: "Buyer email flow: approval counteroffer",
        customerName: "Approval Flow Buyer",
        currency: "AED",
        status: "SOURCING",
      },
    });
    approvalEnquiryId = approvalPurchase.id;
    const approvalItem = await db.enquiryItem.create({
      data: {
        organizationId: "org_mfbmt",
        enquiryId: approvalPurchase.id,
        description: "Gate valve 3 inch SS316 Class 150",
        category: "Valves",
        size: "3 inch",
        material: "SS316",
        pressureRating: "Class 150",
        quantity: 4,
        unit: "pcs",
        quantityToSource: 4,
        missingFields: "[]",
        reviewStatus: "CONFIRMED",
      },
    });
    approvalItemId = approvalItem.id;

    await db.appSetting.upsert({
      where: { organizationId_key: { organizationId: "org_mfbmt", key: "procurement.automation" } },
      create: {
        organizationId: "org_mfbmt",
        key: "procurement.automation",
        value: JSON.stringify({
          autoCounteroffer: true,
          counterofferDiscountPct: 10,
          autoIndependentOutreach: true,
          maxIndependentSuppliers: 1,
          autoVerbalConfirmation: true,
        }),
      },
      update: {
        value: JSON.stringify({
          autoCounteroffer: true,
          counterofferDiscountPct: 10,
          autoIndependentOutreach: true,
          maxIndependentSuppliers: 1,
          autoVerbalConfirmation: true,
        }),
      },
    });

    const { captureProcurementEmail } = await import("../../src/lib/procurement/emailCapture");
    const { ingestSupplierReply } = await import("../../src/lib/workflow/supplierReply");
    const { orchestrateProcurementReview } = await import("../../src/lib/procurement/review");

    const outbound = await captureProcurementEmail({
      provider: "APPROVED_COPY",
      externalMessageId: `flow-out-${stamp}`,
      direction: "OUTBOUND",
      from: "owner@mfbmt.local",
      fromName: "Demo Owner",
      to: sourceSupplier.email,
      subject: `RFQ ${ref} — ball valve`,
      body: [
        "Please quote the item below.",
        "Item: Ball valve 2 inch SS316 Class 150",
        "Quantity: 10 pcs",
        "Buyer target: AED 10,000 delivered.",
      ].join("\n"),
      providerThreadId: `flow-thread-${stamp}`,
      internetMessageId: `<flow-out-${stamp}@mfbmt.local>`,
      buyerId: owner.id,
      enquiryId: purchase.id,
      enquiryItemId: item.id,
    });
    expect(outbound.status).toBe("LINKED");
    expect(outbound.supplierQuoteId).toBeTruthy();
    expect(outbound.buyerOfferId).toBeTruthy();

    const quotesAfterCapture = await db.supplierQuote.count({ where: { enquiryItemId: sourceItemId } });
    const replay = await captureProcurementEmail({
      provider: "APPROVED_COPY",
      externalMessageId: `flow-out-${stamp}`,
      direction: "OUTBOUND",
      from: "owner@mfbmt.local",
      to: sourceSupplier.email,
      subject: `RFQ ${ref} — ball valve`,
      body: "replayed",
      providerThreadId: `flow-thread-${stamp}`,
      enquiryId: purchase.id,
      enquiryItemId: item.id,
    });
    expect(replay.duplicate).toBe(true);
    const quoteCountAfterReplay = await db.supplierQuote.count({ where: { enquiryItemId: item.id } });
    expect(quoteCountAfterReplay).toBe(2); // source RFQ + one independent request

    const ambiguous = await captureProcurementEmail({
      provider: "APPROVED_COPY",
      externalMessageId: `flow-ambiguous-${stamp}`,
      direction: "OUTBOUND",
      from: "owner@mfbmt.local",
      to: "unknown-supplier@example.invalid",
      subject: "Please quote this",
      body: "No purchase reference and no known supplier.",
      providerThreadId: `flow-ambiguous-thread-${stamp}`,
    });
    expect(ambiguous.status).toBe("NEEDS_REVIEW");

    const multiLinePurchase = await db.enquiry.create({
      data: {
        organizationId: "org_mfbmt",
        publicRef: `${ref}-ML`,
        channel: "MANUAL",
        rawText: "Multi-line ambiguous request",
        customerName: "Multi Line Buyer",
        currency: "AED",
        status: "SOURCING",
      },
    });
    multiLineEnquiryId = multiLinePurchase.id;
    await db.enquiryItem.createMany({
      data: [
        { organizationId: "org_mfbmt", enquiryId: multiLinePurchase.id, description: "Line one valve", category: "Valves", quantity: 2, unit: "pcs", quantityToSource: 2, missingFields: "[]", reviewStatus: "CONFIRMED" },
        { organizationId: "org_mfbmt", enquiryId: multiLinePurchase.id, description: "Line two valve", category: "Valves", quantity: 3, unit: "pcs", quantityToSource: 3, missingFields: "[]", reviewStatus: "CONFIRMED" },
      ],
    });
    const ambiguousLine = await captureProcurementEmail({
      provider: "APPROVED_COPY",
      externalMessageId: `flow-ambiguous-line-${stamp}`,
      direction: "OUTBOUND",
      from: "owner@mfbmt.local",
      to: sourceSupplier.email,
      subject: `RFQ ${ref} ambiguous line`,
      body: "Please quote these items.",
      providerThreadId: `flow-ambiguous-line-thread-${stamp}`,
      enquiryId: multiLinePurchase.id,
      buyerId: owner.id,
    });
    expect(ambiguousLine.status).toBe("NEEDS_REVIEW");
    expect(ambiguousLine.reason).toContain("several purchase lines");
    const multiLineItemIds = (await db.enquiryItem.findMany({ where: { enquiryId: multiLinePurchase.id }, select: { id: true } })).map((x: any) => x.id);
    const multiLineQuotes = await db.supplierQuote.count({ where: { enquiryItemId: { in: multiLineItemIds } } });
    expect(multiLineQuotes).toBe(0);

    let independentQuote = null;
    for (let attempt = 0; attempt < 60; attempt += 1) {
      independentQuote = await db.supplierQuote.findFirst({
        where: { enquiryItemId: item.id, supplierId: independentSupplier.id },
      });
      if (independentQuote) break;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    if (!independentQuote) throw new Error("The independent RFQ was not created.");

    const independentReply = await ingestSupplierReply({
      provider: "GMAIL",
      externalMessageId: `flow-independent-reply-${stamp}`,
      providerThreadId: null,
      from: independentSupplier.email,
      subject: `Re: Quotation request [RFQ-${independentQuote.correlationToken}]`,
      body: [
        "Dear Procurement,",
        "We can offer: Ball valve 2 inch SS316 Class 150",
        "Unit price: AED 9,000.00/pc",
        "Quantity available: 10 pcs",
        "Delivery is included in the price.",
        "Lead time: 5 days",
        "Validity: 30 days",
      ].join("\n"),
    });
    expect(independentReply.offerId).toBeTruthy();
    const independentOffer = await db.supplierOffer.findUnique({ where: { id: independentReply.offerId } });
    expect(independentOffer?.verificationStatus).toBe("UNVERIFIED");
    expect(independentOffer?.matchStatus).toBe("EXACT");

    const sourceQuote = await db.supplierQuote.findUnique({ where: { id: outbound.supplierQuoteId } });
    const sourceReply = await ingestSupplierReply({
      provider: "GMAIL",
      externalMessageId: `flow-source-reply-${stamp}`,
      providerThreadId: `flow-thread-${stamp}`,
      from: sourceSupplier.email,
      subject: `Re: RFQ ${ref}`,
      body: [
        "Dear Procurement,",
        "We can offer: Ball valve 2 inch SS316 Class 150",
        "Unit price: AED 9,500.00/pc",
        "Delivery is included in the price.",
        "Lead time: 7 days",
        "Validity: 14 days",
      ].join("\n"),
    });
    expect(sourceReply.offerId).toBeTruthy();

    const negotiation = await db.supplierQuote.findFirst({
      where: { sourceQuoteId: sourceQuote.id, kind: "NEGOTIATION_COUNTEROFFER" },
      orderBy: { createdAt: "desc" },
    });
    if (!negotiation) throw new Error("The automatic counteroffer was not created.");
    const negQuotes = await db.supplierQuote.findMany({ where: { kind: "NEGOTIATION_COUNTEROFFER", supplierId: negotiation.supplierId, enquiryItemId: sourceItemId }, select: { id: true, status: true, createdAt: true } });
    const negApproval = await db.approval.findFirst({ where: { entityId: negotiation.id, type: "SUPPLIER_QUOTE_SEND" }, orderBy: { createdAt: "desc" } });
    expect(["SENT", "RESPONDED"]).toContain(negotiation.status);
    expect(negotiation.sourceQuoteId).toBe(sourceQuote.id);
    expect(negotiation.providerThreadId).toBe(sourceQuote.providerThreadId);

    // A decision package exists before the revision, so the revision can prove
    // that the older pending decision is invalidated.
    const offers = await db.supplierOffer.findMany({ where: { enquiryItemId: sourceItemId }, select: { id: true, offerSource: true, matchStatus: true, unitPrice: true, currency: true, evidenceJson: true } });
    const reviewResult = await orchestrateProcurementReview(sourceEnquiryId);
    const buyerOffers = await db.buyerOffer.findMany({ where: { enquiryId: sourceEnquiryId } });
    const comparisons = await db.priceComparison.findMany({ where: { enquiryId: sourceEnquiryId } });
    const oldPackage = await db.decisionPackage.findFirst({
      where: { enquiryId: sourceEnquiryId, status: "PENDING" },
      orderBy: { createdAt: "desc" },
    });
    expect(oldPackage).toBeTruthy();

    const revisedReply = await ingestSupplierReply({
      provider: "GMAIL",
      externalMessageId: `flow-revised-reply-${stamp}`,
      providerThreadId: `flow-thread-${stamp}`,
      from: sourceSupplier.email,
      subject: `Re: RFQ ${ref}`,
      body: [
        "Dear Procurement,",
        "Revised offer for: Ball valve 2 inch SS316 Class 150",
        "Revised unit price: AED 8,500.00/pc",
        "Delivery is included in the price.",
        "Lead time: 5 days",
        "Validity: 21 days",
      ].join("\n"),
    });
    expect(revisedReply.quoteId).toBe(negotiation.id);
    revisedOfferId = revisedReply.offerId ?? "";
    revisedNegotiationQuoteId = negotiation.id;
    expect(revisedOfferId).toBeTruthy();
    const revisedOffer = await db.supplierOffer.findUnique({ where: { id: revisedOfferId } });
    expect(revisedOffer?.unitPrice).toBe(8500);
    const stalePackage = await db.decisionPackage.findFirst({ where: { id: oldPackage.id } });
    expect(stalePackage?.status).toBe("STALE");
    const currentPackage = await db.decisionPackage.findFirst({
      where: { enquiryId: sourceEnquiryId, status: "PENDING" },
      orderBy: { createdAt: "desc" },
    });
    expect(currentPackage).toBeTruthy();
    decisionPackageId = currentPackage.id;

    // Approval-required path: policy disables auto-send. The same workflow must
    // leave one pending action in Assistant and must not transmit.
    await db.appSetting.update({
      where: { organizationId_key: { organizationId: "org_mfbmt", key: "procurement.automation" } },
      data: {
        value: JSON.stringify({
          autoCounteroffer: false,
          counterofferDiscountPct: 5,
          autoIndependentOutreach: false,
          maxIndependentSuppliers: 1,
        }),
      },
    });
    const approvalOutbound = await captureProcurementEmail({
      provider: "APPROVED_COPY",
      externalMessageId: `flow-approval-out-${stamp}`,
      direction: "OUTBOUND",
      from: "owner@mfbmt.local",
      to: approvalSupplier.email,
      subject: `RFQ ${refApproval} — gate valve`,
      body: [
        "Please quote the item below.",
        "Item: Gate valve 3 inch SS316 Class 150",
        "Quantity: 4 pcs",
        "Buyer target: AED 4,000 delivered.",
      ].join("\n"),
      providerThreadId: `flow-approval-thread-${stamp}`,
      internetMessageId: `<flow-approval-out-${stamp}@mfbmt.local>`,
      buyerId: owner.id,
      enquiryId: approvalPurchase.id,
      enquiryItemId: approvalItem.id,
    });
    expect(approvalOutbound.status).toBe("LINKED");
    const approvalSourceQuote = await db.supplierQuote.findUnique({ where: { id: approvalOutbound.supplierQuoteId } });
    const approvalReply = await ingestSupplierReply({
      provider: "GMAIL",
      externalMessageId: `flow-approval-reply-${stamp}`,
      providerThreadId: `flow-approval-thread-${stamp}`,
      from: approvalSupplier.email,
      subject: `Re: RFQ ${refApproval}`,
      body: [
        "Dear Procurement,",
        "We can offer: Gate valve 3 inch SS316 Class 150",
        "Unit price: AED 950.00/pc",
        "Delivery is included in the price.",
        "Lead time: 6 days",
        "Validity: 14 days",
      ].join("\n"),
    });
    expect(approvalReply.offerId).toBeTruthy();
    const approval = await db.approval.findFirst({
      where: { type: "SUPPLIER_QUOTE_SEND", status: "PENDING", enquiryId: approvalPurchase.id },
      orderBy: { createdAt: "desc" },
    });
    expect(approval).toBeTruthy();
    approvalQuoteId = approval.entityId;
    expect(approvalSourceQuote?.id).toBeTruthy();
  });
});

test.afterAll(async () => {
  if (!db) return;
  const { runWithTenant } = await import("../../src/lib/tenant");
  await runWithTenant({ organizationId: "org_mfbmt", source: "test" }, async () => {
    await db.procurementEmailMessage.deleteMany({ where: { organizationId: "org_mfbmt", enquiryId: { in: [sourceEnquiryId, approvalEnquiryId, multiLineEnquiryId] } } });
    await db.decisionPackage.deleteMany({ where: { enquiryId: { in: [sourceEnquiryId, approvalEnquiryId, multiLineEnquiryId] } } });
    await db.priceComparison.deleteMany({ where: { enquiryId: { in: [sourceEnquiryId, approvalEnquiryId, multiLineEnquiryId] } } });
    await db.buyerOffer.deleteMany({ where: { enquiryId: { in: [sourceEnquiryId, approvalEnquiryId, multiLineEnquiryId] } } });
    await db.supplierOffer.deleteMany({ where: { organizationId: "org_mfbmt", enquiryItem: { enquiryId: { in: [sourceEnquiryId, approvalEnquiryId, multiLineEnquiryId] } } } });
    await db.supplierQuote.deleteMany({ where: { enquiryItemId: { in: [sourceItemId, approvalItemId] } } });
    await db.enquiry.deleteMany({ where: { publicRef: { startsWith: ref } } });
    await db.supplier.deleteMany({ where: { email: { startsWith: `flow-` } } });
    await db.appSetting.deleteMany({ where: { organizationId: "org_mfbmt", key: "procurement.automation" } });
  });
  await db.$disconnect();
});

async function login(page: Page) {
  await page.goto("/login");
  await page.fill("#email", "owner@mfbmt.local");
  await page.fill("#password", "ChangeMe123!");
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL("/");
}

test("buyer email starts one purchase and the owner decides in Assistant", async ({ page }) => {
  await login(page);
  await page.goto("/assistant");
  await expect(page.getByRole("heading", { name: "What needs your attention" })).toBeVisible();
  await expect(page.getByText("The supplier revised the quote.")).toBeVisible();
  await expect(page.getByText(/Buyer target AED 10,000\.00/)).toBeVisible();
  await expect(page.getByText(/Supplier original AED 9,500\.00/)).toBeVisible();
  await expect(page.getByText(/Same supplier revised AED 8,500\.00/)).toBeVisible();
  await expect(page.getByText(/Best independent AED 9,000\.00/)).toBeVisible();
  await expect(page.getByText("A counteroffer needs your approval.")).toBeVisible();

  await page.screenshot({ path: "procurement-email-desktop.png", fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: "procurement-email-mobile.png", fullPage: true });
  await page.setViewportSize({ width: 1280, height: 720 });

  const approvalCard = page.locator("article").filter({ has: page.getByRole("heading", { name: "A counteroffer needs your approval." }) });
  await approvalCard.getByRole("button", { name: "Approve counteroffer" }).click();
  await expect(approvalCard).toBeHidden({ timeout: 15000 });
  const sentQuote = await db.supplierQuote.findUnique({ where: { id: approvalQuoteId } });
  expect(sentQuote.status).toBe("SENT");

  const decisionCard = page.locator("article").filter({ has: page.getByRole("heading", { name: "The supplier revised the quote." }) });
  await decisionCard.getByRole("button", { name: "Approve" }).click();
  await expect(page.getByText("Decision approved.")).toBeVisible();
  const decided = await db.decisionPackage.findUnique({ where: { id: decisionPackageId } });
  expect(decided.status).toBe("APPROVED");
});
