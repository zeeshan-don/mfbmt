import { createHash } from "node:crypto";
import { env } from "../../env";
import { DISCOVERY_TTL_MS, reuseSourcingWork } from "../sharedWork";
import type {
  AdapterContext,
  AdapterResult,
  AdapterStatus,
  ProviderRun,
  QueryRun,
  SearchAdapter,
  SourcingCandidate,
} from "../types";
import { extractMoq, extractPriceFromText, extractSpecsFromText, extractLeadTimeDays } from "../extract";
import { verifiedPageKey } from "../../unattended/outreachShortlist";
import { normalizeDomain } from "../contacts";
import { recoverOfficialSupplierContacts, uncheckedOfficialContacts } from "../contactRecovery";
import { fetchPublicPage } from "../pages";
import { reserveResearchOperation, settleResearchReservation } from "../research/costs";

const hostFetchState = new Map<string, { lastAt: number; count: number }>();
const PAGE_ENRICHMENT_MAX_CANDIDATES = 6;
const PAGE_ENRICHMENT_MAX_PAGES_PER_CANDIDATE = 3;
const PAGE_FETCH_MIN_INTERVAL_MS = 150;

const HOST_PAGE_BUDGET_EXHAUSTED = "Per-host page budget reached for this worker.";

async function boundedPageFetch(url: string, context: AdapterContext) {
  const perform = async () => {
    const host = normalizeDomain(url) ?? url;
    const state = hostFetchState.get(host) ?? { lastAt: 0, count: 0 };
    if (state.count >= 20) return { ok: false as const, text: "", status: "FAILED" as const, note: HOST_PAGE_BUDGET_EXHAUSTED };
    const now = Date.now();
    const slot = Math.max(now, state.lastAt + PAGE_FETCH_MIN_INTERVAL_MS);
    // Reserve before waiting so concurrent network misses cannot overshoot the
    // per-host budget. Hits in the tenant's evidence cache spend no slot.
    hostFetchState.set(host, { lastAt: slot, count: state.count + 1 });
    if (slot > now) await new Promise((resolve) => setTimeout(resolve, slot - now));
    return fetchPublicPage(url);
  };
  const fetchWithObservation = async () => {
    const page = await perform();
    return { page, observedAt: page.ok ? new Date().toISOString() : null };
  };
  if (context.forceLiveSearch) return fetchWithObservation();
  const { value } = await reuseSourcingWork(
    "PUBLIC_PAGE",
    { url, contactCheckVersion: 2 },
    fetchWithObservation,
    // An exhausted local worker is not evidence that this site was inaccessible.
    ({ page }) => page.ok ? 24 * 60 * 60 * 1_000 : page.note === HOST_PAGE_BUDGET_EXHAUSTED ? 0 : 60 * 1_000,
  );
  return value;
}

