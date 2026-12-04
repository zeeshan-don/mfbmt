import type { SourcingCandidate } from "./types";

/**
 * Explainable match reporting for the sourcing dashboard.
 *
 * The database keeps the existing deterministic match statuses
 * (EXACT | EQUIVALENT | POSSIBLE | INSUFFICIENT | NO_MATCH). This module maps
 * them to business-readable buckets without changing stored values:
 *
 *   EXACT       every required attribute matched
  *   COMPATIBLE    plausible technical match with no known critical conflict
 *                 (including an owner-approved substitution)
 *   POSSIBLE      the supplier looks relevant but required specifications are unknown
 *   INSUFFICIENT  a required specification is known to be ambiguous and cannot decide
 *   NONE          a known incompatible specification
 *   UNVERIFIED    there was not enough evidence to judge
 */
export type MatchBucket = "EXACT" | "COMPATIBLE" | "POSSIBLE" | "NONE" | "UNVERIFIED";

export const MATCH_BUCKET_LABELS: Record<MatchBucket, string> = {
  EXACT: "Exact product match",
  COMPATIBLE: "Compatible match",
  POSSIBLE: "Possible match",
  NONE: "No match",
  UNVERIFIED: "Unverified",
};

export function matchBucket(status: string | null | undefined): MatchBucket {
  switch ((status ?? "").toUpperCase()) {
    case "EXACT":
      return "EXACT";
    case "EQUIVALENT":
    case "POSSIBLE":
      return "COMPATIBLE";
    case "INSUFFICIENT":
      return "POSSIBLE";
    case "NO_MATCH":
      return "NONE";
    default:
      return "UNVERIFIED";
  }
}

export type MatchSummary = {
  exact: number;
  compatible: number;
  possible: number;
  none: number;
  unverified: number;
};

export function summarizeMatches(statuses: Array<string | null | undefined>): MatchSummary {
  const summary: MatchSummary = { exact: 0, compatible: 0, possible: 0, none: 0, unverified: 0 };
  for (const status of statuses) {
    const bucket = matchBucket(status);
    if (bucket === "EXACT") summary.exact += 1;
    else if (bucket === "COMPATIBLE") summary.compatible += 1;
    else if (bucket === "POSSIBLE") summary.possible += 1;
    else if (bucket === "NONE") summary.none += 1;
    else summary.unverified += 1;
  }
  return summary;
}

/**
 * B2B directories and marketplaces host many independent businesses behind one
 * domain. A listing is a storefront, not the platform, so these hosts must not
 * be used as the supplier's own domain/identity.
 */
export const DIRECTORY_HOST_PATTERN =
  /(?:^|\.)(?:alibaba|1688|indiamart|made-in-china|tradeindia|thomasnet|europages|globalsources|exportersindia|ec21|tradekey|go4worldbusiness|yellowpages|amazon|ebay)\.[a-z]{2,}(?:\.[a-z]{2,})?$/i;

export function hostnameOf(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    return new URL(url).hostname.replace(/^www\./i, "").toLowerCase();
  } catch {
    return null;
  }
}

/** The platform host when the URL is a directory/marketplace listing page. */
export function directoryHostOf(url: string | null | undefined): string | null {
  const host = hostnameOf(url);
  return host && DIRECTORY_HOST_PATTERN.test(host) ? host : null;
}

function slugify(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
}

/**
 * A stable supplier identity: recorded supplier id, website domain, or name.
 *
 * For a directory listing the identity is the individual business, derived
 * from its merchant name and, when the name is only the platform, its listing
 * path. Two sellers on the same marketplace therefore stay two suppliers, and
 * one seller's several listings collapse to one seller.
 */
export function supplierIdentity(candidate: Pick<SourcingCandidate, "supplierId" | "supplierName" | "sourceUrl">): string {
  if (candidate.supplierId) return `supplier:${candidate.supplierId}`;
  const host = hostnameOf(candidate.sourceUrl);
  if (host) {
    if (DIRECTORY_HOST_PATTERN.test(host)) {
      const name = candidate.supplierName.trim().toLowerCase();
      if (name && name !== host && !DIRECTORY_HOST_PATTERN.test(name)) {
        return `directory:${host}:${slugify(candidate.supplierName)}`;
      }
      try {
        const path = new URL(candidate.sourceUrl as string).pathname.replace(/\/+$/, "");
        return `directory:${host}:${slugify(path) || "listing"}`;
      } catch {
        return `directory:${host}:${slugify(candidate.supplierName)}`;
      }
    }
    return `domain:${host}`;
  }
  return `name:${candidate.supplierName.trim().toLowerCase()}`;
}

/** Source URL without query/fragment noise, so mirrors and trackers collapse. */
export function normalizedSourceUrl(url: string | null | undefined): string {
  if (!url) return "";
  try {
    const parsed = new URL(url);
    return `${parsed.protocol}//${parsed.hostname.replace(/^www\./i, "").toLowerCase()}${parsed.pathname.replace(/\/+$/, "")}`;
  } catch {
    return url.trim().toLowerCase().replace(/\/+$/, "");
  }
}
