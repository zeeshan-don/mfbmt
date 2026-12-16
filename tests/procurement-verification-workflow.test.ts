import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";

const RUN = randomUUID().slice(0, 8);
const REF = `ENQ-VERIFY-${RUN}`;

let db: any;
let rawDb: any;
let runWithTenant: any;
let captureProcurementEmail: any;
let orchestrateProcurementReview: any;
let recordDecision: any;

let organizationId = "org_mfbmt";
let enquiryId = "";
let itemId = "";
let buyerSupplierId = "";
let independentSupplierId = "";
let independentOfferId = "";
let pendingPackageId = "";

beforeAll(async () => {
  ({ db } = await import("../src/lib/db"));
  ({ rawDb } = await import("../src/lib/db-base"));
  ({ runWithTenant } = await import("../src/lib/tenant"));
  ({ captureProcurementEmail } = await import("../src/lib/procurement/emailCapture"));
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
    await db.supplier.deleteMany({ where: { email: { startsWith: `verify-${RUN}` } } });
    await db.user.deleteMany({ where: { email: { startsWith: `verify-owner-${RUN}` } } });
  });
  await rawDb.$disconnect();
});

describe("enquiry to owner decision with simulated email", () => {
  it("runs one isolated workflow and refuses a stale approval", async () => {
    const ownerId = await runWithTenant({ organizationId, source: "test" }, async () => {
      const owner = await db.user.create({
        data: {
          organizationId,
          email: `verify-owner-${RUN}@example.test`,
          name: "Verification Owner",
          passwordHash: "not-a-real-hash",
          role: "OWNER",
          isActive: true,
        },
      });
      const buyerSupplier = await db.supplier.create({
        data: {
          organizationId,
          name: `Buyer Supplier ${RUN}`,
          email: `verify-${RUN}-buyer@supplier.example`,
          status: "ACTIVE",
          identityStatus: "VERIFIED",
        },
      });
      const independentSupplier = await db.supplier.create({
        data: {
          organizationId,
          name: `Independent Supplier ${RUN}`,
          email: `verify-${RUN}-independent@supplier.example`,
          status: "ACTIVE",
          identityStatus: "VERIFIED",
        },
      });
      buyerSupplierId = buyerSupplier.id;
      independentSupplierId = independentSupplier.id;

      const enquiry = await db.enquiry.create({
        data: {
          organizationId,
          publicRef: REF,
          channel: "EMAIL",
          rawText: "Please source one ball valve 2 inch SS316 Class 150.",
          customerName: "Verification Buyer",
          currency: "AED",
          status: "SOURCING",
        },
      });
      enquiryId = enquiry.id;
      const item = await db.enquiryItem.create({
        data: {
          organizationId,
          enquiryId: enquiry.id,
          description: "Ball valve 2 inch SS316 Class 150",
          category: "Valves",
          quantity: 1,
          unit: "pcs",
          quantityToSource: 1,
          reviewStatus: "CONFIRMED",
          missingFields: "[]",
        },
      });
      itemId = item.id;
      return owner.id;
    });

    // Simulated buyer email. The capture path records the source message, links
    // the purchase and creates the buyer's recorded offer.
    const captured = await runWithTenant({ organizationId, source: "test" }, () =>
      captureProcurementEmail({
        provider: "APPROVED_COPY",
        externalMessageId: `verify-buyer-${RUN}`,
        direction: "OUTBOUND",
        from: `buyer-${RUN}@buyer.example`,
        fromName: "Verification Buyer",
        to: `verify-${RUN}-buyer@supplier.example`,
        subject: `RFQ ${REF}`,
        body: "Please quote one ball valve 2 inch SS316 Class 150. Our buyer price is AED 120 delivered.",
        providerThreadId: `verify-thread-${RUN}`,
        internetMessageId: `<verify-${RUN}@buyer.example>`,
        receivedAt: new Date(),
        enquiryId,
        enquiryItemId: itemId,
        supplierId: buyerSupplierId,
      }),
    );
    expect(captured.ok).toBe(true);
    expect(captured.buyerOfferId).toBeTruthy();

    const buyerOffer = await runWithTenant({ organizationId, source: "test" }, () =>
      db.buyerOffer.findFirst({ where: { enquiryId } }),
    );
    expect(buyerOffer.price).toBe(120);
    expect(buyerOffer.currency).toBe("AED");

    // Supplier replies. The buyer's own supplier and its revision are legacy
    // rows deliberately labelled INDEPENDENT; only the third supplier is a
    // genuine independent alternative.
    const offers = await runWithTenant({ organizationId, source: "test" }, async () => {
      const base = {
        organizationId,
        enquiryItemId: itemId,
        supplierName: "Supplier",
        productTitle: "Ball valve 2 inch SS316 Class 150",
        matchStatus: "EXACT",
        currency: "AED",
        quantityAvailable: 1,
        procurementQuantity: 1,
        isEligible: true,
        verificationStatus: "UNVERIFIED",
        sourceType: "SUPPLIER_QUOTE",
        evidenceJson: JSON.stringify({ priceBasis: "DELIVERED" }),
      };
      const first = await db.supplierOffer.create({
        data: {
          ...base,
          supplierId: buyerSupplierId,
          supplierName: `Buyer Supplier ${RUN}`,
          unitPrice: 110,
          offerSource: "INDEPENDENT",
          createdAt: new Date("2026-12-14T08:00:00.000Z"),
        },
      });
      const revision = await db.supplierOffer.create({
        data: {
          ...base,
          supplierId: buyerSupplierId,
          supplierName: `Buyer Supplier ${RUN}`,
          unitPrice: 105,
          offerSource: "INDEPENDENT",
          parentOfferId: first.id,
          version: 2,
          createdAt: new Date("2026-12-14T09:00:00.000Z"),
        },
      });
      const independent = await db.supplierOffer.create({
        data: {
          ...base,
          supplierId: independentSupplierId,
          supplierName: `Independent Supplier ${RUN}`,
          unitPrice: 100,
          offerSource: "INDEPENDENT",
          createdAt: new Date("2026-12-14T10:00:00.000Z"),
        },
      });
      return { first, revision, independent };
    });

    const review = await runWithTenant({ organizationId, source: "test" }, () =>
      orchestrateProcurementReview(enquiryId),
    );
    expect(review.status).toBe("ok");
    expect(review.comparisons).toBe(1);

    const comparisons = await runWithTenant({ organizationId, source: "test" }, () =>
      db.priceComparison.findMany({ where: { enquiryId } }),
    );
    expect(comparisons).toHaveLength(1);
    expect(comparisons[0].status).toBe("COMPARABLE");
    expect(comparisons[0].independentOfferId).toBe(offers.independent.id);
    expect(JSON.parse(comparisons[0].differenceJson).difference).toBe(-20);
    independentOfferId = offers.independent.id;

    const pending = await runWithTenant({ organizationId, source: "test" }, () =>
      db.decisionPackage.findFirst({ where: { enquiryId, status: "PENDING" }, orderBy: { createdAt: "desc" } }),
    );
    expect(pending).toBeTruthy();
    pendingPackageId = pending.id;

    const approved = await runWithTenant({ organizationId, source: "test" }, () =>
      recordDecision({ packageId: pendingPackageId, decision: "approve", reason: "Verified in the workflow test.", userId: ownerId }),
    );
    expect(approved.status).toBe("APPROVED");

    // Re-running the review on identical evidence must keep the same approved
    // decision package instead of creating a duplicate.
    await runWithTenant({ organizationId, source: "test" }, () =>
      orchestrateProcurementReview(enquiryId),
    );
    const reusedPackage = await runWithTenant({ organizationId, source: "test" }, () =>
      db.decisionPackage.findUnique({ where: { id: pendingPackageId } }),
    );
    expect(reusedPackage?.status).toBe("APPROVED");
    const duplicatePending = await runWithTenant({ organizationId, source: "test" }, () =>
      db.decisionPackage.count({ where: { enquiryId, status: "PENDING" } }),
    );
    expect(duplicatePending).toBe(0);

    // A late supplier change makes a fresh package stale before it can be approved.
    const staleSnapshot = pending.snapshotJson;
    const stalePackage = await runWithTenant({ organizationId, source: "test" }, () =>
      db.decisionPackage.create({
        data: {
          organizationId,
          enquiryId,
          comparisonId: comparisons[0].id,
          status: "PENDING",
          snapshotJson: staleSnapshot,
        },
      }),
    );

    await runWithTenant({ organizationId, source: "test" }, () =>
      db.supplierOffer.update({
        where: { id: independentOfferId },
        data: { unitPrice: 90, version: 2 },
      }),
    );

    await expect(
      runWithTenant({ organizationId, source: "test" }, () =>
        recordDecision({ packageId: stalePackage.id, decision: "approve", reason: "Late page.", userId: ownerId }),
      ),
    ).rejects.toThrow(/supplier offer changed|comparison/i);

    const afterAttempt = await runWithTenant({ organizationId, source: "test" }, () =>
      db.decisionPackage.findUnique({ where: { id: stalePackage.id } }),
    );
    expect(afterAttempt.status).toBe("STALE");

    // The evidence is preserved: the revision still points at its parent and
    // the original prices are unchanged.
    const preserved = await runWithTenant({ organizationId, source: "test" }, () =>
      db.supplierOffer.findUnique({ where: { id: offers.revision.id } }),
    );
    expect(preserved.parentOfferId).toBe(offers.first.id);
    expect(preserved.unitPrice).toBe(105);
    expect(JSON.parse(preserved.evidenceJson).source).toBeUndefined();
  });
});
