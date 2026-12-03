import { describe, expect, it } from "vitest";
import { executeResearchQueries } from "../src/lib/sourcing/research/search";
import type { AdapterContext, SearchAdapter } from "../src/lib/sourcing/types";
import type { ResearchQuery } from "../src/lib/validation/research";

const query = {
  query: "M10 threaded rod supplier",
  productTarget: "M10 threaded rod",
  category: "COMMON_TERMINOLOGY",
  objective: "find suppliers",
  location: null,
  requiredEvidence: "supplier page",
  reason: "test fixture",
} as ResearchQuery;

const context = {
  request: { description: "M10 threaded rod", quantity: 10, unit: "pcs" },
  fetchPages: false,
} as AdapterContext;

function adapter(input: {
  key: string;
  result: Awaited<ReturnType<SearchAdapter["search"]>>;
}): SearchAdapter {
  return {
    key: input.key,
    label: input.key,
    available: () => true,
    search: async () => input.result,
  };
}

describe("research search budget reporting", () => {
  it("records the refusal reason and that no paid provider call ran", async () => {
    const outcome = await executeResearchQueries({
      queries: [query],
      context,
      webSearchEnabled: true,
      adapters: [
        adapter({
          key: "PUBLIC_WEB",
          result: {
            adapter: "PUBLIC_WEB",
            label: "Public web search",
            status: "SKIPPED",
            queries: [{ query: query.query, status: "SKIPPED", resultCount: 0, error: "Per-run research monetary limit reached before this provider call." }],
            candidates: [],
            budgetStopped: true,
          },
        }),
      ],
    });

    expect(outcome.budgetStopped).toBe(true);
    expect(outcome.budgetStopReason).toBe("Per-run research monetary limit reached before this provider call.");
    expect(outcome.providerCalls).toBe(0);
  });

  it("counts a real provider call and keeps the internal directory out of the count", async () => {
    const outcome = await executeResearchQueries({
      queries: [query],
      context,
      webSearchEnabled: true,
      adapters: [
        adapter({
          key: "INTERNAL_SUPPLIERS",
          result: {
            adapter: "INTERNAL_SUPPLIERS",
            label: "Your supplier records",
            status: "OK",
            queries: [{ query: query.query, status: "OK", resultCount: 0 }],
            candidates: [],
          },
        }),
        adapter({
          key: "PUBLIC_WEB",
          result: {
            adapter: "PUBLIC_WEB",
            label: "Public web search",
            status: "OK",
            queries: [{ query: query.query, status: "OK", resultCount: 0 }],
            candidates: [],
          },
        }),
      ],
    });

    expect(outcome.budgetStopReason).toBeNull();
    expect(outcome.providerCalls).toBe(1);
  });
});
