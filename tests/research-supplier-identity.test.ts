import { describe, expect, it } from "vitest";
import { supplierIdentity } from "../src/lib/sourcing/classification";
import { researchCandidateKey } from "../src/lib/sourcing/research/engine";
import type { SourcingCandidate } from "../src/lib/sourcing/types";

function candidate(overrides: Partial<SourcingCandidate>): SourcingCandidate {
  return {
    adapter: "PUBLIC_WEB",
    supplierName: "Unknown supplier",
    title: "Product listing",
    retrievedAt: new Date("2026-01-01T00:00:00.000Z"),
    ...overrides,
  };
}

describe("supplier identity", () => {
  it("keeps separate sellers on one marketplace as separate suppliers", () => {
    const sellerA = candidate({
      supplierName: "Shenzhen Fastener Co., Ltd",
      sourceUrl: "https://www.alibaba.com/product-detail/drop-in-anchor_1600001.html",
    });
    const sellerB = candidate({
      supplierName: "Gulf Bolts Trading LLC",
      sourceUrl: "https://www.alibaba.com/product-detail/drop-in-anchor_1600002.html",
    });

    expect(researchCandidateKey(sellerA)).not.toBe(researchCandidateKey(sellerB));
    expect(supplierIdentity(sellerA)).not.toBe(supplierIdentity(sellerB));
    // Neither identity is the marketplace itself.
    expect(researchCandidateKey(sellerA)).not.toContain("domain:alibaba.com");
    expect(supplierIdentity(sellerA)).not.toBe("domain:alibaba.com");
  });

  it("collapses one seller's several listings into one supplier", () => {
    const listingA = candidate({
      supplierName: "Shenzhen Fastener Co., Ltd",
      sourceUrl: "https://www.alibaba.com/product-detail/drop-in-anchor_1600001.html",
    });
    const listingB = candidate({
      supplierName: "Shenzhen Fastener Co., Ltd",
      sourceUrl: "https://www.alibaba.com/product-detail/hex-bolt_1600009.html",
    });

    expect(researchCandidateKey(listingA)).toBe(researchCandidateKey(listingB));
    expect(supplierIdentity(listingA)).toBe(supplierIdentity(listingB));
  });

  it("falls back to the listing path when the merchant name is only the platform", () => {
    const listingA = candidate({
      supplierName: "alibaba.com",
      sourceUrl: "https://www.alibaba.com/product-detail/anchor_111.html",
    });
    const listingB = candidate({
      supplierName: "alibaba.com",
      sourceUrl: "https://www.alibaba.com/product-detail/anchor_222.html",
    });

    expect(researchCandidateKey(listingA)).not.toBe(researchCandidateKey(listingB));
  });

  it("uses the website domain for an independent supplier", () => {
    const supplier = candidate({
      supplierName: "Gulf Fittings",
      sourceUrl: "https://www.gulf-fittings.example/products/elbow",
    });

    expect(researchCandidateKey(supplier)).toBe("domain:gulf-fittings.example");
    expect(supplierIdentity(supplier)).toBe("domain:gulf-fittings.example");
  });

  it("prefers a recorded supplier record over any URL-derived identity", () => {
    const supplier = candidate({
      supplierId: "sup_123",
      supplierName: "Existing Supplier",
      sourceUrl: "https://www.alibaba.com/product-detail/anchor_111.html",
    });

    expect(supplierIdentity(supplier)).toBe("supplier:sup_123");
  });
});
