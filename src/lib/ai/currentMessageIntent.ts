import { isSignedReminderOnly } from "./reminderSignature";
import { stockAndPriceRequest } from "../intake/singleStockRow";
import type { ClassificationResult } from "../validation/extraction";

/** Recognize standalone mail-client dividers, never a phrase inside current prose. */
export function isOrdinaryEmailHistoryDivider(line:string): boolean {
  return /^\s*(?:[-_]{2,}\s*)?(?:original message|forwarded message|begin forwarded message)\s*:?\s*(?:[-_]{2,})?\s*$/i.test(line) ||
    /^\s*[-_]{2,}\s*forwarded\s*[-_]{2,}\s*$/i.test(line);
}

/**
 * Outlook puts a standalone underscore bar immediately before the copied
 * envelope headers. A decorative bar on its own is not a quote boundary.
 */
function isUnderscoreOutlookHistoryDivider(lines: readonly string[], index: number): boolean {
  if (!/^\s*_{5,}\s*$/.test(lines[index] ?? "")) return false;
  const offset = lines.slice(index + 1, index + 4).findIndex(line => line.trim().length > 0);
  if (offset < 0) return false;
  const first = index + 1 + offset;
  const headers = [/^\s*From:\s*\S/i, /^\s*Sent:\s*\S/i, /^\s*To:\s*\S/i, /^\s*Subject:\s*\S/i];
  return headers.every((header, i) => header.test(lines[first + i] ?? ""));
}

/** Return the sender's current turn, not someone else's quoted speech. */
export function currentMessageScope(text: string, subject: string | null | undefined, channel: string) {
  if (channel !== "EMAIL") return { body: text, subject: subject ?? "", hasHistory: false, authoredLineCount: text.split(/\r?\n/).length };
  const lines = text.split(/\r?\n/);
  let hasHistory = false;
  const body: string[] = [];
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    const below = lines.slice(index + 1, index + 8).join("\n");
    const outlook = /^\s*(?:from\s*:|de\s*:)\s*\S/i.test(line) &&
      /^\s*(?:sent|date|envoy[eé])\s*:\s*\S/im.test(below) &&
      /^\s*(?:subject|objet|to)\s*:\s*\S/im.test(below);
    const wrappedReply = /^\s*on\s+\S/i.test(line) && /\bwrote\s*:\s*$/i.test([line, ...lines.slice(index+1,index+3)].join(" ").trim()) &&
      /^\s*>/m.test(below);
    if (isOrdinaryEmailHistoryDivider(line) || isUnderscoreOutlookHistoryDivider(lines, index) || /^\s*(?:>|on .+\bwrote\s*:)\s*/i.test(line) ||
        outlook || wrappedReply) {
      hasHistory = true;
      break;
    }
    body.push(line);
  }
  const historySubject = /^\s*(?:(?:re|fw|fwd|aw|wg|sv)\s*:\s*)+/i.test(subject ?? "");
  // An inherited RFQ subject is not a fresh request.
  return { body: body.join("\n").trim(), subject: historySubject ? "" : subject ?? "", hasHistory: hasHistory || historySubject, authoredLineCount: body.length };
}

