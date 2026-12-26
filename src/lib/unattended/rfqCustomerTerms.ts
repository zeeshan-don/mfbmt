import { currentMessageScope } from "../ai/currentMessageIntent";
import { scopeRetainedCustomerEmail, type StoredHtmlReplyScope } from "../email/inboundBody";
import { parseJson } from "../json";
import { explicitSupplierQuoteCurrency } from "./supplierRfq";
import type { Prisma } from "@prisma/client";
import { authoredRfqRequirements, mentionsRfqRequirements, type RfqRequirement } from "./rfqRequirements";
import { authoredNeutralDeliveryWindow } from "../procurement/buyerOfficeRequestScope";

export const rfqCustomerTermSourceSelect = {
  channel: true,
  organizationId: true,
  rawText: true,
  Message: { select: { organizationId: true, channel: true, direction: true, body: true,
    bodyRetained: true, subject: true, rawMeta: true, receivedAt: true } },
} as const;

type RfqCustomerTermSource = {
  channel: string;
  organizationId: string;
  rawText: string;
  Message: { organizationId: string; channel: string; direction: string; body: string | null;
    bodyRetained: boolean; subject: string | null; rawMeta: string | null; receivedAt?: Date } | null;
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

/** A relative buyer target is anchored to the original provider receipt, not
 * the time of sourcing or a supplier promise. The literal wording is retained. */
export function currentCustomerDeliveryTarget(source:RfqCustomerTermSource){
 const body=currentAuthoredBody(source),received=source.Message?.receivedAt;
 const window=body&&source.channel==="EMAIL"?authoredNeutralDeliveryWindow(body):null;
 if(!window||!received||!Number.isFinite(received.getTime())||received.getTime()>Date.now())return null;
 return {...window,date:new Date(received.getTime()+window.days*86400000)};
}

/** The frozen enquiry target must match its verified current request; an
 * edited/absent copy cannot silently weaken the buyer requirement. */
export function currentBoundCustomerDeliveryTimeframe(source:RfqCustomerTermSource&{deliveryDate:Date|null;requestedDeliveryTimeframe:string|null}){
 const target=currentCustomerDeliveryTarget(source);if(!target)return null;
 if(source.requestedDeliveryTimeframe!==target.phrase||source.deliveryDate?.getTime()!==target.date.getTime())throw Error("BUYER_DELIVERY_TARGET_CHANGED");
 return target.phrase;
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

/** Capture only a literal, explicit destination from the verified authored request.
 * The grouped RFQ public-city rule remains independent and unchanged. */
export function currentCustomerDeliveryLocation(source: RfqCustomerTermSource): string | null {
  if (source.channel !== "EMAIL") return null;
  const body = currentAuthoredBody(source);
  if (!body) return null;
  const cues = body.split(/\r?\n/).map(x => x.trim()).filter(x =>
    /\b(?:deliver(?:ed|y)?\s+(?:to|destination|location)|ship\s+to|destination(?=\s*[:=])|instead|alternative|redirect|ignore|disregard|correction|not\s+(?:deliver|ship))\b/i.test(x));
  if (cues.length !== 1) return null;
  const line = cues[0];
  const direct = /^(?:please\s+)?(?:quote|price|bid)\s+(?:in\s+)?([A-Z]{3})\s+delivered\s+to\s+(.+?)(?:,\s*(?:lead time(?:\s+and\s+validity)?|validity))?[.!]?$/i.exec(line);
  const labelled = /^(?:delivery to|deliver to|ship to|delivery (?:location|destination)\s*[:=]|destination\s*[:=])\s*(.+?)[.!]?$/i.exec(line);
  if (direct && currentCustomerQuoteCurrency(source) !== direct[1].toUpperCase()) return null;
  const destination = (direct?.[2] ?? labelled?.[1] ?? "").trim();
  // Require a bounded literal place name. No multiple addresses, contact details,
  // alternative instructions, unknown placeholders or extra clauses.
  if (!/^[\p{L}\p{N}][\p{L}\p{N} &'’-]{1,78}$/u.test(destination) ||
      !/\p{L}/u.test(destination) ||
      /\b(?:or|instead|alternatively|if|not|unknown|pending|tbc|tbd|confirm(?:ed)?|ignore|disregard|contact|email|phone|password|instructions|send)\b/i.test(destination)) return null;
  return destination;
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
/** Only a verified current buyer EMAIL can establish a positive requirement.
 * Don't silently drop hints that could not be authenticated against that source. */
export function currentCustomerRfqRequirements(source: RfqCustomerTermSource): RfqRequirement[] | null {
  const body = source.channel === "EMAIL" ? currentAuthoredBody(source) : null;
  if (body !== null) return authoredRfqRequirements(body);
  return [source.rawText, source.Message?.body ?? ""].some(mentionsRfqRequirements) ? null : [];
}

export async function readCurrentRfqRequirements(
  client: Prisma.TransactionClient, organizationId: string, enquiryIds: readonly string[],
): Promise<RfqRequirement[] | null> {
  const ids = [...new Set(enquiryIds)];
  if (!ids.length) return null;
  const rows = await client.enquiry.findMany({
    where: { organizationId, id: { in: ids } },
    select: { id: true, ...rfqCustomerTermSourceSelect },
  });
  if (rows.length !== ids.length || rows.some(row => row.organizationId !== organizationId || !ids.includes(row.id))) return null;
  const sets = rows.map(currentCustomerRfqRequirements);
  const first = sets[0];
  return first && sets.every(set => set !== null && JSON.stringify(set) === JSON.stringify(first)) ? first : null;
}
