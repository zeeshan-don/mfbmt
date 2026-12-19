import { currentInventoryCoverage } from "../inventory/currentCoverage";
import { supplierSearchEligibility } from "../workflow/supplierSearchEligibility";
import { procurementUnit } from "../catalog/procurementUnits";
import { db } from "../db";
import { parseJson, stringifyJson } from "../json";
import { matchProduct } from "../inventory/matching";
import { parseFastenerSpec, parseFastenerSpecJson } from "../fasteners/spec";
import {
  industrialSpecFromFields,
  parseIndustrialSpecJson,
} from "../catalog/industrialSpec";
import { recomputeOffersForItem } from "../costing/evaluate";
import { buildSearchQueries } from "./queries";
import { getSearchAdapters } from "./registry";
import { fetchPublicPage } from "./pages";
import {
  detectCurrency,
  extractLeadTimeDays,
  extractMoq,
  extractPriceFromText,
  extractSpecsFromText,
  extractStructuredPriceFromHtml,
} from "./extract";
import type { AdapterContext, CoverageEntry, SourcingCandidate } from "./types";
import { getOrgLimits } from "../limits";
import { PAGE_TTL_MS, reuseSourcingWork, supplierResourceKey } from "./sharedWork";
import { productDiscoveryDescription } from "./productSearch";
import { extractPublicContacts, normalizeDomain, normalizeSupplierEmails } from "./contacts";
import { upsertProspectsAndDraftRfqs } from "../suppliers/prospects";
import { compareSourcedSuppliers } from "./aiCompare";
import { writeAudit } from "../audit";
import { getCurrentOrganization } from "../organization";
import {
  directoryHostOf,
  normalizedSourceUrl,
  summarizeMatches,
  supplierIdentity,
} from "./classification";

const PAGE_FETCH_LIMIT = 5;

function boltHeadStyle(value: string): string | null {
  const title = value.toLowerCase();
  if (/\beye[\s-]*bolts?\b/.test(title)) return "eye";
  if (/\b(?:carriage|coach|cup[\s-]*head|square[\s-]*head|dome[\s-]*head)\s+(?:bolt|screw)s?\b/.test(title)) return "carriage or square head";
  if (/\bflang(?:e|ed)\b.{0,36}\b(?:bolt|screw)s?\b|\b(?:bolt|screw)s?\b.{0,36}\bflang(?:e|ed)\b/.test(title)) return "flanged";
  if (/\bhex(?:agon(?:al)?)?(?:[\s-]*head)?\s+(?:cap\s+)?(?:bolt|screw)s?\b/.test(title)) return "plain hex";
  return null;
}

type SupplierRequestSpec = Parameters<typeof matchProduct>[0];
type MatchOptions = Parameters<typeof matchProduct>[2];

export function matchSupplierListing(
  request: SupplierRequestSpec,
  candidate: SourcingCandidate,
  options?: MatchOptions,
  specs = candidateSpecs(candidate, request.category),
): ReturnType<typeof matchProduct> {
  const requestedHead = boltHeadStyle(request.description);
  const offeredHead = boltHeadStyle(candidate.title);
  if (requestedHead && offeredHead && requestedHead !== offeredHead) {
    return {
      status: "NO_MATCH", score: 0, reasons: [], missing: [], usedEquivalence: false,
      mismatches: ["Bolt head style differs: requested " + requestedHead + ", listing states " + offeredHead + "."],
    };
  }
  return matchProduct(request, specs, options);
}

/** Keep page fetch cost fixed; use the slots for distinct relevant supplier sites. */
export function selectSupplierEvidenceTargets(
  candidates: SourcingCandidate[],
  request: SupplierRequestSpec,
  location?: string | null,
): SourcingCandidate[] {
  const region = location?.trim().toLowerCase();
  const requestedHead = boltHeadStyle(request.description);
  const ranked = candidates.flatMap((candidate, index) => {
    const domain = normalizeDomain(candidate.sourceUrl);
    if (!domain || candidate.adapter !== "PUBLIC_WEB" || directoryHostOf(candidate.sourceUrl)) return [];
    const match = matchSupplierListing(request, candidate);
    const title = candidate.title.toLowerCase();
    const description = (candidate.title + " " + (candidate.snippet ?? "")).toLowerCase();
    if (/vocab|\.txt(?:$|\?)/i.test(candidate.sourceUrl ?? "") || /\b(?:magazine|wiki|size guide|blog post|forum)\b/.test(title)) return [];
    // A legitimate family/capability page may carry no exact dimensions. It
    // may be fetched as evidence, but never promoted in the match decision.
    const businessCapability = requestedHead === "plain hex" &&
      !boltHeadStyle(candidate.title) && /\b(?:fasteners?|supplier|stockist|distributor)\b/.test(title) &&
      boltHeadStyle(candidate.snippet ?? "") === "plain hex" && /\bstainless\b/.test(description);
    if (match.status === "NO_MATCH" && !businessCapability) return [];
    const technical = match.status === "EXACT" ? 8 : match.status === "EQUIVALENT" ? 7 : match.status === "POSSIBLE" ? 5 : 2;
    const supplier = /\b(?:supplier|manufacturer|stockist|distributor|fasteners?)\b/.test(description) ? 3 : 0;
    const local = region && description.includes(region) ? 4 : 0;
    return [{ candidate, domain, index, score: technical + supplier + local + (businessCapability ? 2 : 0) }];
  }).sort((a, b) => b.score - a.score || a.index - b.index);
  const seen = new Set<string>();
  return ranked.filter(({ domain }) => {
    if (seen.has(domain)) return false;
    seen.add(domain);
    return true;
  }).slice(0, PAGE_FETCH_LIMIT).map(({ candidate }) => candidate);
}

