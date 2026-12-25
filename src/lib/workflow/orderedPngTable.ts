import {parseJson} from "../json";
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


function knownStockReader(source:ProcessedPackageDocument["analysis"]):"not-used"|"fresh-raster-ocr"|null{
  if(source.tables?.length||source.images?.length||source.encrypted||source.metadata?.encrypted)return null;
  if(source.metadata?.imageReaderState==="OCR_DISABLED"&&source.processingStatus==="NEEDS_REVIEW"&&
    source.status==="NEEDS_REVIEW"&&!source.text.trim())return "not-used";
  // A successful normal read may still be PARTIAL for image OCR quality. It
  // contributes only tentative text, not a native or independently bound table.
  if(source.status==="OCR_USED"&&source.ocrUsed===true&&source.processingStage==="OCR"&&!source.unreadable&&
    (source.processingStatus==="PARTIAL"||source.processingStatus==="COMPLETED")&&
    source.text.trim()&&source.text.length<=20_000&&source.metadata?.imageReaderState===undefined)return "fresh-raster-ocr";
  return null;
}

export function stockTextDisagrees(text:string, rows:ReadonlyArray<{cells:[string,string,string,string]}>):boolean {
  const found=new Set<number>();
  const normalize=(value:string)=>value.replace(/[\t \u00a0]+/g," ").trim();
  for(const line of text.split(/\r?\n/).map(normalize)){
    // Fail if the tentative stock OCR exposes a competing commercial table or
    // footer. Unstructured prose is never used to fill in any cell.
    if(/\bdescription\b.*\b(?:price|rate|amount|currency|discount)\b/i.test(line)||
      /^(?:sub\s*total|grand total|quotation valid|for reference only)\b/i.test(line))return true;
    const m=/^([1-9]\d?) +([^|]{5,360}) +([1-9][\d,]{0,11}) +([a-z]{1,5})$/i.exec(line);
    if(!m||!hasProductEvidence(m[2])||!procurementUnit(m[4]))continue;
    const i=Number(m[1]), current=rows[i-1]?.cells;
    if(!current||found.has(i)||m[2]!==normalize(current[1])||m[3]!==current[2]||
      procurementUnit(m[4])!==procurementUnit(current[3]))return true;
    found.add(i);
  }
  return false;
}


export const explicitTechnicalAlternatives=/\bor\s+(?:M\s*\d|(?:A[24]|B[78])-\d|(?:SS\s*)?3(?:04|16)\b|(?:DIN|ASTM|grade|class)\s*[a-z0-9-]+)|\bM\s*\d+\s*\/\s*M\s*\d+/i;

export const orderedTablePendingTitle="Item table not verified";
export const orderedTablePendingDetail="Argus retained the original attachment but could not verify all items, quantities, units or variants. No products or supplier messages were created.";
type TableAnchor={version:1;enquiryId:string;messageId:string;contactId:string;bodySha256:string;attachmentId:string;
  sha256:string;filename:string;byteLength:number;width:number;height:number;count:number};
type OrderedProof=TableAnchor & {kind:"ORIGINAL_ORDERED_SINGLE_PNG";headers:string[];stockReader:"not-used"|"fresh-raster-ocr";profiles:string[]};
type PendingTable=TableAnchor & {kind:"ORDERED_IMAGE_ROWS_UNVERIFIED";reason:"ROW_CELLS"|"ALTERNATIVES"|"READ_DISAGREEMENT"};
type EnquiryScope={id:string;classification:string;contactId:string|null;extractedJson:string|null};


