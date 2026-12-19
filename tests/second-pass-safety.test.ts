import { describe, expect, it } from "vitest";
import type { ItemDraft } from "../src/lib/ai/extract";
import { preservesFirstPassRows } from "../src/lib/intake/secondPassSafety";

const row = (n: number, description: string, extra: Partial<ItemDraft> = {}) => ({
  sourceRef: "RFQ.xlsx Sheet Products row " + n,
  description, quantity: 4, unit: "pcs", missingFields: ["Grade"], ...extra,
}) as ItemDraft;
const gate = row(7, "Gate valve");
const check = row(8, "Wafer check valve");

describe("AI second pass demand preservation", () => {
  it("can fill a blank on the same row without reordering risk", () => {
    expect(preservesFirstPassRows([gate, check], [check, { ...gate, grade: "CF3M" }])).toBe(true);
  });
  it("does not trade away lines for fewer missing fields", () => {
    expect(preservesFirstPassRows([gate, check], [{ ...gate, missingFields: [] }])).toBe(false);
    expect(preservesFirstPassRows([gate, check], [gate, { ...gate, missingFields: [] }])).toBe(false);
  });
  it("rejects rewritten quantities, units and known technical facts", () => {
    const first = { ...gate, pressureRating: "CLASS600" };
    for (const patch of [{ quantity: 40 }, { unit: "m" }, { pressureRating: "CLASS150" }]) {
      expect(preservesFirstPassRows([first, check], [{ ...first, ...patch }, check])).toBe(false);
    }
  });
  it("does not let two otherwise identical items swap source rows", () => {
    expect(preservesFirstPassRows([gate, check], [{ ...gate, sourceRef: check.sourceRef }, { ...check, sourceRef: gate.sourceRef }])).toBe(false);
  });
});
