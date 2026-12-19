import { describe, expect, it } from "vitest";
import { canonicalKeyForItem, mergeCompatibleDemandGroups } from "../src/lib/sourcing/consolidation";

describe("company-round source line identity", () => {
  const shared = { category: "Valves", material: "Stainless Steel", size: "2 inch",
    standard: "ASME B16.34", pressureRating: "Class 600", unit: "pcs" };
  function row(id: string, description: string, industrialSpecJson?: string) {
    const { key, spec } = canonicalKeyForItem({ ...shared, description, industrialSpecJson });
    return { id, enquiryItemId: id, enquiryId: "enq-" + id, description, quantity: 5, unit: "pcs", key, spec };
  }

  it("does not put a wafer check valve on the same supplier line as a gate valve", () => {
    const gate = row("1", "GATE FLG 2 inch");
    const check = row("2", "DUAL CHK WAF 2 inch");
    expect(gate.key).not.toBe(check.key);
    expect(mergeCompatibleDemandGroups([gate, check]).map((group) => group.quantity)).toEqual([5, 5]);
  });

  it("still consolidates matching written lines across enquiries", () => {
    const rows = [row("1", "DUAL CHK WAF 2 inch"), row("2", "dual  chk waf 2 inch")];
    expect(rows[0].key).toBe(rows[1].key);
    expect(mergeCompatibleDemandGroups(rows)).toMatchObject([{ quantity: 10 }]);
  });
});
