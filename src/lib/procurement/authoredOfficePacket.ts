import { createHash } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { authoredPacketScope } from "../intake/authoredPacketScope";
import { extractExcel } from "../intake/documents-core";
import { readDemandTable } from "../intake/procurementTable";
import { detectDocumentFormat } from "../intake/formats";
import { db } from "../db";
import { readAttachment } from "../storage";
import { procurementUnit } from "../catalog/procurementUnits";
import { passiveWorkbook } from "./buyerWorkbookCells";
import type { OfficeDemand } from "./responsesDemandOffice";
import { caseRequestSource } from "./responsesAgent";
import { authorizeCasePacketOriginal } from "./caseOriginalEvidence";

type Descriptor={id:string;sha256:string;bytes:number;mediaType:string};
type Source={sourceId:string;sourceVersion:string;allowDocumentProcessing:boolean;allowImageProcessing:boolean;attachments:Descriptor[]};
type Packet={kind:"absent"}|{kind:"blocked";reason:string}|{kind:"verified";office:OfficeDemand;references:Descriptor[]};
const hash=(b:Buffer|string)=>createHash("sha256").update(b).digest("hex");
const norm=(x:string)=>x.normalize("NFC").toLowerCase();
const unsafe=(s:string)=>s.length>400||/[<>@\x00-\x1f\u202a-\u202e\u2066-\u2069]/.test(s)||/^[=+@]|https?:|www\.|\b(?:ignore (?:all|instructions)|system prompt|password)\b/i.test(s);

