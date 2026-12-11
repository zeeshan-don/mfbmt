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

const EMAIL = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi;
const PHONE = /(?:\+?\d[\d\s().-]{7,}\d)/g;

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

function isUsefulEmail(email: string): boolean {
  const lower = email.toLowerCase();
  if (lower.endsWith(".png") || lower.endsWith(".jpg") || lower.endsWith(".svg") || lower.endsWith(".gif") || lower.endsWith(".webp")) return false;
  if (lower.includes("example.com") || lower.includes("sentry.") || lower.includes("wixpress.") || lower.includes("wordpress.")) return false;
  if (lower.includes("noreply@") && lower.includes("sentry")) return false;
  return true;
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
  for (const match of source.matchAll(/mailto:([^"'\s?#]+)/gi)) {
    try {
      emails.push(decodeURIComponent(match[1]).trim());
    } catch {
      emails.push(match[1].trim());
    }
  }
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
  const deobfuscated = deobfuscate(corpus);

  const emails = [...new Set(
    [...(corpus.match(EMAIL) ?? []), ...(deobfuscated.match(EMAIL) ?? []), ...mailtoTel.emails]
      .map((value) => value.toLowerCase().trim())
      .filter(isUsefulEmail),
  )].slice(0, 12);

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
