import {createHash} from "node:crypto";
import type {Prisma} from "@prisma/client";
import type {SourceDocument} from "../ai/extract";
import {extractExcel,extractPdf,type ExtractedTable} from "../intake/documents-core";
import {classifyProcurementPacket,extractProcurementRows,correspondenceExtraction} from "../intake/procurementPacket";
import {readDemandTable,type DemandRow} from "../intake/procurementTable";
import {authoredPacketScope} from "../intake/authoredPacketScope";
import {detectDocumentFormat} from "../intake/formats";
import {readAttachment} from "../storage";
import {db} from "../db";
import {caseRequestSource} from "./responsesAgent";
import {authorizeCaseOriginalSelection} from "./caseOriginalEvidence";
import {passiveWorkbook} from "./buyerWorkbookCells";
import type {OfficeDemand} from "./responsesDemandOffice";
import type {WorkbookRow} from "../intake/workbookEvidence";

type Descriptor={id:string;sha256:string;bytes:number;mediaType:string};
type Source={sourceId:string;sourceVersion:string;allowDocumentProcessing:boolean;allowImageProcessing:boolean;attachments:Descriptor[]};
type Proof={office:OfficeDemand;references:Descriptor[]};
const hash=(v:string|Buffer)=>createHash("sha256").update(v).digest("hex");
const norm=(s:string)=>s.trim().replace(/\s+/g," ");
const unsafe=(s:string)=>s.length>600||/[<>@\x00-\x08\x0b\x0c\x0e-\x1f\u202a-\u202e\u2066-\u2069]/.test(s)||/^\s*[=+@]|https?:|www\.|\b(?:ignore (?:all|instructions)|system prompt|password)\b/i.test(s);
const xlsx="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",pdf="application/pdf";
const quote=/\b(?:please|kindly)\s+(?:quote\b|(?:submit|provide|send)\s+(?:(?:your|the|a)\s+)?(?:offer|quotation|quote)\b)/i;
const col=(x:string)=>[...x].reduce((v,c)=>v*26+c.charCodeAt(0)-64,0);
const letters=(n:number)=>{let s="";for(;n>0;n=Math.floor((n-1)/26))s=String.fromCharCode(65+(n-1)%26)+s;return s;};

/** Independent, bounded proof of same-row literal SUM/addition only. A cache is
 * observation, not authority. Unsupported expression/input or mismatched cache
 * leaves a retained unknown order quantity; no Excel formula is executed. */
export function verifiedPacketAmount(row:DemandRow,physical:WorkbookRow):{quantity:number|null;issue?:string}{
 const q=row.fields.quantity;
 if(!q?.formula)return typeof q?.value==="number"&&Number.isFinite(q.value)&&q.value>0?{quantity:q.value}:{quantity:null,issue:"quantity_missing_or_invalid"};
 const f=q.formula.toUpperCase().replace(/\$/g,"").trim(),sum=/^SUM\((.+)\)$/.exec(f),parts=sum?sum[1].split(/[,;]/):f.split("+"),refs:string[]=[];
 const hold=(issue:string)=>({quantity:null,issue});
 for(const p of parts){const m=/^([A-Z]{1,3})([1-9]\d*)(?::([A-Z]{1,3})([1-9]\d*))?$/.exec(p.trim());if(!m||Number(m[2])!==row.rowNumber||m[3]&&(!sum||Number(m[4])!==row.rowNumber))return hold("quantity_formula_unresolved");
  const a=col(m[1]),b=m[3]?col(m[3]):a;if(b<a||b-a>31)return hold("quantity_formula_unresolved");for(let i=a;i<=b;i++)refs.push(letters(i)+row.rowNumber);}
 if(!refs.length||refs.length>32||new Set(refs).size!==refs.length||refs.includes(q.address)||row.components.length!==refs.length||row.components.some((r,i)=>r.address!==refs[i]))return hold("quantity_formula_unresolved");
 const values:number[]=[];
 for(const ref of refs){const c=row.components.find(x=>x.address===ref)!,h=row.headers.find(x=>x.index===col(ref.replace(/\d+$/, ""))),p=physical.cells[h?.index??-1];
  if(!h||!(h.field==="quantity"||h.field==="missingDrawing"||h.field==="other"&&/^(?:(?:qty|quantity)\b.*|\d+-[a-z]+-\d+[a-z0-9-]*)$/i.test(h.header.trim()))||p?.address!==undefined&&p.address!==ref||p?.formula||p?.mergedFrom||p?.hidden||c.cell?.formula||c.cell?.value!==p?.value&&!(c.cell?.value==null&&p?.value==null))return hold("quantity_formula_unresolved");
  if(p?.value==null)continue;
  if(typeof p.value!=="number"||!Number.isFinite(p.value)||p.value<0)return hold("quantity_formula_unresolved");values.push(p.value);}
 const total=Number(values.reduce((n,v)=>n+v,0).toFixed(10));
 if(!values.length||!Number.isFinite(total)||total<=0||total>Number.MAX_SAFE_INTEGER)return hold("quantity_formula_unresolved");
 if(q.value!=null&&(typeof q.value!=="number"||!Number.isFinite(q.value)||Math.abs(q.value-total)>1e-9*Math.max(1,total)))return hold("quantity_formula_conflict");
 return {quantity:total};
}

