import { RETIRED_PROCUREMENT_REASON } from "../procurement/retiredWorkflow";
import type { BuyerOriginal } from "../procurement/historicalBuyerOriginal";
function stripQuotedReply(body: string): string {
  let text = String(body ?? "").replace(/\r\n/g, "\n");
  const lines = text.split("\n");
  const cutIndex = lines.findIndex((line) => /^On .+ wrote:$/i.test(line.trim()));
  if (cutIndex >= 0) lines.splice(cutIndex);
  const unquoted = lines.filter((line) => !line.trim().startsWith(">"));
  text = unquoted.join("\n");
  const signatureIndex = text.indexOf("\n-- \n");
  if (signatureIndex >= 0) text = text.slice(0, signatureIndex);
  return text.trim();
}

function isAcceptanceReply(text: string): boolean {
  return /\b(accept(?:ed|ance)?|approved|proceed|purchase order|\bpo\b|we agree)\b/i.test(text);
}

export function isCounterofferRequest(subject: string | null, body: string): boolean {
  const text = stripQuotedReply(body);
  if (isAcceptanceReply(text)) return false;
  return /\b(discount|revised (?:total|price|quote|quotation)|reduce|lower price|better price|counter|can you do|special price|best price)\b/i.test(text);
}

/** Provider adapters continue immediately to the canonical buyer intake, which
 * preserves the original and routes only its exact active V2 owner. No separate
 * legacy counteroffer job or revised quotation is ever created here. */
export async function ingestCustomerCounterofferReply(input: BuyerOriginal): Promise<{handled:boolean;duplicate?:boolean;quotationId?:string|null;reason?:string}> {
  return {handled:false,reason:isCounterofferRequest(input.subject??null,input.body)?"Continue with canonical buyer reply intake.":"Not a counteroffer request."};
}

/** Retained solely so old queued/direct callers receive an honest disposition. */
export async function processCustomerCounterofferReview(input:{reviewId?:string|null;externalMessageId?:string|null}):Promise<{ok:boolean;duplicate?:boolean;quotationId?:string|null;reason?:string;error?:string}> {
  if(!input.reviewId&&!input.externalMessageId)return {ok:false,error:"Counteroffer receipt required."};
  return {ok:true,duplicate:true,reason:RETIRED_PROCUREMENT_REASON};
}
export const handleCustomerCounteroffer=ingestCustomerCounterofferReply;
export const processCustomerCounteroffer=ingestCustomerCounterofferReply;
export const processCustomerCounterofferReply=ingestCustomerCounterofferReply;
