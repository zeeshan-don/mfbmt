import { createHash } from "node:crypto";
import { parseEmailAddress } from "../intake/identity";
import { parseJson } from "../json";
import { passiveImageIntake, shortImageQuoteRequest } from "./passiveImageIntake";

export const attachmentIntegrityTitle="Attachment integrity not verified";
export const attachmentIntegrityDetail="Argus kept the original files. One could not be verified as one complete image. No products were read or sourced.";

type ScopedInput=Parameters<typeof passiveImageIntake>[0];
type BoundFile={id:string;sha256:string;sizeBytes:number;structure:"UNVERIFIED"|"SINGLE_FRAME"};
type Diagnostic={version:1;kind:"ATTACHMENT_INTEGRITY_UNVERIFIED";enquiryId:string;messageId:string;contactId:string;bodySha256:string;files:BoundFile[]};
type RecordShape={id:string;channel:string;classification:string;contactId:string|null;status:string;reviewReason?:string|null;extractedJson?:string|null};
const sha=(value:string)=>createHash("sha256").update(value,"utf8").digest("hex");
const digest=(value:unknown):value is string=>typeof value==="string" && /^[a-f0-9]{64}$/.test(value);
export const integrityFilesSelect={id:true,messageId:true,sha256:true,sizeBytes:true,processingStatus:true,metadataJson:true} as const;
export const integrityMessageSelect={id:true,channel:true,direction:true,classification:true,body:true,bodyRetained:true,rawMeta:true,fromAddress:true,processingStatus:true} as const;
export const integrityContactSelect={id:true,email:true,kind:true} as const;
type CurrentFile={id:string;messageId:string|null;sha256:string;sizeBytes:number;processingStatus:string;metadataJson:string|null};
type CurrentMessage={id:string;channel:string;direction:string;classification:string|null;body:string|null;bodyRetained:boolean;rawMeta:string|null;fromAddress:string;processingStatus:string};
type CurrentContact={id:string;email:string|null;kind:string};

/** The entire saved blob must still hash to the registered original. A decoded
 * preview, a valid sibling image, or a package checksum never proves the frame
 * structure of the failing file. This state grants no reading or send permission. */
export function proveAttachmentIntegrityDiagnostic(input:ScopedInput & {contactId:string;originalBody:string}):Diagnostic|null {
  if(!input.enquiryId || !input.messageId || !input.contactId || !shortImageQuoteRequest(input.originalBody) ||
     !shortImageQuoteRequest(input.body) || input.attachments.length!==2 || input.readings.length!==2 ||
     input.roles.length!==2 || input.issues.length!==2 || new Set(input.issues).size!==2 ||
     new Set(input.attachments.map(f=>f.id)).size!==2 || new Set(input.attachments.map(f=>f.sha256)).size!==2) return null;
  const files:BoundFile[]=[];
  for(const file of input.attachments) {
    if(!file.id || file.messageId!==input.messageId || !digest(file.sha256) ||
       !Number.isSafeInteger(file.sizeBytes) || file.sizeBytes<1) return null;
    const readings=input.readings.filter(r=>r.attachmentId===file.id), roles=input.roles.filter(r=>r.sourceDocumentId===file.id);
    if(readings.length!==1 || readings[0].originalBytesVerified!==true || roles.length!==1) return null;
    const a=readings[0].analysis, m=a.metadata, role=roles[0], w=m?.width, h=m?.height;
    if(a.format!=="PNG" || a.detectedMime!=="image/png" || a.extensionMismatch || a.declaredMimeMismatch ||
       a.pageCount!==1 || a.processingStatus!=="NEEDS_REVIEW" || a.text.trim() || a.tables?.length || a.images?.length ||
       m?.imageReaderState!=="OCR_DISABLED" || (m.frameCount!==null && m.frameCount!==1) ||
       m.encrypted===true || m.sizeBytes!==file.sizeBytes ||
       typeof w!=="number" || !Number.isSafeInteger(w) || w<300 ||
       typeof h!=="number" || !Number.isSafeInteger(h) || h<140 || w/h>5 ||
       role.filename!==file.filename || role.role!=="UNKNOWN" || role.decision!=="REVIEW" ||
       !input.issues.includes(role.filename+": "+role.rationale)) return null;
    files.push({id:file.id,sha256:file.sha256,sizeBytes:file.sizeBytes,structure:m.frameCount===null?"UNVERIFIED":"SINGLE_FRAME"});
  }
  if(files.filter(f=>f.structure==="UNVERIFIED").length!==1) return null;
  return {version:1,kind:"ATTACHMENT_INTEGRITY_UNVERIFIED",enquiryId:input.enquiryId,
    messageId:input.messageId,contactId:input.contactId,bodySha256:sha(input.originalBody),files};
}

