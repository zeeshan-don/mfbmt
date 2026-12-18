/**
 * Deterministic extraction of public business contacts from a fetched public
 * page. Nothing is inferred: an address or phone is recorded only if visible.
 * The caller must already have applied robots.txt, SSRF and size checks.
 */
export type PublicContacts = {
  emails: string[];
  phones: string[];
  contactLinks: string[];
  sourceUrl: string;
  retrievedAt: Date;
};

const EMAIL_TOKEN = /[A-Z0-9._%+-]+@[A-Z0-9.-]+/gi;
const PHONE = /(?:\+?\d[\d\s().-]{7,}\d)/g;
const MAILTO_URI = /mailto:[^"'<>\s]+/gi;
const BARE_EMAIL = /^[a-z0-9_%+-]+(?:\.[a-z0-9_%+-]+)*@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;

export function normalizeDomain(raw: string | null | undefined): string | null {
  if (!raw) return null;
  try {
    const url = new URL(raw.includes("://") ? raw : `https://${raw}`);
    const host = url.hostname.toLowerCase().replace(/^www\./, "").replace(/\.$/, "");
    return host.includes(".") ? host : null;
  } catch {
    return null;
  }
}

/** Canonical single address safe to keep as supplier contact evidence. */
export function normalizeSupplierEmail(value: unknown): string | null {
  if (typeof value !== "string") return null;
  let address = value.trim();
  if (/^mailto:/i.test(address)) {
    // Parameters (including cc and bcc) are not supplier addresses. Split
    // before decoding so encoded controls or multiple recipients are rejected.
    try { address = decodeURIComponent(address.slice(7).split(/[?#]/, 1)[0]); }
    catch { return null; }
  }
  if (address.length > 254 || /[^\x21-\x7e]/.test(address) || !BARE_EMAIL.test(address)) return null;
  const lower = address.toLowerCase();
  const [local, domain] = lower.split("@");
  if (local.length > 64 || /\.(?:png|jpg|svg|gif|webp)$/.test(domain)) return null;
  if (/(?:^|\.)example\.(?:com|org|net)$/.test(domain) || /(?:^|\.)(?:sentry|wixpress|wordpress)\./.test(domain)) return null;
  if (/^(?:you|yourname|your-name|your-email|name|user|test|email)$/.test(local) &&
      /^(?:company|yourcompany|your-company|domain|yourdomain|your-domain)\.(?:com|org|net)$/.test(domain)) return null;
  return lower;
}

export function normalizeSupplierEmails(values: unknown): string[] {
  if (!Array.isArray(values)) return [];
  return [...new Set(values.map(normalizeSupplierEmail).filter((email): email is string => email !== null))];
}

function normalizePhone(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function phoneDigits(value: string): string {
  return value.replace(/\D/g, "");
}

function deobfuscate(text: string): string {
  return text
    .replace(/\s*\[\s*at\s*\]\s*/gi, "@")
    .replace(/\s*\(\s*at\s*\)\s*/gi, "@")
    .replace(/\s*\{\s*at\s*\}\s*/gi, "@")
    .replace(/\s*\[\s*dot\s*\]\s*/gi, ".")
    .replace(/\s*\(\s*dot\s*\)\s*/gi, ".")
    .replace(/\s*\{\s*dot\s*\}\s*/gi, ".");
}

function extractMailtoAndTel(links: string[], html: string): { emails: string[]; phones: string[] } {
  const emails: string[] = [];
  const phones: string[] = [];
  const source = `${links.join("\n")}\n${html}`;
  for (const match of source.matchAll(MAILTO_URI)) emails.push(match[0]);
  for (const match of source.matchAll(/tel:([^"'\s?#]+)/gi)) {
    try {
      phones.push(decodeURIComponent(match[1]).trim());
    } catch {
      phones.push(match[1].trim());
    }
  }
  // Also catch data attributes and JSON-LD-ish quoted values.
  for (const match of source.matchAll(/"email"\s*:\s*"([^"]+)"/gi)) {
    emails.push(match[1].trim());
  }
  for (const match of source.matchAll(/"telephone"\s*:\s*"([^"]+)"/gi)) {
    phones.push(match[1].trim());
  }
  for (const match of source.matchAll(/"phone"\s*:\s*"([^"]+)"/gi)) {
    phones.push(match[1].trim());
  }
  return { emails, phones };
}

export function extractPublicContacts(
  text: string,
  pageUrl: string,
  links: string[] = [],
  html: string = "",
): PublicContacts {
  const mailtoTel = extractMailtoAndTel(links, html);
  // Scan both the rendered text and the raw HTML. Raw HTML keeps emails/phones
  // that only exist inside attributes (mailto:/tel:/data-*) or JSON-LD blocks
  // that htmlToText strips along with <script>.
  const corpus = [text, html, links.join("\n")].filter(Boolean).join("\n");
  // Scan URI targets separately. Otherwise a malformed multi-recipient link
  // or an address in a mailto subject/cc parameter could become a lead.
  const bareCorpus = corpus.replace(MAILTO_URI, " ");
  const deobfuscated = deobfuscate(bareCorpus);
  const emails = normalizeSupplierEmails([
    ...mailtoTel.emails, ...Array.from(corpus.matchAll(MAILTO_URI), (match) => match[0]),
    ...[...(bareCorpus.match(EMAIL_TOKEN) ?? []), ...(deobfuscated.match(EMAIL_TOKEN) ?? [])]
      .map((token) => token.replace(/\.+$/, "")),
  ]).slice(0, 12);

  const phones = [...new Set(
    [...(corpus.match(PHONE) ?? []), ...mailtoTel.phones]
      .map(normalizePhone)
      .filter((value) => {
        const digits = phoneDigits(value);
        return digits.length >= 8 && digits.length <= 15;
      }),
  )].slice(0, 12);

  const contactLinks = [...new Set(
    links
      .filter((link) => /contact|about|enquir|sales|RFQ|get[-_ ]?in[-_ ]?touch/i.test(link))
      .map((link) => {
        try {
          return new URL(link, pageUrl).toString();
        } catch {
          return "";
        }
      })
      .filter(Boolean),
  )].slice(0, 8);

  return { emails, phones, contactLinks, sourceUrl: pageUrl, retrievedAt: new Date() };
}
