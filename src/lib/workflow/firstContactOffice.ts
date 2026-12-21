import { createHash } from "node:crypto";
import { decisiveCurrentIntent } from "../ai/currentMessageIntent";
import { hasProductEvidence } from "../ai/segmentation";
import { procurementUnit } from "../catalog/procurementUnits";
import { detectDocumentFormat } from "../intake/formats";
import type { ProcessedPackageDocument } from "../intake/documentPackage";
import { readDemandTable } from "../intake/procurementTable";
import { parseJson } from "../json";
import { currentUnknownImageSender,type UnknownImageRow } from "./unknownSenderImageHold";
import { readLocalCatalogue } from "./firstContactLocalProducts";

const sha=(v:string)=>createHash("sha256").update(v).digest("hex");
const hash=(v:unknown):v is string=>typeof v==="string"&&/^[a-f\d]{64}$/.test(v);
const commercial=/\b(?:price|rate|amount|discount|subtotal|total|currency|alternative|notes?|options?|signature|delivery|(?:for )?reference only|terms|validity|payment|purchase order|invoice|quotation number)\b/i;
const excludedDocument=/\b(?:sample|template|catalogue|catalog|brochure|quote no|quotation no|invoice|purchase order|signed delivery|packing list|tax amount)\b/i;
export const firstOfficeTitle="Products read locally";
export const firstOfficeDetail="Argus read the requested lines from the original file and checked your catalogue. The sender is still unverified. No commercial order or external supplier message was created.";
export const firstOfficeFileSelect={id:true,messageId:true,filename:true,sha256:true,sizeBytes:true,detectedFormat:true,detectedMime:true,contentVersion:true,processingStatus:true} as const;
type Files={id:string;messageId:string|null;filename:string;sha256:string;sizeBytes:number;contentVersion:number};
type Source=Parameters<typeof currentUnknownImageSender>[0];
type Receipt=Files&{kind:"XLSX"|"PDF"|"DECORATION";detectedFormat:string;detectedMime:string;processingStatus:string};
type Field={address:string;value:number|string};
type OfficeLine={ordinal:number;description:string;quantity:number;unit:string;sheet:string|null;page:number|null;tableId:string;
  row:number;tableBounds?:{left:number;right:number;top:number;bottom:number};fields:{description:Field;quantity:Field;unit:Field};catalogue:Awaited<ReturnType<typeof readLocalCatalogue>>[number]};