export function candidateSpecs(candidate: SourcingCandidate, category: string | null | undefined) {
  const stored = parseJson<Record<string, unknown>>(
    typeof candidate.evidence?.specs === "string" ? (candidate.evidence.specs as string) : "{}",
    {},
  );
  const extracted = (candidate.evidence?.specifications ?? {}) as Record<string, unknown>;
  const pick = (key: string) =>
    (extracted[key] as string | undefined) ?? (stored[key] as string | undefined) ?? null;
  const description = `${candidate.title} ${candidate.snippet ?? ""}`.slice(0, 400);
  // The product type is decided by the listing title, not by descriptive
  // mentions ("suitable for bolts") in the snippet.
  const typeDescription = candidate.title;
  return {
    description,
    material: pick("material"),
    size: pick("size"),
    grade: pick("grade"),
    pressureRating: pick("pressureRating"),
    schedule: pick("schedule"),
    standard: pick("standard"),
    brand: pick("brand"),
    industrialSpec: industrialSpecFromFields(category, {
      description,
      size: pick("size"),
      material: pick("material"),
      grade: pick("grade"),
      pressureRating: pick("pressureRating"),
      schedule: pick("schedule"),
      standard: pick("standard"),
      brand: pick("brand"),
    }),
    fastenerSpec: parseFastenerSpec({
      description: typeDescription,
      size: pick("size"),
      material: pick("material"),
      grade: pick("grade"),
      standard: pick("standard"),
    }),
  };
}

export async function enrichWithPageEvidence(candidates: SourcingCandidate[], request: SupplierRequestSpec, location: string | null): Promise<SourcingCandidate[]> {
  const targets = selectSupplierEvidenceTargets(candidates, request, location);
  // Fetch the candidate product pages in parallel (bounded) instead of one at a
  // time. Each page is independent, so this removes the dominant wall-clock cost
  // of enrichWithPageEvidence for multi-item runs.
  const PAGE_FETCH_CONCURRENCY = 4;
  for (let i = 0; i < targets.length; i += PAGE_FETCH_CONCURRENCY) {
    const chunk = targets.slice(i, i + PAGE_FETCH_CONCURRENCY);
    await Promise.all(chunk.map(async (candidate) => {
    if (!candidate.sourceUrl) return;
    const url = candidate.sourceUrl;
    const { value: page, reused } = await reuseSourcingWork(
      "QUICK_PAGE",
      supplierResourceKey(url),
      async () => {
        const fetched = await fetchPublicPage(url);
        if (!fetched.ok) return fetched;
        if (normalizeDomain(fetched.finalUrl) !== normalizeDomain(url)) {
          return { ok: false as const, text: "" as const, status: "FAILED" as const, note: "Product page redirected to another supplier domain." };
        }
        return {
          ok: true as const,
          text: fetched.text.slice(0, 8_000),
          structuredPrice: extractStructuredPriceFromHtml(fetched.html),
          visiblePrice: extractPriceFromText(fetched.text),
          currency: detectCurrency(fetched.text),
          moq: extractMoq(fetched.text),
          leadTimeDays: extractLeadTimeDays(fetched.text),
          publicContacts: extractPublicContacts(fetched.text, fetched.finalUrl, fetched.links, fetched.html),
          retrievedAt: new Date().toISOString(),
        };
      },
      (value) => value.ok ? PAGE_TTL_MS : 0,
    );
    if (!page.ok) {
      candidate.evidence = { ...(candidate.evidence ?? {}), pageFetch: page.status, pageNote: page.note };
      return;
    }
    // Re-check cached snapshots made before redirect-domain validation. Neither
    // contact nor pricing evidence from an unrelated destination is trusted.
    if (!page.publicContacts?.sourceUrl || normalizeDomain(page.publicContacts.sourceUrl) !== normalizeDomain(url)) {
      const { publicContacts: _discardedContacts, ...prior } = candidate.evidence ?? {};
      candidate.evidence = { ...prior, pageFetch: "FAILED", pageNote: "Cached product evidence is outside the supplier domain." };
      return;
    }
    // Many supplier product pages publish their price only in JSON-LD, Open
    // Graph or microdata. htmlToText strips scripts, so read those blocks too.
    const structured = page.structuredPrice;
    const visible = page.visiblePrice;
    const price =
      structured.unitPrice != null
        ? {
            unitPrice: structured.unitPrice,
            currency: structured.currency,
            priceText: structured.priceText,
          }
        : visible;
    const specs = extractSpecsFromText(`${candidate.title}\n${page.text.slice(0, 8000)}`);
    // Product pages often keep their contact details on a separate /contact or
    // /about page. When the product page did not expose an email or phone,
    // follow a small number of those links so the supplier is not recorded
    // without a reachable contact.
    const recovered = candidate.adapter === "PUBLIC_WEB" ? candidate.evidence?.publicContacts as
      { provenance?: string } | undefined : undefined;
    const alreadyRecovered = recovered?.provenance === "PUBLIC_PAGE_ENRICHMENT";
    let publicContacts = { ...page.publicContacts, emails: normalizeSupplierEmails(page.publicContacts.emails) };
    const emailSourceUrls = new Map(publicContacts.emails.map((email) => [email, publicContacts.sourceUrl]));
    if (!alreadyRecovered && (publicContacts.emails.length === 0 || publicContacts.phones.length === 0) && publicContacts.contactLinks.length > 0) {
      for (const link of publicContacts.contactLinks.filter((url) => normalizeDomain(url) === normalizeDomain(publicContacts.sourceUrl)).slice(0, 2)) {
        const contactPage = await fetchPublicPage(link);
        if (!contactPage.ok || normalizeDomain(contactPage.finalUrl) !== normalizeDomain(publicContacts.sourceUrl)) continue;
        const extra = extractPublicContacts(contactPage.text, contactPage.finalUrl, contactPage.links, contactPage.html);
        for (const email of extra.emails) if (!emailSourceUrls.has(email)) emailSourceUrls.set(email, extra.sourceUrl);
        publicContacts = {
          emails: [...new Set([...publicContacts.emails, ...extra.emails])].slice(0, 12),
          phones: [...new Set([...publicContacts.phones, ...extra.phones])].slice(0, 12),
          contactLinks: [...new Set([...publicContacts.contactLinks, ...extra.contactLinks])].slice(0, 8),
          sourceUrl: publicContacts.sourceUrl,
          retrievedAt: publicContacts.retrievedAt,
        };
        if (publicContacts.emails.length > 0 && publicContacts.phones.length > 0) break;
      }
    }
    candidate.evidence = {
      ...(candidate.evidence ?? {}),
      specifications: specs,
      pageFetch: "OK",
      pageExcerpt: page.text.slice(0, 600),
      publicContacts: alreadyRecovered ? recovered : { ...publicContacts, emailSourceUrls: Object.fromEntries(emailSourceUrls) },
      pageRetrievedAt: page.retrievedAt,
      pageReused: reused,
    };
    if (candidate.unitPrice == null && price.unitPrice != null) {
      candidate.unitPrice = price.unitPrice;
      candidate.currency = price.currency ?? candidate.currency ?? page.currency;
      candidate.priceText = price.priceText;
      candidate.retrievedAt = new Date(page.retrievedAt);
    }
    if (candidate.moq == null) candidate.moq = page.moq;
    if (candidate.availability == null) candidate.availability = specs.availability ?? null;
    if (candidate.leadTimeDays == null) candidate.leadTimeDays = page.leadTimeDays;
    }));
  }
  return candidates;
}

