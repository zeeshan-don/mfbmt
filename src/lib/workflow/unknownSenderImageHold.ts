import { createHash } from "node:crypto";
import { detectDocumentFormat } from "../intake/formats";
import { parseEmailAddress } from "../intake/identity";
import { parseJson } from "../json";
import { currentImageQuoteWithoutProductRows, shortImageQuoteRequest, type passiveImageIntake } from "./passiveImageIntake";

export const unknownImageTitle = "Sender not established";
export const unknownImageDetail = "Argus kept the original images and did not send them to AI. No product, quote or outreach was created.";
const digest = (input:string) => createHash("sha256").update(input).digest("hex");
const sha = (v:unknown):v is string => typeof v==="string" && /^[a-f0-9]{64}$/.test(v);
type Packet = Parameters<typeof passiveImageIntake>[0];

export function inboundImageAttachmentHint(file:{filename:string;mimeType?:string|null;buffer?:Buffer}) {
 return /^image\//i.test(file.mimeType??"") || /\.(?:png|jpe?g|webp|tiff?|bmp|gif|heic|heif|avif|svg)$/i.test(file.filename) ||
  Boolean(file.buffer&&detectDocumentFormat(file.buffer,file.filename).info.parser==="image");
}

type Source = { id:string;fromAddress:string;rawMeta:string|null;body:string|null;bodyRetained:boolean;
 channel:string;direction:string;classification:string|null;processingStatus:string };
type FileProof = {id:string;sha256:string;sizeBytes:number;filename:string;format:"PNG"|"JPEG";state:string;extractionStatus:string;
 width:number;height:number;readerState:string|null;ocrConfidence:number|null};
type Hold = {version:1;kind:"UNESTABLISHED_SENDER_IMAGE";enquiryId:string;messageId:string;senderSha:string;bodySha:string;contactId:string|null;files:FileProof[]};
export type UnknownImageRow={id:string;status:string;reviewReason?:string|null;extractedJson?:string|null;contactId:string|null;channel:string;classification:string;items?:readonly {id?:string}[]};

export function hasRecordedEmailAuthenticationFailure(headers?:Record<string,string>|null) {
 return Object.entries(headers??{}).some(([key,value])=>
  (/^authentication-results$/i.test(key.trim()) && typeof value==="string" && /\b(?:spf|dkim|dmarc)\s*=\s*(?:fail|softfail|permerror|temperror)\b/i.test(value)) ||
  (/^received-spf$/i.test(key.trim()) && typeof value==="string" && /^\s*(?:fail|softfail|permerror|temperror)\b/i.test(value)));
}

export function currentUnknownImageSender(m:Source):string|null {
 if(m.channel!=="EMAIL"||m.direction!=="INBOUND"||m.classification!=="RFQ"||!m.bodyRetained||!m.body||m.body.length>=20_000)return null;
 const raw=parseJson<{attachmentFetchIncomplete?:boolean;bodyTruncated?:boolean;authoredInlineAttachmentAmbiguous?:boolean;emailHeaders?:Record<string,string>|null}|null>(m.rawMeta,m.rawMeta?null:{});
 const address=parseEmailAddress(m.fromAddress);
 if(!raw||!address||raw.attachmentFetchIncomplete||raw.bodyTruncated||raw.authoredInlineAttachmentAmbiguous||hasRecordedEmailAuthenticationFailure(raw.emailHeaders)||
  Object.entries(raw.emailHeaders??{}).some(([name,value])=>/^from$/i.test(name.trim())&&(typeof value!=="string"||parseEmailAddress(value)!==address)))return null;
 return address;
}

export const explicitSingleRasterRequest=(body:string)=>shortImageQuoteRequest(body)||/^(?:(?:hi|hello|dear)(?: (?:team|sir|sales team|madam|all))?[.! ,]*\s+)?(?:please|kindly)\s+quote\s+your\s+best\s+price\s+for\s+(?:the\s+)?attached\s+items[.! ]*$/i.test(body.trim())||/^(?:(?:hi|hello|dear)(?: (?:team|sir|sales team|madam|all))?[.! ,]*\s+)?(?:please|kindly)\s+(?:quote(?:\s+us)?|(?:send|provide)(?: us)? (?:a|your) quot(?:ation|e) for)\s+(?:the )?(?:attached (?:table|list|photo|image|items)|(?:all (?:the )?)?items (?:shown |listed )?in the attached (?:table|image|photo))[.! ]*$/i.test(body.trim());
const currentQuote=(body:string)=>explicitSingleRasterRequest(body)||currentImageQuoteWithoutProductRows(body) ||
 /^(?:(?:dear|hi) (?:team|sir|all)[.,!]?\s*\n\s*)?(?:please|kindly)\s+(?:quote|send (?:your |a )?quotation for|provide (?:a |your )?quote for)\s+(?:the )?(?:attached (?:image|photo|picture|item|list)s?|items? (?:in the image|shown in the image))[.!]?\s*$/i.test(body.trim());