type Office={kind:"FIRST_CONTACT_OFFICE";version:1;enquiryId:string;contactId:string|null;messageId:string;bodySha:string;senderSha:string;files:Receipt[];rows:OfficeLine[]};
const officeMime=["application/pdf","application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"];
export function inboundOfficeAttachmentHint(file:{filename:string;mimeType?:string|null;buffer?:Buffer}) {
 return /\.(?:xlsx|pdf)$/i.test(file.filename)||officeMime.includes(file.mimeType?.toLowerCase()??"")||
  Boolean(file.buffer&&["PDF","XLSX"].includes(detectDocumentFormat(file.buffer,file.filename).format));
}
export function isAuthoredOfficeRequest(body:string){
 if(!body||body.length>1200||/\b(?:for reference only|do not quote|separate quote|combine with|previous quote|previous enquiry)\b/i.test(body))return false;
 const lines=body.trim().split(/\r?\n/).map(l=>l.trim()).filter(Boolean);
 const end=lines.findIndex(l=>/^(?:kind regards|best regards|regards|thanks|sincerely)[!., ]*$/i.test(l));
 if(end!==-1){
  if(lines.slice(end+1).some(l=>/\b(?:please|kindly|quote|quantity|expected delivery|also|addition|change|instead)\b|^\d+[. )]|\b\d+\s+(?:pcs|nos|sets|kg|ea)\b/i.test(l)))return false;
  lines.splice(end);
 }
 if(/^(?:dear|hi|hello)\s+(?:team|sir|madam|sales|sales team|all)[,.! ]*$/i.test(lines[0]??""))lines.shift();
 const b=lines.join("\n");
 return lines.length===1&&/\b(?:attached|enclosed)\b/i.test(b)&&
  decisiveCurrentIntent({hasAttachments:true},{body:b,subject:"",authoredLineCount:1,hasHistory:false})?.classification==="RFQ"&&
  !/\d/.test(b);
}
type Shape=Files;
export async function proveFirstContactOffice(input:{enquiryId:string;contactId:string|null;source:Source;body:string;attachments:readonly Shape[];
 readings:readonly ProcessedPackageDocument[]}):Promise<Office|null>{
 const {source,attachments,readings}=input;
 const sender=currentUnknownImageSender(source);
 if(!sender||!source.body||!isAuthoredOfficeRequest(input.body)||attachments.length<1||attachments.length>2||readings.length!==attachments.length)return null;
 const receipts:Receipt[]=[];
 if(new Set(attachments.map(f=>f.id)).size!==attachments.length||new Set(attachments.map(f=>f.sha256)).size!==attachments.length)return null;
 const substantive=readings.filter(({analysis:a})=>["XLSX","PDF"].includes(a.format));
 if(substantive.length!==1)return null;
 for(const file of attachments){
  const read=readings.find(r=>r.attachmentId===file.id);
  if(file.messageId!==source.id||!hash(file.sha256)||!Number.isSafeInteger(file.contentVersion)||!Number.isSafeInteger(file.sizeBytes)||file.sizeBytes<1||
     !read||read.filename!==file.filename||!read.originalBytesVerified)return null;
  const a=read.analysis,m=a.metadata;
  if(!m||!a.detectedMime||a.extensionMismatch||a.declaredMimeMismatch||a.encrypted||m.encrypted||m.sizeBytes!==file.sizeBytes)return null;
  const kind=a.format==="PDF"&&a.detectedMime===officeMime[0]?"PDF":a.format==="XLSX"&&a.detectedMime===officeMime[1]?"XLSX":
    a.format==="PNG"&&a.detectedMime==="image/png"&&m.frameCount===1&&m.width===1&&m.height===1&&a.pageCount===1&&!a.text.trim()&&!a.tables?.length?"DECORATION":null;
  if(!kind)return null;
  const {id,messageId,filename,sha256,sizeBytes,contentVersion}=file;
  receipts.push({id,messageId,filename,sha256,sizeBytes,contentVersion,kind,detectedFormat:a.format,detectedMime:a.detectedMime,processingStatus:a.processingStatus});
 }
 const native=substantive[0],a=native.analysis;
 if(!a.metadata||a.metadata.skippedSheets||a.metadata.skippedRows||a.metadata.skippedPages||a.metadata.formulaCount||a.processingStatus!=="COMPLETED"||a.unreadable||a.ocrUsed||a.imagePages?.length||a.images?.length||excludedDocument.test(native.filename.replace(/[-_]/g," "))||
    excludedDocument.test(a.text.slice(0,1200))||(a.tables?.length??0)!==1)return null;
 const t=a.tables![0];
 if(t.confidence!=="HIGH"||t.workbook?.hidden||!t.pdf&&(!t.workbook||!t.sheet)||t.pdf&&(!t.page||a.pageCount!==1||t.pdf.notes?.length))return null;
 if(t.header.some(h=>commercial.test(h)))return null;
 const demand=readDemandTable(t,!t.workbook);
 if(!demand.recognized||demand.issues.length||demand.rows.length<1||demand.rows.length>200)return null;
 // A closed schedule: no nonblank lines after the actual header may be silently
 // lost, even where the generic table reader treats them as notes or subtotals.
 const offsets=new Set(demand.rows.map(r=>r.rowNumber));
 const first=demand.rows[0].rowNumber;
 if(t.workbook?t.workbook.rows.some(r=>r.rowNumber>=first&&!offsets.has(r.rowNumber)&&Object.values(r.cells).some(c=>c.value!==null&&String(c.value??"").trim())):
    t.rows.some(r=>!offsets.has(r.rowNumber)&&r.cells.some(c=>c.trim())))return null;
 const nativeHeader=t.workbook?.rows.find(r=>r.rowNumber===first-1);
 if(t.workbook&&(!nativeHeader||demand.rows.some((r,i)=>r.rowNumber!==first+i)||
   Object.values(nativeHeader.cells).filter(c=>String(c.value??"").trim()).length!==4||
   Object.values(nativeHeader.cells).some(c=>commercial.test(String(c.value??"")))))return null;
 const rows:Omit<OfficeLine,"catalogue">[]=[];
 for(const [i,r] of demand.rows.entries()){
  if(!r.quantity||!Number.isFinite(r.quantity)||r.quantity<=0||r.issues.length||!r.unit||!["numeric","delimited_quantity"].includes(r.quantityMethod)||
      Object.values(r.otherFields??{}).some(c=>String(c.value??"").trim())||!hasProductEvidence(r.description)||excludedDocument.test(r.description)||commercial.test(r.description)||r.fields.itemNumber?.value==null||
      String(r.fields.itemNumber.value)!==String(i+1))return null;
  const fields={} as OfficeLine["fields"];
  for(const k of ["description","quantity","unit"] as const){
   const c=r.fields[k];
   if(!c||!c.address||!("value" in c)||!["string","number"].includes(typeof c.value))return null;
   fields[k]={address:c.address,value:c.value as string|number};
  }
  if(procurementUnit(String(fields.unit.value))!==r.unit)return null;
  rows.push({ordinal:i+1,description:r.description,quantity:r.quantity,unit:r.unit,sheet:r.sheet,page:r.page,tableId:t.id,row:r.rowNumber, ...(t.pdf?{tableBounds:t.pdf.bounds}:{}),fields});
 }
 const catalogue=await readLocalCatalogue(rows);
 return {kind:"FIRST_CONTACT_OFFICE",version:1,enquiryId:input.enquiryId,contactId:input.contactId,messageId:source.id,
   bodySha:sha(source.body),senderSha:sha(sender),files:receipts,rows:rows.map((r,i)=>({...r,catalogue:catalogue[i]}))};
}
export function readFirstContactOffice(row:UnknownImageRow):Office|null{
 if(row.reviewReason!==firstOfficeTitle||row.channel!=="EMAIL"||row.classification!=="RFQ"||row.status!=="NEEDS_REVIEW")return null;
 const p=parseJson<{firstContactOffice?:Office}|null>(row.extractedJson,null)?.firstContactOffice;
 return p?.kind==="FIRST_CONTACT_OFFICE"&&p.version===1&&p.enquiryId===row.id&&p.contactId===row.contactId&&p.messageId&&hash(p.senderSha)&&hash(p.bodySha)&&
   Array.isArray(p.files)&&p.files.length>=1&&p.files.length<=2&&p.files.filter(f=>f.kind==="XLSX"||f.kind==="PDF").length===1&&
   Array.isArray(p.rows)&&p.rows.length>=1&&p.rows.length<=200&&p.rows.every((r,i)=>r&&r.ordinal===i+1&&r.description&&Number.isFinite(r.quantity)&&r.quantity>0&&
     r.fields?.description?.address&&r.fields?.quantity?.address&&r.fields?.unit?.address&&r.unit&&procurementUnit(r.unit)&&r.catalogue) ? p:null;
}
export function currentOfficeScope(p:Office,m:Source|null,files:readonly (Files&{detectedFormat:string|null;detectedMime:string|null;processingStatus:string})[],addr:string){
 if(!m?.body||m.id!==p.messageId||m.processingStatus!=="NEEDS_REVIEW"||sha(m.body)!==p.bodySha||sha(addr)!==p.senderSha||files.length!==p.files.length)return false;
 return p.files.every(f=>files.some(v=>v.id===f.id&&v.messageId===m.id&&v.filename===f.filename&&v.sha256===f.sha256&&v.sizeBytes===f.sizeBytes&&
   v.contentVersion===f.contentVersion&&v.detectedFormat===f.detectedFormat&&v.detectedMime===f.detectedMime&&v.processingStatus===f.processingStatus));
}
