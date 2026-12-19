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

export function currentCustomerQuoteCurrency(enquiry: RfqCustomerTermSource): string | null {
  const original = enquiry.Message;
  if (original && original.organizationId !== enquiry.organizationId) return null;
  if (enquiry.channel !== "EMAIL" && original?.channel !== "EMAIL") {
    return explicitSupplierQuoteCurrency(currentMessageScope(enquiry.rawText, null, "EMAIL").body);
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
  return explicitSupplierQuoteCurrency(authored.body);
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
