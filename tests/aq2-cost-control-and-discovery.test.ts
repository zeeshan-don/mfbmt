import { describe, expect, it, vi } from "vitest";
import { db, rawDb } from "../src/lib/db";
import { runWithTenant } from "../src/lib/tenant";
import { executeResearchQueries } from "../src/lib/sourcing/research/search";
import { reserveResearchOperation, settleResearchReservation } from "../src/lib/sourcing/research/costs";
import { DEFAULT_RESEARCH_LIMITS } from "../src/lib/sourcing/research/limits";
import { recordAiUsage } from "../src/lib/ai/usage";
import { getEnquiryCostRollup, enquiryCostCsv } from "../src/lib/usage";
import type { AdapterContext, SearchAdapter, SourcingCandidate } from "../src/lib/sourcing/types";
import type { ResearchQuery } from "../src/lib/validation/research";

function makeCandidate(name: string, url: string, supplierId?: string): SourcingCandidate {
  return {
    adapter: supplierId ? "INTERNAL_SUPPLIERS" : "PUBLIC_WEB",
    supplierId,
    supplierName: name,
    sourceUrl: url,
    title: name,
    snippet: "Industrial supplier",
    retrievedAt: new Date(),
  };
}

const baseContext: AdapterContext = {
  request: { description: "Ball Valve DN50 SS316", quantity: 10, unit: "pcs" },
  fetchPages: false,
};

const plannedQueries: ResearchQuery[] = [
  { query: "ball valve dn50 uae supplier", category: "REGIONAL", objective: "local", location: "UAE", reason: "local", productTarget: "Ball Valve DN50", requiredEvidence: "supplier" },
  { query: "ball valve dn50 ss316 datasheet", category: "CATALOGUE", objective: "catalogue", location: "UAE", reason: "catalogue", productTarget: "Ball Valve DN50", requiredEvidence: "catalogue" },
  { query: "ball valve dn50 distributor dubai", category: "DISTRIBUTOR", objective: "dist", location: "UAE", reason: "dist", productTarget: "Ball Valve DN50", requiredEvidence: "distributor" },
  { query: "ball valve dn50 exact spec", category: "EXACT_SPECIFICATION", objective: "spec", location: "UAE", reason: "spec", productTarget: "Ball Valve DN50", requiredEvidence: "spec" },
  { query: "ball valve dn50 stockist sharjah", category: "REGIONAL", objective: "local2", location: "UAE", reason: "local2", productTarget: "Ball Valve DN50", requiredEvidence: "supplier" },
];

