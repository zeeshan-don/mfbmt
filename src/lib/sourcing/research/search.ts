import type { AdapterContext, CoverageEntry, SearchAdapter, SourcingCandidate } from "../types";
import type { ResearchQuery } from "../../validation/research";

export type ResearchSearchResult = {
  query: ResearchQuery;
  /** The adapter that served this row (PUBLIC_WEB, INTERNAL_SUPPLIERS, ...). */
  adapterKey: string;
  /** The actual index that answered, when the adapter fronts several. */
  provider: string;
  providerLabel: string;
  status: string;
  resultCount: number;
  error?: string;
  providerRequests?: number;
  reused?: boolean;
  candidates: SourcingCandidate[];
};

export type ResearchSearchOutcome = {
  hits: ResearchSearchResult[];
  candidates: SourcingCandidate[];
  coverage: CoverageEntry[];
  searchRequests: number;
  notes: string[];
  budgetStopped: boolean;
  /** Provider-level reason the budget refused a call, kept for the run record. */
  budgetStopReason: string | null;
  /** Calls that actually reached a paid provider (internal directory excluded). */
  providerCalls: number;
};

const COUNTRY_BY_REGION: Array<{ match: RegExp; country: string }> = [
  { match: /\b(uae|united arab emirates|dubai|sharjah|abu dhabi|ajman)\b/i, country: "AE" },
  { match: /\b(saudi|ksa|riyadh|jeddah|dammam)\b/i, country: "SA" },
  { match: /\b(qatar|doha)\b/i, country: "QA" },
  { match: /\b(kuwait)\b/i, country: "KW" },
  { match: /\b(oman|muscat)\b/i, country: "OM" },
  { match: /\b(bahrain|manama)\b/i, country: "BH" },
  { match: /\b(india|mumbai|chennai|gujarat)\b/i, country: "IN" },
  { match: /\b(china|shanghai|shenzhen|ningbo)\b/i, country: "CN" },
];

function countryFor(location: string | null | undefined): string | null {
  if (!location) return null;
  return COUNTRY_BY_REGION.find((entry) => entry.match.test(location))?.country ?? null;
}

/** Arabic-language supplier pages are expected when the query itself is Arabic. */
function languageFor(query: string): string | null {
  return /[\u0600-\u06FF]/.test(query) ? "ar" : null;
}

function candidateCoverageKey(candidate: SourcingCandidate): string {
  if (candidate.supplierId) return "sup:" + candidate.supplierId;
  if (candidate.sourceUrl) {
    try {
      return "host:" + new URL(candidate.sourceUrl).hostname.toLowerCase().replace(/^www\./, "");
    } catch {
      return "url:" + candidate.sourceUrl.toLowerCase();
    }
  }
  return "name:" + (candidate.supplierName ?? candidate.title ?? "").trim().toLowerCase();
}

function countDistinctCandidates(candidates: SourcingCandidate[]): number {
  const keys = new Set<string>();
  for (const candidate of candidates) {
    const key = candidateCoverageKey(candidate);
    if (key !== "name:") keys.add(key);
  }
  return keys.size;
}

/**
 * Tiered, cost-bounded supplier discovery:
 * 1. Check existing verified internal suppliers FIRST. If internal coverage is
 *    already sufficient, skip paid public web queries entirely.
 * 2. Run a targeted initial batch on the primary search provider only
 *    (FALLBACK strategy, basic depth) — never blind multi-provider fan-out.
 * 3. Escalate intelligently (additional planned queries on primary, then
 *    secondary/fallback provider and advanced depth for catalogue/exact-spec
 *    queries) ONLY when distinct supplier coverage remains insufficient.
 */
