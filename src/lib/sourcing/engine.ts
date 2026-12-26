import { parseJson } from "../json";
import { matchProduct } from "../inventory/matching";
import { parseFastenerSpec } from "../fasteners/spec";
import { industrialSpecFromFields } from "../catalog/industrialSpec";

import type { SourcingCandidate } from "./types";

import { normalizeDomain } from "./contacts";

import { directoryHostOf } from "./classification";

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
