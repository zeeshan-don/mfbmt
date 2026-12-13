import { describe, it, expect } from "vitest";
import { compareOffers } from "@/lib/procurement/review";

describe("procurement price review", () => {
  it("calculates a like-for-like difference", () => {
    const r = compareOffers(
      { price: 100, currency: "AED", quantity: 10, quantityUnit: "pcs", scope: "s", priceBasis: "DELIVERED", terms: { leadTime: 5 } },
      { price: 80, currency: "AED", quantity: 10, quantityUnit: "pcs", scope: "s", priceBasis: "DELIVERED", terms: { leadTime: 5 } },
    );
    expect(r.status).toBe("COMPARABLE");
    expect(r.difference).toBe(-20);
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

  it("supports services without product-only fields", () => {
    const r = compareOffers(
      { price: 5000, currency: "AED", scope: "Consulting 10 days", priceBasis: "DELIVERED", terms: { milestone: "monthly" } },
      { price: 4500, currency: "AED", scope: "Consulting 10 days", priceBasis: "DELIVERED", terms: { milestone: "monthly" } },
    );
    expect(r.status).toBe("COMPARABLE");
    expect(r.difference).toBe(-500);
  });
});
