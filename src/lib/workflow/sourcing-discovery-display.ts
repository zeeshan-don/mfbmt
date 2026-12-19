import { parseJson } from "../json";

export type DiscoveryDisplayRow = {
  enquiryItemId: string;
  status: string;
  resultJson: string;
  updatedAt: Date;
};

export function discoveryDisplay(row: DiscoveryDisplayRow | undefined) {
  if (!row) return null;
  const data = parseJson<{ action?: string; reason?: string; qualified?: unknown[] }>(row.resultJson, {});
  const qualified = Array.isArray(data?.qualified) ? data.qualified.length : 0;
  if (row.status === "DONE") {
    if (data?.action === "NONE") return { label: "Covered by stock", tone: "ok" as const, qualified };
    if (qualified > 0) return { label: "Supplier leads found", tone: "ok" as const, qualified };
    return { label: "No qualifying suppliers", tone: "warn" as const, qualified };
  }
  if (row.status === "FAILED") return { label: "Supplier search failed", tone: "warn" as const, qualified: 0 };
  if (row.status === "SKIPPED") return { label: "Sourcing skipped", tone: "warn" as const, qualified: 0 };
  return { label: row.status === "RUNNING" ? "Automatic sourcing running" : "Automatic sourcing pending", tone: "neutral" as const, qualified: 0 };
}

export function discoverySummary(rows: DiscoveryDisplayRow[]) {
  return {
    checked: rows.filter((row) => row.status === "DONE").length,
    leads: rows.filter((row) => discoveryDisplay(row)?.qualified).length,
    noMatch: rows.filter((row) => discoveryDisplay(row)?.label === "No qualifying suppliers").length,
    skipped: rows.filter((row) => row.status === "SKIPPED").length,
    failed: rows.filter((row) => row.status === "FAILED").length,
    waiting: rows.filter((row) => row.status === "PENDING" || row.status === "RUNNING").length,
  };
}

export function publicLeadUrl(raw: string | null): string | null {
  if (!raw) return null;
  try {
    const u = new URL(raw);
    if (!(u.protocol === "https:" || u.protocol === "http:") || u.username || u.password ||
      !u.hostname.includes(".") || /^[0-9.]+$/.test(u.hostname) ||
      /\.(local|internal|localhost|lan)$/i.test(u.hostname)) return null;
    u.search = "";
    u.hash = "";
    return u.toString();
  } catch { return null; }
}

export function providerOutcomeLabel(outcome: string | null | undefined) {
  if (outcome === "PARTIAL") return "Web search incomplete; some results may have been checked";
  if (outcome === "EMPTY" || outcome === "NO_RESULTS") return "Web search returned no usable results";
  if (outcome === "RATE_LIMITED") return "Web search rate limited";
  if (outcome === "FAILED") return "Web search failed";
  if (outcome === "SKIPPED" || outcome === "NOT_CONFIGURED") return "Web search unavailable";
  return null;
}

export type SupplierContactStatusEvidence = {
  contactCheckStatus?: string | null;
  siteStatus?: string | null;
  hasContactForm?: boolean | null;
  hasPublicPhone?: boolean | null;
  hasPublishedReviewEmail?: boolean | null;
  hasPublicEmail?: boolean | null;
};

export function supplierContactStatusLabel(e: SupplierContactStatusEvidence) {
  const alternatives = [e.hasContactForm ? "contact form" : "", e.hasPublicPhone ? "phone" : ""].filter(Boolean).join(" and ");
  const extra = alternatives ? "; published " + alternatives + " available" : "";
  if (e.hasPublicEmail) return "Public email recorded" + extra;
  if (e.hasPublishedReviewEmail) return "Published email needs verification" + extra;
  if (["INACCESSIBLE", "BLOCKED", "ROBOTS"].includes(e.siteStatus ?? "")) {
    return "Official website could not be fully checked" + extra;
  }
  if (e.contactCheckStatus === "NOT_CHECKED" || e.siteStatus === "NOT_CHECKED") return "Official contact pages not checked yet" + extra;
  if (e.contactCheckStatus === "INCOMPLETE") return "Public contact check incomplete" + extra;
  if (e.contactCheckStatus === "CHECKED") return "No public email found on the pages checked" + extra;
  return "Public email not verified yet" + extra;
}

export function officialContactPageUrl(catalogue: string | null, contact: string | null) {
  const safeCatalogue = publicLeadUrl(catalogue);
  const safeContact = publicLeadUrl(contact);
  if (!safeCatalogue || !safeContact || safeCatalogue === safeContact) return null;
  const host = (url: string) => new URL(url).hostname.replace(/^www\d*\./, "").replace(/\.$/, "");
  return host(safeCatalogue) === host(safeContact) ? safeContact : null;
}