export async function readOrderedPngTable(input:Input) {
  if(!gate()||input.attachments.length!==1||input.readings.length!==1||
    !input.contactId||!input.messageId||!input.enquiryId)return null;
  const a=input.attachments[0],entry=input.readings[0],source=entry.analysis;
  const role=orderedTableDeclaration(input.authored),stockReader=knownStockReader(source);
  if(!role||a.messageId!==input.messageId||a.enquiryId!==input.enquiryId||a.filename!==role.filename||
    entry.attachmentId!==a.id||entry.filename!==a.filename||!entry.originalBytesVerified||
    source.format!=="PNG"||source.detectedMime!=="image/png"||source.extensionMismatch||source.declaredMimeMismatch||
    source.metadata?.frameCount!==1||source.pageCount!==1||source.metadata.sizeBytes!==a.sizeBytes||!stockReader)return null;
  const result=await readIntactLocalPng(a,input.readOriginal);
  if(!result||result.receipt.width!==source.metadata.width||result.receipt.height!==source.metadata.height)return null;
  const anchor:TableAnchor={version:1,enquiryId:input.enquiryId,messageId:input.messageId,contactId:input.contactId,
    bodySha256:digest(input.body),attachmentId:a.id,sha256:a.sha256,filename:a.filename,byteLength:a.sizeBytes,
    width:result.receipt.width,height:result.receipt.height,count:role.count};
  const pending=(reason:PendingTable["reason"])=>({pending:{...anchor,kind:"ORDERED_IMAGE_ROWS_UNVERIFIED",reason} satisfies PendingTable});
  const seen=readOrderedVisualCells(result.passes,role.count,result.receipt.width,result.receipt.height);
  if(!seen||seen.rows.some(({cells:[,desc,,unit]})=>!hasProductEvidence(desc)||!procurementUnit(unit)))return pending("ROW_CELLS");
  if(seen.rows.some(r=>explicitTechnicalAlternatives.test(r.cells[1])))return pending("ALTERNATIVES");
  if(stockReader==="fresh-raster-ocr"&&stockTextDisagrees(source.text,seen.rows))return pending("READ_DISAGREEMENT");
  const table:ExtractedTable={id:orderedPngTableId,source:a.filename,page:null,sheet:null,slide:null,
    header:seen.headers,rows:seen.rows.map((r,i)=>({rowNumber:i+1,cells:r.cells})),units:[],confidence:"HIGH"};
  const bound=readDemandTable(table,true);
  if(!bound.recognized||bound.issues.length||bound.rows.length!==role.count||
    bound.rows.some((r,i)=>r.issues.length||!r.unit||r.quantity!==Number(seen.rows[i].cells[2].replace(/,/g,""))||
      r.description!==seen.rows[i].cells[1]||r.rowNumber!==i+1)) return pending("ROW_CELLS");
  const proof:OrderedProof={...anchor,kind:"ORIGINAL_ORDERED_SINGLE_PNG",headers:seen.headers,stockReader,profiles:result.passes.map(p=>p.profile)};
  const rows=bound.rows.map((r,i)=>({...r,sourceDocumentId:a.id,filename:a.filename,tableId:orderedPngTableId,
    key:JSON.stringify([a.id,orderedPngTableId,r.rowNumber]),raster:{sha256:a.sha256,cells:seen.rows[i].cells,bounds:seen.rows[i].bounds}}));
  return {proof,rows};
}


/** Unattended discovery checks the retained scope again. It must not reuse a
 * previously verified raster row when the email, attachment set or buyer has
 * changed, after the feature is disabled, or before extraction completed. */
export async function currentOrderedPngScope(enquiry:EnquiryScope) {
  if(!gate())return null;
  const proof=parseJson<{procurement?:{orderedRasterVerification?:OrderedProof}}>(enquiry.extractedJson,{})?.procurement?.orderedRasterVerification;
  return proof?.kind==="ORIGINAL_ORDERED_SINGLE_PNG" && await currentBoundTableOriginal(enquiry,proof,"PROCESSED") ? proof : null;
}

async function currentBoundTableOriginal(enquiry:EnquiryScope,proof:TableAnchor,status:"PROCESSED"|"NEEDS_REVIEW"):Promise<boolean>{
  if(!gate()||enquiry.classification!=="RFQ"||!enquiry.contactId||proof.version!==1||proof.enquiryId!==enquiry.id||
    proof.contactId!==enquiry.contactId||!proof.messageId||!proof.attachmentId||!/^[a-f0-9]{64}$/.test(proof.sha256)||
    !Number.isSafeInteger(proof.count)||proof.count<1||proof.count>30)return false;
  const {db}=await import("../db");
  const [{readAttachment},{parseEmailAddress}]=await Promise.all([import("../storage"),import("../intake/identity")]);
  const [message,files,contact]=await Promise.all([
    db.message.findUnique({where:{enquiryId:enquiry.id},select:{id:true,channel:true,direction:true,classification:true,processingStatus:true,body:true,bodyRetained:true,fromAddress:true,rawMeta:true}}),
    db.attachment.findMany({where:{enquiryId:enquiry.id},select:{id:true,messageId:true,sha256:true,sizeBytes:true,filename:true,storagePath:true,detectedFormat:true,detectedMime:true,extractionStatus:true,processingStatus:true,metadataJson:true},take:2}),
    db.contact.findUnique({where:{id:enquiry.contactId},select:{kind:true,email:true}}),
  ]);
  const a=files[0], raw=parseJson<{attachmentFetchIncomplete?:boolean;bodyTruncated?:boolean;authoredInlineAttachmentAmbiguous?:boolean;
    emailHeaders?:Record<string,string>|null}>(message?.rawMeta,{});
  const from=parseEmailAddress(message?.fromAddress);
  const contradictory=Object.entries(raw?.emailHeaders??{}).some(([name,value])=>/^from$/i.test(name.trim()) && parseEmailAddress(value)!==from);
  if(!message||!message.body||!message.bodyRetained||message.processingStatus!==status||
    message.classification!=="RFQ"||message.id!==proof.messageId||message.channel!=="EMAIL"||message.direction!=="INBOUND"||
    digest(message.body)!==proof.bodySha256||raw?.attachmentFetchIncomplete||raw?.bodyTruncated||raw?.authoredInlineAttachmentAmbiguous||
    !from||contact?.kind!=="CUSTOMER"||from!==parseEmailAddress(contact.email)||
    contradictory||files.length!==1||
    a.id!==proof.attachmentId||a.messageId!==message.id||a.filename!==proof.filename||a.sizeBytes!==proof.byteLength||a.sha256!==proof.sha256)return false;
  const metadata=parseJson<{frameCount?:number;encrypted?:boolean;extensionMismatch?:boolean;declaredMimeMismatch?:boolean;imageReaderState?:string}>(a.metadataJson,{});
  if(a.detectedFormat!=="PNG"||a.detectedMime!=="image/png"||metadata?.frameCount!==1||
    metadata.encrypted||metadata.extensionMismatch||metadata.declaredMimeMismatch||
    !(a.extractionStatus==="OCR_USED" && ["PARTIAL","COMPLETED"].includes(a.processingStatus) ||
      a.extractionStatus==="NEEDS_REVIEW" && a.processingStatus==="NEEDS_REVIEW" && metadata.imageReaderState==="OCR_DISABLED"))return false;
  const identities=await db.contact.findMany({where:{email:{equals:from,mode:"insensitive"}},select:{id:true},take:2});
  if(identities.length!==1||identities[0].id!==enquiry.contactId)return false;
  const original=await readAttachment(a.storagePath).catch(()=>null);
  return !!original && original.length===a.sizeBytes && createHash("sha256").update(original).digest("hex")===a.sha256;
}