export function proveUnknownImageHold(input:{enquiryId:string;contactId:string|null;source:Source;authoredBody:string;files:Packet["attachments"];readings:Packet["readings"]}):Hold|null {
 const m=input.source,address=currentUnknownImageSender(m);
 const n=input.files.length;
 if(!input.enquiryId||!address||!m.body||!currentQuote(input.authoredBody)||n<1||n>4||input.readings.length!==n||
    new Set(input.files.map(f=>f.id)).size!==n||new Set(input.files.map(f=>f.sha256)).size!==n)return null;
 const files:FileProof[]=[];
 for(const f of input.files){
  const reads=input.readings.filter(r=>r.attachmentId===f.id);
  if(!f.id||f.messageId!==m.id||!sha(f.sha256)||!Number.isSafeInteger(f.sizeBytes)||f.sizeBytes<8||reads.length!==1||reads[0].originalBytesVerified!==true)return null;
  const a=reads[0].analysis as Packet["readings"][number]["analysis"] & {status?:string;ocrUsed?:boolean};
  const meta=a.metadata, w=meta?.width,h=meta?.height, reader=meta?.imageReaderState??null, conf=meta?.ocrConfidence??null;
  const goodFormat=(a.format==="PNG"&&a.detectedMime==="image/png")||(a.format==="JPEG"&&a.detectedMime==="image/jpeg");
  if(!goodFormat||a.extensionMismatch||a.declaredMimeMismatch||a.pageCount!==1||meta?.frameCount!==1||meta?.sizeBytes!==f.sizeBytes||
      meta?.encrypted===true||typeof w!=="number"||!Number.isSafeInteger(w)||w<120||typeof h!=="number"||!Number.isSafeInteger(h)||h<80||
      a.tables?.length)return null;
  const localOnly=a.status==="NEEDS_REVIEW"&&a.processingStatus==="NEEDS_REVIEW"&&!a.text.trim()&&(reader==="VISION_READY"||reader==="OCR_DISABLED")&&conf===null;
  const ocrRead=a.status==="OCR_USED"&&a.ocrUsed===true&&["PARTIAL","COMPLETED"].includes(a.processingStatus)&&
    typeof conf==="number"&&Number.isFinite(conf)&&conf>=45&&conf<=100&&reader===null;
  if(!localOnly&&!ocrRead)return null;
  files.push({id:f.id,sha256:f.sha256,sizeBytes:f.sizeBytes,filename:f.filename,format:a.format as "PNG"|"JPEG",state:a.processingStatus,
   extractionStatus:a.status!,width:w,height:h,readerState:reader as string|null,ocrConfidence:conf as number|null});
 }
 return {version:1,kind:"UNESTABLISHED_SENDER_IMAGE",enquiryId:input.enquiryId,messageId:m.id,contactId:input.contactId,senderSha:digest(address),bodySha:digest(m.body),files};
}

export function readUnknownImageHold(row:UnknownImageRow):Hold|null {
 if(row.status!=="NEEDS_REVIEW"||row.channel!=="EMAIL"||row.classification!=="RFQ"||row.reviewReason!==unknownImageTitle)return null;
 const p=parseJson<{argusUnknownImageHold?:Hold}|null>(row.extractedJson,null)?.argusUnknownImageHold;
 if(!p||p.kind!=="UNESTABLISHED_SENDER_IMAGE"||p.version!==1||p.enquiryId!==row.id||p.contactId!==row.contactId||!p.messageId||!sha(p.senderSha)||!sha(p.bodySha)||
  !Array.isArray(p.files)||p.files.length<1||p.files.length>4||!p.files.every(f=>f&&f.id&&sha(f.sha256)&&Number.isSafeInteger(f.sizeBytes)&&f.sizeBytes>0)||
  new Set(p.files.map(f=>f.id)).size!==p.files.length||new Set(p.files.map(f=>f.sha256)).size!==p.files.length)return null;
 return p;
}

export const unknownImageFileSelect={id:true,sha256:true,sizeBytes:true,messageId:true,filename:true,processingStatus:true,extractionStatus:true,detectedFormat:true,metadataJson:true} as const;
type File = {id:string;sha256:string;sizeBytes:number;messageId:string|null;filename:string;processingStatus:string;extractionStatus:string|null;detectedFormat:string|null;metadataJson:string|null};

export function matchesCurrentUnknownImageHold(p:Hold,source:Source|null,files:readonly File[],sender:string):boolean{
 if(!source||source.id!==p.messageId||source.processingStatus!=="NEEDS_REVIEW"||!source.body||digest(source.body)!==p.bodySha||digest(sender)!==p.senderSha||files.length!==p.files.length)return false;
 return p.files.every(x=>files.some(f=>{
  const meta=parseJson<Record<string,unknown>|null>(f.metadataJson,null);
  return !!meta&&f.id===x.id&&f.messageId===source.id&&f.sha256===x.sha256&&f.sizeBytes===x.sizeBytes&&f.filename===x.filename&&
   f.detectedFormat===x.format&&f.extractionStatus===x.extractionStatus&&f.processingStatus===x.state&&meta.frameCount===1&&meta.encrypted!==true&&
   meta.sizeBytes===x.sizeBytes&&meta.width===x.width&&meta.height===x.height&&
   (meta.imageReaderState??null)===x.readerState&&(meta.ocrConfidence??null)===x.ocrConfidence;
 }));
}
