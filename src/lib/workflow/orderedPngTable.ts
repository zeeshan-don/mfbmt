import {createHash} from "node:crypto";
import {hasProductEvidence} from "../ai/segmentation";
import {decisiveCurrentIntent} from "../ai/currentMessageIntent";
import {procurementUnit} from "../catalog/procurementUnits";
import type { ProcessedPackageDocument } from "../intake/documentPackage";
import type { ExtractedTable } from "../intake/documents-core";
import {readOrderedVisualCells} from "../intake/visualTableEvidence";
import {readDemandTable} from "../intake/procurementTable";
import {readIntactLocalPng} from "./retainedTableObservation";

export const orderedPngTableId="ordered-png-table:1";
type Attachment = Parameters<typeof readIntactLocalPng>[0] & {enquiryId:string|null; filename:string};
type Input={enquiryId:string;messageId:string;body:string;authored:string;contactId:string;
  attachments:readonly Attachment[];readings:readonly ProcessedPackageDocument[];readOriginal:Parameters<typeof readIntactLocalPng>[1]};
const digest=(body:string)=>createHash("sha256").update(body).digest("hex");
const gate=()=>process.env.ARGUS_ORDERED_TABLE_OCR==="true";
const countRequest=/^(?:(?:please|kindly)\s+)?(?:quote|provide (?:a |your )?quotation for)\s+(?:all\s+)?(?:the\s+)?([1-9]\d?)\s+(?:line items|items|rows)\s+(?:(?:listed|shown)\s+)?in\s+the attached\s+(?:table|schedule|image)\s*(?::\s*|named\s+|called\s+|\s+)["']?([a-z0-9][a-z0-9_.-]{0,89}\.png)["']?\.?$/i;
const greetings=/^(?:dear (?:team|sir|sales team|madam)|hi|hello|(?:many )?thanks|thank you|good (?:morning|afternoon))[,.!]?$/i;
export function orderedTableDeclaration(body:string) {
  if(body.length>300||/[<>\uFFFD]/.test(body))return null;
  const lines=body.split(/\r?\n/).map(t=>t.trim()).filter(t=>t&&!greetings.test(t));
  if(lines.length!==1)return null;
  const m=countRequest.exec(lines[0]);
  if(!m||Number(m[1])>30||
     decisiveCurrentIntent({hasAttachments:true},{body:lines[0],subject:"",hasHistory:false,authoredLineCount:1})?.classification!=="RFQ")return null;
  return {count:Number(m[1]),filename:m[2]};
}

export async function readOrderedPngTable(input:Input) {
  if(!gate()||input.attachments.length!==1||input.readings.length!==1||
    !input.contactId||!input.messageId||!input.enquiryId)return null;
  const a=input.attachments[0],entry=input.readings[0],source=entry.analysis;
  const role=orderedTableDeclaration(input.authored);
  if(!role||a.messageId!==input.messageId||a.enquiryId!==input.enquiryId||a.filename!==role.filename||
    entry.attachmentId!==a.id||entry.filename!==a.filename||!entry.originalBytesVerified||
    source.format!=="PNG"||source.detectedMime!=="image/png"||source.extensionMismatch||source.declaredMimeMismatch||
    source.metadata?.frameCount!==1||source.metadata.imageReaderState!=="OCR_DISABLED"||
    source.pageCount!==1||source.text.trim()||source.tables?.length||source.images?.length||
    source.processingStatus!=="NEEDS_REVIEW")return null;
  const result=await readIntactLocalPng(a,input.readOriginal);
  if(!result||result.receipt.width!==source.metadata.width||result.receipt.height!==source.metadata.height)return null;
  const seen=readOrderedVisualCells(result.passes,role.count,result.receipt.width,result.receipt.height);
  if(!seen||seen.rows.some(({cells:[,desc,,unit]})=>!hasProductEvidence(desc)||!procurementUnit(unit)))return null;
  const table:ExtractedTable={id:orderedPngTableId,source:a.filename,page:null,sheet:null,slide:null,
    header:seen.headers,rows:seen.rows.map((r,i)=>({rowNumber:i+1,cells:r.cells})),units:[],confidence:"HIGH"};
  const bound=readDemandTable(table,true);
  if(!bound.recognized||bound.issues.length||bound.rows.length!==role.count||
    bound.rows.some((r,i)=>r.issues.length||!r.unit||r.quantity!==Number(seen.rows[i].cells[2].replace(/,/g,""))||
      r.description!==seen.rows[i].cells[1]||r.rowNumber!==i+1)) return null;
  const proof={version:1,kind:"ORIGINAL_ORDERED_SINGLE_PNG",enquiryId:input.enquiryId,messageId:input.messageId,contactId:input.contactId,
    bodySha256:digest(input.body),attachmentId:a.id,sha256:a.sha256,filename:a.filename,byteLength:a.sizeBytes,
    width:result.receipt.width,height:result.receipt.height,count:role.count,headers:seen.headers,profiles:result.passes.map(p=>p.profile)};
  const rows=bound.rows.map((r,i)=>({...r,sourceDocumentId:a.id,filename:a.filename,tableId:orderedPngTableId,
    key:JSON.stringify([a.id,orderedPngTableId,r.rowNumber]),raster:{sha256:a.sha256,cells:seen.rows[i].cells,bounds:seen.rows[i].bounds}}));
  return {proof,rows};
}


/** Unattended discovery checks the retained scope again. It must not reuse a
 * previously verified raster row when the email, attachment set or buyer has
 * changed, after the feature is disabled, or before extraction completed. */
export async function currentOrderedPngScope(enquiry:{
  id:string;classification:string;contactId:string|null;extractedJson:string|null
}) {
  if(!gate()||enquiry.classification!=="RFQ"||!enquiry.contactId)return null;
  const {parseJson}=await import("../json");
  const proof=parseJson<{procurement?:{orderedRasterVerification?:NonNullable<Awaited<ReturnType<typeof readOrderedPngTable>>>["proof"]}}>(enquiry.extractedJson,{})?.procurement?.orderedRasterVerification;
  if(!proof||proof.version!==1||proof.kind!=="ORIGINAL_ORDERED_SINGLE_PNG"||proof.enquiryId!==enquiry.id||
    proof.contactId!==enquiry.contactId||!proof.messageId||!proof.attachmentId||!/^[a-f0-9]{64}$/.test(proof.sha256)||
    !Number.isSafeInteger(proof.count)||proof.count<1||proof.count>30)return null;
  const {db}=await import("../db");
  const [{readAttachment},{parseEmailAddress}]=await Promise.all([import("../storage"),import("../intake/identity")]);
  const [message,files,contact]=await Promise.all([
    db.message.findUnique({where:{enquiryId:enquiry.id},select:{id:true,channel:true,direction:true,classification:true,processingStatus:true,body:true,bodyRetained:true,fromAddress:true,rawMeta:true}}),
    db.attachment.findMany({where:{enquiryId:enquiry.id},select:{id:true,messageId:true,sha256:true,sizeBytes:true,filename:true,storagePath:true},take:2}),
    db.contact.findUnique({where:{id:enquiry.contactId},select:{kind:true,email:true}}),
  ]);
  const a=files[0], raw=parseJson<{attachmentFetchIncomplete?:boolean;bodyTruncated?:boolean;authoredInlineAttachmentAmbiguous?:boolean;
    emailHeaders?:Record<string,string>|null}>(message?.rawMeta,{});
  const from=parseEmailAddress(message?.fromAddress);
  const contradictory=Object.entries(raw?.emailHeaders??{}).some(([name,value])=>/^from$/i.test(name.trim()) && parseEmailAddress(value)!==from);
  if(!message||!message.body||!message.bodyRetained||message.processingStatus!=="PROCESSED"||
    message.classification!=="RFQ"||message.id!==proof.messageId||message.channel!=="EMAIL"||message.direction!=="INBOUND"||
    digest(message.body)!==proof.bodySha256||raw?.attachmentFetchIncomplete||raw?.bodyTruncated||raw?.authoredInlineAttachmentAmbiguous||
    !from||contact?.kind!=="CUSTOMER"||from!==parseEmailAddress(contact.email)||
    contradictory||files.length!==1||
    a.id!==proof.attachmentId||a.messageId!==message.id||a.filename!==proof.filename||a.sizeBytes!==proof.byteLength||a.sha256!==proof.sha256)return null;
  const identities=await db.contact.findMany({where:{email:{equals:from,mode:"insensitive"}},select:{id:true},take:2});
  if(identities.length!==1||identities[0].id!==enquiry.contactId)return null;
  const original=await readAttachment(a.storagePath).catch(()=>null);
  return original&&original.length===a.sizeBytes&&createHash("sha256").update(original).digest("hex")===a.sha256?proof:null;
}
