import { currentMessageScope } from "../ai/currentMessageIntent";
import { scopeRetainedCustomerEmail, type StoredHtmlReplyScope } from "../email/inboundBody";
import { parseJson } from "../json";
import { explicitSupplierQuoteCurrency } from "./supplierRfq";

export const rfqCustomerTermSourceSelect = {
  channel: true,
  organizationId: true,
  rawText: true,
  Message: { select: { organizationId: true, channel: true, direction: true, body: true,
    bodyRetained: true, subject: true, rawMeta: true } },
} as const;

type RfqCustomerTermSource = {
  channel: string;
  organizationId: string;
  rawText: string;
  Message: { organizationId: string; channel: string; direction: string; body: string | null;
    bodyRetained: boolean; subject: string | null; rawMeta: string | null } | null;
};

function currentAuthoredBody(enquiry: RfqCustomerTermSource): string | null {
  const original = enquiry.Message;
  if (original && original.organizationId !== enquiry.organizationId) return null;
  if (enquiry.channel !== "EMAIL" && original?.channel !== "EMAIL") {
    return currentMessageScope(enquiry.rawText, null, "EMAIL").body;
  }
  if (!original || original.channel !== "EMAIL" || original.direction !== "INBOUND" ||
      !original.bodyRetained || !original.body || original.body !== enquiry.rawText ||
      original.body.length >= 20_000) return null;

  const meta = parseJson<{
    authoredRfqTermsVersion?: number;
    bodyTruncated?: boolean;
    htmlReplyScope?: StoredHtmlReplyScope | null;
  } | null>(original.rawMeta, null);
  // Legacy EMAIL bodies may have been flattened from HTML before the
  // authored boundary was recorded. Never treat those as currency authority.
  if (meta?.authoredRfqTermsVersion !== 1 || meta.bodyTruncated === true) return null;
  const html = meta.htmlReplyScope;
  if (html !== undefined && (!html || typeof html.authoredHasTable !== "boolean" ||
      typeof html.authoredLineCount !== "number" || !Number.isInteger(html.authoredLineCount) ||
      html.authoredLineCount < 0 || html.authoredLineCount > original.body.split(/\r?\n/).length)) return null;
  const authored = scopeRetainedCustomerEmail(original.body, original.subject, html);
  return authored.body;
}

const statedRfqCurrency = /^\s*Requested quote currency\s*:\s*(\S+)\s*$/gim;

export function queuedRfqCurrencies(body: string): string[] {
  return [...body.matchAll(statedRfqCurrency)].map((match) => match[1].toUpperCase());
}

export function queuedRfqCurrencyIsSupported(
  body: string, source: RfqCustomerTermSource | null,
): boolean {
  const declared = queuedRfqCurrencies(body);
  if (!declared.length) return true;
  return declared.length === 1 && Boolean(source && currentCustomerQuoteCurrency(source) === declared[0]);
}

export function currentCustomerQuoteCurrency(enquiry: RfqCustomerTermSource): string | null {
  const body = currentAuthoredBody(enquiry);
  return body ? explicitSupplierQuoteCurrency(body) : null;
}

// Grouped supplier mail must never disclose a buyer's site, address or identity.
// Only a bare, explicit public locality from the current buyer email is suitable.
const cityNames = ["Dubai", "Sharjah", "Abu Dhabi", "Ajman", "Fujairah", "Ras Al Khaimah", "Umm Al Quwain"];
export function currentPublicRfqCity(source: RfqCustomerTermSource & {deliveryLocation:string|null}): string|null {
  if (source.channel !== "EMAIL") return null;
  const body = currentAuthoredBody(source);
  const city = cityNames.find(x => x.toLowerCase() === source.deliveryLocation?.trim().replace(/\.$/, "").toLowerCase());
  if (!body || !city) return null;
  const lines = body.split(/\r?\n/).map(x => x.trim()).filter(Boolean);
  const cues = lines.filter(x => /\b(?:deliver\w*|ship\w*|destination|instead|correction|alternative|redirect|except|not|ignore|disregard|collection|pickup|collect)\b/i.test(x) || cityNames.some(c => x.toLowerCase().includes(c.toLowerCase())));
  if(cues.length !== 1 || !new RegExp("^(?:delivery to|deliver to|ship to|delivery location:|destination:)\\s+"+city+"[.]?$","i").test(cues[0])) return null;
  return city;
}