const requestQuote = /(?:^|[.!?;]\s*|\n)(?:[^\n.!?;]{0,45}?\b)?(?:please|kindly|pls|can you|could you|would you)\s+(?:please\s+)?(?:quote\b|price\b|(?:send|share|provide|submit|give|offer)\b[^\n.!?;]{0,45}\b(?:your\s+(?:best|lowest|competitive)\s+(?:price|pricing|offer|quote|quotation)|(?:price(?:s| list)?|pricing|a\s+quote|a\s+quotation|your\s+quotation|your\s+offer|quote|quotation)\b))/im;
// Delivery dates in the same sentence describe quote terms, not fulfillment.
// Match only an authored imperative requesting the quote itself (not its status/copy).
const expeditedQuote = /(?:^|[.!?;]\s*|\n)\s*(?:please|kindly|pls)\s+(?:urgently|promptly|immediately)\s+(?:provide|submit|send|share)\s+(?:(?:us|me)\s+)?(?:(?:a|your)\s+)?(?:quotation|quote)\b(?!\s+(?:status|copy|reference|number|amendment|history|validity|update|confirmation)\b)(?=\s*(?:[.!?,;:]|$|for\b|on\b|by\b|with\b|including\b))/im;
const solicitedOffer = /\b(?:we|i)\s+(?:kindly\s+)?request\s+you\s+to\s+(?:kindly\s+|please\s+)?(?:send|submit|share|provide|give|quote|offer)\b[^\n.!?;]{0,80}\b(?:quote|quotation|pricing|price|best (?:commercial )?offer)\b|\b(?:please|kindly|pls)\b[^.!?;]{0,90}\b(?:send|submit|share|provide|give)\s+(?:us|me)\s+your\s+(?:best|lowest|competitive)\s+(?:commercial\s+)?(?:offer|price|quote|quotation)\b|\b(?:what(?:'s| is)\s+(?:your|the)\s+(?:price|cost)|how much(?:\s+is|\s+for)|please\s+let\s+(?:us|me)\s+know\s+(?:your|the)\s+(?:price|cost))\b/i;
const bodyDemand = /\b(?:i|we)\s+(?:(?:urgently|currently)\s+)?(?:need|require)\s+(?:(?:these|the following|the below|the listed|the attached)\s+(?:items?|products?|materials?|parts?)|(?:\d+(?:[.,]\d+)?\s+)(?:[a-z0-9-]+\s+){0,3}(?:valves?|bolts?|pipes?|fittings?|elbows?|flanges?|nuts?|screws?|hammers?|washers?|bearings?|gaskets?|couplings?)\b)/i;
const ownOffer = /\b(?:our\s+(?:(?:best|updated|revised|attached|formal)\s+)?(?:quote|quotation|price list|offer)|(?:pleased|glad|happy)\s+to\s+(?:provide|submit|offer|send|share)\b[^.!?;]{0,100}\b(?:quote|quotation|offer|pricing)|(?:following|below)\s+(?:is\s+)?our\s+(?:quote|quotation|offer))\b/i;
const rejectQuote = /(?:^|\n)\s*[*_\u2022]*\s*(?:(?:sorry|unfortunately|we regret)[,. ]+)?(?:(?:(?:it|this|these|those)(?:\s+(?:goods|items|products|materials))?\s+(?:is|are)\s+)?not available\b|we\s+(?:are\s+)?(?:unable to|cannot|can't)\s+(?:quote|supply|offer)\b)|\b(?:no\s+(?:quote|quotation)\s+(?:is\s+)?(?:needed|required)|do not quote)\b/i;
const referenceOnly = /\b(?:for\s+(?:your\s+)?(?:kind\s+)?reference(?:\s+only)?|for\s+(?:your\s+)?information\s+only|for\s+(?:your\s+)?records\s+only)\b/i;
const executeDelivery = /\b(?:please|kindly|pls)\s+(?:arrange|schedule|dispatch|deliver|send|ship|release|collect)\b[^\n.!?;]{0,120}\b(?:deliver(?:y)?|dispatch|shipment|purchase order|collection|material(s)?)\b|\b(?:please|kindly|pls)\s+(?:deliver|dispatch|ship|collect)\b/i;
const acceptsCounterpartOffer = /\b(?:we|i)\s+(?:hereby\s+|can\s+)?accept\s+your\s+(?:(?:stated|quoted|target|agreed|revised|final)\s+)?(?:prices?|pricing|quotation|quote|offer)\b/i;
/** A request for a copy of delivery paperwork is not a new purchase enquiry.
 * Restrict the common notes/noted typo to the explicit file/attachment context.
 * Don't swallow a second current instruction (including a bare "also quote"). */
function asksForDeliveryDocument(body: string): boolean {
  const lines=body.split(/\r?\n/).map(s=>s.trim()).filter(Boolean);
  const start=lines.findIndex(s=>!/^(?:dear|hi|hello)\b[^.!?]{0,50}[,!]?$/i.test(s));
  if(start<0||! /^(?:please|kindly|pls)\s+(?:provide|send|share|attach)\s+(?:(?:both|the|these|those|signed|a copy of|copies of)\s+){0,3}(?:delivery\s+(?:notes?|noted|receipts?|slips?)|proof of delivery)\s+(?:in|as|by)\s+(?:a |one |an? attached )?(?:pdf|scanned)\s+(?:attachment|file|copy)[.!]?$/i.test(lines[start]))return false;
  const tail=lines.slice(start+1);
  if(!tail.length)return true;
  if(!/^(?:thanks|thank you|(?:best |kind )?regards)\b/i.test(tail[0]))return false;
  return !tail.some(s=>/\b(?:quote|quotation|need|require|new order|new request|also|please|kindly|instead|quantity|units? required|prices?)\b/i.test(s));
}
function onlyRemindsAboutExistingRequest(body: string, hasHistory: boolean): boolean {
  if (!hasHistory) return false;
  const lines = body.split(/\r?\n/).map(s=>s.trim()).filter(Boolean);
  if (lines.length === 1 && /^(?:a\s+)?(?:gentle|kind|friendly)\s+reminder[.!,:]*$/i.test(lines[0])) return true;
  const prior = /^\s*(?:(?:this (?:is|serves as)|just)\s+)?(?:a\s+)?(?:(?:gentle|kind|friendly)\s+)?reminder\s+(?:(?:on|about|of|regarding|for)\s+)?(?:our|my|the)\s+(?:(?:previous|earlier|existing|pending|original)\s+)?(?:request|enquiry|inquiry|quote|quotation|rfq)\b[^\n.!?;]{0,40}\b(?:below|earlier|previously|already sent)\b/i;
  return lines.some(s=>prior.test(s)) &&
    !/\b(?:new|updated|revised|additional|instead|replace|also|now)\s+(?:(?:please|kindly|quote|need|require|provide|send)\s+)?(?:item|items|requirement|request|qty|quantity|delivery|price|pricing|quote|quotation)\b/i.test(body) &&
    !/\b\d[\d.,]*\s*(?:pcs?|pieces?|sets?|packs?|units?|kg|mtrs?)\b/i.test(body);
}

const ownerNotice = /^\s*(?:this (?:is|was) (?:an? )?(?:automated|system-generated) (?:notice|notification|alert|message)|this email was (?:automatically generated|sent automatically))\b/im;

export function decisiveCurrentIntent(
  input: { hasAttachments: boolean }, scope: ReturnType<typeof currentMessageScope>,
): ClassificationResult | null {
  const { body, subject } = scope;
  const subjectRequest = /^\s*(?:rfq\b|request\s+for\s+(?:a\s+)?(?:quotation|quote|pricing)\b|quotation\s+request\b)/i.test(subject);
  const asks = requestQuote.test(body) || expeditedQuote.test(body) || solicitedOffer.test(body) || body.split(/\r?\n/).some(stockAndPriceRequest) || /\bwe would (?:greatly )?appreciate (?:it )?if you could (?:please )?(?:provide|submit|send) (?:us )?your (?:most )?(?:competitive |best )?(?:quotation|quote)\b/i.test(body);
  const need = bodyDemand.test(body) && input.hasAttachments;
  const other = referenceOnly.test(body);
  const offer = ownOffer.test(body);
  const decline = rejectQuote.test(body);
  const delivery = (executeDelivery.test(body) || asksForDeliveryDocument(body)) && !/\b(?:also|instead|additionally)\s+(?:quote|price|supply)\b/i.test(body);
  const automated = ownerNotice.test(body);
  const make = (classification: ClassificationResult["classification"], reason: string, confidence = 0.92): ClassificationResult => ({
    classification, reason, confidence,
    mentionsProducts: classification === "RFQ" || classification === "SUPPLIER",
    isQuotationRequest: classification === "RFQ",
  });
  if ((asks || need) && !decline && !automated) {
    // Do not treat "please find our quote" as a request, nor erase a clear
    // new buyer request merely because some unrelated message context exists.
    if (!offer && (!other || asks)) return make("RFQ", "The current sender explicitly requests pricing, a quotation, or specific attached items.");
    return make("UNCLEAR", "The current message contains both request and response signals.", 0.45);
  }
  if (offer && !asks) return make("SUPPLIER", "The current sender is issuing an offer or quotation, not asking for one.");
  if (decline && !asks) return make("FOLLOW_UP", "The current sender declines, does not need a quote, or is responding about availability.");
  if (automated && !asks) return make("BUSINESS_OTHER", "The current message identifies itself as an automated notification.");
  if (other && !asks) return make("BUSINESS_OTHER", "The current sender supplies material for reference, not a new quotation request.");
  if (!asks && !need && acceptsCounterpartOffer.test(body))
    return make("FOLLOW_UP", "The current sender accepts previously discussed pricing, not a new quotation request.");
  if (!asks && !need && (onlyRemindsAboutExistingRequest(body, scope.hasHistory) ||
      (!input.hasAttachments && scope.hasHistory && isSignedReminderOnly(body))))
    return make("FOLLOW_UP", "The current sender is reminding the recipient about an existing request in the conversation.");

  if (delivery && !asks) return make("FOLLOW_UP", "The current sender asks about delivery or fulfillment, not a new quotation.");
  if (subjectRequest && !asks && (input.hasAttachments || (body.length > 0 && !scope.hasHistory)))
    return make("RFQ", "The current unquoted subject explicitly identifies an RFQ.", 0.78);
  if (scope.hasHistory && !asks && !need)
    return make("UNCLEAR", "Quoted or forwarded context does not establish a new quotation request.", 0.4);
  return null;
}