export async function enrichCandidatesWithPublicContacts(candidates: SourcingCandidate[], context: AdapterContext): Promise<void> {
  if (!context.fetchPages || candidates.length === 0) return;
  const byHost = new Map<string, SourcingCandidate[]>();
  for (const candidate of candidates) {
    const url = candidate.sourceUrl;
    const host = normalizeDomain(url);
    // A marketplace storefront is not first-party evidence for the merchant.
    // Do not fetch or attach the platform's email as a supplier's contact.
    if (!url || !host || directoryHost(url)) continue;
    const group = byHost.get(host) ?? [];
    group.push(candidate);
    byHost.set(host, group);
  }
  for (const group of [...byHost.values()].slice(0, PAGE_ENRICHMENT_MAX_CANDIDATES)) {
    const originListing = group[0].sourceUrl;
    if (!originListing) continue;
    const observedPages = new Map<string, { text: string; observedAt: string | null }>();
    const recovered = await recoverOfficialSupplierContacts(originListing, async (url) => {
      const { page, observedAt } = await boundedPageFetch(url, context);
      if (page.ok && normalizeDomain(page.finalUrl) === normalizeDomain(originListing)) {
        const key = verifiedPageKey(page.finalUrl);
        // Old cache entries may not have an observation timestamp. Preserve
        // their contact hints but do not upgrade them to fresh proof.
        if (key) observedPages.set(key, { text: page.text.trim().slice(0, 12000), observedAt: observedAt ?? null });
      }
      return page;
    }, {
      maxPages: PAGE_ENRICHMENT_MAX_PAGES_PER_CANDIDATE,
    }).catch(() => null);
    if (!recovered) continue;
    // Contacts come from the supplier's own site, not the product assertion.
    // Share that contact provenance across the domain's results without
    // changing any candidate's specifications, price or source listing.
    const contactProvenance = recovered.contactProvenance.map((entry) => ({
      ...entry, retrievedAt: observedPages.get(verifiedPageKey(entry.sourceUrl) ?? "")?.observedAt ?? null,
    }));
    for (const candidate of group) {
      const key = verifiedPageKey(candidate.sourceUrl);
      const listing = key ? observedPages.get(key) : null;
      candidate.evidence = { ...(candidate.evidence ?? {}), ...recovered,
        publicContacts: { ...recovered.publicContacts, retrievedAt: contactProvenance[0]?.retrievedAt ?? null },
        contactProvenance,
        ...(listing?.text ? { firstPartyListing: { sourceUrl: candidate.sourceUrl, text: listing.text, observedAt: listing.observedAt } } : {}),
      };
    }
  }
}


type SearchHit = { title: string; url: string; snippet: string };

type ProviderOptions = {
  /** Tavily depth. Only page-level questions pay for advanced extraction. */
  depth: "basic" | "advanced";
  country: string | null;
  language: string | null;
};

async function tavily(query: string, options: ProviderOptions): Promise<SearchHit[]> {
  const response = await fetch("https://api.tavily.com/search", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      api_key: env.TAVILY_API_KEY,
      query,
      max_results: env.SEARCH_MAX_RESULTS,
      // Advanced depth includes page content and costs more, so it is only used
      // when the planned query needs catalogue/price evidence rather than a
      // discovery snippet.
      search_depth: options.depth,
      include_answer: false,
      // Supplier pages often block direct page fetches (HTTP 403) but Tavily
      // can return the page body with the search result. That body carries the
      // published price and specs, so keep it as evidence in advanced mode.
      include_raw_content: options.depth === "advanced",
    }),
    signal: AbortSignal.timeout(env.SEARCH_REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) {
    const err = new Error(response.status === 432 ? "Tavily plan usage limit reached (HTTP 432)" : `Tavily HTTP ${response.status}`) as Error & { status?: number };
    err.status = response.status;
    throw err;
  }
  const payload = (await response.json()) as {
    results?: Array<{ title?: string; url?: string; content?: string; raw_content?: string | null }>;
  };
  return (payload.results ?? [])
    .filter((r) => r.url)
    .map((r) => ({
      title: r.title ?? "Product listing",
      url: r.url as string,
      snippet: `${r.content ?? ""}\n${r.raw_content ?? ""}`.slice(0, 12_000),
    }));
}

async function serper(query: string, options: ProviderOptions): Promise<SearchHit[]> {
  const body: Record<string, unknown> = { q: query, num: env.SEARCH_MAX_RESULTS };
  // Serper's documented geo/language controls are `gl` and `hl`. Sending an
  // unvalidated value would make the provider reject the request, so only
  // well-formed codes are forwarded.
  if (options.country && /^[a-z]{2}$/i.test(options.country)) body.gl = options.country.toLowerCase();
  if (options.language && /^[a-z]{2}(-[a-z]{2})?$/i.test(options.language)) body.hl = options.language.toLowerCase();
  const response = await fetch("https://google.serper.dev/search", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-API-KEY": env.SERPER_API_KEY },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(env.SEARCH_REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) {
    const err = new Error(`Serper HTTP ${response.status}`) as Error & { status?: number };
    err.status = response.status;
    throw err;
  }
  const payload = (await response.json()) as { organic?: Array<{ title?: string; link?: string; snippet?: string }> };
  return (payload.organic ?? [])
    .filter((r) => r.link)
    .map((r) => ({ title: r.title ?? "Product listing", url: r.link as string, snippet: r.snippet ?? "" }));
}

