import { parseJson } from "../json";
import { procurementUnit } from "../catalog/procurementUnits";

// Ownership of an internal product hold is independent of send, offer, price,
// approval and inventory permissions. This module deliberately grants none.
export const passiveProductReviewReason = "Argus retained the buyer’s original lines. Unresolved specifications remain recorded; no owner action is requested.";
export const passiveProductReadyReason = "Argus is handling the verified product lines; no owner action is requested.";
export const passiveWhatsAppFirstContactReason = "Argus read the written WhatsApp product lines locally. The sender is a new contact; no external quote or purchase is authorized by this read.";
type SourceRow = {key:string;description:string;quantity:number|null;unit:string|null;sourceDocumentId:string;rowNumber:number;filename?:string;
  issues?:string[];fields?:{unit?:{value?:unknown;address?:unknown}};otherFields?:Record<string,{value?:unknown;address?:unknown}>};
type Line = {sourceKey?:string|null;specSource?:string|null;specConfirmedAt?:Date|null;approvedOfferId?:string|null;
  description:string;quantity:number|null;unit:string|null;extractedJson?:string|null};
type Marker = {version:1;enquiryId:string;messageId:string;lineCount:number;status:"NEEDS_REVIEW"|"READY"};
type Args = {enquiryId:string;messageId?:string|null;autonomous:boolean;knownBuyer:boolean;
  fullyRead:boolean;retainedIndexedNotes?:boolean;retainedRequisitionNotes?:boolean;orderedContextNote?:"Set specifications"|"Additional details"|"Additional description after table";independentHold:boolean;requiresReview:boolean;sources:readonly SourceRow[];lines:readonly Line[]};

// Packaging labels may be faithfully recorded without knowing the number of
// pieces per roll/pack. Recognising the *source token* is not unit conversion:
// procurementUnit still rejects it, so RFQ/stock/price/purchase gates remain.
// Unrecognisable codes, missing cells, and conflicting units are not covered.
export function recordedOpaquePackagingUnit(row:Partial<SourceRow>):string|null {
  const cell=row.fields?.unit;
  if(row.filename!=="Email body" || row.unit!==null || !Array.isArray(row.issues) ||
     !row.issues.includes("unit_missing_or_invalid") || row.issues.includes("unit_conflict") ||
     typeof cell?.address!=="string" || !cell.address.trim() || typeof cell.value!=="string") return null;
  const token=cell.value.trim();
  return /^(?:ROL|PAC)$/i.test(token) ? token : null;
}

