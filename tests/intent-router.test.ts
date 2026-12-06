import { describe, expect, it } from "vitest";
import { resolveIntent } from "@/lib/assistant/intentRouter";

describe("deterministic intent router", () => {
  it("routes inventory low-stock phrasings to inventory.lowStock with threshold", () => {
    const cases: Array<[string, number]> = [
      ["Find all products with stock below 100 and show me the affected warehouses.", 100],
      ["Show me low-stock inventory.", 10],
      ["Which products need replenishment?", 10],
      ["Show stock below 50 in each warehouse.", 50],
      ["List products with zero stock.", 0],
    ];
    for (const [text, threshold] of cases) {
      const r = resolveIntent(text);
      expect(r, text).not.toBeNull();
      expect(r!.tool).toBe("inventory.lowStock");
      expect(r!.args.threshold).toBe(threshold);
    }
  });

  it("routes missing-stock and zero-stock queries", () => {
    const r1 = resolveIntent("Find inventory with missing stock information.");
    expect(r1?.tool).toBe("inventory.lowStock");
    expect(r1?.args.onlyUnknown).toBe(true);

    const r2 = resolveIntent("Find products with zero stock.");
    expect(r2?.tool).toBe("inventory.lowStock");
    expect(r2?.args.threshold).toBe(0);
  });

  it("routes process-all and low-stock phrasings", () => {
    expect(resolveIntent("Check all pending enquiries and quote them")?.tool).toBe("enquiries.processAll");
    expect(resolveIntent("Process pending enquiries and prepare quotations")?.tool).toBe("enquiries.processAll");
  });

  it("routes enquiries, quotations, messages and jobs", () => {
    expect(resolveIntent("Show today's pending enquiries")?.tool).toBe("enquiries.search");
    expect(resolveIntent("Find quotations awaiting approval")?.tool).toBe("quotations.search");
    expect(resolveIntent("Show overdue customer follow-ups")?.tool).toBe("messages.needsAttention");
    expect(resolveIntent("Show jobs currently running")?.tool).toBe("jobs.status");
  });

  it("does not route unrelated instructions", () => {
    expect(resolveIntent("Send a quotation to Acme for the RFQ.")).toBeNull();
  });
});