async function brave(query: string, options: ProviderOptions): Promise<SearchHit[]> {
  const url = new URL("https://api.search.brave.com/res/v1/web/search");
  url.searchParams.set("q", query);
  url.searchParams.set("count", String(env.SEARCH_MAX_RESULTS));
  // Brave returns additional snippets from the same page, which often carry the
  // specification or price the primary snippet omits.
  url.searchParams.set("extra_snippets", "true");
  if (options.country && /^[a-z]{2}$/i.test(options.country)) url.searchParams.set("country", options.country.toUpperCase());
  if (options.language) url.searchParams.set("search_lang", options.language.toLowerCase());
  const response = await fetch(url, {
    headers: { Accept: "application/json", "X-Subscription-Token": env.BRAVE_SEARCH_API_KEY },
    signal: AbortSignal.timeout(env.SEARCH_REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) {
    const err = new Error(`Brave HTTP ${response.status}`) as Error & { status?: number };
    err.status = response.status;
    throw err;
  }
  const payload = (await response.json()) as {
    web?: {
      results?: Array<{ title?: string; url?: string; description?: string; extra_snippets?: string[] }>;
    };
  };
  return (payload.web?.results ?? [])
    .filter((r) => r.url)
    .map((r) => ({
      title: r.title ?? "Product listing",
      url: r.url as string,
      // Extra snippets are appended, not substituted: the primary snippet stays
      // the primary evidence and the extras are additional context.
      snippet: [r.description ?? "", ...(r.extra_snippets ?? [])].filter(Boolean).join("\n"),
    }));
}

/**
 * B2B directory and marketplace hosts. A listing on one of these domains is a
 * storefront, not the platform itself, so the platform hostname must never
 * become the supplier identity.
 */
const DIRECTORY_HOST =
  /(?:^|\.)(?:alibaba|1688|indiamart|made-in-china|tradeindia|thomasnet|europages|globalsources|exportersindia|ec21|tradekey|go4worldbusiness|yellowpages|amazon|ebay)\.[a-z]{2,}(?:\.[a-z]{2,})?$/i;

/**
 * Hosts that are never suppliers: source-control hosts, forums, video sites,
 * document hosts, social networks and blogs. Keeping them out of the supplier
 * list stops useless records such as "github.com" from being created.
 */
const BLOCKED_HOST =
  /(?:^|\.)(?:github\.com|gitlab\.com|bitbucket\.org|stackoverflow\.com|stackexchange\.com|reddit\.com|youtube\.com|youtu\.be|medium\.com|scribd\.com|zauba\.com|wikipedia\.org|wikimedia\.org|quora\.com|pinterest\.com|facebook\.com|twitter\.com|x\.com|instagram\.com|linkedin\.com|tiktok\.com|tumblr\.com|blogspot\.com|wordpress\.com)$/i;

function isBlockedHost(host: string): boolean {
  return BLOCKED_HOST.test(host.toLowerCase());
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return "Unknown supplier";
  }
}

function directoryHost(url: string): string | null {
  const host = hostOf(url);
  return DIRECTORY_HOST.test(host) ? host.toLowerCase() : null;
}

/**
 * A merchant name for a directory listing. The search title usually names the
 * business ("Shenzhen Fastener Co., Ltd - Alibaba.com"); strip the platform
 * suffix rather than attributing the listing to the marketplace domain.
 */
function supplierNameFromHit(hit: SearchHit): string {
  const host = hostOf(hit.url);
  if (!directoryHost(hit.url)) return host;
  const cleaned = hit.title
    .replace(/\s*[|\-–—:]\s*[^|\-–—:]{0,40}$/i, (suffix) =>
      /alibaba|1688|indiamart|made-in-china|tradeindia|thomasnet|europages|globalsources|exportersindia|ec21|tradekey|go4worldbusiness|amazon|ebay/i.test(
        suffix,
      )
        ? ""
        : suffix,
    )
    .trim();
  return cleaned.length >= 3 ? cleaned.slice(0, 200) : host;
}

/**
 * Whether an error from a search provider warrants falling back to the next
 * provider. Quota/auth/rate-limit errors mean the provider can't serve us;
 * transient network errors also fall back since retrying the same provider
 * won't help mid-request.
 */
function isFallbackError(error: unknown): boolean {
  const status = (error as { status?: number })?.status;
  if (status != null) {
    // Auth, quota, rate limit, forbidden — provider can't serve us
    if ([401, 402, 403, 429].includes(status)) return true;
    // Server errors — provider is likely down
    if (status >= 500) return true;
  }
  // Network/timeout errors (no status) — fall back
  if (status == null) return true;
  return false;
}

type Provider = { name: string; search: (query: string, options: ProviderOptions) => Promise<SearchHit[]> };

class BudgetStopError extends Error {
  constructor(readonly reason: string) {
    super(reason);
    this.name = "BudgetStopError";
  }
}

class ProviderAttemptLimitError extends Error {
  constructor() { super("Search provider request limit reached for this phase."); }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Bounded retry for transient provider failures. Auth/quota/rate-limit errors
 * are not retried here; they fall through to the next provider instead.
 */
async function searchWithRetry(
  provider: Provider, query: string, context: AdapterContext, options: ProviderOptions, onRequest: () => void,
  takeProviderSlot: () => boolean,
): Promise<SearchHit[]> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    // This path is not run for shared-cache hits. Preserve a real transient
    // failure when there is no authorized slot left for our inline retry.
    if (!takeProviderSlot()) throw lastError ?? new ProviderAttemptLimitError();
    let reservationId: string | null = null;
    try {
      if (context.researchBudget) {
        const queryHash = createHash("sha256").update(query).digest("hex").slice(0, 20);
        const grant = await reserveResearchOperation({
          context: {
            runId: context.researchBudget.runId,
            operationKey: `${context.researchBudget.operationPrefix}:search:${provider.name}:${queryHash}:${attempt}`,
            service: "SEARCH",
          },
          provider: provider.name,
          components: [{ billingUnit: "REQUEST", units: 1 }],
        });
        if (!grant.allowed) throw new BudgetStopError(grant.reason);
        reservationId = grant.reservationId;
      }
      onRequest();
      const hits = await provider.search(query, options);
      if (reservationId) {
        await settleResearchReservation({
          reservationId,
          responseReceived: true,
          actualComponents: [{ billingUnit: "REQUEST", units: 1 }],
          usage: { query, resultCount: hits.length },
        });
      }
      return hits;
    } catch (error) {
      if (reservationId) {
        // Errors may arrive after a metered provider accepted the request, so
        // settle conservatively instead of releasing the full reservation.
        await settleResearchReservation({ reservationId, responseReceived: true }).catch(() => undefined);
      }
      if (error instanceof BudgetStopError) throw error;
      lastError = error;
      const status = (error as { status?: number })?.status;
      const transient = status == null || status >= 500;
      if (!transient || attempt > 0) throw error;
      await delay(150);
    }
  }
  throw lastError;
}

