import type {Prisma} from "@prisma/client";
import {isDeepStrictEqual} from "node:util";
import {createHash} from "node:crypto";
import {readAttachment} from "../storage";
import type {OfficeDemand} from "./responsesDemandOffice";
import {procurementUnit} from "../catalog/procurementUnits";
import {parseJson} from "../json";
import {procurementReadiness} from "../workflow/procurementReadiness";
import {isActiveV2Case} from "./activeCaseOwnership";
import {exactStoredWorkbookQuantities} from "./workbookQuantityProof";
import {rfqLineDescription} from "../unattended/rfqSpecs";
import {procurementRequestSourceVersion} from "./requestSourceVersion";

const XLSX="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
type Tx=Prisma.TransactionClient;
const sha=(bytes:Buffer|string)=>createHash("sha256").update(bytes).digest("hex");
// Only immutable, already parsed workbook cells are memoized. Never cache
// commercial decisions, a grant, live row, stock, recipient, or approval.
// Interactive Prisma's callback object is unique per transaction; normal DB
// clients expose $transaction and deliberately never share this memo. Even
// on a hit, current source/grant and attachment bytes are revalidated.
const txOfficeMemo=new WeakMap<object,Map<string,OfficeDemand>>();
function memoFor(tx:Tx){
 if(typeof (tx as Tx&{$transaction?:unknown}).$transaction==="function")return null;
 let m=txOfficeMemo.get(tx);if(!m){m=new Map();txOfficeMemo.set(tx,m);}return m;
}
async function currentWorkbookOffice(tx:Tx,org:string,enquiryId:string,src:NonNullable<Awaited<ReturnType<typeof import("./responsesAgent").caseRequestSource>>["data"]>,file:typeof src.attachments[number],auth:{path:string;filename:string;mode:string}){
 const memo=memoFor(tx);
 if(!memo)return (await import("./responsesDemandOffice")).approvedOfficeDemand(org,enquiryId,src,true,tx);
 // The storage bytes may be corrupted independently of DB metadata. Re-read
 // and compare length+SHA even on a cached parsed-cell hit; the memo key alone
 // does not confer physical source integrity.
 const bytes=await readAttachment(auth.path);
 if(bytes.length!==file.bytes||sha(bytes)!==file.sha256)return null;
 const keys=await import("./caseTriage");
 const marks=await tx.appSetting.findMany({where:{organizationId:org,key:{in:[keys.attachmentIntentKey(enquiryId),keys.caseTriageKey(enquiryId)]}},select:{key:true,value:true},orderBy:{key:"asc"}});
 const key=sha(JSON.stringify([org,enquiryId,src.sourceId,src.sourceVersion,file.id,file.sha256,file.bytes,auth.path,auth.filename,auth.mode,marks]));
 const cached=memo.get(key);if(cached)return structuredClone(cached);
 const office=await(await import("./responsesDemandOffice")).approvedOfficeDemand(org,enquiryId,src,true,tx);
 if(office){if(memo.size>=4)memo.clear();memo.set(key,structuredClone(office));}
 return office;
}

type Src=NonNullable<Awaited<ReturnType<typeof import("./responsesAgent").caseRequestSource>>["data"]>;
type File=Src["attachments"][number];
type Auth={path:string;filename:string;mode:string};
type Snapshot={org:string;enquiryId:string;src:Src;file:File;auth:Auth;office:OfficeDemand;stamp:string};
const activeBatch=new WeakMap<object,Map<string,Snapshot>>();
async function snapshotStamp(tx:Tx,org:string,enquiryId:string,src:Src,file:File,auth:Auth){
 const keys=await import("./caseTriage"),original=await import("./caseOriginalEvidence");
 const [m,marks]=await Promise.all([
  tx.message.findFirst({where:{organizationId:org,enquiryId,id:src.sourceId,direction:"INBOUND",channel:"EMAIL",bodyRetained:true,skipReason:null},select:{id:true,bodyHash:true,subject:true,rawMeta:true,bodyTablesJson:true,attachments:{select:{id:true,sha256:true,sizeBytes:true,storagePath:true,filename:true,mimeType:true},orderBy:{id:"asc"}}}}),
  tx.appSetting.findMany({where:{organizationId:org,key:{in:[keys.attachmentIntentKey(enquiryId),keys.caseTriageKey(enquiryId),original.caseOriginalGrantKey(src.sourceId)]}},select:{key:true,value:true},orderBy:{key:"asc"}})
 ]);
 const f=m?.attachments[0];if(!m||m.attachments.length!==1||!f||f.id!==file.id||f.sha256!==file.sha256||f.sizeBytes!==file.bytes||f.storagePath!==auth.path||f.filename!==auth.filename||f.mimeType!==file.mediaType||procurementRequestSourceVersion(m)!==src.sourceVersion||!marks.some(x=>x.key===original.caseOriginalGrantKey(src.sourceId)))return null;
 return sha(JSON.stringify([org,enquiryId,src.sourceId,src.sourceVersion,file,auth,marks]));
}
async function verifySnapshot(tx:Tx,s:Snapshot){
 if(!await isActiveV2Case(tx,s.org,s.enquiryId))return false;
 const src=(await(await import("./responsesAgent")).caseRequestSource(tx,s.org,{enquiryId:s.enquiryId,jobId:"",workerId:"",attempt:0})).data;
 if(!src||src.sourceId!==s.src.sourceId||src.sourceVersion!==s.src.sourceVersion||src.triage!=="DEMAND"||!src.allowCommercialData||!src.allowDocumentProcessing||src.hasQuotedHistory||src.attachments.length!==1)return false;
 const file=src.attachments[0],auth=await(await import("./caseOriginalEvidence")).authorizeCaseOriginalSelection(s.org,s.enquiryId,src,file,tx);
 if(!auth||!isDeepStrictEqual(auth,s.auth)||await snapshotStamp(tx,s.org,s.enquiryId,src,file,auth)!==s.stamp)return false;
 const bytes=await readAttachment(auth.path);return bytes.length===file.bytes&&sha(bytes)===file.sha256;
}
/** A deliberately bounded critical operation may reuse the verified immutable
 * worksheet across exact lines; the caller owns the transaction/locks. Each
 * row re-reads the current source/version, grant and attachment metadata.
 * Before this operation returns, revalidate full tenant/source/commercial
 * authorization and fetch current original bytes again. Any failure throws,
 * so the enclosing transaction rolls back instead of committing stale drafts.
 * No process-global or cross-transaction bytes, rows, grants or decisions. */
