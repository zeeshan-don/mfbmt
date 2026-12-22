import type { Prisma } from "@prisma/client";
import { parseJson } from "../json";

type WrittenExpressFee = {
  sourceRef: string;
  statement: string;
  currency: string | null;
  amount: number | null;
  lead: number | null;
};

export type ExpressFee = WrittenExpressFee;
const FEE_CURRENCIES = /^(?:AED|USD|EUR|GBP|SAR|QAR|OMR|KWD|BHD)$/;
const EXPRESS = /\bexpress(?:\s+(?:delivery|shipping)\b|\s*:)[^\r\n;]{0,160}/gi;
const DAYS = /^(monday|tuesday|wednesday|thursday|friday|saturday|sunday|\d{1,3}\s+days?)\b/i;
const AMOUNT = /^(?:[,+:\s]+)(?:(?<prefix>[a-z]{3})\s*)?(?<amount>(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,2})?)(?:\s+(?<suffix>[a-z]{3}))?\s*(?:per\s+|\/\s*)shipment\s*\.?\s*$/i;
export const EXPRESS_FX_AGE_MS = 24 * 60 * 60 * 1000;

/** Currency in an express fee is never a statement of the goods denomination. */
export function withoutExpressTerms(text: string): string {
  return text.replace(EXPRESS, "");
}

export function readExpressFee(text: string, sourceRef: string, leadDays: (written: string) => number | null): ExpressFee | null {
  const results: ExpressFee[] = [];
  for (const match of text.matchAll(EXPRESS)) {
    const statement = match[0].trim();
    const rest = statement.replace(/^express(?:\s+(?:delivery|shipping)\b|\s*:)[\s:=,-]*(?:(?:by|on|within|in)\s+)?/i, "");
    const writtenLead = rest.match(DAYS)?.[0];
    const charge = writtenLead ? rest.slice(writtenLead.length).match(AMOUNT)?.groups : undefined;
    const prefix = charge?.prefix?.toUpperCase();
    const suffix = charge?.suffix?.toUpperCase();
    const cited = prefix ?? suffix;
    const currency = cited && FEE_CURRENCIES.test(cited) && !(prefix && suffix && prefix !== suffix) ? cited : null;
    const amount = charge ? Number(charge.amount.replace(/,/g, "")) : null;
    const numericDays = writtenLead?.match(/^(\d{1,3})\s+days?$/i);
    results.push({ sourceRef, statement, amount: amount !== null && Number.isFinite(amount) && amount >= 0 ? amount : null,
      lead: numericDays ? Number(numericDays[1]) : writtenLead ? leadDays(writtenLead) : null, currency });
  }
  return combineExpressFees(results);
}

export function combineExpressFees(fees: (ExpressFee | null | undefined)[]): ExpressFee | null {
  const terms = fees.filter((fee): fee is ExpressFee => Boolean(fee));
  if (!terms.length) return null;
  const first = terms[0];
  if (terms.every(fee=>fee.amount===first.amount&&fee.currency===first.currency&&fee.lead===first.lead)) return first;
  return { sourceRef: [...new Set(terms.map(fee=>fee.sourceRef))].join("; "), statement: terms.map(fee=>fee.statement).join(" / ").slice(0,480),
    currency:null,amount:null,lead:null };
}

type FxEvidence = { id: string; base: string; rate: number; source: string; fetchedAt: string };
export type ExpressPriceEvidence = { fee: ExpressFee | null; minor: number | null; conversion: FxEvidence | null; reason: string | null };

export function expressFeeFromVersion(version:{evidenceJson:string;expressSurchargePerShipment:unknown;expressLeadTimeDays:number|null;sourceReplyId:string|null}):ExpressFee|null {
  const fee = parseJson<{ expressFee?: ExpressFee } | null>(version.evidenceJson, {})?.expressFee;
  if (!version.sourceReplyId || !fee || typeof fee.statement!=="string" || !fee.statement.trim() ||
      typeof fee.sourceRef!=="string" || !fee.sourceRef.trim() ||
      version.expressSurchargePerShipment==null || fee.amount!==Number(version.expressSurchargePerShipment) ||
      fee.lead!==version.expressLeadTimeDays) return null;
  return fee;
}

export async function loadExpressConversions(client: Pick<Prisma.TransactionClient,"exchangeRate">,
  organizationId:string,currencies:string[], now:Date): Promise<Record<string,FxEvidence>> {
  const result: Record<string,FxEvidence> = {};
  for (const base of [...new Set(currencies)].sort()) {
    if (base==="AED" || !FEE_CURRENCIES.test(base)) continue;
    const row=await client.exchangeRate.findFirst({where:{organizationId,base,quote:"AED",
      fetchedAt:{gt:new Date(now.getTime()-EXPRESS_FX_AGE_MS),lte:now}},orderBy:{fetchedAt:"desc"}});
    if (row && row.source.trim() && Number.isFinite(row.rate) && row.rate>0)
      result[base]={id:row.id,base,rate:row.rate,source:row.source,fetchedAt:row.fetchedAt.toISOString()};
  }
  return result;
}

export function priceExpressFee(fee:ExpressFee|null, rates:Record<string,FxEvidence>):ExpressPriceEvidence {
  const hold=(reason:string):ExpressPriceEvidence=>({ fee, minor:null, conversion:null, reason });
  if (!fee || !fee.currency || !FEE_CURRENCIES.test(fee.currency) || fee.amount==null || !Number.isFinite(fee.amount) || fee.amount<0 ||
      fee.lead==null || !Number.isFinite(fee.lead) || fee.lead<0) return hold("Express delivery requires a stated lead time, per-shipment fee, and fee currency.");
  const conversion=fee.currency==="AED"?null:rates[fee.currency]??null;
  if (fee.currency!=="AED" && !conversion) return hold("No current documented FX conversion for the express shipment fee.");
  const minor=Math.round((fee.amount+Number.EPSILON)*(conversion?.rate??1)*100);
  return Number.isSafeInteger(minor)?{fee,minor,conversion,reason:null}:hold("Express shipment fee cannot be converted to a usable amount.");
}
