import { describe, expect, it } from "vitest";
import { expandCombinedFasteners } from "../src/lib/ai/extract";
import type { ItemDraft } from "../src/lib/ai/extract";

function item(overrides: Partial<ItemDraft> = {}): ItemDraft {
  return {
    description: "BOLT M10",
    quantity: 100,
    unit: "NOS",
    category: null,
    brand: null,
    size: "M10",
    material: null,
    grade: null,
    pressureRating: null,
    schedule: null,
    standard: null,
    otherSpecs: {},
    sourceRef: null,
    evidence: [],
    missingFields: [],
    confidence: {},
    clarificationQuestion: null,
    ...overrides,
  };
}

describe("expandCombinedFasteners", () => {
  it("expands 100 bolts + double nut + double washer into 200 nuts and 200 washers", () => {
    const input = [item({ description: "100 BOLTS DOUBLE NUT DOUBLE WASHER M10", quantity: 100 })];
    const out = expandCombinedFasteners(input);
    const nuts = out.find((i) => i.description === "NUT");
    const washers = out.find((i) => i.description === "WASHER");
    const bolts = out.find((i) => i.description === "BOLT");
    expect(bolts?.quantity).toBe(100);
    expect(nuts?.quantity).toBe(200);
    expect(washers?.quantity).toBe(200);
  });

  it("expands N+W 1:1", () => {
    const input = [item({ description: "N+W M10", quantity: 50 })];
    const out = expandCombinedFasteners(input);
    const nuts = out.find((i) => i.description === "NUT");
    const washers = out.find((i) => i.description === "WASHER");
    expect(nuts?.quantity).toBe(50);
    expect(washers?.quantity).toBe(50);
  });

  it("leaves a plain bolt line unchanged", () => {
    const input = [item({ description: "PLAIN BOLT M10", quantity: 33 })];
    const out = expandCombinedFasteners(input);
    expect(out).toHaveLength(1);
    expect(out[0].description).toBe("PLAIN BOLT M10");
    expect(out[0].quantity).toBe(33);
  });

  it("flags ambiguous multipliers for review", () => {
    const input = [item({ description: "BOLTS DOUBLE M10", quantity: 10 })];
    const out = expandCombinedFasteners(input);
    // "double" without a clear component is ambiguous; the line is flagged.
    expect(out.some((i) => i.missingFields.includes("quantity") || i.rowReview?.flags?.includes("quantity_ambiguous"))).toBe(true);
  });
});