export async function withOrdinaryWorkbookSnapshot<T>(tx:Tx,operation:()=>Promise<T>):Promise<T>{
 if(typeof (tx as Tx&{$transaction?:unknown}).$transaction==="function"||activeBatch.has(tx))return operation();
 const snapshots=new Map<string,Snapshot>();activeBatch.set(tx,snapshots);
 try{const r=await operation();for(const snap of snapshots.values())if(!await verifySnapshot(tx,snap))throw Error("WORKBOOK_SNAPSHOT_SOURCE_CHANGED");return r;}
 finally{activeBatch.delete(tx);txOfficeMemo.delete(tx);}
}
/** Fresh read-only group verification for callers that normally use the
 * global client. An existing interactive transaction is never nested. */
export async function withOrdinaryWorkbookRead<T>(client:Tx,operation:(tx:Tx)=>Promise<T>):Promise<T>{
 const global=client as Tx&{ $transaction?:(fn:(tx:Tx)=>Promise<T>,options:{timeout:number})=>Promise<T> };
 if(typeof global.$transaction==="function")return global.$transaction(tx=>withOrdinaryWorkbookSnapshot(tx,()=>operation(tx)),{timeout:30000});
 return withOrdinaryWorkbookSnapshot(client,()=>operation(client));
}
async function currentSourceProof(tx:Tx,org:string,enquiryId:string,sourceId:string,version:string){
 const active=activeBatch.get(tx),key=sha(JSON.stringify([org,enquiryId,sourceId,version])),cached=active?.get(key);
 if(cached){
  if(await snapshotStamp(tx,org,enquiryId,cached.src,cached.file,cached.auth)!==cached.stamp)return null;
  return {file:cached.file,office:cached.office};
 }
 if(!await isActiveV2Case(tx,org,enquiryId))return null;
 const src=(await(await import("./responsesAgent")).caseRequestSource(tx,org,{enquiryId,jobId:"",workerId:"",attempt:0})).data;
 if(!src||src.sourceId!==sourceId||src.sourceVersion!==version||src.triage!=="DEMAND"||!src.allowCommercialData||!src.allowDocumentProcessing||src.hasQuotedHistory||src.attachments.length!==1)return null;
 const file=src.attachments[0];
 if(file.mediaType!==XLSX||file.bytes<1||file.bytes>131072)return null;
 const auth=await(await import("./caseOriginalEvidence")).authorizeCaseOriginalSelection(org,enquiryId,src,file,tx);
 if(!auth)return null;
 const office=await currentWorkbookOffice(tx,org,enquiryId,src,file,auth);
 if(!office||office.format!=="XLSX"||office.id!==file.id||office.sha256!==file.sha256||office.version!==version||office.mixed||office.packetScoped||office.deterministicPacket||!office.rows.length)return null;
 if(active){const stamp=await snapshotStamp(tx,org,enquiryId,src,file,auth);if(!stamp||active.size>=4)return null;active.set(key,{org,enquiryId,src,file,auth,office:structuredClone(office),stamp});}
 return {file,office};
}

/** Independent read-only proof of a single complete, unedited physical workbook
 * row. Neither a model's claimed cell values nor an RFQ snapshot by itself is
 * commercial evidence. Re-read the currently authorized original on freeze AND
 * at downstream revalidation. No authority to take an effect is conferred. */