/**
 * Build the provider list in priority order: Tavily → Serper → Brave.
 * Only providers with configured API keys are included.
 * If WEB_SEARCH_PROVIDER is explicitly set to a single provider, only that
 * provider is used (no fallback) — unless backup keys are also configured,
 * in which case the full chain is used with the explicit provider first.
 */
function getProviderChain(): Provider[] {
  const explicit = env.WEB_SEARCH_PROVIDER.toLowerCase();

  // "none" is a real off switch. API keys may still be present in the
  // environment (for example a shared staging secret); they must not cause a
  // search when the organization/provider setting is disabled.
  if (explicit === "none") return [];

  // If explicitly set to a single provider with no backup keys, use only that
  if (explicit === "tavily" && env.TAVILY_API_KEY && !env.SERPER_API_KEY && !env.BRAVE_SEARCH_API_KEY) {
    return [{ name: "tavily", search: tavily }];
  }
  if (explicit === "serper" && env.SERPER_API_KEY && !env.TAVILY_API_KEY && !env.BRAVE_SEARCH_API_KEY) {
    return [{ name: "serper", search: serper }];
  }
  if (explicit === "brave" && env.BRAVE_SEARCH_API_KEY && !env.TAVILY_API_KEY && !env.SERPER_API_KEY) {
    return [{ name: "brave", search: brave }];
  }

  // Default: build full chain from available keys (Tavily → Serper → Brave)
  const chain: Provider[] = [];
  if (env.TAVILY_API_KEY) chain.push({ name: "tavily", search: tavily });
  if (env.SERPER_API_KEY) chain.push({ name: "serper", search: serper });
  if (env.BRAVE_SEARCH_API_KEY) chain.push({ name: "brave", search: brave });

  // If explicit provider is set, move it to front of chain
  if (explicit !== "none" && explicit !== "auto") {
    const idx = chain.findIndex((p) => p.name === explicit);
    if (idx > 0) {
      const [provider] = chain.splice(idx, 1);
      chain.unshift(provider);
    }
  }

  return chain;
}

