import { parseJson } from "../json";
import { procurementUnit } from "../catalog/procurementUnits";

// Ownership of an internal product hold is independent of send, offer, price,
// approval and inventory permissions. This module deliberately grants none.
export const passiveProductReviewReason = "Argus retained the buyer’s original lines. Unresolved specifications remain recorded; no owner action is requested.";
export const passiveProductReadyReason = "Argus is handling the verified product lines; no owner action is requested.";
type SourceRow = {key:string;description:string;quantity:number|null;unit:string|null;sourceDocumentId:string;rowNumber:number};
type Line = {sourceKey?:string|null;specSource?:string|null;specConfirmedAt?:Date|null;approvedOfferId?:string|null;
  description:string;quantity:number|null;unit:string|null;extractedJson?:string|null};
type Marker = {version:1;enquiryId:string;messageId:string;lineCount:number;status:"NEEDS_REVIEW"|"READY"};
type Args = {enquiryId:string;messageId?:string|null;autonomous:boolean;knownBuyer:boolean;
  fullyRead:boolean;independentHold:boolean;requiresReview:boolean;sources:readonly SourceRow[];lines:readonly Line[]};

export function passiveProductRouting(input:Args):Marker|null {
  if(!input.autonomous || !input.knownBuyer || !input.fullyRead || input.independentHold ||
     !input.enquiryId || !input.messageId || !input.sources.length || input.sources.length!==input.lines.length) return null;
  const sources=new Map(input.sources.map(s=>[s.key,s]));
  if(sources.size!==input.sources.length) return null;
  for(const l of input.lines) {
    const s=l.sourceKey ? sources.get(l.sourceKey) : undefined;
    if(!s || s.sourceDocumentId!==input.messageId || !Number.isSafeInteger(s.rowNumber) || s.rowNumber<1 ||
       typeof l.description!=="string" || !l.description.trim() || l.description!==s.description || s.quantity==null || s.quantity<=0 || !Number.isFinite(s.quantity) ||
       s.quantity!==l.quantity || typeof s.unit!=="string" || typeof l.unit!=="string" || !procurementUnit(s.unit) || procurementUnit(s.unit)!==procurementUnit(l.unit) ||
       l.specSource!=="EXTRACTED" || l.specConfirmedAt || l.approvedOfferId) return null;
    const ev=parseJson<{procurementEvidence?:Partial<SourceRow>;rowReview?:{flags?:string[]};procurementIssues?:string[]} | null>(l.extractedJson,null);
    const e=ev?.procurementEvidence;
    if(!e || e.key!==s.key || e.sourceDocumentId!==input.messageId || e.rowNumber!==s.rowNumber ||
       e.description!==s.description || e.quantity!==s.quantity || typeof e.unit!=="string" || procurementUnit(e.unit)!==procurementUnit(s.unit)) return null;
    // Unknown source/governor/readability flags retain existing operational alerts.
    const flags=[ev?.procurementIssues,ev?.rowReview?.flags];
    if(flags.some(f=>f!==undefined && (!Array.isArray(f) || f.some(v=>typeof v!=="string" ||
        !/^(?:category_uncertain|manufacturer_pending|technical_conflict:[A-Za-z][A-Za-z0-9_ -]{0,90})$/.test(v))))) return null;
    sources.delete(s.key);
  }
  if(sources.size) return null;
  return {version:1,enquiryId:input.enquiryId,messageId:input.messageId,lineCount:input.lines.length,
    status:input.requiresReview?"NEEDS_REVIEW":"READY"};
}

export function hasPassiveProductRouting(record:{id:string;status:string;reviewReason?:string|null;extractedJson?:string|null}):boolean {
  if(!["NEEDS_REVIEW","READY"].includes(record.status) ||
    record.reviewReason!==(record.status==="READY"?passiveProductReadyReason:passiveProductReviewReason)) return false;
  const meta=parseJson<{argusProductRouting?:Partial<Marker>}|null>(record.extractedJson,null)?.argusProductRouting;
  return !!meta && meta.version===1 && meta.enquiryId===record.id && meta.status===record.status && typeof meta.messageId==="string" &&
    meta.messageId.length>0 && Number.isSafeInteger(meta.lineCount) && Number(meta.lineCount)>0;
}