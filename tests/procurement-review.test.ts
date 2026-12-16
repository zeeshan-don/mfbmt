import { describe, it, expect } from "vitest";
import { compareOffers } from "@/lib/procurement/review";

const complete = {
  price: 100,
  currency: "AED",
  quantity: 10,
  quantityUnit: "pcs",
  scope: "Ball valve 2 inch",
  priceBasis: "DELIVERED",
  terms: { paymentTerms: "30 days" },
} as const;

describe("procurement price review", () => {
  it("calculates a like-for-like difference", () => {
    const r = compareOffers(
      { price: 100, currency: "AED", quantity: 10, quantityUnit: "pcs", scope: "s", priceBasis: "DELIVERED", terms: { leadTime: 5 } },
      { price: 80, currency: "AED", quantity: 10, quantityUnit: "pcs", scope: "s", priceBasis: "DELIVERED", terms: { leadTime: 5 } },
    );
    expect(r.status).toBe("COMPARABLE");
    expect(r.difference).toBe(-20);
  });

  it("uses decimal arithmetic for the difference", () => {
    const r = compareOffers(
      { ...complete, price: 0.1 },
      { ...complete, price: 0.3 },
    );
    expect(r.status).toBe("COMPARABLE");
    expect(r.difference).toBe(0.2);
  });

  it("marks incompatible when scope differs", () => {
    const r = compareOffers(
      { price: 100, currency: "AED", quantity: 10, quantityUnit: "pcs", scope: "A", priceBasis: "DELIVERED" },
      { price: 80, currency: "AED", quantity: 10, quantityUnit: "pcs", scope: "B", priceBasis: "DELIVERED" },
    );
    expect(r.status).toBe("NOT_COMPARABLE");
    expect(r.differences).toContain("Scope differs (A vs B)");
  });

  it("marks insufficient when a price is missing", () => {
    const r = compareOffers(
      { price: null, currency: "AED" },
      { price: 80, currency: "AED" },
    );
    expect(r.status).toBe("INSUFFICIENT");
    expect(r.missing).toContain("Buyer offer price");
  });

  it("reports a missing price basis instead of comparing", () => {
    const r = compareOffers(
      { price: 100, currency: "AED", priceBasis: null },
      { price: 80, currency: "AED", priceBasis: "DELIVERED" },
    );
    expect(r.status).toBe("INSUFFICIENT");
    expect(r.missing).toContain("Buyer offer price basis");
  });

  it("treats a quantity missing on both offers as insufficient evidence", () => {
    const r = compareOffers(
      { ...complete, quantity: null },
      { ...complete, quantity: null },
    );
    expect(r.status).toBe("INSUFFICIENT");
    expect(r.missing).toContain("Quantity missing on both offers");
    expect(r.difference).toBeNull();
  });

  it("treats a unit missing on both offers as insufficient evidence", () => {
    const r = compareOffers(
      { ...complete, quantityUnit: null },
      { ...complete, quantityUnit: null },
    );
    expect(r.status).toBe("INSUFFICIENT");
    expect(r.missing).toContain("Unit missing on both offers");
  });

  it("treats a scope missing on both offers as insufficient evidence", () => {
    const r = compareOffers(
      { ...complete, scope: null },
      { ...complete, scope: "   " },
    );
    expect(r.status).toBe("INSUFFICIENT");
    expect(r.missing).toContain("Scope missing on both offers");
  });

  it("treats a price basis missing on both offers as insufficient evidence", () => {
    const r = compareOffers(
      { ...complete, priceBasis: null },
      { ...complete, priceBasis: "" },
    );
    expect(r.status).toBe("INSUFFICIENT");
    expect(r.missing).toContain("Price basis missing on both offers");
  });

  it("treats a currency missing on both offers as insufficient evidence", () => {
    const r = compareOffers(
      { ...complete, currency: null },
      { ...complete, currency: null },
    );
    expect(r.status).toBe("INSUFFICIENT");
    expect(r.missing).toContain("Currency missing on both offers");
  });

  it("reports a case-required term that is missing on both offers", () => {
    const r = compareOffers(
      { ...complete, terms: {} },
      { ...complete, terms: {} },
      { requiredTerms: ["paymentTerms"] },
    );
    expect(r.status).toBe("INSUFFICIENT");
    expect(r.missing).toContain('Term "paymentTerms" missing on both offers');
  });

  it("reports a case-required term that differs", () => {
    const r = compareOffers(complete, { ...complete, terms: { paymentTerms: "60 days" } }, {
      requiredTerms: ["paymentTerms"],
    });
    expect(r.status).toBe("NOT_COMPARABLE");
    expect(r.differences).toContain('Term "paymentTerms" differs (30 days vs 60 days)');
  });

  it("requires the supplier to meet the buyer's delivery location", () => {
    const r = compareOffers(
      { ...complete, priceBasis: "EX_WORKS" },
      { ...complete, priceBasis: "EX_WORKS", deliveryLocation: null },
      { caseRequirements: { deliveryLocation: "Jebel Ali" } },
    );
    expect(r.status).toBe("INSUFFICIENT");
    expect(r.missing).toContain("Supplier delivery location");
  });

  it("supports services without product-only fields when the case says so", () => {
    const r = compareOffers(
      { price: 5000, currency: "AED", scope: "Consulting 10 days", priceBasis: "DELIVERED", terms: { milestone: "monthly" } },
      { price: 4500, currency: "AED", scope: "Consulting 10 days", priceBasis: "DELIVERED", terms: { milestone: "monthly" } },
      { requireQuantity: false, requireUnit: false },
    );
    expect(r.status).toBe("COMPARABLE");
    expect(r.difference).toBe(-500);
  });
});