async function makeOrg(suffix: string) {
  return rawDb.organization.create({
    data: {
      name: "AQ2 Org " + suffix,
      slug: `aq2-${suffix}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    },
  });
}

describe("AQ-2 supplier discovery optimization and fail-closed per-enquiry cost tracking", () => {
  it("reduces default maxQueries and skips paid web search when verified internal suppliers suffice", async () => {
    expect(DEFAULT_RESEARCH_LIMITS.maxQueries).toBeLessThanOrEqual(8);

    const webSpy = vi.fn();
    const internalAdapter: SearchAdapter = {
      key: "INTERNAL_SUPPLIERS",
      label: "Internal suppliers",
      available: () => true,
      search: async () => ({
        adapter: "INTERNAL_SUPPLIERS",
        label: "Internal suppliers",
        status: "OK",
        queries: [{ query: "internal", status: "OK", resultCount: 3 }],
        candidates: [
          makeCandidate("Verified A", "https://a.example", "sup-a"),
          makeCandidate("Verified B", "https://b.example", "sup-b"),
          makeCandidate("Verified C", "https://c.example", "sup-c"),
        ],
      }),
    };
    const webAdapter: SearchAdapter = {
      key: "PUBLIC_WEB",
      label: "Public web",
      available: () => true,
      search: webSpy,
    };

    const outcome = await executeResearchQueries({
      queries: plannedQueries,
      context: baseContext,
      adapters: [internalAdapter, webAdapter],
      webSearchEnabled: true,
    });

    expect(webSpy).not.toHaveBeenCalled();
    expect(outcome.providerCalls).toBe(0);
    expect(outcome.candidates).toHaveLength(3);
    expect(outcome.coverage.find((c) => c.adapter === "PUBLIC_WEB")?.status).toBe("SKIPPED");
  });

  it("runs targeted primary provider first and escalates to fallback/advanced ONLY when coverage is insufficient", async () => {
    const calls: Array<{ query: string; strategy?: string; depth?: string; exclude?: string[] }> = [];
    const internalAdapter: SearchAdapter = {
      key: "INTERNAL_SUPPLIERS",
      label: "Internal suppliers",
      available: () => true,
      search: async () => ({
        adapter: "INTERNAL_SUPPLIERS",
        label: "Internal suppliers",
        status: "OK",
        queries: [{ query: "internal", status: "OK", resultCount: 0 }],
        candidates: [],
      }),
    };
    const webAdapter: SearchAdapter = {
      key: "PUBLIC_WEB",
      label: "Public web",
      available: () => true,
      search: async (queries, ctx) => {
        calls.push({
          query: queries[0],
          strategy: ctx.providerStrategy,
          depth: ctx.searchDepth,
          exclude: ctx.excludeProviders,
        });
        const isEscalatedSecondary = ctx.excludeProviders?.includes("tavily");
        if (isEscalatedSecondary) {
          return {
            adapter: "PUBLIC_WEB",
            label: "Public web",
            status: "OK",
            queries: [{ query: queries[0], status: "OK", resultCount: 2 }],
            providerRuns: [{ provider: "serper", query: queries[0], status: "OK", resultCount: 2, latencyMs: 50, requests: 1 }],
            candidates: [
              makeCandidate("Serper Co 1", "https://serper1.example"),
              makeCandidate("Serper Co 2", "https://serper2.example"),
            ],
          };
        }
        return {
          adapter: "PUBLIC_WEB",
          label: "Public web",
          status: "OK",
          queries: [{ query: queries[0], status: "OK", resultCount: 1 }],
          providerRuns: [{ provider: "tavily", query: queries[0], status: "OK", resultCount: 1, latencyMs: 50, requests: 1 }],
          candidates: [makeCandidate("Tavily Co 1", "https://tavily1.example")],
        };
      },
    };

    const outcome = await executeResearchQueries({
      queries: plannedQueries,
      context: baseContext,
      adapters: [internalAdapter, webAdapter],
      webSearchEnabled: true,
      minVerifiedSuppliers: 3,
      initialPrimaryQueries: 2,
    });

    const primaryCalls = calls.filter((c) => !c.exclude?.length);
    expect(primaryCalls.length).toBeGreaterThan(0);
    expect(primaryCalls.every((c) => c.strategy === "FALLBACK" && c.depth === "basic")).toBe(true);

    const escalatedCalls = calls.filter((c) => c.exclude?.includes("tavily"));
    expect(escalatedCalls.length).toBe(1);
    expect(escalatedCalls[0].depth).toBe("advanced");
    expect(outcome.candidates.length).toBeGreaterThanOrEqual(3);
  });

  it("fails closed when a provider has no configured rate card and enforces monetary caps when priced", async () => {
    const org = await makeOrg("failclosed");
    const enquiry = await rawDb.enquiry.create({
      data: { organizationId: org.id, publicRef: "ENQ-AQ2-FC", channel: "EMAIL", rawText: "Test", classification: "RFQ", status: "NEW" },
    });
    const run = await rawDb.researchRun.create({
      data: {
        organizationId: org.id,
        enquiryId: enquiry.id,
        status: "QUEUED",
        stage: "PLANNING",
        budgetAed: 10,
      },
    });

    const blocked = await reserveResearchOperation({
      context: { runId: run.id, operationKey: "unpriced-1", service: "SEARCH" },
      provider: "unpriced-search",
      components: [{ billingUnit: "REQUEST", units: 1 }],
    });
    expect(blocked).toMatchObject({ allowed: false, budgetKind: "UNPRICED_CEILING" });

    await rawDb.researchBudgetPolicy.create({
      data: { organizationId: org.id, perRunAed: 0, dailyAed: 100, monthlyAed: 100, unpricedRequestCeiling: 5 },
    });
    const runZero = await rawDb.researchRun.create({
      data: { organizationId: org.id, enquiryId: enquiry.id, status: "QUEUED", stage: "PLANNING", budgetAed: 0 },
    });
    const blockedZero = await reserveResearchOperation({
      context: { runId: runZero.id, operationKey: "unpriced-zero", service: "SEARCH" },
      provider: "unpriced-search",
      components: [{ billingUnit: "REQUEST", units: 1 }],
    });
    expect(blockedZero).toMatchObject({ allowed: false, budgetKind: "PER_RUN" });

    await rawDb.researchBudgetPolicy.update({
      where: { organizationId: org.id },
      data: { perRunAed: 5, dailyAed: 100, monthlyAed: 100, unpricedRequestCeiling: 0 },
    });
    await rawDb.providerRateCard.create({
      data: {
        organizationId: org.id,
        provider: "tavily",
        service: "SEARCH",
        model: "*",
        billingUnit: "REQUEST",
        unitPrice: 2,
        currency: "AED",
        effectiveAt: new Date(Date.now() - 60_000),
        sourceNote: "Test card",
        active: true,
      },
    });
    const runPriced = await rawDb.researchRun.create({
      data: { organizationId: org.id, enquiryId: enquiry.id, status: "QUEUED", stage: "PLANNING", budgetAed: 5 },
    });
    const priced = await reserveResearchOperation({
      context: { runId: runPriced.id, operationKey: "tavily-1", service: "SEARCH" },
      provider: "tavily",
      components: [{ billingUnit: "REQUEST", units: 1 }],
    });
    expect(priced).toMatchObject({ allowed: true, monetaryCovered: true, reservedCostAed: 2 });
    if (priced.allowed) {
      await settleResearchReservation({
        reservationId: priced.reservationId,
        actualComponents: [{ billingUnit: "REQUEST", units: 1 }],
        responseReceived: true,
      });
    }
    const storedRes = await rawDb.researchCostReservation.findFirstOrThrow({
      where: { runId: runPriced.id, operationKey: "tavily-1" },
    });
    expect(storedRes.enquiryId).toBe(enquiry.id);
  });

  it("rolls up complete per-enquiry cost across AI models, cached_tokens, retries, and search providers", async () => {
    const org = await makeOrg("rollup");
    await runWithTenant({ organizationId: org.id, source: "test" }, async () => {
      const enquiry = await db.enquiry.create({
        data: { publicRef: "ENQ-AQ2-COST", channel: "EMAIL", rawText: "Cost rollup test", classification: "RFQ", status: "READY" },
      });
      await recordAiUsage({
        jobType: "procurement.responses",
        provider: "openai",
        model: "gpt-6.2-sol",
        inputTokens: 10_000,
        cachedInputTokens: 4_000,
        outputTokens: 1_000,
        estimatedCostUsd: 0.03,
        retryCount: 1,
        enquiryId: enquiry.id,
      });
      await recordAiUsage({
        jobType: "governor",
        provider: "openai",
        model: "gpt-6.3-astra",
        inputTokens: 2_000,
        cachedInputTokens: 500,
        outputTokens: 300,
        estimatedCostUsd: 0.028,
        retryCount: 0,
        enquiryId: enquiry.id,
      });

      const run = await rawDb.researchRun.create({
        data: { organizationId: org.id, enquiryId: enquiry.id, status: "COMPLETED", stage: "DONE", budgetAed: 25 },
      });
      await rawDb.researchCostReservation.createMany({
        data: [
          {
            organizationId: org.id,
            runId: run.id,
            enquiryId: enquiry.id,
            operationKey: "q-tavily",
            provider: "tavily",
            service: "SEARCH",
            status: "SETTLED",
            monetaryCovered: true,
            requestCount: 2,
            reservedCostAed: 0,
            estimatedCostAed: 0.06,
            actualCostAed: 0.06,
          },
          {
            organizationId: org.id,
            runId: run.id,
            enquiryId: enquiry.id,
            operationKey: "q-serper",
            provider: "serper",
            service: "SEARCH",
            status: "SETTLED",
            monetaryCovered: true,
            requestCount: 1,
            reservedCostAed: 0,
            estimatedCostAed: 0.004,
            actualCostAed: 0.004,
          },
        ],
      });

      const rollup = await getEnquiryCostRollup(enquiry.id);
      expect(rollup.publicRef).toBe("ENQ-AQ2-COST");
      expect(rollup.aiCalls).toBe(2);
      expect(rollup.aiRetries).toBe(1);
      expect(rollup.aiInputTokens).toBe(12_000);
      expect(rollup.aiCachedInputTokens).toBe(4_500);
      expect(rollup.aiOutputTokens).toBe(1_300);
      expect(rollup.aiCostUsd).toBeCloseTo(0.058, 6);
      expect(rollup.researchProviderCalls).toBe(3);
      expect(rollup.researchCostAed).toBeCloseTo(0.064, 6);
      expect(rollup.totalEstimatedCostAed).not.toBeNull();
      expect(rollup.providers.map((p) => p.provider)).toEqual(expect.arrayContaining(["openai", "tavily", "serper"]));

      const csv = enquiryCostCsv(rollup);
      expect(csv).toContain("gpt-6.2-sol");
      expect(csv).toContain("gpt-6.3-astra");
      expect(csv).toContain("tavily");
      expect(csv).toContain("serper");
      expect(csv).toContain("4000");
    });
  });
});
