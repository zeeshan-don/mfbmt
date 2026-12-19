import { describe, expect, it, vi } from "vitest";
import { aiStatus, completeJson } from "../src/lib/ai/provider";
import { compareSourcedSuppliers } from "../src/lib/sourcing/aiCompare";

vi.mock("../src/lib/ai/provider", () => ({ aiStatus: vi.fn(() => ({ configured: false })), completeJson: vi.fn(), DATA_ONLY_RULE: "" }));

describe("AI supplier comparison", () => {
  it("does not transfer an assessment to another listing for the same supplier", async () => {
    vi.mocked(aiStatus).mockReturnValueOnce({ configured: true } as ReturnType<typeof aiStatus>);
    vi.mocked(completeJson).mockResolvedValueOnce({ ok: true, data: {
      shortlist: [{ candidate: 1, recommended: true, specAlignment: "MATCH", reason: "Catalogue" }], summary: "Review only",
    } });
    const sample = { adapter: "PUBLIC_WEB", supplierName: "Same supplier", retrievedAt: new Date() };
    const first = { ...sample, title: "600 Class valve" };
    const second = { ...sample, title: "300 Class valve" };
    const comparison = await compareSourcedSuppliers({
      request: { description: "Class 600 valve", quantity: 1, unit: "pcs" }, candidates: [first, second],
    });
    expect(comparison?.assessment.get(first)?.recommended).toBe(true);
    expect(comparison?.assessment.get(second)).toBeUndefined();
  });


  it("returns null when no AI provider is configured", async () => {
    const result = await compareSourcedSuppliers({
      request: { description: "SS 316 valve", quantity: 10, unit: "pcs" },
      candidates: [],
    });
    expect(result).toBeNull();
  });
});