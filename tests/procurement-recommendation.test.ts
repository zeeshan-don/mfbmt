import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";

const RUN = randomUUID().slice(0, 8);
const REF = `ENQ-RECOMMEND-${RUN}`;

let db: any;
let rawDb: any;
let runWithTenant: any;
let orchestrateProcurementReview: any;
let recordDecision: any;

let organizationId = "org_mfbmt";
let enquiryId = "";
let itemId = "";
let buyerSupplierId = "";
let supplierAId = "";
let supplierBId = "";
let incompatibleSupplierId = "";

beforeAll(async () => {
  ({ db } = await import("../src/lib/db"));
  ({ rawDb } = await import("../src/lib/db-base"));
  ({ runWithTenant } = await import("../src/lib/tenant"));
  ({ orchestrateProcurementReview, recordDecision } = await import("../src/lib/procurement/review"));
  organizationId = process.env.TEST_ORGANIZATION_ID ?? "org_mfbmt";
});

afterAll(async () => {
  if (!db) return;
  await runWithTenant({ organizationId, source: "test" }, async () => {
    if (enquiryId) {
      await db.backgroundJob.deleteMany({ where: { payloadJson: { contains: enquiryId } } });
      await db.procurementEmailMessage.deleteMany({ where: { enquiryId } });
      await db.enquiry.deleteMany({ where: { id: enquiryId } });
    }
    await db.supplier.deleteMany({ where: { email: { startsWith: `recommend-${RUN}` } } });
    await db.user.deleteMany({ where: { email: { startsWith: `recommend-owner-${RUN}` } } });
  });
  await rawDb.$disconnect();
});

