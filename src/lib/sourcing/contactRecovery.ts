import { extractPublicContacts, normalizeDomain } from "./contacts";
import { isSafePublicUrl } from "./pages";

export type OfficialContactCheckStatus = "NOT_CHECKED" | "CHECKED" | "INCOMPLETE";
export type OfficialContactSiteStatus = "NOT_CHECKED" | "OK" | "INACCESSIBLE" | "BLOCKED" | "ROBOTS";

type PublicHtml = { ok: true; text: string; html: string; status: "OK"; finalUrl: string; links: string[] };
type PublicFetch = PublicHtml | { ok: false; status: string; note?: string };
type PageProvenance = { sourceUrl: string; retrievedAt: string; status: "PUBLIC_PAGE"; emails: string[]; phones: string[] };
export type OfficialContacts = {
  emails: string[];
  /** Explicitly published on the first-party site, but not safe for unattended email. */
  observedUnverifiedEmails: string[];
  phones: string[];
  contactLinks: string[];
  emailSourceUrls: Record<string, string>;
  sourceUrl: string | null;
  retrievedAt: string | null;
  provenance: "PUBLIC_PAGE_ENRICHMENT" | "NOT_CHECKED";
  siteStatus: OfficialContactSiteStatus;
  contactCheckStatus: OfficialContactCheckStatus;
  hasContactForm: boolean;
  pagesFetched: number;
  pageAttempts: number;
};

export function uncheckedOfficialContacts(sourceUrl?: string | null): OfficialContacts {
  return {
    emails: [], observedUnverifiedEmails: [], phones: [], contactLinks: [], emailSourceUrls: {},
    sourceUrl: sourceUrl ?? null, retrievedAt: null, provenance: "NOT_CHECKED", siteStatus: "NOT_CHECKED",
    contactCheckStatus: "NOT_CHECKED", hasContactForm: false, pagesFetched: 0, pageAttempts: 0,
  };
}

const CONTACT = /contact|reach[-_/\s]*us|get[-_/\s]*in[-_/\s]*touch/i;
const SALES = /\bsales\b|request[-_/\s]*(?:a[-_/\s]*)?quote|get[-_/\s]*(?:a[-_/\s]*)?quote|\brfq\b|enquir|inquir/i;
const ABOUT = /about|company[-_/\s]*profile/i;
const SYSTEM_MAILBOX = /^(?:no[-_.]?reply|do[-_.]?not[-_.]?reply|abuse|privacy|gdpr|dpo|legal|webmaster|careers|hr|jobs|support|unsubscribe|security)(?:$|[._+-])/i;
const SALES_MAILBOX = /^(?:sales|rfq|quotes?|quotation[s]?|enquir(?:y|ies)|inquir(?:y|ies)|tender[s]?|commercial|exports?)(?:$|[._+-])/i;

function decodePublicHtml(value: string): string {
  return value.replace(/&(?:amp|commat|period|nbsp|quot|apos|#\d{1,6}|#x[0-9a-f]{1,6});/gi, (match) => {
    const token = match.slice(1, -1).toLowerCase();
    if (token.startsWith("#")) {
      const n = token.startsWith("#x") ? parseInt(token.slice(2), 16) : parseInt(token.slice(1), 10);
      return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : match;
    }
    return ({ amp: "&", commat: "@", period: ".", nbsp: " ", quot: '"', apos: "'" } as Record<string, string>)[token] ?? match;
  });
}

function pageUrl(raw: string, source: string, host: string, secondary = false): string | null {
  try {
    const u = new URL(decodePublicHtml(raw), source);
    if (!isSafePublicUrl(u.toString()) || normalizeDomain(u.toString()) !== host) return null;
    u.hash = "";
    if (secondary) u.search = "";
    return u.href;
  } catch { return null; }
}

function pathPriority(value: string): number {
  return CONTACT.test(value) ? 0 : SALES.test(value) ? 1 : ABOUT.test(value) ? 3 : 9;
}

/** An href can be innocuously named (e.g. /reach-us or /en/page/19); the actual
 * public anchor text is sometimes the only indication it is a contact page. */
