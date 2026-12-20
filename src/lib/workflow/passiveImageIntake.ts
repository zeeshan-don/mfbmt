import { parseJson } from "../json";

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
type Pending = { version:1; kind:"ATTACHMENT_NOT_READ"; enquiryId:string; messageId:string; attachments:{id:string; sha256:string}[] };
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

/** This is only an intake state, not visual extraction, role/quantity assignment,
 * a supplier search, a permanent opt-out, or a release of any procurement hold. */
export function passiveImageIntake(input:{
  enquiryId:string; messageId:string; body:string; attachments:readonly Attachment[];
  readings:readonly Reading[]; roles:readonly Role[]; issues:readonly string[];
}):Pending|null {
  if(!input.enquiryId || !input.messageId || !shortImageQuoteRequest(input.body) ||
     input.attachments.length<1 || input.attachments.length>2 || input.readings.length!==input.attachments.length ||
     input.roles.length!==input.attachments.length || input.issues.length!==input.attachments.length) return null;
  if(new Set(input.attachments.map(x=>x.id)).size!==input.attachments.length ||
     new Set(input.attachments.map(x=>x.sha256)).size!==input.attachments.length ||
     new Set(input.issues).size!==input.issues.length) return null;
  for(const file of input.attachments) {
    if(!file.id || file.messageId!==input.messageId || !Number.isSafeInteger(file.sizeBytes) || file.sizeBytes<=0 ||
       !/^[a-f0-9]{64}$/.test(file.sha256)) return null;
    const matches=input.readings.filter(x=>x.attachmentId===file.id), roles=input.roles.filter(d=>d.sourceDocumentId===file.id);
    if(matches.length!==1 || roles.length!==1 || matches[0].originalBytesVerified!==true) return null;
    const a=matches[0].analysis, m=a.metadata, role=roles[0], w=m?.width, h=m?.height;
    if(a.format!=="PNG" || a.detectedMime!=="image/png" || a.extensionMismatch || a.declaredMimeMismatch || a.pageCount!==1 || a.processingStatus!=="NEEDS_REVIEW" || a.text.trim() || a.tables?.length || a.images?.length ||
       m?.imageReaderState!=="OCR_DISABLED" || m?.frameCount!==1 || m?.encrypted===true || m?.sizeBytes!==file.sizeBytes ||
       typeof w!=="number" || !Number.isSafeInteger(w) || w<300 ||
       typeof h!=="number" || !Number.isSafeInteger(h) || h<140 || w/h>5 ||
       role.filename!==file.filename || role.role!=="UNKNOWN" || role.decision!=="REVIEW" ||
       !input.issues.includes(role.filename+": "+role.rationale)) return null;
    // No image is inferred to be either product demand or merely decorative.
    // The original, verified image is simply kept as unassigned source.
  }
  return {version:1,kind:"ATTACHMENT_NOT_READ",enquiryId:input.enquiryId,messageId:input.messageId,
    attachments:input.attachments.map(file=>({id:file.id,sha256:file.sha256}))};
}

export function readPassiveImageIntake(record:RecordShape):Pending|null {
  if(record.status!=="NEEDS_REVIEW" || record.reviewReason!==passiveImageReason) return null;
  const p=parseJson<{argusImageIntakePending?:Pending}|null>(record.extractedJson,null)?.argusImageIntakePending;
  if(!p || p.version!==1 || p.kind!=="ATTACHMENT_NOT_READ" || p.enquiryId!==record.id ||
     typeof p.messageId!=="string" || !p.messageId || !Array.isArray(p.attachments) || p.attachments.length<1 ||
     p.attachments.length>2 || !p.attachments.every(file=>file && typeof file.id==="string" && file.id &&
       typeof file.sha256==="string" && /^[a-f0-9]{64}$/.test(file.sha256)) ||
     new Set(p.attachments.map(file=>file.id)).size!==p.attachments.length ||
     new Set(p.attachments.map(file=>file.sha256)).size!==p.attachments.length) return null;
  return p;
}

/** Existing product corrections invalidate the adjacent evidence state in
 * queries as soon as an active product row is present. */
export function hasPassiveImageIntake(record:RecordShape, activeRows:number):boolean {
  return activeRows===0 && readPassiveImageIntake(record)!==null;
}
