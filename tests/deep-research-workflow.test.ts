import { describe, expect, it } from "vitest";
import { researchCandidateKey } from "../src/lib/sourcing/research/engine";

describe("retained deterministic supplier research identity", () => {
  it("keeps suppliers on different domains separate and deduplicates the same domain", () => {
    expect(
      researchCandidateKey({
        adapter: "PUBLIC_WEB",
        supplierName: "Example",
        title: "Elbow",
        sourceUrl: "https://www.example.com/a",
        retrievedAt: new Date(),
      }),
    ).toBe(
      researchCandidateKey({
        adapter: "PUBLIC_WEB",
        supplierName: "Example",
        title: "Elbow 2",
        sourceUrl: "https://example.com/b",
        retrievedAt: new Date(),
      }),
    );
    expect(
      researchCandidateKey({
        adapter: "PUBLIC_WEB",
        supplierName: "Example",
        title: "Elbow",
        sourceUrl: "https://example.com/a",
        retrievedAt: new Date(),
      }),
    ).not.toBe(
      researchCandidateKey({
        adapter: "PUBLIC_WEB",
        supplierName: "Example",
        title: "Elbow",
        sourceUrl: "https://other.example/a",
        retrievedAt: new Date(),
      }),
    );
  });
});