/** Every current workbook tab must be positively identified purchase demand;
 * an empty row, merged schedule title, exact repeated header or explicitly
 * labelled nonformula subtotal may be ancillary. Nothing else is dropped. */
function scopedSheet(t:ExtractedTable){
 const w=t.workbook,read=readDemandTable(t);if(!w||w.hidden||!t.sheet||unsafe(t.sheet)||w.rows.length>125||!read.recognized||!read.rows.length||read.issues.length)return null;
 const byRow=new Map(read.rows.map(r=>[r.rowNumber,r])),headers=new Map<number,Map<string,string>>();
 for(const r of read.rows)for(const h of r.headers)for(const c of h.headerCells){const n=Number(c.address.match(/\d+$/)?.[0]);if(!n||typeof c.value!=="string")return null;const row=headers.get(n)??new Map<string,string>();row.set(c.address,c.value);headers.set(n,row);}
 const first=Math.min(...headers.keys());
 for(const physical of w.rows){const cells=Object.values(physical.cells),content=cells.filter(c=>c.value!=null&&c.value!=="");if(physical.hidden||cells.length>32||cells.some(c=>c.hidden||typeof c.value==="string"&&unsafe(c.value)))return null;
  const demand=byRow.get(physical.rowNumber);
  if(demand){if(cells.some(c=>c.mergedFrom||c.formula&&c.address!==demand.fields.quantity?.address)||!demand.description.trim()||demand.issues.some(x=>["ambiguous_column_mapping","description_missing","hidden_source_row","merged_product_description"].includes(x)))return null;continue;}
  if(cells.some(c=>c.formula))return null;
  if(!content.length)continue;
  const signature=headers.get(physical.rowNumber);
  if(signature&&content.every(c=>signature.get(c.address)===c.value)&&!cells.some(c=>c.mergedFrom))continue;
  if(physical.rowNumber<first&&new Set(content.map(c=>norm(String(c.value)))).size===1&&/^(?:material take[ -]?off|material requisition|bill of quantit(?:y|ies)|procurement schedule|schedule of (?:additional|required|requested) [A-Za-z ]{2,60})$/i.test(norm(String(content[0].value)))&&cells.every(c=>!c.mergedFrom||Number(c.mergedFrom.match(/\d+$/)?.[0])===physical.rowNumber))continue;
  const labels=content.filter(c=>typeof c.value==="string");if(labels.length===1&&/^(?:grand\s+|sub\s*)?total$/i.test(norm(String(labels[0].value)))&&content.every(c=>c===labels[0]||typeof c.value==="number"&&Number.isFinite(c.value))&&!cells.some(c=>c.mergedFrom))continue;
  return null;
 }
 return {read,physical:w.rows};
}