type ProviderCall = {
  provider: Provider;
  hits: SearchHit[];
  status: AdapterStatus;
  error?: string;
  httpStatus?: number;
  latencyMs: number;
  budgetStopped: boolean;
  attemptLimitStopped?: boolean;
  requests: number;
  reused?: boolean;
  retrievedAt?: Date;
};

async function callProvider(provider: Provider, query: string, context: AdapterContext, takeProviderSlot: () => boolean): Promise<ProviderCall> {
  const startedAt = Date.now();
  let requests = 0;
  const options: ProviderOptions = {
    depth: provider.name === "tavily" && context.searchDepth === "advanced" ? "advanced" : "basic",
    country: provider.name !== "tavily" && /^[a-z]{2}$/i.test(context.country ?? "")
      ? context.country!.toLowerCase()
      : null,
    language: provider.name === "brave" ||
      (provider.name === "serper" && /^[a-z]{2}(-[a-z]{2})?$/i.test(context.language ?? ""))
      ? context.language?.toLowerCase() ?? null
      : null,
  };
  try {
    const perform = async () => ({
      hits: await searchWithRetry(provider, query, context, options, () => { requests += 1; }, takeProviderSlot),
      retrievedAt: new Date().toISOString(),
    });
    const positiveTtl = Math.min(DISCOVERY_TTL_MS, (context.searchCacheTtlDays ?? 2) * 86_400_000);
    const { value, reused } = context.forceLiveSearch ? { value: await perform(), reused: false } : await reuseSourcingWork(
      "PROVIDER_SEARCH",
      { provider: provider.name, query, options, count: env.SEARCH_MAX_RESULTS, positiveTtl },
      perform,
      ({ hits }) => hits.length ? positiveTtl : 5 * 60 * 1_000,
    );
    return {
      provider, hits: value.hits, status: "OK", latencyMs: Date.now() - startedAt,
      budgetStopped: false, requests, reused, retrievedAt: new Date(value.retrievedAt),
    };
  } catch (error) {
    if (error instanceof BudgetStopError || error instanceof ProviderAttemptLimitError) {
      return {
        provider,
        hits: [],
        status: "SKIPPED",
        error: error instanceof BudgetStopError ? error.reason : error.message,
        latencyMs: Date.now() - startedAt,
        budgetStopped: true,
        attemptLimitStopped: error instanceof ProviderAttemptLimitError,
        requests,
      };
    }
    return {
      provider,
      hits: [],
      status: "FAILED",
      error: error instanceof Error ? error.message.slice(0, 160) : "Search failed",
      httpStatus: (error as { status?: number })?.status,
      latencyMs: Date.now() - startedAt,
      budgetStopped: false,
      requests,
    };
  }
}

