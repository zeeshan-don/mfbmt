import { describe, expect, it } from "vitest";
import {
  classifyOfferProvenance,
  isIndependentProvenance,
  offerSourceFor,
  OFFER_PROVENANCE_LABELS,
} from "@/lib/procurement/provenance";
import {
  evaluateDecisionEvidence,
  verifySupplierOffers,
  type DecisionEvidence,
  type DecisionEvidenceOffer,
} from "@/lib/procurement/review";

function offer(overrides: Partial<DecisionEvidenceOffer> & { id: string }): DecisionEvidenceOffer {
  return {
    enquiryItemId: "item-1",
    version: 1,
    supplierId: null,
    supplierName: "Supplier",
    offerSource: "INDEPENDENT",
    parentOfferId: null,
    hasEarlierSupplierOffer: false,
    price: 100,
    currency: "AED",
    quantity: 10,
    quantityUnit: "pcs",
    scope: "Ball valve 2 inch",
    priceBasis: "DELIVERED",
    deliveryLocation: null,
    terms: { paymentTerms: "30 days" },
    validityDate: null,
    createdAt: new Date("2026-12-14T00:00:00.000Z"),
    ...overrides,
  };
}

function evidence(overrides: Partial<DecisionEvidence> = {}): DecisionEvidence {
  return {
    packageStatus: "PENDING",
    snapshot: {
      buyerOfferId: "buyer-1",
      buyerOfferVersion: 1,
      independentOfferId: "offer-2",
      independentOfferVersion: 1,
      comparisonUpdatedAt: "2026-12-14T00:00:00.000Z",
    },
    buyer: offer({
      id: "buyer-1",
      supplierId: "supplier-buyer",
      supplierName: "Buyer Supplier",
      offerSource: "BUYER",
      price: 120,
      scope: "Ball valve 2 inch",
      terms: { paymentTerms: "30 days", priceBasis: "DELIVERED" },
    }),
    independent: offer({
      id: "offer-2",
      supplierId: "supplier-independent",
      supplierName: "Independent Supplier",
      price: 100,
    }),
    comparison: {
      status: "COMPARABLE",
      difference: -20,
      currency: "AED",
      updatedAt: "2026-12-14T00:00:00.000Z",
    },
    requiredTerms: ["paymentTerms"],
    ...overrides,
  };
}

describe("offer provenance", () => {
  it("labels the buyer's own supplier quote as a first written quote, not independent", () => {
    const provenance = classifyOfferProvenance({
      offerSource: "INDEPENDENT",
      supplierId: "supplier-1",
      supplierName: "Supplier One",
      buyerSupplierId: "supplier-1",
    });
    expect(provenance).toBe("FIRST_SUPPLIER_QUOTE");
    expect(isIndependentProvenance(provenance)).toBe(false);
    expect(offerSourceFor(provenance)).toBe("INDEPENDENT");
  });

  it("re-checks a legacy INDEPENDENT row that is really the same supplier's revision", () => {
    const provenance = classifyOfferProvenance({
      offerSource: "INDEPENDENT",
      supplierId: "supplier-1",
      supplierName: "Supplier One",
      buyerSupplierId: "supplier-1",
      parentOfferId: "offer-earlier",
      hasEarlierSupplierOffer: true,
    });
    expect(provenance).toBe("SAME_SUPPLIER_REVISION");
    expect(isIndependentProvenance(provenance)).toBe(false);
    expect(offerSourceFor(provenance)).toBe("NEGOTIATED");
    expect(OFFER_PROVENANCE_LABELS[provenance]).toBe("Same-supplier revision");
  });

  it("accepts a genuine quote from a different supplier as an independent alternative", () => {
    const provenance = classifyOfferProvenance({
      offerSource: "INDEPENDENT",
      supplierId: "supplier-2",
      supplierName: "Supplier Two",
      buyerSupplierId: "supplier-1",
      buyerSupplierName: "Supplier One",
    });
    expect(provenance).toBe("INDEPENDENT_ALTERNATIVE");
    expect(isIndependentProvenance(provenance)).toBe(true);
  });

  it("treats a repeat reply from the same supplier as a revision even without a parent id", () => {
    const verified = verifySupplierOffers({
      buyerSupplierId: "supplier-1",
      buyerSupplierName: "Supplier One",
      offers: [
        { id: "first-independent", supplierId: "supplier-2", supplierName: "Supplier Two", createdAt: "2026-12-14T00:00:00.000Z" },
        { id: "later-independent", supplierId: "supplier-2", supplierName: "Supplier Two", createdAt: "2026-12-14T01:00:00.000Z" },
      ],
    });
    expect(verified.find((entry) => entry.id === "first-independent")?.provenance).toBe("INDEPENDENT_ALTERNATIVE");
    expect(verified.find((entry) => entry.id === "later-independent")?.provenance).toBe("SAME_SUPPLIER_REVISION");
    expect(verified.find((entry) => entry.id === "later-independent")?.reason).toMatch(/revision/i);
  });

  it("accepts a verified comparable package built from an independent offer", () => {
    const verdict = evaluateDecisionEvidence(evidence());
    expect(verdict.ok).toBe(true);
    if (verdict.ok) expect(verdict.result.difference).toBe(-20);
  });

  it("rejects an approval when the supplier offer version changed", () => {
    const verdict = evaluateDecisionEvidence(
      evidence({ independent: offer({ id: "offer-2", supplierId: "supplier-independent", version: 2 }) }),
    );
    expect(verdict.ok).toBe(false);
    if (!verdict.ok) {
      expect(verdict.code).toBe("STALE_VERSION");
      expect(verdict.markStale).toBe(true);
    }
  });

  it("rejects a package whose benchmark is the buyer's own supplier", () => {
    const verdict = evaluateDecisionEvidence(
      evidence({ independent: offer({ id: "offer-2", supplierId: "supplier-buyer", supplierName: "Buyer Supplier" }) }),
    );
    expect(verdict.ok).toBe(false);
    if (!verdict.ok) expect(verdict.code).toBe("PROVENANCE");
  });

  it("rejects a package when the comparable difference changed", () => {
    const verdict = evaluateDecisionEvidence(
      evidence({
        comparison: { status: "COMPARABLE", difference: -30, currency: "AED", updatedAt: "2026-12-14T00:00:00.000Z" },
      }),
    );
    expect(verdict.ok).toBe(false);
    if (!verdict.ok) expect(verdict.code).toBe("COMPARISON_CHANGED");
  });

  it("rejects a package when the offers no longer state a required dimension", () => {
    const verdict = evaluateDecisionEvidence(
      evidence({ independent: offer({ id: "offer-2", supplierId: "supplier-independent", quantity: null }) }),
    );
    expect(verdict.ok).toBe(false);
    if (!verdict.ok) {
      expect(verdict.code).toBe("NOT_COMPARABLE");
      expect(verdict.missing).toContain("Independent offer quantity");
    }
  });
});
