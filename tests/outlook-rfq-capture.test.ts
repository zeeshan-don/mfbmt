import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";

const RUN = randomUUID().slice(0, 8);

let db: any;
let rawDb: any;
let runWithTenant: any;
let captureProcurementEmail: any;

let organizationId = "org_mfbmt";
let enquiryId = "";
let itemId = "";
let supplierId = "";
let independentSupplierId = "";

beforeAll(async () => {
  ({ db } = await import("../src/lib/db"));
  ({ rawDb } = await import("../src/lib/db-base"));
  ({ runWithTenant } = await import("../src/lib/tenant"));
  ({ captureProcurementEmail } = await import("../src/lib/procurement/emailCapture"));
  organizationId = process.env.TEST_ORGANIZATION_ID ?? "org_mfbmt";
  await runWithTenant({ organizationId, source: "test" }, async () => {
    const buyerSupplier = await db.supplier.create({ data: { organizationId, name: `Outlook Buyer ${RUN}`, email: `outlook-${RUN}-buyer@supplier.example`, status: "ACTIVE", identityStatus: "VERIFIED" } });
    const supplier = await db.supplier.create({ data: { organizationId, name: `Outlook Supplier ${RUN}`, email: `outlook-${RUN}-supplier@supplier.example`, status: "ACTIVE", identityStatus: "VERIFIED", lastQuotedAt: new Date(Date.now() + 60_000) } });
    const independentSupplier = await db.supplier.create({ data: { organizationId, name: `Outlook Independent ${RUN}`, email: `outlook-${RUN}-independent@supplier.example`, status: "ACTIVE", identityStatus: "VERIFIED", lastQuotedAt: new Date("2030-01-01T00:00:00Z") } });
    supplierId = supplier.id;
    independentSupplierId = independentSupplier.id;
    const enquiry = await db.enquiry.create({ data: { organizationId, publicRef: `ENQ-OUTLOOK-${RUN}`, channel: "MANUAL", rawText: "Outlook RFQ", customerName: "Outlook Buyer", currency: "AED", status: "SOURCING" } });
    enquiryId = enquiry.id;
    const item = await db.enquiryItem.create({ data: { organizationId, enquiryId: enquiry.id, description: "Ball valve 2 inch SS316", category: "Valves", quantity: 10, unit: "pcs", quantityToSource: 10, reviewStatus: "CONFIRMED", missingFields: "[]" } });
    itemId = item.id;
    await db.appSetting.upsert({
      where: { organizationId_key: { organizationId, key: "procurement.automation" } },
      create: { organizationId, key: "procurement.automation", value: JSON.stringify({ autoCounteroffer: true, counterofferDiscountPct: 10, autoIndependentOutreach: true, maxIndependentSuppliers: 1, autoVerbalConfirmation: true }) },
      update: { value: JSON.stringify({ autoCounteroffer: true, counterofferDiscountPct: 10, autoIndependentOutreach: true, maxIndependentSuppliers: 1, autoVerbalConfirmation: true }) },
    });
    await db.supplier.updateMany({ where: { organizationId, name: { contains: "(sample)" } }, data: { doNotContact: true } });
    await db.supplierOffer.create({
      data: {
        organizationId,
        enquiryItemId: itemId,
        supplierId: independentSupplierId,
        supplierName: `Outlook Independent ${RUN}`,
        productTitle: "Ball valve 2 inch SS316",
        matchStatus: "EXACT",
        unitPrice: 90,
        currency: "AED",
        status: "VERIFIED",
        sourceType: "INTERNAL_DB",
        offerSource: "INDEPENDENT",
        isEligible: true,
        verificationStatus: "VERIFIED",
      },
    });
    void buyerSupplier;
  });
});

