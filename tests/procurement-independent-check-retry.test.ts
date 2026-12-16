import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";

const RUN = randomUUID().slice(0, 8);

let db: any;
let rawDb: any;
let runWithTenant: any;
let resumePendingIndependentChecks: any;

let organizationId = "org_mfbmt";
let enquiryId = "";
let itemId = "";
let supplierId = "";
let independentSupplierId = "";

beforeAll(async () => {
  ({ db } = await import("../src/lib/db"));
  ({ rawDb } = await import("../src/lib/db-base"));
  ({ runWithTenant } = await import("../src/lib/tenant"));
  ({ resumePendingIndependentChecks } = await import("../src/lib/procurement/automation"));

  organizationId = process.env.TEST_ORGANIZATION_ID ?? "org_mfbmt";
  await runWithTenant({ organizationId, source: "test" }, async () => {
    const supplier = await db.supplier.create({ data: { organizationId, name: `Retry Supplier ${RUN}`, email: `retry-${RUN}-supplier@supplier.example`, status: "ACTIVE", identityStatus: "VERIFIED", lastQuotedAt: new Date(Date.now() + 60_000) } });
    const independentSupplier = await db.supplier.create({ data: { organizationId, name: `Retry Independent ${RUN}`, email: `retry-${RUN}-independent@supplier.example`, status: "ACTIVE", identityStatus: "VERIFIED", lastQuotedAt: new Date("2030-01-01T00:00:00Z") } });
    supplierId = supplier.id;
    independentSupplierId = independentSupplier.id;
    const enquiry = await db.enquiry.create({ data: { organizationId, publicRef: `ENQ-RETRY-${RUN}`, channel: "MANUAL", rawText: "Retry check", customerName: "Retry Buyer", currency: "AED", status: "SOURCING" } });
    enquiryId = enquiry.id;
    const item = await db.enquiryItem.create({ data: { organizationId, enquiryId: enquiry.id, description: "Ball valve 2 inch SS316", category: "Valves", quantity: 10, unit: "pcs", quantityToSource: 10, reviewStatus: "CONFIRMED", missingFields: "[]" } });
    itemId = item.id;
    await db.supplierOffer.create({
      data: {
        organizationId,
        enquiryItemId: itemId,
        supplierId: independentSupplierId,
        supplierName: `Retry Independent ${RUN}`,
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
    await db.appSetting.upsert({
      where: { organizationId_key: { organizationId, key: "procurement.automation" } },
      create: { organizationId, key: "procurement.automation", value: JSON.stringify({ autoCounteroffer: false, counterofferDiscountPct: 10, autoIndependentOutreach: false, maxIndependentSuppliers: 1, autoVerbalConfirmation: false }) },
      update: { value: JSON.stringify({ autoCounteroffer: false, counterofferDiscountPct: 10, autoIndependentOutreach: false, maxIndependentSuppliers: 1, autoVerbalConfirmation: false }) },
    });
  });
});

afterAll(async () => {
  if (!db) return;
  await runWithTenant({ organizationId, source: "test" }, async () => {
    await db.procurementEmailMessage.deleteMany({ where: { organizationId, enquiryId } });
    await db.supplierOffer.deleteMany({ where: { organizationId, enquiryItem: { enquiryId } } });
    await db.supplierQuote.deleteMany({ where: { enquiryItemId: itemId } });
    await db.enquiry.deleteMany({ where: { id: enquiryId } });
    await db.supplier.deleteMany({ where: { email: { startsWith: `retry-${RUN}` } } });
    await db.appSetting.deleteMany({ where: { organizationId, key: "procurement.automation" } });
  });
  await rawDb.$disconnect();
});

function pendingExternalId() {
  return `independent-check-pending-${itemId}`;
}

async function seedPending() {
  await runWithTenant({ organizationId, source: "test" }, async () => {
    await db.procurementEmailMessage.upsert({
      where: { organizationId_provider_direction_externalMessageId: { organizationId, provider: "APPROVED_COPY", direction: "INBOUND", externalMessageId: pendingExternalId() } },
      create: {
        organizationId,
        provider: "APPROVED_COPY",
        externalMessageId: pendingExternalId(),
        direction: "INBOUND",
        fromAddress: "system@argus.local",
        toAddress: "owner@mfbmt.local",
        subject: `Independent check pending`,
        bodySummary: "pending",
        status: "RECEIVED",
        reason: "Sourcing in progress.",
        enquiryId,
        enquiryItemId: itemId,
        evidenceJson: JSON.stringify({ pending: true, itemId, excludeSupplierId: supplierId }),
      },
      update: {
        status: "RECEIVED",
        reason: "Sourcing in progress.",
        evidenceJson: JSON.stringify({ pending: true, itemId, excludeSupplierId: supplierId }),
      },
    });
  });
}

describe("independent check scheduled retry", () => {
  it("retries after an exception immediately after insertion and leaves one evidenced draft", async () => {
    await seedPending();

    const supplierQuotesModule = await import("../src/lib/workflow/supplierQuotes");
    const originalCreate = supplierQuotesModule.createSupplierQuoteRequest.bind(supplierQuotesModule);
    const spy = vi.spyOn(supplierQuotesModule, "createSupplierQuoteRequest").mockImplementation(async (input: any) => {
      const result = await originalCreate(input);
      throw new Error("injected after insertion");
      return result;
    });

    let thrown = false;
    try {
      await runWithTenant({ organizationId, source: "test" }, () =>
        resumePendingIndependentChecks({ enquiryItemId: itemId, excludeSupplierId: supplierId }),
      );
    } catch (error) {
      thrown = true;
    }
    expect(thrown).toBe(true);

    spy.mockRestore();

    const result = await runWithTenant({ organizationId, source: "test" }, () =>
      resumePendingIndependentChecks({ enquiryItemId: itemId, excludeSupplierId: supplierId }),
    );
    expect(result.requested).toBeGreaterThanOrEqual(0);

    const drafts = await runWithTenant({ organizationId, source: "test" }, () =>
      db.supplierQuote.findMany({ where: { enquiryItemId: itemId, requestedTermsJson: { contains: "independentPriceCheck" } } }),
    );
    expect(drafts.length).toBe(1);
    const terms = JSON.parse(drafts[0].requestedTermsJson);
    expect(terms.selectionEvidence).toBeTruthy();

    const pending = await runWithTenant({ organizationId, source: "test" }, () =>
      db.procurementEmailMessage.findUnique({ where: { organizationId_provider_direction_externalMessageId: { organizationId, provider: "APPROVED_COPY", direction: "INBOUND", externalMessageId: pendingExternalId() } } }),
    );
    expect(pending).toBeNull();
  });
});