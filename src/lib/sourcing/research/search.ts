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

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (true) {
      const index = cursor;
      cursor += 1;
      if (index >= items.length) return;
      results[index] = await fn(items[index]);
    }
  });
  await Promise.all(workers);
  return results;
}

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

/**
 * Runs planned queries against every connected adapter. Each query/provider
 * pair keeps its own status, so a failed provider is never hidden behind a
 * working one and a raw search-result count is never shown as a supplier count.
 *
 * Deep research always asks every configured index (AGGREGATE). The previous
 * fallback behaviour meant a second provider was only consulted when the first
 * returned nothing, so a one-result Tavily response could end discovery.
 */
export async function executeResearchQueries(input: {
  queries: ResearchQuery[];
  context: AdapterContext;
  adapters: SearchAdapter[];
  webSearchEnabled: boolean;
  concurrency?: number;
  /** Delivery country used for provider geo-targeting. */
  country?: string | null;
}): Promise<ResearchSearchOutcome> {
  const hits: ResearchSearchResult[] = [];
  const notes: string[] = [];
  let searchRequests = 0;
  let providerCalls = 0;
  let budgetStopped = false;

  const perQuery = await mapLimit(input.queries, input.concurrency ?? 2, async (query) => {
    const queryHits: ResearchSearchResult[] = [];
    const country = query.location === "International"
      ? null
      : countryFor(query.location) ?? countryFor(input.context.request.description) ?? input.country ?? null;
    const queryContext: AdapterContext = {
      ...input.context,
      providerStrategy: "AGGREGATE",
      // Advanced depth pulls page content, which is what a catalogue or price
      // question needs. Discovery-only queries stay on the cheaper basic depth.
      searchDepth:
        query.category === "CATALOGUE" || query.category === "EXACT_SPECIFICATION" ? "advanced" : "basic",
      country,
      language: languageFor(query.query),
    };
    for (const adapter of input.adapters) {
      const internal = adapter.key === "INTERNAL_SUPPLIERS";
      if (internal && query !== input.queries[0]) continue;
      if (adapter.key === "PUBLIC_WEB" && !input.webSearchEnabled) {
        queryHits.push({
          query,
          adapterKey: adapter.key,
          provider: adapter.key,
          providerLabel: adapter.label,
          status: "NOT_CONFIGURED",
          resultCount: 0,
          error: "Web search is disabled in this organization's limits.",
          candidates: [],
        });
        continue;
      }
      if (!adapter.available()) {
        queryHits.push({
          query,
          adapterKey: adapter.key,
          provider: adapter.key,
          providerLabel: adapter.label,
          status: "NOT_CONFIGURED",
          resultCount: 0,
          error: adapter.unavailableReason?.() ?? "Not configured",
          candidates: [],
        });
        continue;
      }
      try {
        searchRequests += 1;
        // Search the tenant catalogue once per round using the planned terms.
        const searchTerms = internal ? input.queries.map((entry) => entry.query) : [query.query];
        const result = await adapter.search(searchTerms, queryContext);
        budgetStopped = budgetStopped || Boolean(result.budgetStopped);
        const count = result.candidates.length;
        // An adapter that refused a call before the network request carries
        // the refusal on its query rows; that reason must reach the run record
        // instead of being lost behind a bare "skipped" status.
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

        // Per-provider rows keep provider value measurable. The candidates are
        // attached once (to the first row) because they are already merged and
        // carry their own provider attribution.
        if (result.providerRuns && result.providerRuns.length > 0) {
          result.providerRuns.forEach((run, index) => {
            queryHits.push({
              query,
              adapterKey: adapter.key,
              provider: run.provider,
              providerLabel: `${adapter.label} · ${run.provider}`,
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
          queryHits.push({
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
        if (result.note) notes.push(`${adapter.label}: ${result.note}`);
      } catch (error) {
        queryHits.push({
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
    }
    return queryHits;
  });

  for (const group of perQuery) hits.push(...group);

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