export type SourcingRunResult = {
  sessionId: string | null;
  status: "COMPLETED" | "PARTIAL" | "FAILED" | "SKIPPED";
  coverage: CoverageEntry[];
  results: number;
  offers: number;
  suppliers: number;
  message: string;
};

/**
 * Multi-source discovery for a single shortage item. Every discovered result
 * keeps its source evidence; anything that cannot be verified is labelled as
 * such rather than promoted to a confirmed offer.
 */
export async function runSourcingForItem(enquiryItemId: string, options: { discoveryOnly?: boolean } = {}): Promise<SourcingRunResult> {
  const stored = await db.enquiryItem.findUnique({ where: { id: enquiryItemId }, include: { enquiry: true } });
  if (!stored) throw new Error("Enquiry item not found");
  const [item] = await currentInventoryCoverage([stored]);

  const unit = procurementUnit(item.unit);
  const state = supplierSearchEligibility(item);
  const discoveryOnly = options.discoveryOnly === true && state.discoveryOnly;
  const quantity = state.toSource;
  if ((!state.eligible && !discoveryOnly && !state.covered && !state.service) || !unit || quantity == null) {
    await db.enquiryItem.updateMany({ where: { id: item.id, sourcingStatus: "QUEUED" }, data: { sourcingStatus: "NOT_STARTED" } });
    return { sessionId: null, status: "SKIPPED", coverage: [], results: 0, offers: 0, suppliers: 0,
      message: `Resolve the product's procurement requirements before sourcing. ${state.reasons.join(", ")}`.trim() };
  }

  if (state.service) {
    await db.enquiryItem.update({
      where: { id: item.id },
      data: { sourcingStatus: "NOT_REQUIRED", clarificationQuestion: "Service line — quote manually. Services are not sourced as products." },
    });
    return {
      sessionId: null,
      status: "SKIPPED",
      coverage: [],
      results: 0,
      offers: 0,
      suppliers: 0,
      message: "This is a service line. Price it manually; supplier product search is not used.",
    };
  }
  if (quantity <= 0) {
    await db.enquiryItem.update({ where: { id: item.id }, data: { sourcingStatus: "NOT_REQUIRED" } });
    return {
      sessionId: null,
      status: "SKIPPED",
      coverage: [],
      results: 0,
      offers: 0,
      suppliers: 0,
      message: "Nothing needs to be sourced for this item.",
    };
  }

  const session = await db.searchSession.create({
    data: { enquiryItemId: item.id, status: "RUNNING" },
  });
  await db.enquiryItem.update({ where: { id: item.id }, data: { sourcingStatus: "SEARCHING" } });

  const limits = await getOrgLimits();
  const organization = await getCurrentOrganization();
  const location =
    organization?.country === "AE" ? "UAE" : (organization?.country ?? null);
  // The query cap is a per-organization commercial control, not an arbitrary
  // hidden constant. Cached results still satisfy repeated searches. Every
  // query keeps the product's critical technical attributes.
  const queries = buildSearchQueries(
    {
      description: await productDiscoveryDescription(item.description),
      size: item.size,
      material: item.material,
      grade: item.grade,
      pressureRating: item.pressureRating,
      schedule: item.schedule,
      standard: item.standard,
      brand: item.brand,
      category: item.category,
      location,
      fastenerSpec: parseFastenerSpecJson(item.fastenerSpecJson),
    },
    limits.maxSearchQueriesPerItem,
  );
  const context: AdapterContext = {
    request: {
      description: item.description,
      quantity,
      unit,
      category: item.category,
      material: item.material,
      size: item.size,
      grade: item.grade,
      pressureRating: item.pressureRating,
      schedule: item.schedule,
      standard: item.standard,
      brand: item.brand,
    },
    fetchPages: true,
    country: /^[A-Z]{2}$/.test(organization?.country ?? "") ? organization?.country : null,
    searchCacheTtlDays: limits.searchCacheTtlDays,
  };

  const coverage: CoverageEntry[] = [];
  let candidates: SourcingCandidate[] = [];

  for (const adapter of getSearchAdapters()) {
    if (adapter.key === "PUBLIC_WEB" && !limits.webSearchEnabled) {
      coverage.push({ adapter: adapter.key, label: adapter.label, status: "NOT_CONFIGURED", queries: queries.length, results: 0, note: "Web search is disabled in this organization's limits." });
      continue;
    }
    if (!adapter.available()) {
      await db.searchQuery.createMany({
        data: queries.map((query) => ({
          sessionId: session.id,
          adapter: adapter.key,
          query,
          status: "NOT_CONFIGURED",
          error: adapter.unavailableReason?.() ?? "Not configured",
        })),
      });
      coverage.push({
        adapter: adapter.key,
        label: adapter.label,
        status: "NOT_CONFIGURED",
        queries: queries.length,
        results: 0,
        note: adapter.unavailableReason?.(),
      });
      continue;
    }
    try {
      const result = await adapter.search(queries, context);
      if (result.queries.length > 0) {
        await db.searchQuery.createMany({
          data: result.queries.map((query) => ({
            sessionId: session.id,
            adapter: adapter.key,
            query: query.query,
            status: query.status,
            resultCount: query.resultCount,
            error: query.error ?? null,
          })),
        });
      }
      coverage.push({
        adapter: adapter.key,
        label: adapter.label,
        status: result.status,
        // Count attempts, not the skipped fallback rows kept for diagnostics.
        queries: result.queries.filter((query) => query.status === "OK" || query.status === "FAILED").length,
        results: result.candidates.length,
        note: result.note,
        ...(result.providerRuns && {
          providerRequests: result.providerRuns.reduce((sum, run) => sum + (run.requests ?? 0), 0),
          reusedProviderResponses: result.providerRuns.filter((run) => run.reused).length,
        }),
      });
      candidates.push(...result.candidates);
    } catch (error) {
      const message = error instanceof Error ? error.message.slice(0, 300) : "Adapter failed";
      coverage.push({
        adapter: adapter.key,
        label: adapter.label,
        status: "FAILED",
        queries: queries.length,
        results: 0,
        note: message,
      });
    }
  }

  const requestSpec = {
    description: item.description,
    category: item.category,
    brand: item.brand,
    size: item.size,
    material: item.material,
    grade: item.grade,
    pressureRating: item.pressureRating,
    schedule: item.schedule,
    standard: item.standard,
    fastenerSpec: parseFastenerSpecJson(item.fastenerSpecJson),
    industrialSpec: parseIndustrialSpecJson(item.industrialSpecJson),
  };
  candidates = await enrichWithPageEvidence(candidates, requestSpec, location);

  // AI comparison of the fetched websites. It only judges evidence already
  // present and never invents prices, stock or lead times. When AI is not
  // configured or the budget is exhausted, sourcing keeps its deterministic
  // behaviour and no comparison is recorded.
  const aiComparison = await compareSourcedSuppliers({
    request: context.request,
    candidates,
    enquiryId: item.enquiryId,
  }).catch(() => null);
  if (aiComparison) {
    for (const candidate of candidates) {
      const entry = aiComparison.assessment.get(candidate);
      if (entry) {
        candidate.evidence = { ...(candidate.evidence ?? {}), aiComparison: entry, aiSummary: aiComparison.summary };
      }
    }
    await writeAudit({
      actorLabel: "sourcing-ai",
      action: "sourcing.ai_comparison",
      entityType: "SearchSession",
      entityId: session.id,
      meta: {
        candidates: candidates.length,
        recommended: [...aiComparison.assessment.values()].filter((value) => value.recommended).length,
        summary: aiComparison.summary,
      },
    }).catch(() => undefined);
  }

  // Two providers or two listings can describe the same page. Collapse the
  // same URL, and keep genuinely different product listings distinct.
  const seen = new Set<string>();
  const uniqueCandidates = candidates.filter((candidate) => {
    const source = normalizedSourceUrl(candidate.sourceUrl) || supplierIdentity(candidate);
    const key = [
      source,
      candidate.title.toLowerCase().trim().slice(0, 120),
      candidate.unitPrice ?? "",
      candidate.supplierId ?? "",
    ].join("|");
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });

  const equivalences = await db.materialEquivalence.findMany({
    where: { isActive: true },
    select: { requestedMaterial: true, offeredMaterial: true, requestedGrade: true, offeredGrade: true, reason: true },
  });

  // Cached or stale results can reference a supplier that has since been
  // deleted (or belongs to another tenant). Keep the listing, but drop the
  // invalid foreign key instead of failing the whole sourcing run.
  const candidateSupplierIds = [
    ...new Set(uniqueCandidates.map((candidate) => candidate.supplierId).filter((id): id is string => Boolean(id))),
  ];
  const existingSupplierIds = new Set(
    candidateSupplierIds.length > 0
      ? (
          await db.supplier.findMany({
            where: { id: { in: candidateSupplierIds } },
            select: { id: true },
          })
        ).map((supplier) => supplier.id)
      : [],
  );
  for (const candidate of uniqueCandidates) {
    if (candidate.supplierId && !existingSupplierIds.has(candidate.supplierId)) {
      candidate.supplierId = null;
    }
  }

  // Matching is computed once, then reused for persistence, counts and the
  // dashboard. A supplier is only counted when the result has some product
  // evidence; unrelated web pages are listings, not suppliers.
  const evaluated = uniqueCandidates.map((candidate) => {
    const specs = candidateSpecs(candidate, item.category);
    const match = matchSupplierListing(requestSpec, candidate, { strictStandard: Boolean(item.standard), equivalences }, specs);
    return { candidate, specs, match };
  });

  const matchCounts = summarizeMatches(evaluated.map((entry) => entry.match.status));
  const allSupplierKeys = new Set(evaluated.map((entry) => supplierIdentity(entry.candidate)));
  const relevant = evaluated.filter((entry) => entry.match.status !== "NO_MATCH");
  const evidenceSupplierKeys = new Set(relevant.map((entry) => supplierIdentity(entry.candidate)));
  const exactSupplierKeys = new Set(
    evaluated
      .filter((entry) => entry.match.status === "EXACT" || entry.match.status === "EQUIVALENT")
      .map((entry) => supplierIdentity(entry.candidate)),
  );
  const internalResultCount = uniqueCandidates.filter(
    (candidate) => candidate.adapter === "INTERNAL_SUPPLIERS",
  ).length;

  let offerCount = 0;

  for (const { candidate, specs, match } of evaluated) {
    const result = await db.searchResult.create({
      data: {
        sessionId: session.id,
        adapter: candidate.adapter,
        sourceUrl: candidate.sourceUrl ?? null,
        supplierId: candidate.supplierId ?? null,
        supplierName: candidate.supplierName,
        title: candidate.title.slice(0, 300),
        snippet: candidate.snippet?.slice(0, 1200) ?? null,
        priceText: candidate.priceText ?? null,
        currency: candidate.currency ?? null,
        moq: candidate.moq ?? null,
        availability: candidate.availability ?? null,
        evidenceJson: stringifyJson({
          ...(candidate.evidence ?? {}),
          match: { status: match.status, reasons: match.reasons, mismatches: match.mismatches, missing: match.missing },
          quantityNeeded: quantity,
        }),
        matchStatus: match.status,
        confidence: Math.round(match.score * 100) / 100,
        retrievedAt: candidate.retrievedAt,
        isDemo: candidate.isDemo ?? false,
      },
    });

    if (discoveryOnly) continue;

    const status = candidate.unitPrice == null || candidate.unitPrice <= 0
      ? "LEAD"
      : match.status === "EXACT" || match.status === "EQUIVALENT"
        ? "VERIFIED"
        : match.status === "POSSIBLE"
          ? "POSSIBLE_MATCH"
          : "LISTING_FOUND";

    await db.supplierOffer.create({
      data: {
        enquiryItemId: item.id,
        supplierId: candidate.supplierId ?? null,
        supplierName: candidate.supplierName,
        searchResultId: result.id,
        productTitle: candidate.title.slice(0, 300),
        matchStatus: match.status,
        unitPrice: candidate.unitPrice != null && candidate.unitPrice > 0 ? candidate.unitPrice : null,
        currency: candidate.currency ?? null,
        quantityAvailable: null,
        moq: candidate.moq ?? null,
        shippingCost: null,
        otherCharges: null,
        taxes: null,
        leadTimeDays: candidate.leadTimeDays ?? null,
        deliveryLocation: null,
        validityDate: null,
        status,
        sourceType:
          candidate.adapter === "INTERNAL_SUPPLIERS"
            ? "INTERNAL_DB"
            : candidate.adapter === "B2B_MARKETPLACE"
              ? "MARKETPLACE"
              : "PUBLIC_WEB",
        sourceUrl: candidate.sourceUrl ?? null,
        quotedAt: candidate.retrievedAt,
        verificationStatus: candidate.unitPrice != null ? "PARTIAL" : "UNVERIFIED",
        offeredSpecJson: stringifyJson(specs.fastenerSpec),
        evidenceJson: stringifyJson({
          specifications: candidate.evidence?.specifications ?? null,
          match: { status: match.status, reasons: match.reasons, missing: match.missing },
          priceSource: candidate.unitPrice != null ? "Public listing" : "No public price",
        }),
        isDemo: candidate.isDemo ?? false,
      },
    });
    offerCount += 1;
  }

  try {
    // Draft RFQs only go to suppliers whose listing provides relevant product
    // evidence; an unrelated web result is not a discovered supplier.
    if (!discoveryOnly) {
      const verifiedListings = new Set(evaluated
        .filter(({ match }) => match.status === "EXACT" || match.status === "EQUIVALENT")
        .map(({ candidate }) => candidate));
      await upsertProspectsAndDraftRfqs(item, relevant.map(({ candidate }) => candidate), { verifiedListings });
    }
  } catch (error) {
    // Prospect discovery is additive; an error here must not hide the offers
    // and coverage that were already produced by this sourcing run.
    console.warn("Prospect discovery failed:", error instanceof Error ? error.message : error);
  }

  const evaluation = await recomputeOffersForItem(item.id);

  const okAdapters = coverage.filter((c) => c.status === "OK" || c.status === "PARTIAL").length;
  const failedAdapters = coverage.filter((c) => c.status === "FAILED").length;
  const partialAdapters = coverage.filter((c) => c.status === "PARTIAL").length;
  // An optional connector that is not configured (the B2B marketplace) does
  // not make a run "partial". Partial only applies when a configured source
  // failed or returned an error.
  const hasBlockingNotConfigured = coverage.some(
    (c) => c.status === "NOT_CONFIGURED" && c.adapter !== "B2B_MARKETPLACE",
  );
  const sessionStatus =
    okAdapters === 0 && failedAdapters > 0
      ? "FAILED"
      : failedAdapters > 0 ||
          partialAdapters > 0 ||
          hasBlockingNotConfigured ||
          okAdapters === 0
        ? "PARTIAL"
        : "COMPLETED";

  const summary = {
    // Raw listings checked and distinct supplier candidates. `suppliers` keeps
    // its historical key but now counts only suppliers with relevant product
    // evidence, so the dashboard cannot imply that unrelated pages are suppliers.
    rawResults: candidates.length,
    uniqueResults: uniqueCandidates.length,
    results: uniqueCandidates.length,
    offers: offerCount,
    suppliers: evidenceSupplierKeys.size,
    supplierCandidates: allSupplierKeys.size,
    suppliersWithEvidence: evidenceSupplierKeys.size,
    suppliersWithExactOrEquivalent: exactSupplierKeys.size,
    existingSupplierRecords: internalResultCount,
    exactMatches: matchCounts.exact,
    compatibleMatches: matchCounts.compatible,
    possibleMatches: matchCounts.possible,
    noMatchResults: matchCounts.none,
    unverifiedResults: matchCounts.unverified,
    rankableOffers: evaluation.ranked.filter((entry) => entry.evaluation.rankable).length,
    quantityNeeded: quantity,
    discoveryOnly,
    currency: evaluation.targetCurrency,
  };

  await db.searchSession.update({
    where: { id: session.id },
    data: {
      status: sessionStatus,
      completedAt: new Date(),
      sourcesJson: stringifyJson(coverage),
      summaryJson: stringifyJson(summary),
    },
  });

  // Determine sourcing status with honest labels
  // okAdapters and failedAdapters are already computed above (lines 517-518)
  let sourcingStatus: string;
  if (failedAdapters > 0) {
    sourcingStatus = "FAILED";
  } else if (discoveryOnly && uniqueCandidates.length > 0) {
    sourcingStatus = "LEADS_READY";
  } else if (offerCount > 0 && okAdapters > 0) {
    sourcingStatus = "SUPPLIER_FOUND_QUOTE_NEEDED";
  } else if (offerCount > 0) {
    sourcingStatus = "OPTIONS_READY";
  } else if (coverage.some((c) => c.status === "NOT_CONFIGURED" && c.adapter !== "B2B_MARKETPLACE")) {
    sourcingStatus = "NOT_CONFIGURED";
  } else {
    sourcingStatus = "NO_RESULTS";
  }

  await db.enquiryItem.update({
    where: { id: item.id },
    data: {
      sourcingStatus,
    },
  });

  const connectedSources = coverage.filter((c) => c.status === "OK" || c.status === "PARTIAL").length;
  return {
    sessionId: session.id,
    status: sessionStatus,
    coverage,
    results: uniqueCandidates.length,
    offers: offerCount,
    suppliers: evidenceSupplierKeys.size,
    message:
      discoveryOnly && uniqueCandidates.length > 0 ? `${uniqueCandidates.length} supplier leads saved for review.`
        : uniqueCandidates.length === 0
        ? "The search ran but returned no supplier listing to check. This does not prove that no supplier exists."
        : offerCount === 0
          ? `${uniqueCandidates.length} listing${uniqueCandidates.length === 1 ? "" : "s"} checked across ${connectedSources} source${connectedSources === 1 ? "" : "s"}; none states a public price. Request a quotation from these suppliers for a final price.`
          : `${evidenceSupplierKeys.size} supplier candidate${evidenceSupplierKeys.size === 1 ? "" : "s"} with relevant product evidence across ${connectedSources} source${connectedSources === 1 ? "" : "s"}.`,
  };
}

