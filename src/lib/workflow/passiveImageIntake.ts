import { parseJson } from "../json";

const exceptionDetails = {
  ORDER_QUANTITY_NOT_STATED:"The request does not state how many to quote. The card's unit describes the material and is not an order quantity.",
  ADDITIONAL_CARD_UNASSIGNED:"The request names one card, but another card was also received and could not be assigned a role.",
  NAMED_CARD_NOT_MATCHED:"The card named in the request does not match the original attachment that came with it.",
  CARD_DETAILS_CONFLICT:"The request and the attached card disagree on the item details or unit.",
} as const;
export type CardException=keyof typeof exceptionDetails;
export const passiveCardExceptionReason = "Product card not assigned";
export function passiveCardExceptionDetail(code:CardException) {
  return exceptionDetails[code]+" Argus kept the original message and attachments. No product, quotation or supplier outreach was created.";
}
export const passiveCardReason = "Product card partially read";
export const passiveCardDetail = "Argus retained the labelled specifications on the material card. The complete demand and its quantity are not established. No product, quotation or supplier outreach was created.";
export const passiveImageReason = "Attachment not read yet";
export const passiveImageDetail = "Argus has the original images but no image reading is available for this request. No products or quotation were created.";
type Attachment = { id:string; messageId:string|null; sha256:string; sizeBytes:number; filename:string };
type Reading = {
  attachmentId:string; originalBytesVerified?:boolean;
  analysis:{
    format:string; pageCount:number|null; text:string; tables?:unknown[]; images?:unknown[];
    processingStatus:string; detectedMime?:string; extensionMismatch?:boolean; declaredMimeMismatch?:boolean; metadata?:Record<string,unknown>;
  };
};
type Role = { sourceDocumentId:string; filename:string; role:string; decision:string; rationale:string };
type Pending = { version:1; kind:"ATTACHMENT_NOT_READ"|"ATTACHMENT_CARD_OBSERVED"; enquiryId:string; messageId:string; attachments:{id:string; sha256:string; processingStatus?:string; sizeBytes?:number; confidence?:unknown;filename?:string;textSha?:string}[]; contactId?:string; sourceBodySha?:string;resolution?:CardException };
type RecordShape = { id:string; status:string; reviewReason?:string|null; extractedJson?:string|null };

// Authored clause (not a forwarded subject or image name) must independently ask
// for a quotation. This recognises only the no-prose shape: no order count,
// substitutions, delivery conditions, or other message fragments are discarded.
export function shortImageQuoteRequest(body:string):boolean {
  if(!body || body.length>420) return false;
  const lines=body.split(/\r?\n/).map(part=>part.trim()).filter(Boolean);
  if(lines.length>5) return false;
  const greeting=/^(?:dear|hi|hello)\s+(?:team|sir|madam|all)\s*[,!.]?$/i;
  const quote=/^(?:please|kindly)\s+(?:quote(?:\s+us)?|(?:send|give|provide)(?:\s+(?:us|me|your|the|a|best)){0,3}\s+(?:quote|quotation))\s*[,!.]?$/i;
  const mark=/^\[cid:[\w.%-]{1,90}@[\w.-]{1,90}\]$/i;
  if(greeting.test(lines[0]??"")) lines.shift();
  return quote.test(lines.shift()??"") && lines.length<=3 && lines.every(line=>mark.test(line));
}


/** Also accept a bounded, authored "for the following" quote plus logistics and
 * at most one unbound amount when identity is only in unread attachments. No
 * phrase, count or signature detail is assigned to any of the files. */
