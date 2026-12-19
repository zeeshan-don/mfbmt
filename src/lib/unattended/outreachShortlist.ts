/** The automatic per-enquiry tender limit is intentionally independent of search breadth. */
export const MAX_AUTOMATIC_SUPPLIERS_PER_ITEM = 3;

export function normalizeOutreachEmail(value: unknown): string | null {
  const email = typeof value === "string" ? value.trim().toLowerCase() : "";
  return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) ? email : null;
}

export function supplierOutreachAddress(primary: unknown, contacts: readonly { email: unknown }[]): string | null {
  return normalizeOutreachEmail(primary) ?? contacts.map((contact) => normalizeOutreachEmail(contact.email)).find(Boolean) ?? null;
}

function host(value: unknown): string | null {
  if (typeof value !== "string" || !value) return null;
  try {
    const url = new URL(value.includes("://") ? value : `https://${value}`);
    if (!["https:", "http:"].includes(url.protocol) || url.username || url.password) return null;
    return url.hostname.replace(/^www\./, "").toLowerCase();
  } catch {
    return null;
  }
}

export function verifiedPageKey(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    if (!["https:","http:"].includes(url.protocol) || url.username || url.password || url.port) return null;
    return host(value) + url.pathname.replace(/\/$/, "") + url.search;
  } catch { return null; }
}

function atOrBelow(domain: string, parent: string): boolean {
  return domain === parent || domain.endsWith(`.${parent}`);
}

export function hasOfficialOutreachContact(input: {
  supplierWebsite: unknown;
  supplierDomain: unknown;
  email: string;
  capabilityUrl: unknown;
  contact: {
    hasPublicEmail?: unknown;
    contactCheckStatus?: unknown;
    verificationStatus?: unknown;
    officialContactUrl?: unknown;
    sourceUrl?: unknown;
    verifiedEmail?: unknown;
    pages?: unknown;
  } | null | undefined;
}): boolean {
  const site = host(input.supplierDomain) ?? host(input.supplierWebsite);
  const productSite = host(input.capabilityUrl);
  const contactSite = host(input.contact?.officialContactUrl ?? input.contact?.sourceUrl);
  const emailSite = normalizeOutreachEmail(input.email)?.split("@")[1];
  const key = verifiedPageKey(input.contact?.officialContactUrl);
  const address = normalizeOutreachEmail(input.email);
  const observed = key && Array.isArray(input.contact?.pages) && input.contact.pages.some((page) =>
    page && page.status === "PUBLIC_PAGE" && verifiedPageKey(page.sourceUrl) === key &&
    Array.isArray(page.emails) && page.emails.some((email: unknown) => normalizeOutreachEmail(email) === address),
  );
  return Boolean(site && productSite && contactSite && emailSite && observed &&
    normalizeOutreachEmail(input.contact?.verifiedEmail) === address &&
    input.contact?.hasPublicEmail === true && input.contact.contactCheckStatus === "CHECKED" &&
    input.contact.verificationStatus === "VERIFIED_PUBLIC_EMAIL" &&
    atOrBelow(productSite, site) && atOrBelow(contactSite, site) && atOrBelow(emailSite, site));
}

export type OutreachCandidate = {
  supplierId: string;
  email: string;
  /** Qualified first-party or tenant-owned capability, never a directory or review-only lead. */
  specificCapability: boolean;
  confirmedSpecCount: number;
  ownedCatalog: boolean;
  officialSite: boolean;
  verifiedIdentity: boolean;
  respondedToComparableRfq: boolean;
  relevanceScore: number;
};

export type PriorOutreachSlot = { supplierId: string; email: string; active: boolean };

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Only verifiable capability/identity/history before RFQ; no predicted price, quality or delivery. */
export function compareOutreachCandidates(a: OutreachCandidate, b: OutreachCandidate): number {
  return Number(b.specificCapability) - Number(a.specificCapability) ||
    b.confirmedSpecCount - a.confirmedSpecCount ||
    Number(b.respondedToComparableRfq) - Number(a.respondedToComparableRfq) ||
    Number(b.verifiedIdentity) - Number(a.verifiedIdentity) ||
    Number(b.officialSite) - Number(a.officialSite) ||
    Number(b.ownedCatalog) - Number(a.ownedCatalog) ||
    b.relevanceScore - a.relevanceScore ||
    compareText(a.email, b.email) ||
    compareText(a.supplierId, b.supplierId);
}

export function shortlistOutreach<T extends OutreachCandidate>(candidates: readonly T[], reserved: readonly PriorOutreachSlot[], requestedLimit = MAX_AUTOMATIC_SUPPLIERS_PER_ITEM): T[] {
  // Keep the originally contacted counterpart even if fresh search would rank another higher.
  const previousById = new Map(reserved.map((slot) => [slot.supplierId, slot]));
  const previousEmails = new Set(reserved.map((slot) => slot.email));
  const limit = Number.isFinite(requestedLimit) ? Math.max(0, Math.min(MAX_AUTOMATIC_SUPPLIERS_PER_ITEM, Math.trunc(requestedLimit))) : MAX_AUTOMATIC_SUPPLIERS_PER_ITEM;
  let available = Math.max(0, limit - previousById.size);
  const seenIds = new Set<string>();
  const seenEmails = new Set<string>();
  const selected: T[] = [];
  for (const candidate of [...candidates].sort(compareOutreachCandidates)) {
    if (seenIds.has(candidate.supplierId) || seenEmails.has(candidate.email)) continue;
    const previous = previousById.get(candidate.supplierId);
    if (previous) {
      if (!previous.active || previous.email !== candidate.email) continue;
    } else {
      if (available === 0 || previousEmails.has(candidate.email)) continue;
      available -= 1;
    }
    seenIds.add(candidate.supplierId);
    seenEmails.add(candidate.email);
    selected.push(candidate);
  }
  return selected;
}