// Deliberately restricted implicit packet: exactly one safe workbook and one
// positively identified native-text technical reference, with an explicit current
// attached quotation request. No other file/tab/quoted history can enter demand.
export async function resolveDeterministicOfficePacket(org:string,enquiryId:string,src:Source,tx?:Prisma.TransactionClient):Promise<Proof|null>{
 try{
  const store=tx??db,current=await caseRequestSource(store,org,{enquiryId,jobId:"",workerId:"",attempt:0}),s=current.data;
  if(!s||!src.allowDocumentProcessing||!s.allowDocumentProcessing||current.version!==src.sourceVersion||s.sourceId!==src.sourceId||s.hasQuotedHistory||authoredPacketScope(s.body).kind!=="absent"||!quote.test(s.body)||! /\battach(?:ed|ments?)\b/i.test(s.body)||/\b(?:for (?:your )?reference only|do not quote|only quote|instead|previous|prior quotation)\b/i.test(s.body)||src.attachments.length!==2||s.attachments.length!==2||src.attachments.filter(a=>a.mediaType===xlsx).length!==1||src.attachments.filter(a=>a.mediaType===pdf).length!==1||new Set(src.attachments.map(a=>a.sha256)).size!==2)return null;
  const docs:SourceDocument[]=[],files=new Map<string,Descriptor>();
  let workbook:ExtractedTable[]=[];const physical=new Map<string,WorkbookRow>();
  for(const a of src.attachments){if(!s.attachments.some(x=>x.id===a.id&&x.sha256===a.sha256&&x.bytes===a.bytes&&x.mediaType===a.mediaType)||a.bytes<1||a.bytes>131072)return null;
   const auth=await authorizeCaseOriginalSelection(org,enquiryId,src,a,tx);if(!auth)return null;
   const raw=await readAttachment(auth.path);if(raw.length!==a.bytes||hash(raw)!==a.sha256)return null;
   const detection=detectDocumentFormat(raw,auth.filename,a.mediaType);if(detection.encrypted||detection.extensionMismatch||detection.declaredMimeMismatch||detection.mime!==a.mediaType)return null;
   if(a.mediaType===xlsx){
    if(detection.format!=="XLSX"||!/\.xlsx$/i.test(auth.filename)||/\b(?:old|previous|reference|sample|quotation|price|invoice)\b/i.test(auth.filename)||!await passiveWorkbook(raw))return null;
    const doc=await extractExcel(raw),tables=doc.tables;
    if(!tables||!tables.length||tables.length>4||doc.status!=="TEXT_OK"||doc.unreadable||doc.metadata?.skippedRows||doc.metadata?.skippedSheets||doc.metadata?.worksheets!==tables.length||new Set(tables.map(t=>t.sheet)).size!==tables.length)return null;
    workbook=tables;
    for(const t of tables){const checked=scopedSheet(t);if(!checked)return null;for(const r of checked.read.rows){const p=checked.physical.find(x=>x.rowNumber===r.rowNumber);if(!p)return null;physical.set(t.sheet+":"+r.rowNumber,p);}}
    docs.push({...doc,id:a.id,filename:auth.filename,kind:"excel",format:"XLSX"});
   }else{
    if(detection.format!=="PDF")return null;const doc=await extractPdf(raw,{nativeTextOnly:true,pageLimit:12});
    if(doc.status!=="TEXT_OK"||doc.unreadable||!doc.pages?.length||doc.pages.length!==doc.pageCount||doc.pages.some(p=>p.ocr||p.text.length>10000)||doc.tables?.some(t=>readDemandTable(t,true).rows.length)||/[<>@\x00-\x08\x0b\x0c\x0e-\x1f]|https?:|www\.|\b(?:ignore (?:all|instructions)|system prompt|password)\b/i.test(doc.text))return null;
    docs.push({...doc,id:a.id,filename:auth.filename,kind:"pdf",format:"PDF"});
   }files.set(a.id,a);
  }
  const body={id:s.sourceId,subject:s.subject,body:s.body},packet=classifyProcurementPacket(docs,body),w=docs.find(d=>d.kind==="excel")!,ref=docs.find(d=>d.kind==="pdf")!;
  if(packet.decisions.find(x=>x.sourceDocumentId===w.id)?.role!=="PROCUREMENT_DEMAND"||packet.decisions.find(x=>x.sourceDocumentId===ref.id)?.decision!=="ENRICH_ONLY"||packet.decisions.find(x=>x.sourceDocumentId===ref.id)?.role!=="TECHNICAL_REFERENCE"||packet.issues.length||packet.demandDocuments.length||packet.visionReviewDocuments.length||packet.references.length!==1||packet.rows.length!==physical.size||packet.rows.length<1||packet.rows.length>100||new Set(packet.rows.map(r=>r.key)).size!==packet.rows.length||new Set(packet.rows.map(r=>r.sheet)).size!==workbook.length)return null;
  for(const [i,r] of packet.rows.entries()){
   if(r.sourceDocumentId!==w.id||String(r.fields.itemNumber?.value).trim()!==String(i+1))return null;
   const p=physical.get(r.sheet+":"+r.rowNumber);if(!p)return null;const verified=verifiedPacketAmount(r,p);
   if(verified.quantity===null){r.quantity=null;r.quantityMethod="unresolved";r.issues=[...new Set([...r.issues,verified.issue??"quantity_missing_or_invalid","quantity_missing_or_invalid"])];}
   else if(r.quantity!==verified.quantity)return null;
  }
  const result=extractProcurementRows(packet);if(result.verification.length||result.rejectedCandidates.length||result.items.length!==packet.rows.length)return null;
  const a=files.get(w.id!)!,reference=files.get(ref.id!)!,rows:OfficeDemand["rows"]=result.items.map((item,i)=>{const r=item.procurementEvidence,p=physical.get(r.sheet+":"+r.rowNumber)!,cells:[string,string,string,string]=[String(i+1),norm(item.description),item.quantity===null?"":String(item.quantity),item.unit??""],locator={row:r.rowNumber,sheet:r.sheet,page:null,addresses:[r.fields.itemNumber?.address??"",r.fields.description?.address??"",r.fields.quantity?.address??"",r.fields.unit?.address??(r.unit?r.headers.find(h=>h.field==="quantity"||h.field==="finalQuantity")?.headerCells[0].address??"":"")],tableId:workbook.find(t=>t.sheet===r.sheet)!.id};
    const digest=hash(JSON.stringify([s.sourceVersion,a.sha256,reference.sha256,locator,p.cells,item.procurementEvidence,item.technicalEvidence,cells]));return {cells,locator,digest,quantityUnstated:item.quantity===null,packetItem:item};});
  if(rows.some(r=>unsafe(r.cells[1])))return null;
  const context=correspondenceExtraction(body,[]).extraction;
  return {office:{mixed:false,packetScoped:true,deterministicPacket:true,id:a.id,version:s.sourceVersion,sha256:a.sha256,format:"XLSX",rows,packetContext:context,referenceDigest:reference.sha256},references:[reference]};
 }catch{return null;}
}
