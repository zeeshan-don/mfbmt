import type {Prisma} from "@prisma/client";
import type {Scope} from "./casePlanner";
import type {CaseJob,Memory} from "./caseActions";
import {caseRequestSource} from "./responsesAgent";
import {approvedOfficeDemand} from "./responsesDemandOffice";
import {sourceWorklist} from "./responsesDemand";
import {authorizeCaseOriginalSelection,caseOriginalGrantKey} from "./caseOriginalEvidence";
import {exactStoredWorkbookQuantities} from "./workbookQuantityProof";
import {procurementUnit} from "../catalog/procurementUnits";
import {createHash} from "node:crypto";
import {parseJson} from "../json";
type Tx=Prisma.TransactionClient;
const hash=(v:unknown)=>createHash("sha256").update(JSON.stringify(v)).digest("hex");
const sha=(v:string)=>createHash("sha256").update(v).digest("hex");
/** A workload is proof of outstanding native read/sourcing work, never a grant.
 * Reopen the authorized immutable original and verify each persisted row against
 * exact physical source binding, description, quantity bits and written unit. */
export async function approveWorkloadSource(tx:Tx,sc:Scope,j:CaseJob,m:Memory){
 const {tenant:org,enquiry}=sc,request=await caseRequestSource(tx,org,j),src=request.data;
 if(!src||request.version!==m.version||src.sourceVersion!==m.version||src.triage!=="DEMAND"||src.hasQuotedHistory||src.readOnlyHeldReplay||src.repairResearchOnly||src.layoutContentOnly||src.headerContentOnly||!src.allowDocumentProcessing||src.attachments.length!==1)return null;
 const a=src.attachments[0];if(a.mediaType!=="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")return null;
 const grant=await tx.appSetting.findFirst({where:{organizationId:org,key:caseOriginalGrantKey(src.sourceId)},select:{value:true}});
 if(!grant||!m.files?.some(f=>f.id===a.id&&f.sha===a.sha256&&f.grant===sha(grant.value)&&f.code==="ORIGINAL_CELL_EVIDENCE")||(await authorizeCaseOriginalSelection(org,enquiry,src,a,tx))?.mode!=="CURRENT_ENQUIRY_ORIGINAL_WITH_EMBEDDED_DATA")return null;
 const doc=await approvedOfficeDemand(org,enquiry,src,true,tx);if(!doc||doc.id!==a.id||doc.sha256!==a.sha256||doc.version!==src.sourceVersion||doc.format!=="XLSX"||doc.mixed||doc.rows.length<21||doc.rows.length>50||doc.packetScoped)return null;
 const rows=await tx.enquiryItem.findMany({where:{organizationId:org,enquiryId:enquiry,retiredAt:null},select:{id:true,sourceKey:true,sourceRef:true,description:true,unit:true,extractedJson:true,matchedStockJson:true,specSource:true,specConfirmedAt:true,inventoryCheckedAt:true}});
 if(!rows.length||rows.length>doc.rows.length)return null;
 const amounts=await exactStoredWorkbookQuantities(tx,org,enquiry,rows.map(r=>r.id)),seen=new Set<number>(),uncheckedIds:string[]=[],sourcingIds:string[]=[];
 const now=Date.now();
 for(const r of rows){
  const ex=parseJson<{engine?:string;sourceVersion?:string;sourceId?:string;sourceLine?:number;office?:{attachmentId?:string;sha256?:string;rowDigest?:string}}>(r.extractedJson,{}),ordinal=ex.sourceLine??0,original=doc.rows[ordinal-1];
  if(!original||seen.has(ordinal)||ex.engine!=="RESPONSES"||ex.sourceVersion!==src.sourceVersion||ex.sourceId!==src.sourceId||ex.office?.attachmentId!==doc.id||ex.office?.sha256!==doc.sha256||ex.office?.rowDigest!==original.digest||r.sourceKey!=="responses:"+src.sourceId+":d:"+doc.id+":"+ordinal||r.sourceRef!=="attachment:"+doc.id+"#row="+original.locator.row||r.description!==original.cells[1]||amounts.get(r.id)!==(original.quantityUnstated?null:Number(original.cells[2].replace(/,/g,"")))||r.unit!==procurementUnit(original.cells[3])||r.specSource!=="EXTRACTED"||r.specConfirmedAt)return null;
  seen.add(ordinal);
  const stock=parseJson<{engine?:string;sourceVersion?:string;coverage?:{status?:string;checkedAt?:string}}>(r.matchedStockJson,{});
  const age=now-Date.parse(stock.coverage?.checkedAt??"");
  if(!r.inventoryCheckedAt||stock.engine!=="RESPONSES"||stock.sourceVersion!==src.sourceVersion||!Number.isFinite(age)||age<0||age>=900000||!["CONFIRMED_COVERED","CONFIRMED_SHORT","CONFIRMED_PARTIAL","UNKNOWN"].includes(stock.coverage?.status??""))uncheckedIds.push(r.id);
  else if(stock.coverage?.status!=="CONFIRMED_COVERED")sourcingIds.push(r.id);
 }
 const work=await sourceWorklist(tx,org,enquiry,src,null,doc);
 if(work.storedRows!==rows.length||work.remainingSourceLineCount!==doc.rows.length-seen.size)return null;
 const qualified=await tx.sourcingCandidateEvidence.findMany({where:{organizationId:org,enquiryId:enquiry,enquiryItemId:{in:sourcingIds},qualified:true,supplierId:{not:null},createdAt:{gte:new Date(now-48*3600000),lte:new Date(now)}},select:{enquiryItemId:true}});
 const found=new Set(qualified.map(q=>q.enquiryItemId));
 return {sourceId:src.sourceId,version:src.sourceVersion,digest:hash([doc.id,doc.sha256,doc.rows.map(r=>r.digest)]),rowCount:doc.rows.length,pendingWorksheetRows:doc.rows.filter((_,i)=>!seen.has(i+1)).map(r=>r.locator.row),uncheckedIds:uncheckedIds.sort(),sourcingIds:sourcingIds.sort(),missingCandidateIds:sourcingIds.filter(id=>!found.has(id)).sort()};
}
