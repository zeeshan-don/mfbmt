process.env.DEMO_MODE = process.env.DEMO_MODE ?? "true";
import { test, expect, type Page } from "@playwright/test";
import { applyE2eDatabaseTarget } from "./e2e-database";

let db: any;
let runWithTenant: any;
const stamp = Date.now();
const supplierName = `Verbal Supplier ${stamp}`;
let supplierId = "";
let supplierEmail = "";

const refs = {
  exact: `ENQ-VERBAL-EXACT-${stamp}`,
  qty: `ENQ-VERBAL-QTY-${stamp}`,
  price: `ENQ-VERBAL-PRICE-${stamp}`,
  curr: `ENQ-VERBAL-CURR-${stamp}`,
  scope: `ENQ-VERBAL-SCOPE-${stamp}`,
  old: `ENQ-VERBAL-OLD-${stamp}`,
};

const items: Record<string, string> = {};
const enquiries: Record<string, string> = {};

test.beforeAll(async () => {
  applyE2eDatabaseTarget();
  ({ db } = await import("../../src/lib/db"));
  ({ runWithTenant } = await import("../../src/lib/tenant"));

  await runWithTenant({ organizationId: "org_mfbmt", source: "test" }, async () => {
    const supplier = await db.supplier.create({
      data: {
        organizationId: "org_mfbmt",
        name: supplierName,
        email: `verbal-supplier-${stamp}@supplier.example`,
        status: "ACTIVE",
        identityStatus: "VERIFIED",
        lastQuotedAt: new Date(Date.now() + 60_000),
      },
    });
    supplierId = supplier.id;
    supplierEmail = supplier.email;

    await db.appSetting.upsert({
      where: { organizationId_key: { organizationId: "org_mfbmt", key: "procurement.automation" } },
      create: {
        organizationId: "org_mfbmt",
        key: "procurement.automation",
        value: JSON.stringify({
          autoCounteroffer: false,
          counterofferDiscountPct: 5,
          autoIndependentOutreach: false,
          maxIndependentSuppliers: 1,
          autoVerbalConfirmation: true,
        }),
      },
      update: {
        value: JSON.stringify({
          autoCounteroffer: false,
          counterofferDiscountPct: 5,
          autoIndependentOutreach: false,
          maxIndependentSuppliers: 1,
          autoVerbalConfirmation: true,
        }),
      },
    });

    const keys = ["exact", "qty", "price", "curr", "scope", "old"] as const;
    for (const key of keys) {
      const enquiry = await db.enquiry.create({
        data: {
          organizationId: "org_mfbmt",
          publicRef: refs[key],
          channel: "MANUAL",
          rawText: "Verbal confirmation test purchase",
          customerName: "Verbal Test Buyer",
          currency: "AED",
          status: "SOURCING",
        },
      });
      enquiries[key] = enquiry.id;
      const item = await db.enquiryItem.create({
        data: {
          organizationId: "org_mfbmt",
          enquiryId: enquiry.id,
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
      items[key] = item.id;
    }
  });
});

test.afterAll(async () => {
  if (!db) return;
  await runWithTenant({ organizationId: "org_mfbmt", source: "test" }, async () => {
    const enquiryIds = Object.values(enquiries);
    const itemIds = Object.values(items);
    await db.procurementEmailMessage.deleteMany({ where: { organizationId: "org_mfbmt", enquiryId: { in: enquiryIds } } });
    await db.decisionPackage.deleteMany({ where: { enquiryId: { in: enquiryIds } } });
    await db.priceComparison.deleteMany({ where: { enquiryId: { in: enquiryIds } } });
    await db.buyerOffer.deleteMany({ where: { enquiryId: { in: enquiryIds } } });
    await db.supplierOffer.deleteMany({ where: { enquiryItemId: { in: itemIds } } });
    await db.supplierQuote.deleteMany({ where: { enquiryItemId: { in: itemIds } } });
    await db.enquiry.deleteMany({ where: { publicRef: { in: Object.values(refs) } } });
    await db.supplier.deleteMany({ where: { email: { startsWith: `verbal-supplier-` } } });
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

async function recordVerbalOfferDirect(key: string, price = 10000, qty = 10) {
  return runWithTenant({ organizationId: "org_mfbmt", source: "test" }, async () => {
    const { recordBuyerOffer } = await import("../../src/lib/procurement/review");
    return recordBuyerOffer({
      enquiryId: enquiries[key],
      enquiryItemId: items[key],
      supplierName,
      scope: "Ball valve 2 inch SS316 Class 150",
      quantity: qty,
      quantityUnit: "pcs",
      price,
      currency: "AED",
      verbal: true,
      terms: { priceBasis: "DELIVERED", paymentTerms: "Net 30 days" },
    });
  });
}

async function getVerbalQuote(key: string) {
  return runWithTenant({ organizationId: "org_mfbmt", source: "test" }, async () => {
    for (let i = 0; i < 60; i++) {
      const q = await db.supplierQuote.findFirst({
        where: { enquiryItemId: items[key], supplierId, kind: "VERBAL_CONFIRMATION" },
      });
      if (q && q.status === "SENT") return q;
      await new Promise((r) => setTimeout(r, 500));
    }
    return db.supplierQuote.findFirst({
      where: { enquiryItemId: items[key], supplierId, kind: "VERBAL_CONFIRMATION" },
    });
  });
}

async function ingestReply(input: any) {
  return runWithTenant({ organizationId: "org_mfbmt", source: "test" }, async () => {
    const { ingestSupplierReply } = await import("../../src/lib/workflow/supplierReply");
    return ingestSupplierReply(input);
  });
}

test("exact match confirms the verbal deal and shows written evidence in Assistant", async ({ page }) => {
  await login(page);
  await page.goto("/quote-tracking");
  await page.selectOption('select[name="enquiryId"]', enquiries.exact);
  await page.fill('input[name="supplierName"]', supplierName);
  await page.fill('input[name="price"]', "10000");
  await page.fill('input[name="currency"]', "AED");
  await page.fill('input[name="quantity"]', "10");
  await page.fill('input[name="quantityUnit"]', "pcs");
  await page.fill('input[name="scope"]', "Ball valve 2 inch SS316 Class 150");
  await page.selectOption('select[name="priceBasis"]', "DELIVERED");
  await page.check('input[name="verbal"]');
  await page.getByRole("button", { name: "Record offer" }).click();
  await expect(page.getByText("Buyer offer recorded.")).toBeVisible();

  const quote = await getVerbalQuote("exact");
  expect(quote).toBeTruthy();
  expect(quote.status).toBe("SENT");
  expect(quote.sentTo).toBe(supplierEmail);

  const confirmCount = await runWithTenant({ organizationId: "org_mfbmt", source: "test" }, async () =>
    db.supplierQuote.count({ where: { enquiryItemId: items.exact, supplierId, kind: "VERBAL_CONFIRMATION" } }),
  );
  expect(confirmCount).toBe(1);

  const result = await ingestReply({
    provider: "GMAIL",
    externalMessageId: `verbal-exact-reply-${stamp}`,
    from: supplierEmail,
    subject: `Re: Written confirmation requested — Ball valve [RFQ-${quote.correlationToken}]`,
    body: [
      "Dear Procurement,",
      "We confirm the following terms:",
      "Item: Ball valve 2 inch SS316 Class 150",
      "Unit price: AED 10,000.00/pc",
      "Quantity available: 10 pcs",
      "Delivery is included in the price.",
      "Payment terms: Net 30 days",
    ].join("\n"),
  });
  expect(result.status).toBe("MATCHED");

  // offer confirmed
  let offer: any = null;
  for (let i = 0; i < 60; i++) {
    offer = await runWithTenant({ organizationId: "org_mfbmt", source: "test" }, async () =>
      db.buyerOffer.findFirst({ where: { enquiryItemId: items.exact, supplierName } }),
    );
    if (offer?.status === "CONFIRMED") break;
    await new Promise((r) => setTimeout(r, 500));
  }
  expect(offer?.status).toBe("CONFIRMED");
  expect(offer?.awaitingConfirmation).toBe(false);
  const evidence = JSON.parse(offer.evidenceJson || "{}");
  expect(evidence.supplierReplyId).toBeTruthy();
  expect(evidence.supplierQuoteId).toBe(quote.id);

  await page.goto("/assistant");
  await page.locator("summary").filter({ hasText: /In progress/ }).first().click();
  const confirmedCard = page.locator("article").filter({ hasText: "The supplier confirmed the deal." });
  await expect(confirmedCard).toBeVisible();
  await confirmedCard.locator("summary").filter({ hasText: /See the evidence/i }).click();
  await expect(confirmedCard.getByText(/Written confirmation: Written/i)).toBeVisible();
});

test("changed quantity leaves the deal pending", async () => {
  await recordVerbalOfferDirect("qty");
  const quote = await getVerbalQuote("qty");
  expect(quote?.status).toBe("SENT");

  // manual confirmation without evidence is blocked
  const offerBefore = await runWithTenant({ organizationId: "org_mfbmt", source: "test" }, async () =>
    db.buyerOffer.findFirst({ where: { enquiryItemId: items.qty, supplierName } }),
  );
  await expect(
    runWithTenant({ organizationId: "org_mfbmt", source: "test" }, async () => {
      const { confirmBuyerOffer } = await import("../../src/lib/procurement/review");
      return confirmBuyerOffer({ offerId: offerBefore.id });
    }),
  ).rejects.toThrow(/Linked evidence is required/);

  const result = await ingestReply({
    provider: "GMAIL",
    externalMessageId: `verbal-qty-reply-${stamp}`,
    from: supplierEmail,
    subject: `Re: Written confirmation requested — Ball valve [RFQ-${quote.correlationToken}]`,
    body: [
      "Dear Procurement,",
      "Item: Ball valve 2 inch SS316 Class 150",
      "Unit price: AED 10,000.00/pc",
      "Quantity available: 5 pcs",
      "Delivery is included in the price.",
    ].join("\n"),
  });
  expect(result.status).toBe("MATCHED");

  const offer = await runWithTenant({ organizationId: "org_mfbmt", source: "test" }, async () =>
    db.buyerOffer.findFirst({ where: { enquiryItemId: items.qty, supplierName } }),
  );
  expect(offer?.status).toBe("AWAITING_CONFIRMATION");

  // replay creates no duplicate action
  const replay = await ingestReply({
    provider: "GMAIL",
    externalMessageId: `verbal-qty-reply-${stamp}`,
    from: supplierEmail,
    subject: `Re: Written confirmation requested — Ball valve [RFQ-${quote.correlationToken}]`,
    body: "replayed",
  });
  expect(replay.duplicate).toBe(true);

  // Assistant explains why
  // (page context not available here; check via brief builder)
  const brief = await runWithTenant({ organizationId: "org_mfbmt", source: "test" }, async () => {
    const { buildProcurementBrief } = await import("../../src/lib/assistant/procurementBrief");
    return buildProcurementBrief("org_mfbmt");
  });
  const item = brief.attention.find((x: any) => x.enquiryId === enquiries.qty);
  expect(item).toBeTruthy();
  expect(item.summary).toContain("Quantity changed");
});

test("changed price leaves the deal pending", async () => {
  await recordVerbalOfferDirect("price");
  const quote = await getVerbalQuote("price");
  const result = await ingestReply({
    provider: "GMAIL",
    externalMessageId: `verbal-price-reply-${stamp}`,
    from: supplierEmail,
    subject: `Re: Written confirmation requested — Ball valve [RFQ-${quote.correlationToken}]`,
    body: [
      "Dear Procurement,",
      "Item: Ball valve 2 inch SS316 Class 150",
      "Unit price: AED 9,000.00/pc",
      "Quantity available: 10 pcs",
      "Delivery is included in the price.",
    ].join("\n"),
  });
  expect(result.status).toBe("MATCHED");
  const offer = await runWithTenant({ organizationId: "org_mfbmt", source: "test" }, async () =>
    db.buyerOffer.findFirst({ where: { enquiryItemId: items.price, supplierName } }),
  );
  expect(offer?.status).toBe("AWAITING_CONFIRMATION");

  const brief = await runWithTenant({ organizationId: "org_mfbmt", source: "test" }, async () => {
    const { buildProcurementBrief } = await import("../../src/lib/assistant/procurementBrief");
    return buildProcurementBrief("org_mfbmt");
  });
  const item = brief.attention.find((x: any) => x.enquiryId === enquiries.price);
  expect(item?.summary).toContain("Price changed");
});

test("missing currency leaves the deal pending", async () => {
  await recordVerbalOfferDirect("curr");
  const quote = await getVerbalQuote("curr");
  const result = await ingestReply({
    provider: "GMAIL",
    externalMessageId: `verbal-curr-reply-${stamp}`,
    from: supplierEmail,
    subject: `Re: Written confirmation requested — Ball valve [RFQ-${quote.correlationToken}]`,
    body: [
      "Dear Procurement,",
      "Item: Ball valve 2 inch SS316 Class 150",
      "Unit price: 10,000.00/pc",
      "Quantity available: 10 pcs",
      "Delivery is included in the price.",
    ].join("\n"),
  });
  expect(result.status).toBe("MATCHED");
  const offer = await runWithTenant({ organizationId: "org_mfbmt", source: "test" }, async () =>
    db.buyerOffer.findFirst({ where: { enquiryItemId: items.curr, supplierName } }),
  );
  expect(offer?.status).toBe("AWAITING_CONFIRMATION");

  const brief = await runWithTenant({ organizationId: "org_mfbmt", source: "test" }, async () => {
    const { buildProcurementBrief } = await import("../../src/lib/assistant/procurementBrief");
    return buildProcurementBrief("org_mfbmt");
  });
  const item = brief.attention.find((x: any) => x.enquiryId === enquiries.curr);
  expect(item?.summary).toContain("Currency omitted");
});

test("missing scope leaves the deal pending", async () => {
  await recordVerbalOfferDirect("scope");
  const quote = await getVerbalQuote("scope");
  const result = await ingestReply({
    provider: "GMAIL",
    externalMessageId: `verbal-scope-reply-${stamp}`,
    from: supplierEmail,
    subject: `Re: Written confirmation requested — Ball valve [RFQ-${quote.correlationToken}]`,
    body: [
      "Dear Procurement,",
      "Unit price: AED 10,000.00/pc",
      "Quantity available: 10 pcs",
      "Delivery is included in the price.",
    ].join("\n"),
  });
  expect(result.status).toBe("MATCHED");
  const offer = await runWithTenant({ organizationId: "org_mfbmt", source: "test" }, async () =>
    db.buyerOffer.findFirst({ where: { enquiryItemId: items.scope, supplierName } }),
  );
  expect(offer?.status).toBe("AWAITING_CONFIRMATION");

  const brief = await runWithTenant({ organizationId: "org_mfbmt", source: "test" }, async () => {
    const { buildProcurementBrief } = await import("../../src/lib/assistant/procurementBrief");
    return buildProcurementBrief("org_mfbmt");
  });
  const item = brief.attention.find((x: any) => x.enquiryId === enquiries.scope);
  expect(item?.summary).toContain("Scope omitted");
});

test("a reply to an older offer cannot confirm a revised one", async () => {
  const offer = await recordVerbalOfferDirect("old");
  await runWithTenant({ organizationId: "org_mfbmt", source: "test" }, async () => {
    await db.buyerOffer.update({ where: { id: offer.id }, data: { version: 2 } });
  });
  const quote = await getVerbalQuote("old");
  const result = await ingestReply({
    provider: "GMAIL",
    externalMessageId: `verbal-old-reply-${stamp}`,
    from: supplierEmail,
    subject: `Re: Written confirmation requested — Ball valve [RFQ-${quote.correlationToken}]`,
    body: [
      "Dear Procurement,",
      "Item: Ball valve 2 inch SS316 Class 150",
      "Unit price: AED 10,000.00/pc",
      "Quantity available: 10 pcs",
      "Delivery is included in the price.",
    ].join("\n"),
  });
  expect(result.status).toBe("MATCHED");
  const updated = await runWithTenant({ organizationId: "org_mfbmt", source: "test" }, async () =>
    db.buyerOffer.findFirst({ where: { enquiryItemId: items.old, supplierName } }),
  );
  expect(updated?.status).toBe("AWAITING_CONFIRMATION");

  const brief = await runWithTenant({ organizationId: "org_mfbmt", source: "test" }, async () => {
    const { buildProcurementBrief } = await import("../../src/lib/assistant/procurementBrief");
    return buildProcurementBrief("org_mfbmt");
  });
  const item = brief.attention.find((x: any) => x.enquiryId === enquiries.old);
  expect(item?.summary).toContain("older offer");
});

test("Assistant shows a verbal discrepancy reason in the browser", async ({ page }) => {
  await login(page);
  await page.goto("/assistant");
  await expect(
    page.locator("article").filter({ hasText: refs.qty }).getByText("The supplier's confirmation needs attention."),
  ).toBeVisible();
});