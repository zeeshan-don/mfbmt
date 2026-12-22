import {createHash} from "node:crypto";
import {parseJson} from "../json";
import {canonicalPhone} from "../intake/identity";
import {explicitSingleRasterRequest} from "./unknownSenderImageHold";
import {currentFirstContactProducts,type FirstContactImageAnchor,type FirstContactProducts} from "./firstContactLocalProducts";
import type {ProcessedPackageDocument} from "../intake/documentPackage";

export const waImageTitle="WhatsApp products read locally";
export const waImageUnresolved="Argus retained the WhatsApp image but could not verify a complete local product table. No products were sourced or sent to another service.";
const hash=(value:string)=>createHash("sha256").update(value).digest("hex");
export function whatsappImageSha(value:unknown):string|null{
 if(typeof value!=="string")return null;
 if(/^[a-f0-9]{64}$/i.test(value))return value.toLowerCase();
 if(/^[A-Za-z0-9+/]{43}=$/.test(value)){
  const bytes=Buffer.from(value,"base64");
  if(bytes.length===32&&bytes.toString("base64")===value)return bytes.toString("hex");
 }
 return null;
}
export type WaImageReceipt={
 version:1;mediaId:string;filename:string;attachmentId:string;sha256:string;mimeType:"image/png"|"image/jpeg";sizeBytes:number;
};
type Message={id:string;externalMessageId:string;toPhoneNumberId:string|null;channel:string;direction:string;
 fromAddress:string;body:string|null;bodyRetained:boolean;classification:string|null;processingStatus:string;rawMeta:string|null};
type File={id:string;filename:string;messageId:string|null;sha256:string;sizeBytes:number;mimeType:string|null};
type Row={id:string;channel:string;status:string;reviewReason?:string|null;classification:string;contactId:string|null;extractedJson?:string|null};
export type WaImageProof={version:1;messageId:string;externalId:string;receivingNumber:string;providerPayloadSha:string;
 anchor:FirstContactImageAnchor; receipt:WaImageReceipt};
export function waMediaOrigin(message:Message,file:File){
 const x=parseJson<{whatsappNativeImage?:boolean;whatsappNativeImageReceipt?:WaImageReceipt;pendingMedia?:unknown[];mediaFailures?:unknown[];whatsappReplyToId?:string}>(message.rawMeta,{});
 const r=x.whatsappNativeImageReceipt,from=canonicalPhone(message.fromAddress);
 if(!r||r.version!==1||x.whatsappNativeImage!==true||x.pendingMedia?.length||x.mediaFailures?.length||x.whatsappReplyToId||
      message.channel!=="WHATSAPP"||message.direction!=="INBOUND"||message.classification!=="RFQ"||!from||!message.toPhoneNumberId||
      !message.bodyRetained||!message.body||!explicitSingleRasterRequest(message.body)||!r.mediaId||
      r.attachmentId!==file.id||file.messageId!==message.id||r.filename!==file.filename||r.sizeBytes!==file.sizeBytes||
      r.sha256!==file.sha256||!whatsappImageSha(r.sha256)||r.mimeType!==file.mimeType||
      (r.mimeType!=="image/png"&&r.mimeType!=="image/jpeg"))return null;
 return {r,from,bodyHash:hash(message.body)};
}
export function proveWaImage(input:{enquiryId:string;contactId:string;message:Message;file:File;reading:ProcessedPackageDocument;
  payloadSha:string}):WaImageProof|null{
 const {message,file,reading}=input,base=waMediaOrigin(message,file),a=reading.analysis,m=a.metadata;
 if(!base||!message.toPhoneNumberId||!whatsappImageSha(input.payloadSha)||!reading.originalBytesVerified||file.id!==reading.attachmentId||
   a.detectedMime!==base.r.mimeType||a.extensionMismatch||a.declaredMimeMismatch||a.pageCount!==1||m?.frameCount!==1||
   m.encrypted||m.sizeBytes!==file.sizeBytes||a.encrypted||a.tables?.length||
   !["PNG","JPEG"].includes(a.format)||typeof m.width!=="number"||typeof m.height!=="number"||
   !Number.isSafeInteger(m.width)||!Number.isSafeInteger(m.height)||m.width<120||m.height<80)return null;
 return {version:1,messageId:message.id,externalId:message.externalMessageId,receivingNumber:message.toPhoneNumberId,
  providerPayloadSha:input.payloadSha,receipt:base.r,anchor:{enquiryId:input.enquiryId,contactId:input.contactId,messageId:message.id,
   senderSha:hash(base.from),bodySha:base.bodyHash,files:[{id:file.id,sha256:file.sha256,sizeBytes:file.sizeBytes,filename:file.filename,
     format:a.format as "PNG"|"JPEG",width:m.width,height:m.height}]}};
}
export function readWaImage(row:Row):{proof:WaImageProof;products:FirstContactProducts}|null{
 if(row.channel!=="WHATSAPP"||row.status!=="NEEDS_REVIEW"||row.classification!=="RFQ"||row.reviewReason!==waImageTitle||!row.contactId)return null;
 const raw=parseJson<{argusWaImageProof?:WaImageProof}>(row.extractedJson,{});
 const proof=raw.argusWaImageProof;
 if(!proof||proof.version!==1||proof.anchor?.contactId!==row.contactId||proof.anchor.enquiryId!==row.id||proof.anchor.messageId!==proof.messageId||
      !proof.receipt||!whatsappImageSha(proof.providerPayloadSha)||!Array.isArray(proof.anchor.files)||proof.anchor.files.length!==1)return null;
 const products=currentFirstContactProducts(row.extractedJson??null,proof.anchor);
 return products?{proof,products}:null;
}
export function matchesWaImage(proof:WaImageProof,message:Message,file:File){
 const now=waMediaOrigin(message,file);
 return !!now&&message.processingStatus==="NEEDS_REVIEW"&&proof.externalId===message.externalMessageId&&proof.messageId===message.id&&
    proof.receivingNumber===message.toPhoneNumberId&&proof.anchor.bodySha===now.bodyHash&&proof.anchor.senderSha===hash(now.from)&&
    proof.receipt.attachmentId===now.r.attachmentId&&proof.receipt.mediaId===now.r.mediaId&&proof.receipt.sha256===now.r.sha256;
}