export function passiveProductRouting(input:Args):Marker|null {
  if(!input.autonomous || !input.knownBuyer || !input.fullyRead || input.independentHold ||
     !input.enquiryId || !input.messageId || !input.sources.length || input.sources.length!==input.lines.length) return null;
  const sources=new Map(input.sources.map(s=>[s.key,s]));
  if(sources.size!==input.sources.length) return null;
  for(const l of input.lines) {
    const s=l.sourceKey ? sources.get(l.sourceKey) : undefined;
    const opaque=s ? recordedOpaquePackagingUnit(s) : null;
    if(!s || s.sourceDocumentId!==input.messageId || !Number.isSafeInteger(s.rowNumber) || s.rowNumber<1 ||
       typeof l.description!=="string" || !l.description.trim() || l.description!==s.description || s.quantity==null || s.quantity<=0 || !Number.isFinite(s.quantity) ||
       s.quantity!==l.quantity || (opaque!==null ? l.unit!==opaque : (typeof s.unit!=="string" || typeof l.unit!=="string" || !procurementUnit(s.unit) || procurementUnit(s.unit)!==procurementUnit(l.unit))) ||
       l.specSource!=="EXTRACTED" || l.specConfirmedAt || l.approvedOfferId) return null;
    const ev=parseJson<{procurementEvidence?:Partial<SourceRow>;rowReview?:{flags?:string[]};procurementIssues?:string[]} | null>(l.extractedJson,null);
    const e=ev?.procurementEvidence;
    if(!e || e.key!==s.key || e.sourceDocumentId!==input.messageId || e.rowNumber!==s.rowNumber ||
       e.description!==s.description || e.quantity!==s.quantity || (opaque!==null ? (recordedOpaquePackagingUnit(e)!==opaque || e.fields?.unit?.address!==s.fields?.unit?.address) : (typeof e.unit!=="string" || procurementUnit(e.unit)!==procurementUnit(s.unit)))) return null;
    if(input.retainedIndexedNotes) {
      const note=s.otherFields?.["External note"], copied=e.otherFields?.["External note"];
      if(s.filename!=="Email body" || e.filename!==s.filename || typeof note?.value!=="string" ||
         !/^;\s*item\s+(?:text|note)\s*:/i.test(note.value) || typeof note.address!=="string" || !note.address.trim() ||
         !copied || copied.address!==note.address || copied.value!==note.value) return null;
    }
    if(input.retainedRequisitionNotes) {
      const appendix=s.otherFields?.["Technical appendix"], copied=e.otherFields?.["Technical appendix"];
      if(s.filename!=="Email body" || e.filename!==s.filename || typeof appendix?.value!=="string" || !appendix.value.trim() ||
         typeof appendix.address!=="string" || !appendix.address.trim() ||
         !copied || copied.address!==appendix.address || copied.value!==appendix.value) return null;
    }
    if(input.orderedContextNote) {
      const note=s.otherFields?.[input.orderedContextNote], copied=e.otherFields?.[input.orderedContextNote];
      if(s.filename!=="Email body" || e.filename!==s.filename ||
         (input.orderedContextNote==="Additional description after table" ? s.unit!=="pcs" : s.unit!=="set") ||
         typeof note?.value!=="string" || !note.value.trim() || typeof note.address!=="string" || !note.address.trim() ||
         !copied || copied.value!==note.value || copied.address!==note.address) return null;
    }
    // Unknown source/governor/readability flags retain existing operational alerts.
    const flags=[ev?.procurementIssues,ev?.rowReview?.flags];
    if(flags.some(f=>f!==undefined && (!Array.isArray(f) || f.some(v=>typeof v!=="string" ||
        !(input.retainedRequisitionNotes && v==="requisition_appendix_rfq_handoff_missing") &&
        !(opaque!==null && v==="unit_missing_or_invalid") && !(v==="structural_fastener_assembly_verification" && s.unit==="set") &&
        !/^(?:category_uncertain|manufacturer_pending|technical_conflict:[A-Za-z][A-Za-z0-9_ -]{0,90})$/.test(v))))) return null;
    sources.delete(s.key);
  }
  if(sources.size) return null;
  return {version:1,enquiryId:input.enquiryId,messageId:input.messageId,lineCount:input.lines.length,
    status:input.requiresReview?"NEEDS_REVIEW":"READY"};
}

export function hasPassiveProductRouting(record:{id:string;status:string;reviewReason?:string|null;extractedJson?:string|null}):boolean {
  if(!["NEEDS_REVIEW","READY"].includes(record.status)) return false;
  const meta=parseJson<{argusProductRouting?:Partial<Marker>&{origin?:string;firstContact?:boolean}}|null>(record.extractedJson,null)?.argusProductRouting;
  const firstContact=meta?.origin==="WHATSAPP_NATIVE_TEXT" && meta.firstContact===true;
  if(firstContact && record.status!=="NEEDS_REVIEW") return false;
  if(record.reviewReason!==(record.status==="READY"?passiveProductReadyReason:firstContact?passiveWhatsAppFirstContactReason:passiveProductReviewReason)) return false;
  return !!meta && meta.version===1 && meta.enquiryId===record.id && meta.status===record.status && typeof meta.messageId==="string" &&
    meta.messageId.length>0 && Number.isSafeInteger(meta.lineCount) && Number(meta.lineCount)>0;
}