import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";

const RUN = randomUUID().slice(0, 8);

let db: any;
let rawDb: any;
let runWithTenant: any;
let orchestrateProcurementReview: any;
let recordDecision: any;

let organizationId = "org_mfbmt";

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
    await db.enquiry.deleteMany({ where: { publicRef: { startsWith: `ENQ-STALE-${RUN}` } } });
    await db.supplier.deleteMany({ where: { email: { startsWith: `stale-${RUN}` } } });
    await db.user.deleteMany({ where: { email: { startsWith: `stale-owner-${RUN}` } } });
  });
  await rawDb.$disconnect();
});

describe("procurement stale and overlap", () => {
  it("marks an approved recommendation stale when the last eligible quote expires", async () => {
    const { ownerId, enquiryId, packageId, offerId } = await runWithTenant({ organizationId, source: "test" }, async () => {
      const owner = await db.user.create({ data: { organizationId, email: `stale-owner-${RUN}@example.test`, name: "Stale Owner", passwordHash: "not-a-real-hash", role: "OWNER", isActive: true } });
      const buyerSupplier = await db.supplier.create({ data: { organizationId, name: `Buyer ${RUN}`, email: `stale-${RUN}-buyer@supplier.example`, status: "ACTIVE", identityStatus: "VERIFIED" } });
      const supplier = await db.supplier.create({ data: { organizationId, name: `Supplier ${RUN}`, email: `stale-${RUN}-supplier@supplier.example`, status: "ACTIVE", identityStatus: "VERIFIED" } });
      const enquiry = await db.enquiry.create({ data: { organizationId, publicRef: `ENQ-STALE-${RUN}`, channel: "EMAIL", rawText: "Stale test", customerName: "Stale Buyer", currency: "AED", status: "SOURCING" } });
      const item = await db.enquiryItem.create({ data: { organizationId, enquiryId: enquiry.id, description: "Ball valve 2 inch", category: "Valves", quantity: 10, unit: "pcs", quantityToSource: 10, reviewStatus: "CONFIRMED", missingFields: "[]" } });
      await db.buyerOffer.create({ data: { organizationId, enquiryId: enquiry.id, enquiryItemId: item.id, supplierId: buyerSupplier.id, supplierName: buyerSupplier.name, scope: "Ball valve 2 inch", quantity: 10, quantityUnit: "pcs", price: 100, currency: "AED", termsJson: JSON.stringify({ priceBasis: "DELIVERED", paymentTerms: "30 days" }), source: "BUYER", status: "RECORDED" } });
      const offer = await db.supplierOffer.create({ data: { organizationId, enquiryItemId: item.id, supplierId: supplier.id, supplierName: supplier.name, productTitle: "Ball valve 2 inch", matchStatus: "EXACT", currency: "AED", quantityAvailable: 10, procurementQuantity: 10, isEligible: true, verificationStatus: "UNVERIFIED", sourceType: "SUPPLIER_QUOTE", offerSource: "INDEPENDENT", unitPrice: 90, paymentTerms: "30 days", validityDate: new Date(Date.now() + 86400000), evidenceJson: JSON.stringify({ priceBasis: "DELIVERED" }) } });
      await orchestrateProcurementReview(enquiry.id);
      const pkg = await db.decisionPackage.findFirst({ where: { enquiryId: enquiry.id, status: "PENDING" }, orderBy: { createdAt: "desc" } });
      await recordDecision({ packageId: pkg.id, decision: "approve", reason: "Approved before expiry.", userId: owner.id });
      return { ownerId: owner.id, enquiryId: enquiry.id, packageId: pkg.id, offerId: offer.id };
    });

    // Expire the only eligible quote, then review.
    await runWithTenant({ organizationId, source: "test" }, async () => {
      await db.supplierOffer.update({ where: { id: offerId }, data: { validityDate: new Date(Date.now() - 86400000), isEligible: false } });
      await orchestrateProcurementReview(enquiryId);
    });

    const stale = await runWithTenant({ organizationId, source: "test" }, () => db.decisionPackage.findUnique({ where: { id: packageId } }));
    expect(stale?.status).toBe("STALE");
    expect(stale?.decidedById).toBeTruthy();
    expect(stale?.decisionReason).toMatch(/fresh supplier quote/i);
  });

  it("does not mark an unchanged review stale when it overlaps approval", async () => {
    const setup = await runWithTenant({ organizationId, source: "test" }, async () => {
      const buyerSupplier = await db.supplier.create({ data: { organizationId, name: `Buyer2 ${RUN}`, email: `stale-${RUN}-buyer2@supplier.example`, status: "ACTIVE", identityStatus: "VERIFIED" } });
      const supplier = await db.supplier.create({ data: { organizationId, name: `Supplier2 ${RUN}`, email: `stale-${RUN}-supplier2@supplier.example`, status: "ACTIVE", identityStatus: "VERIFIED" } });
      const enquiry = await db.enquiry.create({ data: { organizationId, publicRef: `ENQ-STALE2-${RUN}`, channel: "EMAIL", rawText: "Overlap test", customerName: "Overlap Buyer", currency: "AED", status: "SOURCING" } });
      const item = await db.enquiryItem.create({ data: { organizationId, enquiryId: enquiry.id, description: "Ball valve 2 inch", category: "Valves", quantity: 10, unit: "pcs", quantityToSource: 10, reviewStatus: "CONFIRMED", missingFields: "[]" } });
      const owner = await db.user.create({ data: { organizationId, email: `stale-owner-overlap-${RUN}@example.test`, name: "Overlap Owner", passwordHash: "not-a-real-hash", role: "OWNER", isActive: true } });
      await db.buyerOffer.create({ data: { organizationId, enquiryId: enquiry.id, enquiryItemId: item.id, supplierId: buyerSupplier.id, supplierName: buyerSupplier.name, scope: "Ball valve 2 inch", quantity: 10, quantityUnit: "pcs", price: 100, currency: "AED", termsJson: JSON.stringify({ priceBasis: "DELIVERED", paymentTerms: "30 days" }), source: "BUYER", status: "RECORDED" } });
      await db.supplierOffer.create({ data: { organizationId, enquiryItemId: item.id, supplierId: supplier.id, supplierName: supplier.name, productTitle: "Ball valve 2 inch", matchStatus: "EXACT", currency: "AED", quantityAvailable: 10, procurementQuantity: 10, isEligible: true, verificationStatus: "UNVERIFIED", sourceType: "SUPPLIER_QUOTE", offerSource: "INDEPENDENT", unitPrice: 90, paymentTerms: "30 days", evidenceJson: JSON.stringify({ priceBasis: "DELIVERED" }) } });
      await orchestrateProcurementReview(enquiry.id);
      return { enquiryId: enquiry.id, ownerId: owner.id };
    });
    const enquiryId = setup.enquiryId;
    const ownerId = setup.ownerId;

    const pkg = await runWithTenant({ organizationId, source: "test" }, () => db.decisionPackage.findFirst({ where: { enquiryId, status: "PENDING" }, orderBy: { createdAt: "desc" } }));
    // Overlap an unchanged review with approval.
    await Promise.all([
      runWithTenant({ organizationId, source: "test" }, () => orchestrateProcurementReview(enquiryId)),
      runWithTenant({ organizationId, source: "test" }, () => recordDecision({ packageId: pkg.id, decision: "approve", reason: "Overlap approval.", userId: ownerId })),
    ]).catch(() => undefined);

    const finalPkg = await runWithTenant({ organizationId, source: "test" }, () => db.decisionPackage.findUnique({ where: { id: pkg.id } }));
    // The package must end approved, not stale, for an unchanged review.
    expect(finalPkg?.status).toBe("APPROVED");
  });
});
