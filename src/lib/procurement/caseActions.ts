import {createHash} from "node:crypto";
import type {Prisma} from "@prisma/client";
import {caseRequestSource,caseScheduleWarehouseRead} from "./responsesAgent";
import {caseBuyerScope,caseBuyerTools,runResponsesBuyer} from "./buyerEvent";
import {caseSupplierScope,caseSupplierTools,runResponsesReply} from "./responsesReply";
import {runResponsesExtraction} from "./responsesAgent";
import {procurementToolSpec,intakeToolSpecs,stockCostTool,stockDraftTool,supplierTools,publicLeadTool,type AgentWireConfig} from "./responsesWire";
import type {CaseFrame,Pick,Reply,Receipt,Scope,ToolSpec} from "./casePlanner";
import type {CaseStep} from "./caseStep";
import {parseJson} from "../json";
import {caseOriginalGrantKey,caseOriginalEvidenceTool,inspectCaseOriginal} from "./caseOriginalEvidence";
import {caseDispositionTool,recordCaseDisposition} from "./caseTriage";
import {db} from "../db";
import {requireTenantId} from "../tenant";
import {lockCommercialEnquiry} from "../commercial/enquiryLock";
import {loadFence} from "./replyTurnFence";

type Tx=Prisma.TransactionClient;
export type CaseJob={enquiryId:string;jobId:string;workerId:string;attempt:number};
export type Recent={targetLines?:string[];event:string;version:string;action:string;code:string;ok:boolean;refs:string[]};
export type Memory={pending?:import("./caseRecovery").Pending;restore?:import("./caseRecovery").Pending;revision:number;version:string;calls:number;charge:number;last:string;history:Recent[];claim?:string;held?:boolean;resultKey?:string;eventFingerprint?:string;lastWake?:string;lastProof?:string;reads?:Record<string,string>;lastGovernorVersion?:string};
export const hash=(v:string)=>createHash("sha256").update(v).digest("hex");
const warehouseTimer:ToolSpec={type:"function",name:"schedule_warehouse_recheck",description:"Schedule one delayed, source-bound warehouse recheck for lines with unknown stock. A warehouse timer does not authorize sourcing or sending.",strict:true,parameters:{type:"object",properties:{},required:[],additionalProperties:false}};
type Stored={boundMedia?:Record<string,string>;unknownStockCount?:number;probe?:unknown;probeRounds?:number;sourceVersion?:string;read?:boolean;demand?:boolean;stock?:boolean;pricedStock?:string;researched?:boolean;ranked?:string;rfq?:boolean;boundStockDraft?:string;uncheckedRows?:number;remainingInputs?:number};
export async function buildCaseFrame(tx:Tx,scope:Scope,j:CaseJob,m:Memory):Promise<CaseFrame|null>{
 const tenant=scope.tenant, enq=scope.enquiry, src=await caseRequestSource(tx,tenant,j);
 if(!src.data||src.version!==m.version)return null;
 const row=await tx.appSetting.findFirst({where:{organizationId:tenant,key:"procurement.agent.run.v1:"+enq}});
 const s=parseJson<Stored|null>(row?.value??null,null);if(!s||s.sourceVersion!==src.version)return null;
 const f:CaseFrame={revision:m.revision,events:[],operations:[],facts:{recent:m.history.slice(-18),remainingSourceRows:s.remainingInputs??null,uncheckedStock:s.uncheckedRows??null}};
 const add=(id:string,version:string,lane:"request"|"supplier"|"buyer",tools:Record<string,unknown>[])=>{
  f.events.push({id,version,lane});for(const spec of tools){const n=String(spec.name);
   f.operations.push({eventId:id,spec:spec as ToolSpec,effect:n==="prepare_and_queue_rfq"||n==="plan_and_queue_negotiation"?"outbound":/^(read_|get_|inspect_)/.test(n)?"read":"write"});}
 };
 const intakePhase=parseJson<{phase?:string}>(row?.value??null,{}).phase;
 const pendingMedia=src.data.triage==="DEMAND"?src.data.attachments.filter(a=>s.boundMedia?.[a.id]!==a.sha256&&!m.history.some(r=>r.event===src.data!.sourceId&&r.version===src.version&&r.action==="inspect_original_attachment"&&r.ok&&r.code==="ORIGINAL_VERIFIED_DECORATION"&&r.refs[0]===src.data!.sourceId&&r.refs[1]===a.id&&r.refs[2]===a.sha256)).map(a=>a.id):[];
 const ready=!s.uncheckedRows&&!s.remainingInputs&&!pendingMedia.length;
 const canTime=!!s.unknownStockCount&&ready&&!s.probe&&(s.probeRounds??0)<2&&!s.boundStockDraft;
 const originalGrant=src.data.attachments.length?(await tx.appSetting.findFirst({where:{organizationId:tenant,key:caseOriginalGrantKey(src.data.sourceId)},select:{value:true}}))?.value:null;
 const inspect=(!!originalGrant||src.data.attachments.some(a=>a.mediaType==="image/png"&&a.bytes<=256))&&s.read&&src.data.attachments.length>0&&(src.data.allowImageProcessing||src.data.allowDocumentProcessing)?[caseOriginalEvidenceTool]:[];
 const triage=src.data.triage;
 if(triage&&triage!=="DEMAND"){
  if(triage==="PENDING"&&intakePhase!=="EXCEPTION")add(src.data.sourceId,src.version,"request",[...procurementToolSpec,...inspect,...(s.read?[caseDispositionTool]:[])]);
 }else if(intakePhase!=="EXCEPTION")add(src.data.sourceId,src.version,"request",["WAITING_SUPPLIER","AWAITING_QUOTATION_APPROVAL"].includes(intakePhase??"")?[...procurementToolSpec]:[...procurementToolSpec,...inspect,...(s.read?[intakeToolSpecs[0]]:[]),...(s.demand?[intakeToolSpecs[1]]:[]),
  ...(canTime?[warehouseTimer]:[]),...(s.stock&&ready&&src.data.allowCommercialData?[stockCostTool]:[]),...(s.pricedStock&&ready&&src.data.stockDraftEnabled&&!s.boundStockDraft?[stockDraftTool]:[]),
  ...(src.data.allowPublicResearch&&s.stock?[publicLeadTool]:[]),...(src.data.allowNonbindingRfq&&s.stock&&!s.rfq?[supplierTools[0]]:[]),
  ...(src.data.allowNonbindingRfq&&s.researched&&!s.rfq?[supplierTools[1]]:[]),...(src.data.allowNonbindingRfq&&s.ranked&&ready&&!s.rfq?[supplierTools[2]]:[])]);
 const rows=(!triage||triage==="DEMAND")&&s.demand?await tx.enquiryItem.findMany({where:{organizationId:tenant,enquiryId:enq,retiredAt:null,sourceKey:{startsWith:"responses:"+src.data.sourceId+":"}},select:{id:true,lineNo:true,matchedStockJson:true},orderBy:{lineNo:"asc"},take:81}):[];
 const stockRows=rows.slice(0,80).map(r=>{const v=parseJson<{sourceVersion?:string;coverage?:{status?:string;fromStock?:number;toSource?:number;checkedAt?:string}}>(r.matchedStockJson,{});return {lineId:r.id,lineNo:r.lineNo,...(v.sourceVersion===src.version&&v.coverage?{status:v.coverage.status,fromStock:v.coverage.fromStock,toSource:v.coverage.toSource,checkedAt:v.coverage.checkedAt}:{status:"UNCHECKED"})}});
 f.facts={...f.facts,triage:triage??"PRIOR_NATIVE_REQUEST",stockRows,unresolvedOriginals:pendingMedia,additionalRows:rows.length>80,warehouseRecheckPending:!!s.probe};
 const sources=triage&&triage!=="DEMAND"?[]:await tx.sourcingMessage.findMany({where:{organizationId:tenant,enquiryId:enq,kind:{in:["PROCUREMENT_AGENT_REPLY","PROCUREMENT_AGENT_BUYER"]},status:"RECEIVED"},select:{id:true,kind:true},orderBy:[{receivedAt:"desc"},{id:"asc"}],take:33});
 if(sources.length>32)throw Error("CASE_EVENT_CAPACITY_REACHED"); // don't silently discard unvisited evidence
 for(const x of sources){
  const ej={...j,eventId:x.id};
  if(x.kind==="PROCUREMENT_AGENT_REPLY"){
   const p=await caseSupplierScope(tx,tenant,ej);if(!p)continue;
   const st=await tx.appSetting.findFirst({where:{organizationId:tenant,key:"procurement.reply.result:"+x.id}});
   const receipt=parseJson<{sourceVersion?:string;phase?:string;recordIds?:string[];plan?:unknown;boundQuote?:string;negotiationId?:string}>(st?.value??null,{});
   const recorded=receipt.sourceVersion===p.d.sourceVersion&&!!receipt.recordIds?.length, read=m.history.some(r=>r.event===x.id&&r.version===p.d.sourceVersion&&r.action==="read_supplier_reply"&&r.ok);
   const fence=await loadFence(tx,tenant,x.id);
   if(receipt.phase==="FINISHED"||receipt.boundQuote||receipt.sourceVersion&&receipt.sourceVersion!==p.d.sourceVersion||fence&&["IN_FLIGHT","HELD","CORRECTION_HELD"].includes(fence.phase))continue;
   const safeRead=!fence||(!recorded&&(fence.phase==="SETTLED"||fence.phase==="READ_OK"&&(!fence.resumes||fence.job===j.jobId))),safeWrite=!!fence&&fence.source===p.d.sourceVersion&&(fence.phase==="READ_OK"||fence.phase==="CORRECTION_PENDING"&&fence.job===j.jobId&&!fence.corrections);
   const [get,save,negotiate,cost,draft]=caseSupplierTools;
   add(x.id,p.d.sourceVersion,"supplier",[...(safeRead?[get]:[]),...(!recorded&&safeWrite?[save]:[]),...(recorded&&!receipt.negotiationId?[negotiate]:[]),...(recorded&&p.allowCommercialData?[cost]:[]),...(recorded&&p.allowCommercialData&&receipt.plan&&!receipt.boundQuote?[draft]:[])]);
  }else{
   const p=await caseBuyerScope(tx,tenant,ej);if(!p)continue;const [get,po,explicit,counter,prepare]=caseBuyerTools;
   const native=parseJson<{phase?:string;terminal?:unknown;counter?:unknown}>((await tx.appSetting.findFirst({where:{organizationId:tenant,key:"procurement.buyer.action.v1:"+x.id}}))?.value??null,{});
   if(native.terminal||native.counter||native.phase==="DRAFTED"||native.phase==="COUNTER")continue;
   const read=m.reads?.[x.id]===p.s.hash;
   const accepted=native.phase==="ACCEPTED";
   add(x.id,p.s.hash,"buyer",[get,...(read&&!accepted?[po,explicit,counter]:[]),...(accepted?[prepare]:[])]);
  }
 }
 f.facts={...f.facts,recent:m.history.filter(r=>f.events.some(e=>e.id===r.event&&e.version===r.version)).slice(-18)};
 f.authorizationStamp=hash(JSON.stringify([originalGrant&&hash(originalGrant),src.data.allowCommercialData,src.data.allowImageProcessing,src.data.allowDocumentProcessing,src.data.allowNonbindingRfq,src.data.allowPublicResearch,f.events]));return f;
}
export async function executeNativeCaseAction(j:CaseJob,p:Pick,cfg:AgentWireConfig,reply:Reply,readProven:boolean):Promise<Receipt>{
 if(reply.issue||reply.calls.length!==1||reply.calls[0].call_id!==p.call.call_id||reply.calls[0].name!==p.call.name)throw Error("CASE_DECISION_MISMATCH");
 if(p.event.lane==="request"&&["inspect_original_attachment","record_case_disposition","schedule_warehouse_recheck"].includes(p.operation.spec.name)){
  const org=await requireTenantId();
  const checked=async(tx:Tx)=>{await lockCommercialEnquiry(tx,j.enquiryId);const lease=await tx.backgroundJob.count({where:{organizationId:org,id:j.jobId,lockedBy:j.workerId,attempts:j.attempt,status:"PROCESSING",leaseExpiresAt:{gt:new Date()}}});if(lease!==1)throw Error("CASE_JOB_LEASE_LOST");const original=await caseRequestSource(tx,org,j);if(!original.data||original.data.sourceId!==p.event.id||original.version!==p.event.version)throw Error("CASE_SOURCE_CHANGED");return original.data;};
  if(p.operation.spec.name==="schedule_warehouse_recheck"){const x=await db.$transaction(async tx=>{await checked(tx);return caseScheduleWarehouseRead(tx,org,j,p.event.version)});return {ref:p.intent,outcome:{...x,refs:[],output:JSON.stringify(x)}};}
  if(p.operation.spec.name==="inspect_original_attachment"){
   const src=await db.$transaction(checked);const x=await inspectCaseOriginal(org,j.enquiryId,src,p.args);return {ref:p.intent,outcome:{ok:x.ok,code:x.code,output:x.output,refs:x.recordIds}};
  }
  try{const d=await db.$transaction(async tx=>recordCaseDisposition(tx,org,j,await checked(tx),p.args));return {ref:p.intent,outcome:{...d,output:JSON.stringify(d),refs:[]}}}
  catch(e){const err=e instanceof Error?e.message:"";if(!/^TRIAGE_(ORIGINAL_INSPECTION_REQUIRED|EVIDENCE_NOT_CURRENT|DISPOSITION_ALREADY_RECORDED)$/.test(err))throw e;return {ref:p.intent,outcome:{ok:false,code:err,output:JSON.stringify({ok:false,code:err}),refs:[]}}}
 }
 let output:unknown,used=false;
 const step:CaseStep={config:cfg,args:p.args,expectedVersion:p.event.version,readProven,tool:p.operation.spec.name,
  consume:(offered)=>{if(used||!offered.some(x=>x.name===p.operation.spec.name))throw Error("CASE_NATIVE_PRECONDITION");used=true;
   const call={type:"function_call" as const,id:p.call.id,call_id:p.call.call_id,name:p.operation.spec.name,arguments:JSON.stringify(p.args)};
   return {id:reply.id,...(reply.returnedModel?{returnedModel:reply.returnedModel}:{}),usage:null,calls:[call],items:[],issue:null};},
  finish:(value)=>{if(output!==undefined)throw Error("CASE_RESULT_ALREADY_RECORDED");output=value;}
 };
 if(p.event.lane==="request")await runResponsesExtraction(j,step);
 else if(p.event.lane==="supplier")await runResponsesReply({...j,eventId:p.event.id,expectedVersion:p.event.version},step);
 else if(p.event.lane==="buyer")await runResponsesBuyer({...j,eventId:p.event.id,expectedVersion:p.event.version},step);
 else throw Error("CASE_NO_NATIVE_ADAPTER");
 if(output===undefined||!used)throw Error("CASE_ACTION_NEEDS_RECONCILIATION");
 const body=typeof output==="string"?output:Array.isArray(output)?output.find(x=>x?.type==="input_text")?.text:null;
 const result=typeof body==="string"?parseJson<{ok?:boolean;code?:string;recordIds?:string[]}>(body,{}):{};
 if(typeof result.ok!=="boolean"||!result.code||!/^[A-Z0-9_]{1,96}$/.test(result.code))throw Error("CASE_INVALID_SERVICE_RECEIPT");
 return {ref:p.intent,outcome:{ok:result.ok,code:result.code,output:output as string|Record<string,unknown>[],refs:(result.recordIds??[]).filter(x=>typeof x==="string"&&x.length<181).slice(0,64)}};
}
