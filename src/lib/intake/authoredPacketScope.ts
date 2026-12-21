import { createHash } from "node:crypto";
import { decisiveCurrentIntent } from "../ai/currentMessageIntent";
import type { SourceDocument } from "../ai/extract";
import type { ProcessedPackageDocument } from "./documentPackage";
import type { classifyProcurementPacket } from "./procurementPacket";
import { readDemandTable } from "./procurementTable";

type Packet=ReturnType<typeof classifyProcurementPacket>;
type Role={purpose:"demand"|"reference";filename:string;sheet:string|null};
type Scope={kind:"absent"}|{kind:"invalid"}|{kind:"explicit";roles:Role[]};
type File={id:string;messageId:string|null;filename:string;sha256:string;sizeBytes:number};
type Input={scope:Scope;files:readonly File[];documents:readonly SourceDocument[];readings?:readonly ProcessedPackageDocument[];
  verifiedCurrent:boolean;messageId:string;originalBody:string};
const locator = /^(?:"([^"\r\n]{1,128})"\s+sheet\s+(?:in|of)\s+)?"([^"\r\n]{1,160}\.(?:xlsx|pdf))"[.!]?$/i;
const quote=/^(?:please|kindly)\s+quote\s+only\s+(?:the\s+)?(.+)$/i;
const reference=/^for reference only\s*:\s*(.+)$/i;
const explicitLocator=/\bquote\s+only\s+(?:the\s+)?"[^"\n]+"\s+sheet\s+(?:in|of)\s+"/i;
const formatted=/^(?:dear|hello|hi)\s+(?:team|sales(?: team)?|sir|madam|all)[,.! ]*$/i;
const signoff=/^(?:thank you|thanks|best regards|kind regards|regards|sincerely)[.,! ]*$/i;
const normalize=(value:string)=>value.normalize("NFC").toLowerCase();
const basenameSafe=(value:string)=>!/[\\/\x00-\x1f\x7f<>:"|?*]/.test(value)&&value.trim()===value;
export const packetScopeReview="The current email names specific attachment sections, but Argus could not verify that they match the originals. No reference material was used as demand.";

/** Opt in only when the current author explicitly asks for a named worksheet,
 * not on ordinary requests like "quote only 10"; all roles must be accounted for. */
export function authoredPacketScope(body:string):Scope {
 if(!explicitLocator.test(body))return {kind:"absent"};
 if(body.length>2000)return {kind:"invalid"};
 const lines=body.trim().split(/\r?\n/).map(l=>l.trim()).filter(Boolean);
 if(formatted.test(lines[0]??""))lines.shift();
 const end=lines.findIndex(l=>signoff.test(l));
 if(end>=0){
  if(lines.slice(end+1).some(l=>/\b(?:please|kindly|quote|quantity|also|additional|instead|reference|attached|sheet|xlsx|pdf)\b|\b\d+\s*(?:pcs|nos|sets|kg|ea)\b/i.test(l)))return {kind:"invalid"};
  lines.splice(end);
 }
 if(lines.length<2||lines.length>10||
   decisiveCurrentIntent({hasAttachments:true},{body:lines.join("\n"),subject:"",authoredLineCount:lines.length,hasHistory:false})?.classification!=="RFQ")return {kind:"invalid"};
 const roles:Role[]=[];
 for(const line of lines){
  const d=quote.exec(line),ref=reference.exec(line);
  const m=locator.exec((d??ref)?.[1]??"");
  if(!m||!basenameSafe(m[2])||(m[1]&&!/\.xlsx$/i.test(m[2]))||(!m[1]&&d))return {kind:"invalid"};
  roles.push({purpose:d?"demand":"reference",filename:m[2],sheet:m[1]??null});
 }
 const claimed=new Map<string,Set<string|null>>();
 for(const r of roles){
  const name=normalize(r.filename),s=r.sheet&&normalize(r.sheet),keys=claimed.get(name)??new Set<string|null>();
  if(keys.has(s)||keys.has(null)||s===null&&keys.size)return {kind:"invalid"};
  keys.add(s);claimed.set(name,keys);
 }
 return roles.some(r=>r.purpose==="demand")&&roles.some(r=>r.purpose==="reference")?{kind:"explicit",roles}:{kind:"invalid"};
}

/** Rebuild only the expressly assigned native tables. Reference-only content is
 * retained in the original/review packet but cannot create or enrich demand. */
export function applyAuthoredPacketScope(packet:Packet,input:Input){
 const {scope,files,documents,readings}=input;
 if(scope.kind==="absent")return null;
 // Do not fall back to a best guess once the user's exclusive scope is known.
 packet.rows=[];packet.references=[];packet.demandDocuments=[];packet.visionReviewDocuments=[];packet.issues=[];
 packet.decisions=packet.decisions.slice(0,1);
 const reject=(detail:string)=>{
  const reason=packetScopeReview+" "+detail;
  packet.rows=[];packet.references=[];packet.demandDocuments=[];packet.visionReviewDocuments=[];
  packet.issues=[reason];
  packet.decisions=packet.decisions.slice(0,1);
  for(const f of files)packet.decisions.push({sourceDocumentId:f.id,filename:f.filename,role:"UNKNOWN",decision:"REVIEW",confidence:1,rationale:reason});
  return {kind:"UNVERIFIED_EXPLICIT_PACKET_SCOPE" as const,reason};
 };
 if(scope.kind!=="explicit")return reject("A worksheet assignment is missing, ambiguous or used for both demand and reference.");
 if(!input.verifiedCurrent||!readings||files.length<1||files.length>6||
   files.length!==documents.length||readings.length!==files.length||
   new Set(files.map(f=>normalize(f.filename))).size!==files.length||new Set(files.map(f=>f.sha256)).size!==files.length||
   scope.roles.some(r=>!files.some(f=>normalize(f.filename)===normalize(r.filename))))return reject("The declared filenames or retained originals do not match the current email.");
 const proof=[];
 for(const f of files){
  const roles=scope.roles.filter(r=>normalize(r.filename)===normalize(f.filename)),p=readings.find(x=>x.attachmentId===f.id);
  const a=p?.analysis,doc=documents.find(x=>x.id===f.id);
  if(f.messageId!==input.messageId||!/^[a-f\d]{64}$/.test(f.sha256)||!Number.isSafeInteger(f.sizeBytes)||f.sizeBytes<1||!roles.length||
     !p?.originalBytesVerified||p.filename!==f.filename||!a||!doc||a.extensionMismatch||a.declaredMimeMismatch||
     a.metadata?.sizeBytes!==f.sizeBytes||a.encrypted||a.metadata.encrypted||
     !["PDF","XLSX"].includes(a.format))return reject("At least one original attachment could not be verified.");
  const onlyReference=roles.length===1&&roles[0].sheet===null;
  if(onlyReference){
    if(roles[0].purpose!=="reference")return reject("The current email does not assign a usable worksheet as demand.");
    packet.decisions.push({sourceDocumentId:f.id,filename:f.filename,role:"CORRESPONDENCE",decision:"SKIP",confidence:1,
      rationale:"The current author explicitly marked this whole original reference-only."});
    proof.push({attachmentId:f.id,sha256:f.sha256,filename:f.filename,roles});
    continue;
  }
  if(a.format!=="XLSX"||a.processingStatus!=="COMPLETED"||a.unreadable||a.metadata.skippedSheets||a.metadata.skippedRows||
     !a.tables||a.tables.length!==roles.length||a.tables.some(t=>!t.sheet||!t.workbook||!roles.some(r=>r.sheet&&normalize(r.sheet)===normalize(t.sheet!)))||
     new Set(a.tables.map(t=>normalize(t.sheet!))).size!==a.tables.length)return reject("The named sheets do not match the sheets on the original workbook.");
  for(const role of roles){
   const table=a.tables.find(t=>t.sheet&&role.sheet&&normalize(t.sheet)===normalize(role.sheet));
   if(!table)return reject("A named worksheet is missing from the original workbook.");
   if(role.purpose==="reference")continue;
   if(table.workbook?.hidden)return reject("A requested worksheet was hidden in the original workbook.");
   const found=readDemandTable(table);
   if(!found.recognized||found.issues.length||!found.rows.length||found.rows.length>250)return reject("The requested worksheet did not have one verified description and quantity mapping.");
   const counted=new Set(found.rows.map(r=>r.rowNumber));
   if(counted.size!==found.rows.length||table.workbook?.rows.some(r=>r.rowNumber>=found.rows[0].rowNumber&&!counted.has(r.rowNumber)&&
     Object.values(r.cells).some(cell=>String(cell.value??"").trim())))return reject("Some populated lines in the requested worksheet could not be assigned to demand.");
   for(const row of found.rows)packet.rows.push({...row, sourceDocumentId:f.id,filename:f.filename,
     key:JSON.stringify([f.id,table.sheet,table.page,table.slide,row.rowNumber])});
  }
  packet.decisions.push({sourceDocumentId:f.id,filename:f.filename,role:"PROCUREMENT_DEMAND",decision:"EXTRACT_ROWS",confidence:1,
    rationale:"Only the worksheet expressly requested in the current email supplies demand; all declared reference sheets are excluded."});
  proof.push({attachmentId:f.id,sha256:f.sha256,filename:f.filename,roles});
 }
 return {kind:"VERIFIED_EXPLICIT_PACKET_SCOPE" as const,version:1,messageId:input.messageId,
   bodySha256:createHash("sha256").update(input.originalBody).digest("hex"),files:proof};
}