function evidenceNumber(value: string | null | undefined): number | null {
  if (!value) return null;
  const match = value.replace(/,/g, "").match(/-?\d+(?:\.\d+)?/);
  if (!match) return null;
  const parsed = Number(match[0]);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

export type ResearchPromotionResult = {
  runId: string | null;
  candidates: number;
  offers: number;
};

/**
 * Turns the outcome of an automatic deep-research run into the same commercial
 * records a one-pass search produces: search results, supplier offers, supplier
 * prospects and draft RFQs.
 *
 * Deep research previously stopped at ResearchCandidate rows, so an
 * automatically-researched line showed no offers and could not be quoted
 * without a second manual search. This closes that gap while keeping the
 * qualification decision (EXACT/COMPATIBLE/POSSIBLE) that research already made:
 * an unverified or conflicting candidate never becomes an offer.
 *
 * Idempotent per item: an existing offer for the same source URL is never
 * duplicated, so a resumed or retried run cannot double the offer list.
 */
export async function promoteResearchCandidatesToItem(
  itemId: string,
  runId?: string,
): Promise<ResearchPromotionResult> {
  const item = await db.enquiryItem.findUnique({ where: { id: itemId }, include: { enquiry: true } });
  if (!item) return { runId: null, candidates: 0, offers: 0 };
  // A live run is promoted before it is marked terminal, so an explicit runId
  // is accepted as well as the latest finished run.
  const run = runId
    ? await db.researchRun.findFirst({
        where: { id: runId, enquiryItemId: itemId },
        include: { candidates: true, evidence: true },
      })
    : await db.researchRun.findFirst({
        where: {
          enquiryItemId: itemId,
          status: { in: ["COMPLETED", "PARTIAL", "PARTIAL_BUDGET_EXHAUSTED", "CANCELLED"] },
        },
        orderBy: { createdAt: "desc" },
        include: { candidates: true, evidence: true },
      });
  if (!run) return { runId: null, candidates: 0, offers: 0 };

  const evidenceByCandidate = new Map<string, typeof run.evidence>();
  for (const claim of run.evidence) {
    if (!claim.candidateId) continue;
    const list = evidenceByCandidate.get(claim.candidateId) ?? [];
    list.push(claim);
    evidenceByCandidate.set(claim.candidateId, list);
  }

  const candidates: SourcingCandidate[] = [];
  const prepared: Array<{ candidate: SourcingCandidate; matchStatus: string; confidence: number }> = [];
  for (const row of run.candidates) {
    if (row.status === "IRRELEVANT") continue;
    if (!["EXACT", "COMPATIBLE", "POSSIBLE"].includes(row.matchStatus)) continue;
    const sourceUrl = row.website ?? (row.domain ? `https://${row.domain}` : null);
    if (!sourceUrl && !row.supplierId) continue;
    const claims = (evidenceByCandidate.get(row.id) ?? []).sort((a, b) =>
      a.retrievedAt.getTime() - b.retrievedAt.getTime() || a.createdAt.getTime() - b.createdAt.getTime(),
    );
    const latest = (field: string) => claims.findLast((claim) => claim.field === field && claim.extractionMethod !== "AI");
    const specifications: Record<string, string> = {};
    for (const claim of claims) {
      if (!claim.value || claim.extractionMethod === "AI") continue;
      if (!["material", "size", "grade", "pressureRating", "schedule", "standard", "brand", "finish"].includes(claim.field)) continue;
      specifications[claim.field] = claim.value;
    }
    const priceClaim = latest("unitPrice");
    const unitPrice = evidenceNumber(priceClaim?.value);
    const currency = priceClaim && claims.findLast((claim) =>
      claim.field === "currency" && claim.extractionMethod !== "AI" && claim.sourceUrl === priceClaim.sourceUrl &&
      claim.retrievedAt.getTime() === priceClaim.retrievedAt.getTime(),
    )?.value;
    const candidate: SourcingCandidate = {
      adapter: "DEEP_RESEARCH",
      sourceUrl,
      supplierId: row.supplierId,
      supplierName: row.canonicalName,
      title: row.description ?? row.canonicalName,
      snippet: claims.find((claim) => claim.excerpt)?.excerpt ?? null,
      unitPrice,
      currency: unitPrice != null ? currency : null,
      moq: evidenceNumber(latest("moq")?.value),
      availability: latest("availability")?.value,
      leadTimeDays: evidenceNumber(latest("leadTimeDays")?.value),
      evidence: {
        specifications,
        researchRunId: run.id,
        researchCandidateId: row.id,
        qualification: parseJson<Record<string, unknown>>(row.matchJson, {}),
        priceSource: unitPrice != null ? "Published research evidence" : "No public price",
        priceEvidenceUrl: unitPrice != null ? priceClaim?.sourceUrl : null,
      },
      retrievedAt: (unitPrice != null ? priceClaim?.retrievedAt : claims.at(-1)?.retrievedAt) ?? run.startedAt,
    };
    candidates.push(candidate);
    prepared.push({ candidate, matchStatus: row.matchStatus, confidence: row.confidence });
  }

  if (prepared.length === 0) return { runId: run.id, candidates: 0, offers: 0 };

  const session = await db.searchSession.create({
    data: { enquiryItemId: item.id, status: "COMPLETED", completedAt: new Date() },
  });
  const existingOffers = await db.supplierOffer.findMany({
    where: { enquiryItemId: item.id },
    select: { sourceUrl: true, supplierId: true },
  });
  const existingUrls = new Set(existingOffers.map((offer) => normalizedSourceUrl(offer.sourceUrl)).filter(Boolean));
  const existingSupplierIds = new Set(existingOffers.map((offer) => offer.supplierId).filter((id): id is string => Boolean(id)));

  let offers = 0;
  for (const { candidate, matchStatus, confidence } of prepared) {
    const key = normalizedSourceUrl(candidate.sourceUrl);
    if (key && existingUrls.has(key)) continue;
    if (candidate.supplierId && existingSupplierIds.has(candidate.supplierId) && candidate.unitPrice == null) continue;

    const result = await db.searchResult.create({
      data: {
        sessionId: session.id,
        adapter: candidate.adapter,
        sourceUrl: candidate.sourceUrl ?? null,
        supplierId: candidate.supplierId ?? null,
        supplierName: candidate.supplierName,
        title: candidate.title.slice(0, 300),
        snippet: candidate.snippet?.slice(0, 1200) ?? null,
        priceText: candidate.unitPrice != null ? `${candidate.currency ?? ""} ${candidate.unitPrice}`.trim() : null,
        currency: candidate.currency ?? null,
        moq: candidate.moq ?? null,
        availability: candidate.availability ?? null,
        evidenceJson: stringifyJson({ ...(candidate.evidence ?? {}), quantityNeeded: item.quantityToSource }),
        matchStatus,
        confidence: Math.round(confidence * 100) / 100,
        retrievedAt: candidate.retrievedAt,
        isDemo: false,
      },
    });
    const status = candidate.unitPrice == null || candidate.unitPrice <= 0
      ? "LEAD"
      : matchStatus === "EXACT" || matchStatus === "EQUIVALENT"
        ? "VERIFIED"
        : matchStatus === "POSSIBLE"
          ? "POSSIBLE_MATCH"
          : "LISTING_FOUND";

    await db.supplierOffer.create({
      data: {
        enquiryItemId: item.id,
        supplierId: candidate.supplierId ?? null,
        supplierName: candidate.supplierName,
        searchResultId: result.id,
        productTitle: candidate.title.slice(0, 300),
        matchStatus,
        unitPrice: candidate.unitPrice != null && candidate.unitPrice > 0 ? candidate.unitPrice : null,
        currency: candidate.currency ?? null,
        quantityAvailable: null,
        moq: candidate.moq ?? null,
        shippingCost: null,
        otherCharges: null,
        taxes: null,
        leadTimeDays: candidate.leadTimeDays ?? null,
        deliveryLocation: null,
        validityDate: null,
        status,
        sourceType: "PUBLIC_WEB",
        sourceUrl: candidate.sourceUrl ?? null,
        quotedAt: candidate.retrievedAt,
        // A published listing price is not a supplier quote: it is partial
        // commercial evidence that still needs freight, tax and unit review.
        verificationStatus: candidate.unitPrice != null ? "PARTIAL" : "UNVERIFIED",
        offeredSpecJson: stringifyJson(candidate.evidence?.specifications ?? {}),
        evidenceJson: stringifyJson({
          specifications: candidate.evidence?.specifications ?? null,
          researchRunId: run.id,
          priceSource: candidate.evidence?.priceSource,
          priceEvidenceUrl: candidate.evidence?.priceEvidenceUrl,
        }),
        isDemo: false,
      },
    });
    offers += 1;
  }

  // Draft RFQs only for businesses that actually look relevant, through the
  // existing contact/do-not-contact approval path. Research summaries are
  // not independent exact-listing proof and cannot grant auto-send authority.
  try {
    await upsertProspectsAndDraftRfqs(item, candidates);
  } catch (error) {
    console.warn(
      "Draft RFQ preparation after research failed:",
      error instanceof Error ? error.message : error,
    );
  }

  await recomputeOffersForItem(item.id);
  const totalOffers = await db.supplierOffer.count({ where: { enquiryItemId: item.id } });
  // Determine sourcing status with honest labels
  let sourcingStatus: string;
  if (totalOffers > 0 && run.status === "COMPLETED") {
    sourcingStatus = "SUPPLIER_FOUND_QUOTE_NEEDED";
  } else if (totalOffers > 0) {
    sourcingStatus = "OPTIONS_READY";
  } else if (run.status === "FAILED") {
    sourcingStatus = "FAILED";
  } else if (run.status === "NOT_CONFIGURED" || run.status === "PARTIAL_BUDGET_EXHAUSTED") {
    sourcingStatus = "NOT_CONFIGURED";
  } else {
    sourcingStatus = "NO_RESULTS";
  }

  await db.enquiryItem.update({
    where: { id: item.id },
    data: {
      sourcingStatus,
    },
  });
  if (totalOffers > 0) {
    // Same human-review gate the one-pass search uses: offers do not become a
    // supplier selection without the owner's approval.
    const { ensureSourcingApproval } = await import("../workflow/approvals");
    await ensureSourcingApproval(item.id).catch((error: unknown) => {
      console.warn(
        "Sourcing approval could not be created:",
        error instanceof Error ? error.message : error,
      );
    });
  }
  return { runId: run.id, candidates: prepared.length, offers };
}