export async function ordinaryWorkbookBuyerLine(tx:Tx,org:string,enquiryId:string,sourceId:string,version:string,itemId:string,frozenQuantity:number,unit:string){
 try{
  const current=await currentSourceProof(tx,org,enquiryId,sourceId,version);if(!current)return null;
  const {file,office}=current;
  const item=await tx.enquiryItem.findFirst({where:{organizationId:org,enquiryId,id:itemId,retiredAt:null}});
  if(!item||item.specSource!=="EXTRACTED"||item.specConfirmedAt||item.reviewStatus!=="PENDING")return null;
  const proof=parseJson<{engine?:string;sourceId?:string;sourceVersion?:string;sourceLine?:number;descriptionEvidence?:string;quantityText?:string;unitText?:string;level?:string;office?:{attachmentId?:string;sha256?:string;format?:string;locator?:unknown;rowDigest?:string;sourceQuantityText?:string}}>(item.extractedJson,{});
  const ordinal=proof.sourceLine;
  if(typeof ordinal!=="number"||!Number.isSafeInteger(ordinal)||ordinal<1||ordinal>office.rows.length)return null;
  const row=office.rows[ordinal-1],quantity=Number(row.cells[2].replace(/,/g,""));
  if(row.quantityUnstated||!/^(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(row.cells[2])||!Number.isFinite(quantity)||quantity<=0||quantity>Number.MAX_SAFE_INTEGER||quantity!==frozenQuantity||procurementUnit(row.cells[3])!==unit||item.unit!==unit||item.lineNo!==ordinal||item.description!==row.cells[1]||item.rawText!==row.cells.join("\t")||item.sourceKey!=="responses:"+sourceId+":d:"+file.id+":"+ordinal||item.sourceRef!=="attachment:"+file.id+"#row="+row.locator.row||!procurementReadiness({...item,quantity}).canRequest)return null;
  if(proof.engine!=="RESPONSES"||proof.level!=="VERIFIED_OFFICE_CELLS"||proof.sourceId!==sourceId||proof.sourceVersion!==version||proof.descriptionEvidence!==row.cells[1]||proof.quantityText!==row.cells[2]||proof.unitText!==row.cells[3]||proof.office?.attachmentId!==file.id||proof.office.sha256!==file.sha256||proof.office.format!=="XLSX"||proof.office.rowDigest!==row.digest||proof.office.sourceQuantityText!==row.sourceQuantityText||!isDeepStrictEqual(proof.office.locator,row.locator))return null;
  if(row.technical&&Object.entries(row.technical).some(([key,value])=>!isDeepStrictEqual(item[key as keyof typeof item],value)))return null;
  // Mirror only the deterministic original workbook binder's identity fields
  // and row-scoped technical extraction. No later model/owner-added attributes
  // can enter an ordinary firm-offer scope via RFQ presentation.
  const identity=(await import("./responsesDemand")).extractEvidencedLineIdentity(row.cells[1],row.cells.join("\t"));
  const technical={description:row.cells[1],brand:identity.brand??null,size:row.technical?.size??null,schedule:row.technical?.schedule??null,industrialSpecJson:row.technical?.industrialSpecJson??identity.industrialSpecJson??null,extractedJson:null};
  if(item.brand!==technical.brand||item.size!==technical.size||item.schedule!==technical.schedule||item.industrialSpecJson!==technical.industrialSpecJson||parseJson<{otherSpecs?:unknown}>(item.extractedJson,{}).otherSpecs!==undefined)return null;
  const rfqDescription=rfqLineDescription(technical);if(rfqDescription!==rfqLineDescription(item))return null;
  if((await exactStoredWorkbookQuantities(tx,org,enquiryId,[itemId])).get(itemId)!==quantity)return null;
  const receipts=await tx.sourcingEvent.findMany({where:{organizationId:org,enquiryId,type:"PROC_AGENT_TOOL_RESULT"},select:{payloadJson:true},orderBy:{createdAt:"desc"},take:200});
  if(!receipts.some(r=>{const v=parseJson<{sourceId?:string;sourceVersion?:string;tool?:string;code?:string;recordIds?:string[]}>(r.payloadJson,{});return v.sourceId===sourceId&&v.sourceVersion===version&&v.tool==="save_extracted_demand"&&["DEMAND_ROWS_STORED","SOURCE_ROWS_PARTIALLY_BOUND"].includes(v.code??"")&&Array.isArray(v.recordIds)&&v.recordIds.includes(itemId)}))return null;
  return {fileId:file.id,sha256:file.sha256,bytes:file.bytes,sourceLine:ordinal,locator:row.locator,rowDigest:row.digest,sourceQuantityText:row.sourceQuantityText??null,cells:row.cells,rfqDescription};
 }catch{return null}
}