type ExistingOrderedRow={
  sourceKey:string|null;description:string;quantity:number|null;unit:string|null;
  extractedJson:string|null;specSource:string|null;specConfirmedAt:Date|null;approvedOfferId:string|null;
};

export function orderedPngRowsMatch(
  lines:readonly ExistingOrderedRow[],
  proof:{attachmentId:string;sha256:string;count:number},
):boolean{
  if(lines.length!==proof.count)return false;
  const sequence=new Set<number>();
  for(const line of lines){
    const r=parseJson<{procurementEvidence?:{sourceDocumentId?:string;tableId?:string;rowNumber?:number;
      raster?:{sha256?:string;cells?:[string,string,string,string]}}}>(line.extractedJson,{})?.procurementEvidence;
    const cells=r?.raster?.cells, position=r?.rowNumber;
    if(!position||!Number.isInteger(position)||position<1||position>proof.count||sequence.has(position)||
      !r||r.tableId!==orderedPngTableId||r.sourceDocumentId!==proof.attachmentId||r.raster?.sha256!==proof.sha256||
      line.sourceKey!==JSON.stringify([proof.attachmentId,orderedPngTableId,position])||line.specSource!=="EXTRACTED"||
      line.specConfirmedAt||line.approvedOfferId||!Array.isArray(cells)||cells.length!==4||
      cells[0]!==String(position)||cells[1]!==line.description||
      typeof cells[2]!=="string"||!/^[0-9,]+$/.test(cells[2])||Number(cells[2].replace(/,/g,""))!==line.quantity||
      !procurementUnit(line.unit)||procurementUnit(cells[3])!==procurementUnit(line.unit))return false;
    sequence.add(position);
  }
  return true;
}

/** This only removes a redundant "start sourcing" owner task for a fully
 * current autonomous table. It does not grant any sourcing or mail authority. */
export async function currentAutonomousOrderedTable(record:{
  id:string;status:string;classification:string;contactId:string|null;extractedJson:string|null
}):Promise<boolean>{
  if(!gate()||record.status!=="READY"||
    !parseJson<{procurement?:{orderedRasterVerification?:unknown}}>(record.extractedJson,{})?.procurement?.orderedRasterVerification)return false;
  const {db}=await import("../db");
  const [policy,proof]=await Promise.all([
    db.sourcingPolicy.findFirst({select:{commercialWorkflow:true}}),
    currentOrderedPngScope(record),
  ]);
  if(policy?.commercialWorkflow!=="OWNER_APPROVAL"||!proof)return false;
  const lines=await db.enquiryItem.findMany({where:{enquiryId:record.id,retiredAt:null,reviewStatus:{not:"REJECTED"}},take:31,
    select:{sourceKey:true,description:true,quantity:true,unit:true,specSource:true,specConfirmedAt:true,approvedOfferId:true,extractedJson:true}});
  return orderedPngRowsMatch(lines,proof);
}


/** A retained, exact-source, decision-free state; never masks operational
 * errors or replaces a commercial decision. */
export async function currentUnverifiedOrderedTable(record:EnquiryScope & {status:string;reviewReason?:string|null},activeRows:number):Promise<boolean>{
  if(!gate()||activeRows!==0||record.status!=="NEEDS_REVIEW"||record.reviewReason!==orderedTablePendingDetail)return false;
  const pending=parseJson<{argusOrderedTablePending?:PendingTable}>(record.extractedJson,{})?.argusOrderedTablePending;
  if(pending?.kind!=="ORDERED_IMAGE_ROWS_UNVERIFIED"||!["ROW_CELLS","ALTERNATIVES","READ_DISAGREEMENT"].includes(pending.reason))return false;
  const {db}=await import("../db");
  const policy=await db.sourcingPolicy.findFirst({select:{commercialWorkflow:true}});
  return policy?.commercialWorkflow==="OWNER_APPROVAL" && await currentBoundTableOriginal(record,pending,"NEEDS_REVIEW");
}