describe("procurement recommendation selection", () => {
  it("picks the lowest comparable supplier and keeps the package stable across replay", async () => {
    const ownerId = await runWithTenant({ organizationId, source: "test" }, async () => {
      const owner = await db.user.create({
        data: { organizationId, email: `recommend-owner-${RUN}@example.test`, name: "Recommendation Owner", passwordHash: "not-a-real-hash", role: "OWNER", isActive: true },
      });
      const buyerSupplier = await db.supplier.create({ data: { organizationId, name: `Buyer Supplier ${RUN}`, email: `recommend-${RUN}-buyer@supplier.example`, status: "ACTIVE", identityStatus: "VERIFIED" } });
      const supplierA = await db.supplier.create({ data: { organizationId, name: `Supplier A ${RUN}`, email: `recommend-${RUN}-a@supplier.example`, status: "ACTIVE", identityStatus: "VERIFIED" } });
      const supplierB = await db.supplier.create({ data: { organizationId, name: `Supplier B ${RUN}`, email: `recommend-${RUN}-b@supplier.example`, status: "ACTIVE", identityStatus: "VERIFIED" } });
      const incompatibleSupplier = await db.supplier.create({ data: { organizationId, name: `Supplier C ${RUN}`, email: `recommend-${RUN}-c@supplier.example`, status: "ACTIVE", identityStatus: "VERIFIED" } });
      buyerSupplierId = buyerSupplier.id;
      supplierAId = supplierA.id;
      supplierBId = supplierB.id;
      incompatibleSupplierId = incompatibleSupplier.id;

      const enquiry = await db.enquiry.create({ data: { organizationId, publicRef: REF, channel: "EMAIL", rawText: "Recommendation test", customerName: "Recommendation Buyer", currency: "AED", status: "SOURCING" } });
      enquiryId = enquiry.id;
      const item = await db.enquiryItem.create({ data: { organizationId, enquiryId: enquiry.id, description: "Ball valve 2 inch SS316", category: "Valves", quantity: 10, unit: "pcs", quantityToSource: 10, reviewStatus: "CONFIRMED", missingFields: "[]" } });
      itemId = item.id;

      await db.buyerOffer.create({
        data: { organizationId, enquiryId: enquiry.id, enquiryItemId: item.id, supplierId: buyerSupplier.id, supplierName: buyerSupplier.name, scope: "Ball valve 2 inch SS316", quantity: 10, quantityUnit: "pcs", price: 100, currency: "AED", termsJson: JSON.stringify({ priceBasis: "DELIVERED", paymentTerms: "30 days" }), source: "BUYER", status: "RECORDED" },
      });

      const base = {
        organizationId,
        enquiryItemId: item.id,
        productTitle: "Ball valve 2 inch SS316",
        matchStatus: "EXACT",
        currency: "AED",
        quantityAvailable: 10,
        procurementQuantity: 10,
        isEligible: true,
        verificationStatus: "UNVERIFIED",
        sourceType: "SUPPLIER_QUOTE",
        evidenceJson: JSON.stringify({ priceBasis: "DELIVERED" }),
      };
      await db.supplierOffer.create({ data: { ...base, supplierId: supplierA.id, supplierName: supplierA.name, unitPrice: 95, paymentTerms: "30 days", offerSource: "INDEPENDENT" } });
      await db.supplierOffer.create({ data: { ...base, supplierId: supplierB.id, supplierName: supplierB.name, unitPrice: 90, paymentTerms: "30 days", offerSource: "INDEPENDENT" } });
      // Cheaper but incompatible: different quantity.
      await db.supplierOffer.create({ data: { ...base, supplierId: incompatibleSupplier.id, supplierName: incompatibleSupplier.name, unitPrice: 80, quantityAvailable: 5, procurementQuantity: 5, paymentTerms: "30 days", offerSource: "INDEPENDENT" } });

      return owner.id;
    });

    const firstReview = await runWithTenant({ organizationId, source: "test" }, () => orchestrateProcurementReview(enquiryId));
    expect(firstReview.status).toBe("ok");

    const comparisons = await runWithTenant({ organizationId, source: "test" }, () => db.priceComparison.findMany({ where: { enquiryId } }));
    expect(comparisons.length).toBe(3);

    const supplierBOffer = await runWithTenant({ organizationId, source: "test" }, () => db.supplierOffer.findFirst({ where: { enquiryItemId: itemId, supplierId: supplierBId } }));
    const recommendedComparison = await runWithTenant({ organizationId, source: "test" }, () => db.priceComparison.findFirst({ where: { enquiryId, independentOfferId: supplierBOffer.id } }));
    expect(recommendedComparison?.status).toBe("COMPARABLE");
    const recommendedOfferId = recommendedComparison?.independentOfferId;

    const pkgBefore = await runWithTenant({ organizationId, source: "test" }, () => db.decisionPackage.findFirst({ where: { enquiryId, status: "PENDING" }, orderBy: { createdAt: "desc" } }));
    expect(pkgBefore).toBeTruthy();
    expect(pkgBefore.comparisonId).toBe(recommendedComparison?.id);

    // Replay before approval: identical evidence keeps the same package.
    await runWithTenant({ organizationId, source: "test" }, () => orchestrateProcurementReview(enquiryId));
    const pkgReplayBefore = await runWithTenant({ organizationId, source: "test" }, () => db.decisionPackage.findUnique({ where: { id: pkgBefore.id } }));
    expect(pkgReplayBefore?.status).toBe("PENDING");

    const approved = await runWithTenant({ organizationId, source: "test" }, () => recordDecision({ packageId: pkgBefore.id, decision: "approve", reason: "Recommendation test.", userId: ownerId }));
    expect(approved.status).toBe("APPROVED");

    // Replay after approval: identical evidence keeps the same approved package.
    await runWithTenant({ organizationId, source: "test" }, () => orchestrateProcurementReview(enquiryId));
    const pkgReplayAfter = await runWithTenant({ organizationId, source: "test" }, () => db.decisionPackage.findUnique({ where: { id: pkgBefore.id } }));
    expect(pkgReplayAfter?.status).toBe("APPROVED");

    // The recommended offer loses eligibility: the package becomes stale.
    await runWithTenant({ organizationId, source: "test" }, () => db.supplierOffer.update({ where: { id: recommendedOfferId }, data: { isEligible: false, matchStatus: "POSSIBLE" } }));
    await runWithTenant({ organizationId, source: "test" }, () => orchestrateProcurementReview(enquiryId));
    const staleAfter = await runWithTenant({ organizationId, source: "test" }, () => db.decisionPackage.findUnique({ where: { id: pkgBefore.id } }));
    expect(staleAfter?.status).toBe("STALE");
  });
});
