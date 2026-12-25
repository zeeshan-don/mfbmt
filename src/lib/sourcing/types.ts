/** Contract shared by every supplier discovery adapter. */

import type { ResearchBudgetContext } from "./research/costs";

export type AdapterStatus = "OK" | "PARTIAL" | "FAILED" | "SKIPPED" | "RATE_LIMITED" | "NOT_CONFIGURED";

export type QueryRun = {
  query: string;
  status: AdapterStatus;
  resultCount: number;
  error?: string;
};

export type SourcingCandidate = {
  adapter: string;
  sourceUrl?: string | null;
  supplierId?: string | null;
  supplierName: string;
  title: string;
  snippet?: string | null;
  priceText?: string | null;
  unitPrice?: number | null;
  currency?: string | null;
  moq?: number | null;
  availability?: string | null;
  leadTimeDays?: number | null;
  evidence?: Record<string, unknown>;
  retrievedAt: Date;
  isDemo?: boolean;
};

/**
 * One (provider, query) call. Kept separately from QueryRun because a single
 * adapter can front several independent indexes; without this, provider value
 * and latency could not be measured per index.
 */
export type ProviderRun = {
  provider: string;
  query: string;
  status: AdapterStatus;
  resultCount: number;
  latencyMs: number;
  error?: string;
  /** Outbound attempts, including retries. Zero for cache and budget refusals. */
  requests?: number;
  reused?: boolean;
};

export type AdapterResult = {
  adapter: string;
  label: string;
  status: AdapterStatus;
  note?: string;
  queries: QueryRun[];
  candidates: SourcingCandidate[];
  /** Per-provider call log when the adapter fronts more than one index. */
  providerRuns?: ProviderRun[];
  /** A provider call was refused before the network request by the budget ledger. */
  budgetStopped?: boolean;
};

export type AdapterContext = {
  /** Normalized requested specification, used to reject bad candidates. */
  request: {
    description: string;
    quantity: number;
    unit: string;
    category?: string | null;
    material?: string | null;
    size?: string | null;
    secondarySize?: string | null;
    grade?: string | null;
    pressureRating?: string | null;
    schedule?: string | null;
    standard?: string | null;
    brand?: string | null;
  };
  /** True when a public page may be fetched for evidence. */
  fetchPages: boolean;
  /**
   * How independent search providers are combined for one query.
   *
   * FALLBACK (default) stops at the first provider that returns usable
   * results — cheap, and right for a one-shot lookup. AGGREGATE asks every
   * configured provider and merges the result sets, which is the only mode in
   * which a second index can contribute suppliers the first one missed.
   */
  providerStrategy?: "FALLBACK" | "AGGREGATE";
  /** Optional provider allow-list when targeting specific indices. */
  preferredProviders?: string[];
  /** Optional provider deny-list so escalation skips already-tried primary providers. */
  excludeProviders?: string[];
  /** Tavily depth. "advanced" is reserved for queries that need page evidence. */
  searchDepth?: "basic" | "advanced";
  /** ISO-3166 alpha-2 country used for provider geo-targeting, when supported. */
  country?: string | null;
  /** Search language used for provider language targeting, when supported. */
  language?: string | null;
  /** Organization freshness preference for reusable public search evidence. */
  searchCacheTtlDays?: number;
  /** Hard ceiling on actual provider attempts within this adapter invocation.
   * Cache hits consume no slot; retries/fallback consume another slot. */
  providerRequestLimit?: number;
  /** Integration diagnostics must contact the configured provider. */
  forceLiveSearch?: boolean;
  /** Present only for a persisted Deep Research run; adapters use it before paid calls. */
  researchBudget?: Omit<ResearchBudgetContext, "operationKey" | "service"> & { operationPrefix: string };
};

export interface SearchAdapter {
  key: string;
  label: string;
  /** Whether the adapter has what it needs to run (credentials, etc). */
  available(): boolean;
  unavailableReason?(): string;
  search(queries: string[], context: AdapterContext): Promise<AdapterResult>;
}

export type CoverageEntry = {
  adapter: string;
  label: string;
  status: AdapterStatus;
  queries: number;
  results: number;
  note?: string;
  providerRequests?: number;
  reusedProviderResponses?: number;
};