function priceFields(hit: SearchHit) {
  const text = `${hit.title} ${hit.snippet}`;
  const price = extractPriceFromText(text);
  const specs = extractSpecsFromText(text);
  return {
    price,
    specs,
    moq: extractMoq(text),
    leadTimeDays: extractLeadTimeDays(text),
  };
}

/** Non-network provider routing check: respects the existing configured provider
 * chain, including WEB_SEARCH_PROVIDER=none. Never exposes API keys. */
export function webSearchProviderAvailable(provider: string): boolean {
  return getProviderChain().some(candidate=>candidate.name===provider);
}
export const webSearchAdapter: SearchAdapter = {
  key: "PUBLIC_WEB",
  label: "Public web search",
  available: () => getProviderChain().length > 0,
  unavailableReason: () => {
    const chain = getProviderChain();
    if (chain.length === 0) {
      if (env.WEB_SEARCH_PROVIDER === "none") {
        return "Public web search is turned off (WEB_SEARCH_PROVIDER=none). Set it to auto or a provider to enable it.";
      }
      return `The ${env.WEB_SEARCH_PROVIDER} API key is missing. Add it or set WEB_SEARCH_PROVIDER=none to disable.`;
    }
    return "";
  },
  async search(queries: string[], context: AdapterContext): Promise<AdapterResult> {
    const chain = getProviderChain();
    const preferredSet = context.preferredProviders?.length
      ? new Set(context.preferredProviders.map((name) => name.toLowerCase()))
      : null;
    const excludedSet = context.excludeProviders?.length
      ? new Set(context.excludeProviders.map((name) => name.toLowerCase()))
      : null;
    const filteredChain = chain.filter((provider) => {
      const name = provider.name.toLowerCase();
      if (preferredSet && !preferredSet.has(name)) return false;
      if (excludedSet && excludedSet.has(name)) return false;
      return true;
    });
    chain.length = 0;
    chain.push(...filteredChain);
    if (chain.length === 0) {
      return {
        adapter: webSearchAdapter.key,
        label: webSearchAdapter.label,
        status: "NOT_CONFIGURED",
        note: webSearchAdapter.unavailableReason?.(),
        queries: queries.map((q) => ({ query: q, status: "NOT_CONFIGURED" as const, resultCount: 0 })),
        candidates: [],
      };
    }

    // AGGREGATE is the deep-research strategy: every configured index answers
    // every query and the result sets are merged. FALLBACK keeps the cheap
    // one-provider-per-query behaviour for a single quick lookup.
    const aggregate = context.providerStrategy === "AGGREGATE";

    const candidates: SourcingCandidate[] = [];
    const runs: QueryRun[] = [];
    const providerRuns: ProviderRun[] = [];
    const seenUrls = new Map<string, SourcingCandidate>();
    const triedProviders: string[] = [];
    const fallbackNotes: string[] = [];
    let successfulQueries = 0;
    let failedQueries = 0;
    // Provider-level failures must be visible even when another index answered:
    // a run with two of three providers down is not a complete search.
    let providerFailures = 0;
    let budgetStopped = false;
    let budgetStopReason: string | null = null;
    let attemptLimitStopped = false;
    let remaining = context.providerRequestLimit;
    const takeProviderSlot = () => {
      if (remaining === undefined) return true;
      if (!Number.isSafeInteger(remaining) || remaining <= 0) return false;
      remaining -= 1;
      return true;
    };

    const mergeHit = (hit: SearchHit, providerName: string, query: string, rank: number, retrievedAt: Date) => {
      const key = hit.url;
      const host = hostOf(hit.url);
      if (isBlockedHost(host)) return;

      const existing = seenUrls.get(key);
      if (existing) {
        // The same URL found by a second index is one supplier page, not extra
        // evidence. Record which providers corroborated it instead of creating
        // a duplicate listing.
        const alsoFoundBy = Array.isArray(existing.evidence?.alsoFoundBy)
          ? (existing.evidence?.alsoFoundBy as string[])
          : [];
        existing.evidence = {
          ...(existing.evidence ?? {}),
          alsoFoundBy: [...new Set([...alsoFoundBy, providerName])],
        };
        return;
      }
      const fields = priceFields(hit);
      const directory = directoryHost(hit.url);
      const candidate: SourcingCandidate = {
        adapter: webSearchAdapter.key,
        sourceUrl: hit.url,
        supplierName: supplierNameFromHit(hit),
        title: hit.title,
        snippet: hit.snippet,
        priceText: fields.price.priceText,
        unitPrice: fields.price.unitPrice,
        currency: fields.price.currency,
        moq: fields.moq,
        availability: fields.specs.availability ?? null,
        leadTimeDays: fields.leadTimeDays,
        evidence: {
          specifications: fields.specs,
          provider: providerName,
          query,
          providerRank: rank,
          discoveredAt: retrievedAt.toISOString(),
          publicContacts: uncheckedOfficialContacts(hit.url),
          ...(directory ? { directoryPlatform: directory, listingType: "DIRECTORY_LISTING" } : {}),
        },
        retrievedAt,
      };
      seenUrls.set(key, candidate);
      candidates.push(candidate);
    };

    if (!aggregate) {
      // FALLBACK: complete every query on the highest-priority provider; only
      // move to the next provider when that one yields no usable candidate.
      // This is the cheap lookup mode and must stay cost-bounded.
      for (const provider of chain) {
        if (!triedProviders.includes(provider.name)) triedProviders.push(provider.name);
        const beforeProvider = candidates.length;
        for (let index = 0; index < queries.length; index += 1) {
          const query = queries[index];
          const call = await callProvider(provider, query, context, takeProviderSlot);
          providerRuns.push({
            provider: provider.name,
            query,
            status: call.status,
            resultCount: call.hits.length,
            latencyMs: call.latencyMs,
            error: call.error,
            requests: call.requests,
            reused: call.reused,
          });
          if (call.budgetStopped) {
            budgetStopped = true;
            attemptLimitStopped ||= call.attemptLimitStopped === true;
            budgetStopReason = call.error ?? "Research budget stopped before this provider call.";
            runs.push({ query, status: "SKIPPED", resultCount: 0, error: budgetStopReason });
            break;
          }
          if (call.status === "FAILED") {
            failedQueries += 1;
            providerFailures += 1;
            runs.push({ query, status: "FAILED", resultCount: 0, error: call.error });
            if ((provider.name === "tavily" && call.httpStatus === 432) || isFallbackError({ status: call.httpStatus })) {
              // The provider cannot serve this run: move to the next configured
              // source. The unattempted queries stay explicitly skipped.
              fallbackNotes.push(call.error ? `${provider.name} failed (${call.error}); next configured source was tried.` : `${provider.name} failed; next configured source was tried.`);
              for (const remaining of queries.slice(index + 1)) {
                runs.push({ query: remaining, status: "SKIPPED", resultCount: 0, error: "Provider unavailable; next source used." });
              }
              break;
            }
            continue;
          }
          successfulQueries += 1;
          call.hits.forEach((hit, rank) => mergeHit(hit, provider.name, query, rank + 1, call.retrievedAt!));
          runs.push({ query, status: "OK", resultCount: call.hits.length });
        }
        if (budgetStopped) break;
        if (candidates.length > beforeProvider) break;
        // A successful response with zero usable results must not stop the
        // fallback chain: another provider may have different coverage.
        if (chain.indexOf(provider) < chain.length - 1 && providerRuns.some((run) => run.provider === provider.name && run.status === "OK")) {
          fallbackNotes.push(`${provider.name} returned no usable results; next configured source was tried.`);
        }
      }
    } else {
      for (let index = 0; index < queries.length; index += 1) {
        const query = queries[index];
        if (budgetStopped) {
          runs.push({
            query,
            status: "SKIPPED",
            resultCount: 0,
            error: budgetStopReason ?? "Research budget stopped before this provider call.",
          });
          continue;
        }

        // Bounded fan-out: the chain is at most three providers, and each one
        // is an independent request. One slow provider must not hide the
        // results of the others, so failures are isolated per provider.
        for (const provider of chain) {
          if (!triedProviders.includes(provider.name)) triedProviders.push(provider.name);
        }
        const calls = await Promise.all(chain.map((provider) => callProvider(provider, query, context, takeProviderSlot)));
        let querySuccesses = 0;
        for (const call of calls) {
          providerRuns.push({
            provider: call.provider.name,
            query,
            status: call.status,
            resultCount: call.hits.length,
            latencyMs: call.latencyMs,
            error: call.error,
            requests: call.requests,
            reused: call.reused,
          });
          if (call.budgetStopped) {
            budgetStopped = true;
            attemptLimitStopped ||= call.attemptLimitStopped === true;
            budgetStopReason = call.error ?? "Research budget stopped before this provider call.";
            continue;
          }
          if (call.status === "FAILED") {
            providerFailures += 1;
            fallbackNotes.push(
              `${call.provider.name} failed (${call.error ?? "network/timeout"}); other configured sources still ran.`,
            );
            continue;
          }
          querySuccesses += 1;
          call.hits.forEach((hit, rank) => mergeHit(hit, call.provider.name, query, rank + 1, call.retrievedAt!));
        }
        if (querySuccesses > 0) {
          successfulQueries += 1;
          runs.push({ query, status: "OK", resultCount: calls.reduce((sum, call) => sum + call.hits.length, 0) });
        } else if (!budgetStopped) {
          failedQueries += 1;
          runs.push({
            query,
            status: "FAILED",
            resultCount: 0,
            error: calls.find((call) => call.error)?.error ?? "No provider returned results",
          });
        } else {
          runs.push({ query, status: "SKIPPED", resultCount: 0, error: budgetStopReason ?? undefined });
        }
      }
    }

    // Bounded, cached public-page enrichment creates verified contact evidence
    // from product, home, contact, about and sales pages when requested.
    if (context.fetchPages && candidates.length > 0) {
      await enrichCandidatesWithPublicContacts(candidates, context).catch(() => undefined);
    }

    // De-duplicate the fallback diagnostic rows so one line is not repeated per
    // query and provider.
    const uniqueFallbackNotes = [...new Set(fallbackNotes)];

    const status: AdapterStatus =
      budgetStopped && successfulQueries === 0 && !(attemptLimitStopped && failedQueries > 0)
        ? "SKIPPED"
        : successfulQueries > 0 && (failedQueries > 0 || providerFailures > 0)
          ? "PARTIAL"
          : successfulQueries > 0
            ? "OK"
            : failedQueries > 0
              ? "FAILED"
              : "SKIPPED";

    const routingNote =
      candidates.length === 0 && successfulQueries > 0
        ? `Searches ran on ${[...new Set(triedProviders)].join(", ")} but returned no usable supplier results. ${uniqueFallbackNotes.join(" ")}`.trim()
        : uniqueFallbackNotes.length > 0
          ? uniqueFallbackNotes.join(" ")
          : undefined;

    const reused = providerRuns.filter((run) => run.reused).length;
    const note = [
      routingNote,
      reused ? `${reused} provider responses reused from the organization search cache.` : null,
    ].filter(Boolean).join(" ") || undefined;

    return {
      adapter: webSearchAdapter.key,
      label: webSearchAdapter.label,
      status,
      queries: runs,
      candidates,
      note,
      providerRuns,
      budgetStopped,
    };
  },
};