function contactRoutes(page: PublicHtml, host: string): Array<{ url: string; priority: number }> {
  const best = new Map<string, number>();
  function add(raw: string, label = "") {
    const path = pageUrl(raw, page.finalUrl, host, true);
    if (!path) return;
    const u = new URL(path);
    const priority = Math.min(pathPriority(u.pathname), pathPriority(label));
    if (priority >= 9 || u.pathname === "/") return;
    if (!best.has(path) || priority < best.get(path)!) best.set(path, priority);
  }
  for (const href of page.links.slice(0, 100)) add(href);
  for (const match of page.html.matchAll(/<a\b[^>]*?\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))[^>]*>([\s\S]*?)<\/a\s*>/gi)) {
    add(match[1] ?? match[2] ?? match[3] ?? "", decodePublicHtml(match[4].replace(/<[^>]*>/g, " ")).slice(0, 160));
  }
  return [...best].map(([url, priority]) => ({ url, priority })).sort((a, b) => a.priority - b.priority);
}

function hasPublicContactForm(html: string, url: string): boolean {
  const contactPage = pathPriority(new URL(url).pathname) <= 1;
  return [...html.matchAll(/<form\b[\s\S]*?<\/form\s*>/gi)].some(([form]) => {
    const messageField = /<textarea\b|\b(?:name|id)\s*=\s*["'](?:message|enquiry|inquiry)["']/i.test(form);
    const emailField = /(?:type|name)\s*=\s*["']?e-?mail\b/i.test(form);
    return messageField && (contactPage || emailField || /contact|enquir|inquir|\brfq\b/i.test(form));
  });
}

function isOfficialBusinessMailbox(email: string, host: string): boolean {
  const [, domain] = email.split("@");
  const normalized = normalizeDomain(domain);
  return normalized === host || Boolean(normalized?.endsWith("." + host));
}

function mailboxOrder(email: string) {
  const local = email.split("@", 1)[0];
  if (SALES_MAILBOX.test(local)) return 0;
  if (/^(?:info|contact|office|hello)(?:$|[._+-])/i.test(local)) return 1;
  return 2;
}

function chooseBestAddressSource(old: string | undefined, source: string) {
  return !old || pathPriority(new URL(source).pathname) < pathPriority(new URL(old).pathname);
}

/**
 * Inspect only a bounded set of public first-party pages. A missing email
 * from a snippet or a blocked page is never proof that no email was published.
 * The caller supplies the existing SSRF-, robots-, and timeout-safe fetcher.
 */
export async function recoverOfficialSupplierContacts(sourceUrl: string, fetchPage: (url: string) => Promise<PublicFetch>, options: {
  firstPage?: PublicHtml;
  maxPages?: number;
} = {}): Promise<{ publicContacts: OfficialContacts; contactProvenance: PageProvenance[] }> {
  const normalizedHost = normalizeDomain(sourceUrl);
  if (!normalizedHost || !isSafePublicUrl(sourceUrl)) return { publicContacts: uncheckedOfficialContacts(sourceUrl), contactProvenance: [] };
  const host: string = normalizedHost;
  const initial = pageUrl(sourceUrl, sourceUrl, host);
  const origin = new URL(sourceUrl).origin;
  const maxPages = Math.max(1, Math.min(3, options.maxPages ?? 3));
  const pending = new Map<string, number>();
  const seen = new Set<string>();
  const publishedEmails = new Set<string>();
  const verifiedEmails = new Set<string>();
  const phones = new Set<string>();
  const routes = new Set<string>();
  const emailSourceUrls: Record<string, string> = Object.create(null);
  const provenance: PageProvenance[] = [];
  let failure: OfficialContactSiteStatus | null = null;
  let hasContactForm = false;
  let fallbackAdded = false;

  const enqueue = (url: string, priority: number) => {
    if (seen.has(url)) return;
    if (!pending.has(url) || pending.get(url)! > priority) pending.set(url, priority);
  };
  function inspect(page: PublicHtml) {
    const finalUrl = pageUrl(page.finalUrl, sourceUrl, host);
    if (!finalUrl) {
      failure = failure ?? "INACCESSIBLE";
      return;
    }
    // A redirected canonical /contact URL must not get fetched a second time.
    const canonical = pageUrl(finalUrl, sourceUrl, host, true);
    if (canonical) { seen.add(canonical); pending.delete(canonical); }
    const visibleHtml = decodePublicHtml(page.html);
    const parsed = extractPublicContacts(decodePublicHtml(page.text), finalUrl, page.links, visibleHtml);
    const emails = parsed.emails.filter((email) => !SYSTEM_MAILBOX.test(email.split("@", 1)[0]));
    // Do not promote bare dimension strings to telephone routes. Preserve
    // numbers with an observable phone label or an explicit telephone link.
    const phoneNumbers = parsed.phones.filter((phone) => {
      const normalized = phone.replace(/\D/g, "");
      return phone.trim().startsWith("+") || /tel:|telephone|phone|whatsapp|call us/i.test(page.html) &&
        (page.text.replace(/\D/g, "").includes(normalized) || /tel:/i.test(page.html));
    });
    for (const email of emails) {
      publishedEmails.add(email);
      if (isOfficialBusinessMailbox(email, host)) verifiedEmails.add(email);
      if (chooseBestAddressSource(emailSourceUrls[email], finalUrl)) emailSourceUrls[email] = finalUrl;
    }
    for (const phone of phoneNumbers) phones.add(phone);
    for (const route of contactRoutes(page, host)) {
      routes.add(route.url);
      enqueue(route.url, route.priority);
    }
    if (hasPublicContactForm(visibleHtml, finalUrl)) {
      hasContactForm = true;
      if (canonical) routes.add(canonical);
    }
    provenance.push({ sourceUrl: finalUrl, retrievedAt: parsed.retrievedAt.toISOString(), status: "PUBLIC_PAGE", emails, phones: phoneNumbers });
  }

  if (initial) enqueue(initial, -1);
  // Prefer a discovered first-party Contact, Sales or About/Profile route
  // to an unobserved homepage fallback within the same three-page budget.
  enqueue(origin + "/", 4);
  if (options.firstPage) {
    if (initial) { seen.add(initial); pending.delete(initial); }
    inspect(options.firstPage);
  }
  let pageAttempts = options.firstPage ? 1 : 0;
  while (pageAttempts < maxPages) {
    if ([...verifiedEmails].some((address) => mailboxOrder(address) === 0)) break;
    if (pending.size === 0 && !fallbackAdded && publishedEmails.size === 0 && provenance.length > 0) {
      // Common official navigation route; this is only a fetch attempt, not an
      // invented supplier address and not a surfaced URL unless it was read.
      fallbackAdded = true;
      enqueue(origin + "/contact", 4);
    }
    const next = [...pending].sort((a, b) => a[1] - b[1])[0]?.[0];
    if (!next) break;
    pending.delete(next);
    seen.add(next);
    pageAttempts += 1;
    const page = await fetchPage(next).catch((): PublicFetch => ({ ok: false, status: "FAILED" }));
    if (!page.ok) {
      if (page.status === "ROBOTS_DISALLOWED") failure = "ROBOTS";
      else if (failure !== "ROBOTS" && /\bHTTP (?:401|403|429)\b/i.test(page.note ?? "")) failure = "BLOCKED";
      else if (!failure && !/\bHTTP (?:404|410)\b/i.test(page.note ?? "")) failure = "INACCESSIBLE";
      continue;
    }
    inspect(page);
  }

  const emails = [...verifiedEmails].sort((a, b) => mailboxOrder(a) - mailboxOrder(b)).slice(0, 12);
  const observedUnverifiedEmails = [...publishedEmails].filter((email) => !verifiedEmails.has(email)).sort((a, b) => mailboxOrder(a) - mailboxOrder(b)).slice(0, 12);
  const requestedContactNotChecked = [...pending.values()].some((priority) => priority <= 1);
  const contactCheckStatus = emails.length > 0 || (!failure && !requestedContactNotChecked && provenance.length > 0) ? "CHECKED" : "INCOMPLETE";
  return {
    publicContacts: {
      emails,
      observedUnverifiedEmails,
      phones: [...phones].slice(0, 12),
      contactLinks: [...routes].slice(0, 8),
      emailSourceUrls,
      sourceUrl: initial,
      retrievedAt: provenance[0]?.retrievedAt ?? null,
      provenance: "PUBLIC_PAGE_ENRICHMENT",
      siteStatus: provenance.length && !failure ? "OK" : failure ?? "INACCESSIBLE",
      contactCheckStatus,
      hasContactForm,
      pagesFetched: provenance.length,
      pageAttempts,
    },
    contactProvenance: provenance,
  };
}