afterAll(async () => {
  if (!db) return;
  await runWithTenant({ organizationId, source: "test" }, async () => {
    await db.procurementEmailMessage.deleteMany({ where: { organizationId, enquiryId } });
    await db.decisionPackage.deleteMany({ where: { enquiryId } });
    await db.priceComparison.deleteMany({ where: { enquiryId } });
    await db.buyerOffer.deleteMany({ where: { enquiryId } });
    await db.supplierOffer.deleteMany({ where: { organizationId, enquiryItem: { enquiryId } } });
    await db.supplierQuote.deleteMany({ where: { enquiryItemId: itemId } });
    await db.enquiry.deleteMany({ where: { id: enquiryId } });
    await db.supplier.deleteMany({ where: { email: { startsWith: `outlook-${RUN}` } } });
    await db.appSetting.deleteMany({ where: { organizationId, key: "procurement.automation" } });
  });
  await rawDb.$disconnect();
});

describe("outlook rfq capture", () => {
  it("a clear RFQ starts one independent price check", async () => {
    const captured = await runWithTenant({ organizationId, source: "test" }, () =>
      captureProcurementEmail({
        provider: "MICROSOFT365",
        externalMessageId: `outlook-clear-${RUN}`,
        direction: "OUTBOUND",
        from: "owner@mfbmt.local",
        fromName: "Demo Owner",
        to: `outlook-${RUN}-supplier@supplier.example`,
        subject: `RFQ ENQ-OUTLOOK-${RUN}`,
        body: ["Item: Ball valve 2 inch SS316", "Quantity: 10 pcs", "Buyer target: AED 1000 delivered."].join("\n"),
        providerThreadId: `outlook-thread-${RUN}`,
        internetMessageId: `<outlook-clear-${RUN}@mfbmt.local>`,
        buyerId: null,
        enquiryId,
        enquiryItemId: itemId,
        supplierId,
      }),
    );
    expect(captured.status).toBe("LINKED");
    expect(captured.supplierQuoteId).toBeTruthy();

    let independentQuote = null;
    for (let attempt = 0; attempt < 60; attempt += 1) {
      const count = await runWithTenant({ organizationId, source: "test" }, () => db.supplierQuote.count({ where: { enquiryItemId: itemId } }));
      if (count > 1) { independentQuote = true; break; }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    const allQuotes = await runWithTenant({ organizationId, source: "test" }, () => db.supplierQuote.findMany({ where: { enquiryItemId: itemId }, select: { id: true, supplierId: true, status: true } }));
    expect(allQuotes.length).toBeGreaterThan(1);
  });

  it("a duplicate RFQ starts no check", async () => {
    const before = await runWithTenant({ organizationId, source: "test" }, () => db.supplierQuote.count({ where: { enquiryItemId: itemId } }));
    const replay = await runWithTenant({ organizationId, source: "test" }, () =>
      captureProcurementEmail({
        provider: "MICROSOFT365",
        externalMessageId: `outlook-clear-${RUN}`,
        direction: "OUTBOUND",
        from: "owner@mfbmt.local",
        to: `outlook-${RUN}-supplier@supplier.example`,
        subject: "replay",
        body: "replay",
        providerThreadId: `outlook-thread-${RUN}`,
        enquiryId,
        enquiryItemId: itemId,
      }),
    );
    expect(replay.duplicate).toBe(true);
    const after = await runWithTenant({ organizationId, source: "test" }, () => db.supplierQuote.count({ where: { enquiryItemId: itemId } }));
    expect(after).toBe(before);
  });

  it("an ambiguous RFQ asks for clarification", async () => {
    const ambiguous = await runWithTenant({ organizationId, source: "test" }, () =>
      captureProcurementEmail({
        provider: "MICROSOFT365",
        externalMessageId: `outlook-ambiguous-${RUN}`,
        direction: "OUTBOUND",
        from: "owner@mfbmt.local",
        to: "unknown-supplier@example.invalid",
        subject: "Please quote this",
        body: "No purchase reference and no known supplier.",
        providerThreadId: `outlook-ambiguous-thread-${RUN}`,
      }),
    );
    expect(ambiguous.status).toBe("NEEDS_REVIEW");
  });
});