export function readAttachmentIntegrityDiagnostic(record:RecordShape):Diagnostic|null {
  if(record.channel!=="EMAIL" || record.classification!=="RFQ" || record.status!=="NEEDS_REVIEW" || record.reviewReason!==attachmentIntegrityDetail) return null;
  const p=parseJson<{argusAttachmentIntegrityDiagnostic?:Diagnostic}|null>(record.extractedJson,null)?.argusAttachmentIntegrityDiagnostic;
  if(!p || p.version!==1 || p.kind!=="ATTACHMENT_INTEGRITY_UNVERIFIED" || p.enquiryId!==record.id ||
     typeof p.messageId!=="string" || !p.messageId || typeof p.contactId!=="string" || !p.contactId ||
     p.contactId!==record.contactId || !digest(p.bodySha256) ||
     !Array.isArray(p.files) || p.files.length!==2 || !p.files.every(f=>f && typeof f.id==="string" && f.id &&
       digest(f.sha256) && Number.isSafeInteger(f.sizeBytes) && f.sizeBytes>0 && ["UNVERIFIED","SINGLE_FRAME"].includes(f.structure)) ||
     new Set(p.files.map(f=>f.id)).size!==2 || new Set(p.files.map(f=>f.sha256)).size!==2 ||
     p.files.filter(f=>f.structure==="UNVERIFIED").length!==1) return null;
  return p;
}

/** Read-side verifier shared by the owner queue and actual enquiry surfaces.
 * Stale membership, a changed source, a new product or operational failure
 * restores the ordinary workflow instead of relying on a persisted badge. */
export function currentAttachmentIntegrityDiagnostic(
  record:RecordShape, activeRows:number, message:CurrentMessage|null|undefined,
  contact:CurrentContact|null|undefined, files:readonly CurrentFile[], ownerApproval:boolean,
):Diagnostic|null {
  const p=ownerApproval && activeRows===0 ? readAttachmentIntegrityDiagnostic(record) : null;
  if(!p || !message || message.id!==p.messageId || message.channel!=="EMAIL" || message.direction!=="INBOUND" ||
     message.classification!=="RFQ" || message.processingStatus!=="NEEDS_REVIEW" || !message.bodyRetained ||
     typeof message.body!=="string" || !shortImageQuoteRequest(message.body) || sha(message.body)!==p.bodySha256 ||
     !contact || contact.id!==p.contactId || contact.kind!=="CUSTOMER") return null;
  const raw=parseJson<{attachmentFetchIncomplete?:boolean;bodyTruncated?:boolean;authoredInlineAttachmentAmbiguous?:boolean;
    emailHeaders?:Record<string,string>|null}>(message.rawMeta,{}) ?? {};
  const from=parseEmailAddress(message.fromAddress);
  if(!from || from!==parseEmailAddress(contact.email??"") || raw.attachmentFetchIncomplete || raw.bodyTruncated ||
     raw.authoredInlineAttachmentAmbiguous || Object.entries(raw.emailHeaders??{}).some(([name,value])=>
       /^from$/i.test(name.trim()) && (typeof value!=="string" || parseEmailAddress(value)!==from)) ||
     files.length!==2) return null;
  for(const bound of p.files) {
    const matches=files.filter(f=>f.id===bound.id);
    if(matches.length!==1) return null;
    const file=matches[0], m=parseJson<{imageReaderState?:string;frameCount?:number|null}>(file.metadataJson,{}) ?? {};
    if(file.sha256!==bound.sha256 || file.sizeBytes!==bound.sizeBytes || file.messageId!==message.id ||
       file.processingStatus!=="NEEDS_REVIEW" || m.imageReaderState!=="OCR_DISABLED" ||
       m.frameCount!==(bound.structure==="UNVERIFIED"?null:1)) return null;
  }
  return p;
}