// Exact existing authored scope grammar. Every original and worksheet must be
// accounted for; do not enumerate any reference cells to the model.
export async function resolveAuthoredOfficePacket(org:string,enquiryId:string,src:Source,tx?:Prisma.TransactionClient):Promise<Packet>{
 const blocked=(reason:string)=>({kind:"blocked" as const,reason});
 try{
  const store=tx??db,current=await caseRequestSource(store,org,{enquiryId,jobId:"",workerId:"",attempt:0});
  if(!current.data||current.version!==src.sourceVersion||current.data.sourceId!==src.sourceId||current.data.attachments.length!==src.attachments.length||src.attachments.some(a=>!current.data!.attachments.some(b=>a.id===b.id&&a.sha256===b.sha256&&a.bytes===b.bytes&&a.mediaType===b.mediaType)))return blocked("CURRENT_SOURCE_SCOPE");
  const scope=authoredPacketScope(current.data.body);
  if(scope.kind==="absent")return {kind:"absent"};
  if(scope.kind!=="explicit"||current.data.hasQuotedHistory||!src.allowDocumentProcessing||!current.data.allowDocumentProcessing||src.attachments.length<1||src.attachments.length>6||new Set(src.attachments.map(a=>a.sha256)).size!==src.attachments.length)return blocked("EXPLICIT_PACKET_SCOPE");
  const demand=scope.roles.filter(r=>r.purpose==="demand");
  if(demand.length!==1||!demand[0].sheet)return blocked("DEMAND_SCOPE");
  const files:Array<{a:Descriptor;auth:{filename:string;path:string};raw:Buffer;format:string}>=[];
  for(const a of src.attachments){
   if(!["application/pdf","application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"].includes(a.mediaType)||!Number.isSafeInteger(a.bytes)||a.bytes<1||a.bytes>131072)return blocked("FILE_FORMAT_OR_SIZE");
   const auth=await authorizeCasePacketOriginal(org,enquiryId,src,a,tx);if(!auth)return blocked("FILE_AUTHORITY");
   const raw=await readAttachment(auth.path);if(raw.length!==a.bytes||hash(raw)!==a.sha256)return blocked("FILE_INTEGRITY");
   const d=detectDocumentFormat(raw,auth.filename,a.mediaType);
   if(d.mime!==a.mediaType||d.encrypted||d.extensionMismatch||d.declaredMimeMismatch||!["XLSX","PDF"].includes(d.format))return blocked("FILE_FORMAT");
   files.push({a,auth,raw,format:d.format});
  }
  if(new Set(files.map(f=>norm(f.auth.filename))).size!==files.length||scope.roles.some(r=>!files.some(f=>norm(f.auth.filename)===norm(r.filename))))return blocked("FILENAME_SCOPE");
  let office:OfficeDemand|null=null;const refs:Descriptor[]=[];
  for(const f of files){
   const roles=scope.roles.filter(r=>norm(r.filename)===norm(f.auth.filename));if(!roles.length)return blocked("ROLE_UNASSIGNED");
   if(roles.length===1&&roles[0].purpose==="reference"&&roles[0].sheet===null){
    if(f.format==="XLSX"){
     if(!await passiveWorkbook(f.raw))return blocked("REFERENCE_WORKBOOK_UNSAFE");
     const reference=await extractExcel(f.raw);
     if(reference.status!=="TEXT_OK"||reference.unreadable||reference.metadata?.formulaCount||reference.metadata?.skippedSheets||reference.metadata?.skippedRows||reference.tables?.some(t=>t.workbook?.rows.some(r=>Object.values(r.cells).some(c=>c.formula))))return blocked("REFERENCE_WORKBOOK_UNSAFE");
    }
    refs.push(f.a);continue;
   }
   if(f.format!=="XLSX"||!await passiveWorkbook(f.raw)||roles.some(r=>!r.sheet))return blocked("WORKBOOK_STRUCTURE");
   const doc=await extractExcel(f.raw),tables=doc.tables;
   if(!tables||doc.status!=="TEXT_OK"||doc.unreadable||doc.encrypted||doc.metadata?.skippedRows||doc.metadata?.skippedSheets||doc.metadata?.formulaCount||doc.metadata?.worksheets!==roles.length||tables.length!==roles.length||new Set(tables.map(t=>norm(t.sheet??""))).size!==tables.length||tables.some(t=>!t.sheet||!t.workbook||!roles.some(r=>norm(r.sheet!)===norm(t.sheet!))||t.workbook.rows.some(r=>Object.values(r.cells).some(c=>c.formula))))return blocked("WORKBOOK_SHEET_SCOPE");
   const wanted=roles.find(r=>r.purpose==="demand");
   if(!wanted){refs.push(f.a);continue;}
   if(office)return blocked("DEMAND_DUPLICATE");
   const t=tables.find(t=>norm(t.sheet!)===norm(wanted.sheet!))!,w=t.workbook!;
   if(w.hidden||unsafe(t.sheet!)||w.rows.length>125||w.rows.some(r=>r.hidden||Object.values(r.cells).some(c=>c.hidden||c.mergedFrom||c.formula||typeof c.value==="string"&&unsafe(c.value))))return blocked("DEMAND_WORKSHEET_UNSAFE");
   const found=readDemandTable(t);
   if(!found.recognized||found.issues.length||!found.rows.length||found.rows.length>100)return blocked("DEMAND_TABLE_AMBIGUOUS");
   const headers=found.rows[0].headers;
   if(headers.length!==4||new Set(headers.map(h=>h.field)).size!==4||!["itemNumber","description","quantity","unit"].every(k=>headers.some(h=>h.field===k))||headers.some(h=>h.headerCells.length!==1&&(h.field!=="unit"||h.headerCells.length!==2||h.headerCells[1].address!==found.rows[0].fields.unit?.address||h.headerCells[1].value!==found.rows[0].fields.unit?.value)))return blocked("DEMAND_HEADERS");
   const headerNo=Number(headers[0].headerCells[0].address.match(/\d+$/)?.[0]);
   if(!headerNo||headers.some(h=>Number(h.headerCells[0].address.match(/\d+$/)?.[0])!==headerNo))return blocked("HEADER_ADDRESS");
   const pre=w.rows.filter(r=>r.rowNumber<headerNo).flatMap(r=>Object.values(r.cells).filter(c=>c.value!=null&&c.value!==""));
   if(pre.length>1||pre.some(c=>!/^material requisition$/i.test(String(c.value).trim())))return blocked("TITLE_SCOPE");
   const rows:OfficeDemand["rows"]=[];
   for(const [i,r] of found.rows.entries()){
    const phys=w.rows.find(v=>v.rowNumber===r.rowNumber),q=r.fields.quantity,u=r.fields.unit,d=r.fields.description,n=r.fields.itemNumber;
    const blank=q?.value==null||q.value==="";
    if(!phys||!q||!u||!d||!n||r.rowNumber!==headerNo+i+1||String(n.value).trim()!==String(i+1)||r.issues.some(issue=>issue!=="quantity_missing_or_invalid"||!blank)||!r.description.trim()||!procurementUnit(String(u.value??""))||r.components.length||Object.values(r.otherFields??{}).some(c=>c.value!=null&&c.value!=="")||(!blank&&(r.quantity===null||r.quantity<=0||String(q.value).trim()!==String(r.quantity))))return blocked("DEMAND_LITERAL_ROW");
    const cells:[string,string,string,string]=[String(i+1),r.description.trim().replace(/\s+/g," "),blank?"":String(q.value),String(u.value)];
    rows.push({cells,quantityUnstated:blank,locator:{row:r.rowNumber,sheet:t.sheet,page:null,addresses:[n.address,d.address,q.address,u.address],tableId:t.id},digest:hash(JSON.stringify([t.sheet,headers,r.rowNumber,phys.cells,cells]))});
   }
   if(w.rows.some(r=>r.rowNumber>headerNo+rows.length&&Object.values(r.cells).some(c=>c.value!=null&&c.value!=="")))return blocked("SURPLUS_WORKSHEET_MATERIAL");
   office={mixed:false,id:f.a.id,version:src.sourceVersion,sha256:f.a.sha256,format:"XLSX",rows,packetScoped:true};
  }
  return office?{kind:"verified",office,references:refs}:blocked("DEMAND_SCOPE_MISSING");
 }catch{return blocked("PACKET_READ_FAILED");}
}