export function currentImageQuoteWithoutProductRows(body:string):boolean {
  if(shortImageQuoteRequest(body)) return true;
  if(!body || body.length>2200) return false;
  const lines=body.split(/\r?\n/).map(part=>part.trim()).filter(Boolean);
  const signoff=lines.findIndex(line=>/^(?:(?:thanks|thank you)\s*(?:&|and|,)?\s*)?(?:(?:best|kind)\s+)?regards?[!.,]*$/i.test(line));
  if(signoff<1 || signoff>7 || lines.length>46) return false;
  const tail=lines.slice(signoff+1);
  if(tail.some(line=>/\b(?:please|kindly|quote|quotation|rfq|qty|quantity|(?:purchase|sales)\s+order|more items|also order)\b|\b\d+\s+(?:pcs|pieces|nos|sets?|kg|ea)\b|\bM\d+\s*[x×]\s*\d+/i.test(line))) return false;
  const lead=lines.slice(0,signoff);
  const stamp=/^urgent\s*[!.:]?$/i;
  const greeting=/^(?:dear|hi|hello)\s+(?:team|sir(?:['’]s)?|sirs|madam|all)\s*[,!.]?$/i;
  if(stamp.test(lead[0]??"")) lead.shift();
  if(greeting.test(lead[0]??"")) lead.shift();
  const request=/^(?:please|kindly)\s+(?:urgently\s+)?(?:(?:send|give|provide)\s+(?:us\s+)?(?:your\s+)?(?:a\s+)?quot(?:ation|e)|quote)(?:\s+with\s+(?:the\s+)?(?:best\s+)?(?:expedited\s+)?delivery schedule)?(?:\s+(?:by today|asap))?\s+for\s+(?:the following|the attached images|the items shown below)\s*[.!:]?$/i;
  if(!request.test(lead.shift()??"")) return false;
  const reason=/^(?:this|it)\s+is\s+(?:needed|required)\s+for\s+(?:an?\s+|the\s+)?(?:(?:ongoing|planned)\s+)?(?:outage|maintenance)\s*[.!]?$/i;
  const unboundAmount=/^qty\s*:\s*[1-9]\d{0,7}\s+(?:nos|pcs|ea|sets?|kg)\s*\.?$/i;
  if(reason.test(lead[0]??"")) lead.shift();
  return lead.length===0 || (lead.length===1 && unboundAmount.test(lead[0]));
}


/** This is only an intake state, not visual extraction, role/quantity assignment,
 * a supplier search, a permanent opt-out, or a release of any procurement hold. */
export function passiveImageIntake(input:{
  enquiryId:string; messageId:string; body:string; attachments:readonly Attachment[];
  readings:readonly Reading[]; roles:readonly Role[]; issues:readonly string[];
}):Pending|null {
  const short=shortImageQuoteRequest(input.body);
  if(!input.enquiryId || !input.messageId || !currentImageQuoteWithoutProductRows(input.body) ||
     input.attachments.length<1 || input.attachments.length>(short?2:12) || input.readings.length!==input.attachments.length ||
     input.roles.length!==input.attachments.length || input.issues.length!==input.attachments.length) return null;
  if(new Set(input.attachments.map(x=>x.id)).size!==input.attachments.length ||
     new Set(input.attachments.map(x=>x.sha256)).size!==input.attachments.length ||
     new Set(input.issues).size!==input.issues.length) return null;
  let substantial=0;
  for(const file of input.attachments) {
    if(!file.id || file.messageId!==input.messageId || !Number.isSafeInteger(file.sizeBytes) || file.sizeBytes<=0 ||
       !/^[a-f0-9]{64}$/.test(file.sha256)) return null;
    const matches=input.readings.filter(x=>x.attachmentId===file.id), roles=input.roles.filter(d=>d.sourceDocumentId===file.id);
    if(matches.length!==1 || roles.length!==1 || matches[0].originalBytesVerified!==true) return null;
    const a=matches[0].analysis, m=a.metadata, role=roles[0], w=m?.width, h=m?.height;
    if(!((a.format==="PNG" && a.detectedMime==="image/png") || (a.format==="JPEG" && a.detectedMime==="image/jpeg")) || a.extensionMismatch || a.declaredMimeMismatch || a.pageCount!==1 || a.processingStatus!=="NEEDS_REVIEW" || a.text.trim() || a.tables?.length || a.images?.length ||
       m?.imageReaderState!=="OCR_DISABLED" || m?.frameCount!==1 || m?.encrypted===true || m?.sizeBytes!==file.sizeBytes ||
       typeof w!=="number" || !Number.isSafeInteger(w) || w<=0 ||
       typeof h!=="number" || !Number.isSafeInteger(h) || h<=0 ||
       role.filename!==file.filename || role.role!=="UNKNOWN" || role.decision!=="REVIEW" ||
       !input.issues.includes(role.filename+": "+role.rationale)) return null;
    if(w>=300 && h>=140 && w/h<=5) substantial++;
    // No image is inferred to be either product demand or merely decorative.
    // The original, verified image is simply kept as unassigned source.
  }
  if(!substantial || (short && substantial!==input.attachments.length)) return null;
  return {version:1,kind:"ATTACHMENT_NOT_READ",enquiryId:input.enquiryId,messageId:input.messageId,
    attachments:input.attachments.map(file=>({id:file.id,sha256:file.sha256}))};
}

export function readPassiveImageIntake(record:RecordShape):Pending|null {
  if(record.status!=="NEEDS_REVIEW" || (![passiveImageReason,passiveCardReason,passiveCardExceptionReason].includes(record.reviewReason??""))) return null;
  const p=parseJson<{argusImageIntakePending?:Pending}|null>(record.extractedJson,null)?.argusImageIntakePending;
  if(!p || p.version!==1 || p.kind!==(record.reviewReason===passiveImageReason?"ATTACHMENT_NOT_READ":"ATTACHMENT_CARD_OBSERVED") || p.enquiryId!==record.id ||
     typeof p.messageId!=="string" || !p.messageId || !Array.isArray(p.attachments) || p.attachments.length<1 ||
     p.attachments.length>12 || !p.attachments.every(file=>file && typeof file.id==="string" && file.id &&
       typeof file.sha256==="string" && /^[a-f0-9]{64}$/.test(file.sha256)) ||
     new Set(p.attachments.map(file=>file.id)).size!==p.attachments.length ||
     new Set(p.attachments.map(file=>file.sha256)).size!==p.attachments.length) return null;
  if(record.reviewReason===passiveCardExceptionReason) {
    const count=p.resolution==="ADDITIONAL_CARD_UNASSIGNED"?2:1;
    if(!p.resolution || !Object.hasOwn(exceptionDetails,p.resolution) || !p.contactId || !/^[a-f0-9]{64}$/.test(p.sourceBodySha??"") ||
      p.attachments.length!==count || !p.attachments.every(f=>f && typeof f.filename==="string" && /^[a-f0-9]{64}$/.test(f.textSha??"") &&
        Number.isSafeInteger(f.sizeBytes) && Number(f.sizeBytes)>0 && typeof f.confidence==="number" && f.confidence>=90 && f.confidence<=100 &&
        ["PARTIAL","COMPLETED"].includes(f.processingStatus??""))) return null;
    return p;
  }
  if(p.resolution!==undefined) return null;
  if(p.kind==="ATTACHMENT_CARD_OBSERVED") {
    const card=parseJson<{argusCardEvidence?:{kind?:string;messageId?:string;enquiryId?:string;completeDemand?:boolean;quantityAssociated?:boolean;observations?:{attachmentId:string;sha256:string}[];unassignedAttachments?:{id:string;sha256:string}[]}}>(record.extractedJson,{}).argusCardEvidence;
    if(!p.sourceBodySha || !/^[a-f0-9]{64}$/.test(p.sourceBodySha) || !p.contactId || !p.attachments.every(f=>Number.isSafeInteger(f.sizeBytes) && Number(f.sizeBytes)>0 && typeof f.confidence==="number" && f.confidence>=0 && f.confidence<=100) || card?.kind!=="UNASSIGNED_IMAGE_CARD_EVIDENCE" || card.messageId!==p.messageId || card.enquiryId!==p.enquiryId || card.completeDemand!==false || card.quantityAssociated!==false ||
      !Array.isArray(card.observations) || card.observations.length!==1 || !Array.isArray(card.unassignedAttachments) || card.unassignedAttachments.length!==p.attachments.length-1) return null;
    const read=card.observations[0];
    if(!read || !p.attachments.some(f=>f.id===read.attachmentId && f.sha256===read.sha256 && ["PARTIAL","COMPLETED"].includes(f.processingStatus??"")) ||
      !p.attachments.filter(f=>f.id!==read.attachmentId).every(f=>f.processingStatus==="NEEDS_REVIEW" && card.unassignedAttachments!.some(u=>u?.id===f.id && u.sha256===f.sha256))) return null;
  }
  return p;
}

/** Existing product corrections invalidate the adjacent evidence state in
 * queries as soon as an active product row is present. */
export function hasPassiveImageIntake(record:RecordShape, activeRows:number):boolean {
  return activeRows===0 && readPassiveImageIntake(record)?.kind==="ATTACHMENT_NOT_READ";
}
