import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";

const RUN = randomUUID().slice(0, 8);

let db: any;
let rawDb: any;
let runWithTenant: any;
let startIndependentPriceCheck: any;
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
  ({ startIndependentPriceCheck } = await import("../src/lib/procurement/automation"));
  ({ resumePendingIndependentChecks } = await import("../src/lib/procurement/automation"));

  organizationId = process.env.TEST_ORGANIZATION_ID ?? "org_mfbmt";
  await runWithTenant({ organizationId, source: "test" }, async () => {
    const supplier = await db.supplier.create({ data: { organizationId, name: `Recovery Supplier ${RUN}`, email: `recovery-${RUN}-supplier@supplier.example`, status: "ACTIVE", identityStatus: "VERIFIED", lastQuotedAt: new Date(Date.now() + 60_000) } });
    const independentSupplier = await db.supplier.create({ data: { organizationId, name: `Recovery Independent ${RUN}`, email: `recovery-${RUN}-independent@supplier.example`, status: "ACTIVE", identityStatus: "VERIFIED", lastQuotedAt: new Date("2030-01-01T00:00:00Z") } });
    supplierId = supplier.id;
    independentSupplierId = independentSupplier.id;
    const enquiry = await db.enquiry.create({ data: { organizationId, publicRef: `ENQ-RECOVERY-${RUN}`, channel: "MANUAL", rawText: "Recovery check", customerName: "Recovery Buyer", currency: "AED", status: "SOURCING" } });
    enquiryId = enquiry.id;
    const item = await db.enquiryItem.create({ data: { organizationId, enquiryId: enquiry.id, description: "Ball valve 2 inch SS316", category: "Valves", quantity: 10, unit: "pcs", quantityToSource: 10, reviewStatus: "CONFIRMED", missingFields: "[]" } });
    itemId = item.id;
    await db.supplierOffer.create({
      data: {
        organizationId,
        enquiryItemId: itemId,
        supplierId: independentSupplierId,
        supplierName: `Recovery Independent ${RUN}`,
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
    await db.supplier.updateMany({ where: { organizationId, name: { contains: "(sample)" } }, data: { doNotContact: true } });
  });
});

afterAll(async () => {
  if (!db) return;
  await runWithTenant({ organizationId, source: "test" }, async () => {
    await db.procurementEmailMessage.deleteMany({ where: { organizationId, enquiryId } });
    await db.supplierOffer.deleteMany({ where: { organizationId, enquiryItem: { enquiryId } } });
    await db.supplierQuote.deleteMany({ where: { enquiryItemId: itemId } });
    await db.enquiry.deleteMany({ where: { id: enquiryId } });
    await db.supplier.deleteMany({ where: { email: { startsWith: `recovery-${RUN}` } } });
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

describe("independent check recovery", () => {
  it("resumes an interrupted qualification to exactly one draft", async () => {
    await seedPending();
    const result = await runWithTenant({ organizationId, source: "test" }, () =>
      resumePendingIndependentChecks({ enquiryItemId: itemId, excludeSupplierId: supplierId }),
    );
    expect(result.requested).toBe(1);

    const drafts = await runWithTenant({ organizationId, source: "test" }, () =>
      db.supplierQuote.findMany({ where: { enquiryItemId: itemId, requestedTermsJson: { contains: "independentPriceCheck" } } }),
    );
    expect(drafts.length).toBe(1);

    const pending = await runWithTenant({ organizationId, source: "test" }, () =>
      db.procurementEmailMessage.findUnique({ where: { organizationId_provider_direction_externalMessageId: { organizationId, provider: "APPROVED_COPY", direction: "INBOUND", externalMessageId: pendingExternalId() } } }),
    );
    expect(pending).toBeNull();
  });

  it("a replay produces no additional draft", async () => {
    await seedPending();
    const before = await runWithTenant({ organizationId, source: "test" }, () =>
      db.supplierQuote.count({ where: { enquiryItemId: itemId, requestedTermsJson: { contains: "independentPriceCheck" } } }),
    );
    await runWithTenant({ organizationId, source: "test" }, () =>
      resumePendingIndependentChecks({ enquiryItemId: itemId, excludeSupplierId: supplierId }),
    );
    const after = await runWithTenant({ organizationId, source: "test" }, () =>
      db.supplierQuote.count({ where: { enquiryItemId: itemId, requestedTermsJson: { contains: "independentPriceCheck" } } }),
    );
    expect(after).toBe(before);
  });

  it("an interrupted-after-creation state cleans up without duplicating", async () => {
    // Simulate interruption after draft creation but before pending removal.
    await seedPending();
    const pendingCountBefore = await runWithTenant({ organizationId, source: "test" }, () =>
      db.procurementEmailMessage.count({ where: { organizationId, enquiryItemId: itemId, externalMessageId: { startsWith: "independent-check-pending-" } } }),
    );
    expect(pendingCountBefore).toBeGreaterThan(0);

    const draftsBefore = await runWithTenant({ organizationId, source: "test" }, () =>
      db.supplierQuote.count({ where: { enquiryItemId: itemId, requestedTermsJson: { contains: "independentPriceCheck" } } }),
    );

    await runWithTenant({ organizationId, source: "test" }, () =>
      resumePendingIndependentChecks({ enquiryItemId: itemId, excludeSupplierId: supplierId }),
    );

    const draftsAfter = await runWithTenant({ organizationId, source: "test" }, () =>
      db.supplierQuote.count({ where: { enquiryItemId: itemId, requestedTermsJson: { contains: "independentPriceCheck" } } }),
    );
    expect(draftsAfter).toBe(draftsBefore);

    const pendingAfter = await runWithTenant({ organizationId, source: "test" }, () =>
      db.procurementEmailMessage.count({ where: { organizationId, enquiryItemId: itemId, externalMessageId: { startsWith: "independent-check-pending-" } } }),
    );
    expect(pendingAfter).toBe(0);
  });

  it("concurrent workers produce exactly one draft", async () => {
    // Reset to a state with no draft but pending.
    await runWithTenant({ organizationId, source: "test" }, async () => {
      await db.supplierQuote.deleteMany({ where: { enquiryItemId: itemId, requestedTermsJson: { contains: "independentPriceCheck" } } });
    });
    await seedPending();
    const [a, b] = await Promise.all([
      runWithTenant({ organizationId, source: "test" }, () => resumePendingIndependentChecks({ enquiryItemId: itemId, excludeSupplierId: supplierId })),
      runWithTenant({ organizationId, source: "test" }, () => resumePendingIndependentChecks({ enquiryItemId: itemId, excludeSupplierId: supplierId })),
    ]);
    const drafts = await runWithTenant({ organizationId, source: "test" }, () =>
      db.supplierQuote.count({ where: { enquiryItemId: itemId, requestedTermsJson: { contains: "independentPriceCheck" } } }),
    );
    expect(drafts).toBe(1);
  });
});