export async function executeResearchQueries(input: {
  queries: ResearchQuery[];
  context: AdapterContext;
  adapters: SearchAdapter[];
  webSearchEnabled: boolean;
  concurrency?: number;
  /** Delivery country used for provider geo-targeting. */
  country?: string | null;
  /** Distinct supplier coverage target before skipping or stopping escalation. */
  minVerifiedSuppliers?: number;
  /** Targeted initial primary-provider query count before evaluating coverage. */
  initialPrimaryQueries?: number;
}): Promise<ResearchSearchOutcome> {
  const hits: ResearchSearchResult[] = [];
  const notes: string[] = [];
  const discoveredCandidates: SourcingCandidate[] = [];
  let searchRequests = 0;
  let providerCalls = 0;
  let budgetStopped = false;

  const targetCoverage = Math.max(1, input.minVerifiedSuppliers ?? 3);
  const initialPrimaryCount = Math.max(1, Math.min(input.initialPrimaryQueries ?? 3, input.queries.length));
  const internalAdapters = input.adapters.filter((adapter) => adapter.key === "INTERNAL_SUPPLIERS");
  const externalAdapters = input.adapters.filter((adapter) => adapter.key !== "INTERNAL_SUPPLIERS");

  const runAdapterCall = async (
    adapter: SearchAdapter,
    query: ResearchQuery,
    searchTerms: string[],
    queryContext: AdapterContext,
  ): Promise<{ providersUsed: string[]; candidatesAdded: SourcingCandidate[] }> => {
    const providersUsed: string[] = [];
    const candidatesAdded: SourcingCandidate[] = [];
    if (adapter.key === "PUBLIC_WEB" && !input.webSearchEnabled) {
      hits.push({
        query,
        adapterKey: adapter.key,
        provider: adapter.key,
        providerLabel: adapter.label,
        status: "NOT_CONFIGURED",
        resultCount: 0,
        error: "Web search is disabled in this organization's limits.",
        candidates: [],
      });
      return { providersUsed, candidatesAdded };
    }
    if (!adapter.available()) {
      hits.push({
        query,
        adapterKey: adapter.key,
        provider: adapter.key,
        providerLabel: adapter.label,
        status: "NOT_CONFIGURED",
        resultCount: 0,
        error: adapter.unavailableReason?.() ?? "Not configured",
        candidates: [],
      });
      return { providersUsed, candidatesAdded };
    }
    try {
      searchRequests += 1;
      const result = await adapter.search(searchTerms, queryContext);
      budgetStopped = budgetStopped || Boolean(result.budgetStopped);
      const count = result.candidates.length;
      const refusalReason = result.budgetStopped
        ? result.queries.find((row) => row.error)?.error
        : undefined;
      const mappedCandidates = result.candidates.map((candidate) => ({
        ...candidate,
        evidence: {
          ...(candidate.evidence ?? {}),
          discoveryProvider: String(candidate.evidence?.provider ?? adapter.key),
          discoveryQuery: query.query,
          researchCategory: query.category,
          researchObjective: query.objective,
          aggregator: adapter.key,
        },
      }));
      candidatesAdded.push(...mappedCandidates);
      discoveredCandidates.push(...mappedCandidates);

      if (result.providerRuns && result.providerRuns.length > 0) {
        result.providerRuns.forEach((run, index) => {
          providersUsed.push(run.provider);
          hits.push({
            query,
            adapterKey: adapter.key,
            provider: run.provider,
            providerLabel: adapter.label + " · " + run.provider,
            status: run.status,
            resultCount: run.resultCount,
            error: run.error ?? (run.reused ? "Reused provider response from the organization search cache." : undefined),
            providerRequests: run.requests,
            reused: run.reused,
            candidates: index === 0 ? mappedCandidates : [],
          });
          if (adapter.key !== "INTERNAL_SUPPLIERS") {
            providerCalls += run.requests ?? (["OK", "PARTIAL", "FAILED"].includes(run.status) ? 1 : 0);
          }
        });
      } else {
        hits.push({
          query,
          adapterKey: adapter.key,
          provider: adapter.key,
          providerLabel: adapter.label,
          status: result.status,
          resultCount: count,
          error: result.note ?? refusalReason,
          candidates: mappedCandidates,
        });
        if (adapter.key !== "INTERNAL_SUPPLIERS" && ["OK", "PARTIAL", "FAILED"].includes(result.status)) {
          providerCalls += 1;
        }
      }
      if (result.note) notes.push(adapter.label + ": " + result.note);
    } catch (error) {
      hits.push({
        query,
        adapterKey: adapter.key,
        provider: adapter.key,
        providerLabel: adapter.label,
        status: "FAILED",
        resultCount: 0,
        error: error instanceof Error ? error.message.slice(0, 300) : "Adapter failed",
        candidates: [],
      });
    }
    return { providersUsed, candidatesAdded };
  };

  const buildQueryContext = (
    query: ResearchQuery,
    overrides: Partial<AdapterContext>,
  ): AdapterContext => {
    const country = query.location === "International"
      ? null
      : countryFor(query.location) ?? countryFor(input.context.request.description) ?? input.country ?? null;
    return {
      ...input.context,
      country,
      language: languageFor(query.query),
      ...overrides,
    };
  };

  // Stage 1: Verified internal suppliers FIRST before spending any paid web search calls.
  if (input.queries.length > 0 && internalAdapters.length > 0) {
    const primaryQuery = input.queries[0];
    const allTerms = input.queries.map((entry) => entry.query);
    for (const adapter of internalAdapters) {
      await runAdapterCall(
        adapter,
        primaryQuery,
        allTerms,
        buildQueryContext(primaryQuery, { providerStrategy: "FALLBACK", searchDepth: "basic" }),
      );
    }
  }

  const verifiedInternalCount = countDistinctCandidates(discoveredCandidates);

  if (verifiedInternalCount >= targetCoverage && externalAdapters.length > 0) {
    notes.push(
      "Verified internal supplier coverage (" + verifiedInternalCount + ") met target (" + targetCoverage + "); skipped paid external web search.",
    );
    for (const adapter of externalAdapters) {
      if (input.queries[0]) {
        hits.push({
          query: input.queries[0],
          adapterKey: adapter.key,
          provider: adapter.key,
          providerLabel: adapter.label,
          status: "SKIPPED",
          resultCount: 0,
          error: "Skipped external search: " + verifiedInternalCount + " verified internal supplier(s) already met coverage target.",
          candidates: [],
        });
      }
    }
  } else if (input.queries.length > 0 && externalAdapters.length > 0) {
    const primaryProvidersTried = new Set<string>();

    // Stage 2: Targeted initial queries on primary provider only (FALLBACK, basic depth).
    const initialBatch = input.queries.slice(0, initialPrimaryCount);
    for (const query of initialBatch) {
      if (budgetStopped) break;
      for (const adapter of externalAdapters) {
        if (budgetStopped) break;
        const { providersUsed } = await runAdapterCall(
          adapter,
          query,
          [query.query],
          buildQueryContext(query, {
            providerStrategy: "FALLBACK",
            searchDepth: "basic",
          }),
        );
        providersUsed.forEach((p) => primaryProvidersTried.add(p));
      }
      if (countDistinctCandidates(discoveredCandidates) >= targetCoverage) break;
    }

    // Stage 3a: Remaining planned queries on primary provider only if coverage is still insufficient.
    if (!budgetStopped && countDistinctCandidates(discoveredCandidates) < targetCoverage) {
      for (const query of input.queries.slice(initialPrimaryCount)) {
        if (budgetStopped || countDistinctCandidates(discoveredCandidates) >= targetCoverage) break;
        for (const adapter of externalAdapters) {
          if (budgetStopped) break;
          const { providersUsed } = await runAdapterCall(
            adapter,
            query,
            [query.query],
            buildQueryContext(query, {
              providerStrategy: "FALLBACK",
              searchDepth: "basic",
            }),
          );
          providersUsed.forEach((p) => primaryProvidersTried.add(p));
        }
      }
    }

    // Stage 3b: Escalate to secondary/fallback providers and/or advanced depth ONLY when
    // distinct candidate coverage is still insufficient after primary queries.
    if (!budgetStopped && countDistinctCandidates(discoveredCandidates) < targetCoverage) {
      const escalationQueries = [
        ...input.queries.filter((q) => q.category === "CATALOGUE" || q.category === "EXACT_SPECIFICATION"),
        ...input.queries.filter((q) => q.category !== "CATALOGUE" && q.category !== "EXACT_SPECIFICATION"),
      ].slice(0, Math.min(3, input.queries.length));
      const excludePrimary = primaryProvidersTried.size > 0 ? [...primaryProvidersTried] : undefined;

      for (const query of escalationQueries) {
        if (budgetStopped || countDistinctCandidates(discoveredCandidates) >= targetCoverage) break;
        const needsAdvanced = query.category === "CATALOGUE" || query.category === "EXACT_SPECIFICATION";
        for (const adapter of externalAdapters) {
          if (budgetStopped) break;
          if (excludePrimary && excludePrimary.length > 0) {
            await runAdapterCall(
              adapter,
              query,
              [query.query],
              buildQueryContext(query, {
                providerStrategy: "FALLBACK",
                searchDepth: needsAdvanced ? "advanced" : "basic",
                excludeProviders: excludePrimary,
              }),
            );
          }

        }
      }
    }
  }

  const coverageMap = new Map<string, CoverageEntry>();
  for (const adapter of input.adapters) {
    const rows = hits.filter((hit) => hit.adapterKey === adapter.key);
    const statuses = new Set(rows.map((row) => row.status));
    const status = statuses.has("OK")
      ? statuses.has("FAILED") || statuses.has("PARTIAL")
        ? "PARTIAL"
        : "OK"
      : statuses.has("PARTIAL")
        ? "PARTIAL"
        : statuses.has("FAILED")
          ? "FAILED"
          : statuses.has("NOT_CONFIGURED")
            ? "NOT_CONFIGURED"
            : "SKIPPED";
    coverageMap.set(adapter.key, {
      adapter: adapter.key,
      label: adapter.label,
      status,
      queries: rows.filter((row) => ["OK", "FAILED", "PARTIAL"].includes(row.status)).length,
      results: rows.reduce((sum, row) => sum + row.resultCount, 0),
      ...(adapter.key === "PUBLIC_WEB" && {
        providerRequests: rows.reduce((sum, row) => sum + (row.providerRequests ?? 0), 0),
        reusedProviderResponses: rows.filter((row) => row.reused).length,
      }),
      note:
        status === "NOT_CONFIGURED"
          ? rows.find((row) => row.error)?.error
          : status === "SKIPPED"
            ? rows.find((row) => row.error)?.error
            : rows.find((row) => row.status === "FAILED")?.error,
    });
  }

  const flat = hits.flatMap((hit) => hit.candidates);
  return {
    hits,
    candidates: flat,
    coverage: [...coverageMap.values()],
    searchRequests,
    notes: [...new Set(notes)],
    budgetStopped,
    budgetStopReason: hits.find((hit) => hit.status === "SKIPPED" && hit.error)?.error ?? null,
    providerCalls,
  };
}
