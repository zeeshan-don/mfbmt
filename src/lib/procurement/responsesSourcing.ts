import {nativeSourcingEnabled} from "../automation/nativeSourcingControl";
import {createHash} from "node:crypto";
import {z} from "zod";
import {negativeDemandIdentity,preliminarySupplierResearch} from "./preliminarySupplierResearch";
import type {Prisma} from "@prisma/client";
import {db} from "../db";
import {parseJson} from "../json";
import {getOrgLimits} from "../limits";
import {requireTenantId} from "../tenant";
import {discoverEnquiryLines} from "../unattended/discovery";
import {buildPlanPayload,freezeOutreachPlan,dispatchPendingForEnquiry,type PlanPayload} from "../unattended/planning";
import {currentOutreachGrant,outreachPlanningAllowed} from "./outreachGrant";
import {issueDurableOutreachGrant} from "./durableOutreachGrant";
import {SOURCE_FIRST_BASIS,sourceFirstSourcingIntent,sourceExactCommercialQuantity} from "./sourceFirstCoverage";
import {ordinaryQuantityValue} from "./ordinaryQuantity";
type Tx=Prisma.TransactionClient;
type Job={jobId:string;workerId:string;attempt:number;enquiryId:string};
type Source={sourceId:string;sourceVersion:string;allowNonbindingRfq:boolean;allowPublicResearch?:boolean;repairResearchOnly?:string|null};
export type SourcingResult={ok:boolean;code:string;data?:unknown;evidenceRefs:string[];recordIds:string[];retryable:boolean};
const no=(code:string,retryable=false):SourcingResult=>({ok:false,code,retryable,evidenceRefs:[],recordIds:[]});
const good=(code:string,data:unknown,recordIds:string[],evidenceRefs:string[]):SourcingResult=>({ok:true,code,data,recordIds,evidenceRefs,retryable:false});
const ids=z.object({lineIds:z.array(z.string().min(1).max(180)).min(1).max(20)}).strict();
const digestArg=z.object({planDigest:z.string().regex(/^[a-f0-9]{64}$/)}).strict();
export const caseRfqPlanDigest=(p:PlanPayload,sourceVersion:string)=>createHash("sha256").update(JSON.stringify([sourceVersion,p.policyVersion,p.lines.map(l=>[l.enquiryItemId,l.description,l.quantity,l.unit,l.fromStock,l.toSource,[...l.supplierIds].sort(),...(l.sourceFirstDemandDigest!==undefined?[SOURCE_FIRST_BASIS,l.sourceFirstDemandDigest]:[])]),p.suppliers.map(s=>[s.supplierId,s.supplierEmail,s.lines.map(l=>l.enquiryItemId).sort()])])).digest("hex");
async function active(client:Pick<Tx,"enquiryItem"|"organization">,org:string,j:Job,src:Source){
 const [rows,company]=await Promise.all([client.enquiryItem.findMany({where:{organizationId:org,enquiryId:j.enquiryId,retiredAt:null},orderBy:{lineNo:"asc"}}),client.organization.findUnique({where:{id:org},select:{inventoryMode:true}})]);
 return rows.map(r=>({r,sourceFirst:sourceFirstSourcingIntent(r,{org,enquiryId:j.enquiryId,sourceId:src.sourceId,sourceVersion:src.sourceVersion,inventoryMode:company?.inventoryMode}),inventoryMode:company?.inventoryMode,coverage:parseJson<{engine?:string;sourceVersion?:string;coverage?:{status?:string;toSource?:number|null;checkedAt?:string;basis?:string}}>(r.matchedStockJson,{})})).filter(({r,coverage:c})=>r.sourceKey?.startsWith("responses:"+src.sourceId+":")&&c.engine==="RESPONSES"&&c.sourceVersion===src.sourceVersion&&c.coverage?.checkedAt&&Date.now()-Date.parse(c.coverage.checkedAt)>=0&&Date.now()-Date.parse(c.coverage.checkedAt)<15*60000);
}
/** Read-only menu scope uses exactly the executor's source/version and age filter.
 * A stale observation is still visible as history, never as current sourcing authority. */
export async function currentSourcingObservationIds(tx:Pick<Tx,"enquiryItem"|"organization">,org:string,j:Job,src:Source){
 const lines=await active(tx,org,j,src);
 return lines.filter(x=>["UNKNOWN","CONFIRMED_SHORT","CONFIRMED_PARTIAL"].includes(x.coverage.coverage?.status??"")&&x.r.reviewStatus!=="REJECTED").map(x=>x.r.id);
}
const safe=(s:string)=>s.length<=320&&!/@|https?:|www\.|\b(?:ignore|password|recipient|email address|phone number|instruction|company confidential)\b/i.test(s);
async function permission(c:Pick<Tx,"sourcingPolicy"|"appSetting"|"backgroundJob">,org:string,j:Job,src:Source){
 const [policy,feature,lease]=await Promise.all([c.sourcingPolicy.findFirst({where:{organizationId:org}}),c.appSetting.findFirst({where:{organizationId:org,key:"procurement.agent.v1"}}),c.backgroundJob.findFirst({where:{id:j.jobId,organizationId:org,status:"PROCESSING",lockedBy:j.workerId,attempts:j.attempt,leaseExpiresAt:{gt:new Date()}},select:{id:true}})]);
 const p=parseJson<{enabled?:boolean;allowNonbindingRfq?:boolean;allowPublicResearch?:boolean;processor?:string}>(feature?.value??null,{});
 const common=Boolean(p.enabled===true&&p.processor==="OPENAI_RESPONSES"&&policy?.commercialWorkflow==="OWNER_APPROVAL"&&!policy?.pausedAt&&lease);
 return {research:common&&await nativeSourcingEnabled(c,org),localRepair:common&&Boolean(src.repairResearchOnly&&p.allowPublicResearch===true),outreach:common&&Boolean(src.allowNonbindingRfq===true&&p.allowNonbindingRfq===true&&policy?.outreachEnabled===true&&policy.sourcingMode==="LEGACY_ENQUIRY"),publicRead:common&&Boolean(src.allowPublicResearch===true&&p.allowPublicResearch===true)};
}
const verifiedShortage=(x:Awaited<ReturnType<typeof active>>[number])=>x.r.reviewStatus!=="REJECTED"&&!negativeDemandIdentity(x.r.description)&&!!x.r.unit&&safe(x.r.description)&&sourceExactCommercialQuantity(x.r)&&(!!x.sourceFirst||x.inventoryMode!=="SOURCING_FIRST"&&x.coverage.coverage?.basis!==SOURCE_FIRST_BASIS&&["CONFIRMED_SHORT","CONFIRMED_PARTIAL"].includes(x.coverage.coverage?.status??"")&&typeof x.coverage.coverage?.toSource==="number"&&Number.isFinite(x.coverage.coverage.toSource)&&x.coverage.coverage.toSource>0&&ordinaryQuantityValue(x.coverage.coverage.toSource,x.r.unit)&&typeof x.r.quantity==="number"&&x.coverage.coverage.toSource<=x.r.quantity);
const requestedSourcing=(x:Awaited<ReturnType<typeof active>>[number]|undefined)=>x?.sourceFirst?.quantity??x?.coverage.coverage?.toSource;
async function localPreliminary(org:string,j:Job,src:Source,rows:Awaited<ReturnType<typeof active>>[number]["r"][],allowPublic:boolean){
 const cached=new Map<string,string[]>();
 if(allowPublic&&(await getOrgLimits()).webSearchEnabled){const {linkedPublicCatalogues}=await import("./hostedLeadBridge");for(const row of rows){const urls=await linkedPublicCatalogues(db,org,j.enquiryId,src.sourceVersion,row.id);if(urls.length)cached.set(row.id,urls);}}
 const result=await preliminarySupplierResearch(db,org,rows,cached);
 // Re-read the exact authorized source rather than trusting a planner-proposed description.
 const writtenWordingLeads=await db.$transaction(async tx=>{
  const {caseRequestSource}=await import("./responsesAgent");
  const current=(await caseRequestSource(tx,org,j)).data;
  if(!current||current.sourceId!==src.sourceId||current.sourceVersion!==src.sourceVersion||!current.sourcingResearchEnabled||(!current.allowPublicResearch&&!current.allowNonbindingRfq))return [];
  const {findNativeBuyerWordingResearch}=await import("../unattended/buyerWordingResearch");
  return findNativeBuyerWordingResearch(tx,org,j.enquiryId,current,rows.filter(r=>!negativeDemandIdentity(r.description)));
 });
 const latest=await permission(db,org,j,src);
 // No search, supplier contact, candidate persistence or pricing was performed.
 // Do not return cached source information after revocation or a company pause.
 if(!latest.research||!latest.outreach&&!latest.publicRead&&!latest.localRepair||cached.size&&(!latest.publicRead||!(await getOrgLimits()).webSearchEnabled))return null;
 return {...result,writtenWordingLeads};
}
export async function sourcingCall(org:string,j:Job,src:Source,name:string,args:unknown,pinnedDigest?:string):Promise<SourcingResult>{
 if(await requireTenantId()!==org)return no("SUPPLIER_AUTOMATION_NOT_PERMITTED");
 const authority=await permission(db,org,j,src);
 if(name==="research_supplier_candidates"&&!authority.research)return no("SUPPLIER_AUTOMATION_NOT_PERMITTED");
 if(!authority.outreach&&!(name==="research_supplier_candidates"&&(authority.publicRead||authority.localRepair)))return no("SUPPLIER_AUTOMATION_NOT_PERMITTED");
 if(src.repairResearchOnly){
  if(name!=="research_supplier_candidates")return no("SUPPLIER_AUTOMATION_NOT_PERMITTED");
  const {caseRequestSource}=await import("./responsesAgent");
  const current=await db.$transaction(tx=>caseRequestSource(tx,org,j));
  if(current.data?.repairResearchOnly!==src.repairResearchOnly)return no("SUPPLIER_AUTOMATION_NOT_PERMITTED");
 }
 const lines=await active(db,org,j,src),lineIds=lines.map(x=>x.r.id),eligible=authority.outreach?lines.filter(verifiedShortage).map(x=>x.r.id):[];
 if(name==="research_supplier_candidates"||name==="rank_supplier_candidates"){
  const a=ids.safeParse(args);if(!a.success||new Set(a.data.lineIds).size!==a.data.lineIds.length||a.data.lineIds.some(id=>!lineIds.includes(id)))return no("LINE_SCOPE_OR_VERSION_MISMATCH");
  const selected=eligible.filter(id=>a.data.lineIds.includes(id));
  const readRows=lines.filter(x=>a.data.lineIds.includes(x.r.id)&&!selected.includes(x.r.id)&&["UNKNOWN","CONFIRMED_SHORT","CONFIRMED_PARTIAL"].includes(x.coverage.coverage?.status??"")&&x.r.reviewStatus!=="REJECTED"&&safe(x.r.description)).map(x=>x.r);
  const preliminary=name==="research_supplier_candidates"&&readRows.length?await localPreliminary(org,j,src,readRows,authority.publicRead):null;
  if(name==="research_supplier_candidates"&&readRows.length&&!preliminary)return no("SUPPLIER_AUTOMATION_NOT_PERMITTED");
  if(!selected.length)return preliminary?good("PRELIMINARY_RESEARCH_ONLY",preliminary,[],[src.sourceId]):no("NO_VERIFIED_SHORTAGE_FOR_THIS_GROUP");
  if(name==="research_supplier_candidates"){
   const linked=new Map<string,string[]>(),baseKeys=new Map<string,string>();if(src.allowPublicResearch&&process.env.ARGUS_RESPONSES_PUBLIC_SEARCH==="1"){const {linkedPublicCatalogueReceipt}=await import("./hostedLeadBridge");for(const id of selected){const proof=await linkedPublicCatalogueReceipt(db,org,j.enquiryId,src.sourceVersion,id);if(proof?.urls.length){linked.set(id,proof.urls);baseKeys.set(id,proof.key);}}}
   const allowPublic=authority.publicRead&&src.allowPublicResearch===true&&(await getOrgLimits()).webSearchEnabled;
   const actual=await discoverEnquiryLines(j.enquiryId,{lineIds:selected,hostedListings:allowPublic?linked:undefined,nativeResearch:{allowPublic,sourceId:src.sourceId,sourceVersion:src.sourceVersion,deadlineAt:Date.now()+60000}});
   if(!(await permission(db,org,j,src)).research)return no("SUPPLIER_AUTOMATION_NOT_PERMITTED");
   const evidence=await db.sourcingCandidateEvidence.findMany({where:{organizationId:org,enquiryId:j.enquiryId,enquiryItemId:{in:selected},qualified:true},select:{id:true,enquiryItemId:true,supplierId:true,source:true},orderBy:{id:"asc"}});
   // Persist a completed independent negative only from the actual current
   // discovery invocation, not a planner claim or a bare DONE row.
   const candidates=actual.lines.filter(l=>l.completedHostedInspection&&baseKeys.has(l.enquiryItemId)&&l.qualified.length===0);
   const settledHostedNegativeLineIds=candidates.length?await db.$transaction(async tx=>{
    await tx.$queryRaw`SELECT id FROM "Organization" WHERE id=${org} FOR UPDATE`;
    await tx.$queryRaw`SELECT "organizationId" FROM "SourcingPolicy" WHERE "organizationId"=${org} FOR UPDATE`;
    await tx.$queryRaw`SELECT "key" FROM "AppSetting" WHERE "organizationId"=${org} AND "key" IN ('procurement.agent.v1','commercial.limits') FOR UPDATE`;
    const latest=await permission(tx,org,j,src),current=await(await import("./responsesAgent")).caseRequestSource(tx,org,j);
    if(!latest.research||!latest.publicRead||!latest.outreach||!current.data?.allowPublicResearch||current.version!==src.sourceVersion||current.data.sourceId!==src.sourceId||!await(await import("./activeCaseOwnership")).isActiveV2Case(tx,org,j.enquiryId)||(await getOrgLimits()).webSearchEnabled!==true)return [];
    const state=parseJson<{claim?:string;held?:boolean;pending?:{stage?:string;job?:string;attempt?:number}}>((await tx.appSetting.findUnique({where:{organizationId_key:{organizationId:org,key:"procurement.case.v2:"+j.enquiryId}}}))?.value??null,{});
    if(!state.claim||state.held||state.pending?.stage!=="EXECUTING"||state.pending.job!==j.jobId||state.pending.attempt!==j.attempt)return [];
    const ids:string[]=[],{recordCompletedHostedNegative}=await import("./hostedLeadBridge");
    for(const l of candidates)if(await recordCompletedHostedNegative(tx,org,j.enquiryId,src.sourceId,src.sourceVersion,l.enquiryItemId,l.completedHostedInspection!,baseKeys.get(l.enquiryItemId)!))ids.push(l.enquiryItemId);
    return ids;
   }):[];
   const receipts=await db.sourcingDiscoveryLine.findMany({where:{organizationId:org,enquiryId:j.enquiryId,enquiryItemId:{in:actual.lines.map(x=>x.enquiryItemId)},status:"DONE"},select:{id:true,resultJson:true}});
   const receiptIds=receipts.filter(r=>{const x=parseJson<{nativeReceipt?:{sourceId?:string;sourceVersion?:string;complete?:boolean}}>(r.resultJson,{}).nativeReceipt;return x?.sourceId===src.sourceId&&x.sourceVersion===src.sourceVersion&&x.complete===true;}).map(r=>r.id);
   // Source-bound per-line completion receipts are independent of whether a
   // usable supplier was found. Retain these first even if many evidence IDs
   // exceed the history projection; empty/uncertain results are not candidates.
   // Supplier IDs and receipt references suffice; never expose confidential buyer or supplier addresses to a model.
   return good("SUPPLIER_RESEARCH_RECORDED",{lineIds:selected,lines:actual.lines.map(l=>({lineId:l.enquiryItemId,action:l.action,candidates:evidence.filter(e=>e.enquiryItemId===l.enquiryItemId).slice(0,10)})),unprocessed:actual.unprocessed.map(x=>x.enquiryItemId),...(settledHostedNegativeLineIds.length?{settledHostedNegativeLineIds}:{}),...(preliminary?{preliminary}:{})},[...receiptIds,...evidence.map(e=>e.id)],[src.sourceId]);
  }
  const p=await buildPlanPayload(j.enquiryId);if(!p.suppliers.length||!p.lines.length)return no("NO_ELIGIBLE_SUPPLIER");
  if(p.lines.some(l=>!selected.includes(l.enquiryItemId)||l.supplierIds.length>3||l.toSource!==requestedSourcing(lines.find(x=>x.r.id===l.enquiryItemId))))return no("PLAN_LINE_OR_QUANTITY_CHANGED");
  const planDigest=caseRfqPlanDigest(p,src.sourceVersion);
  return good("RANKED_ELIGIBLE_SUPPLIERS",{planDigest,lines:p.lines.map(l=>({lineId:l.enquiryItemId,supplierIds:l.supplierIds,toSource:l.toSource})),uncovered:p.uncovered.map(u=>u.enquiryItemId)},p.suppliers.map(s=>s.supplierId),[src.sourceId]);
 }
 if(name!=="prepare_and_queue_rfq")return no("TOOL_NOT_ALLOWED");
 const arg=digestArg.safeParse(args);if(!arg.success||arg.data.planDigest!==pinnedDigest)return no("RANKED_PLAN_VERSION_REQUIRED");
 const planningScope=await outreachPlanningAllowed(db,org,j.enquiryId,"RFQ_INITIAL");if(!planningScope)return no("CONTROLLED_DISPATCH_VERIFICATION_REQUIRED");
 const caseOwner=await db.appSetting.findFirst({where:{organizationId:org,key:"procurement.case.v2:"+j.enquiryId},select:{key:true}});
 const verify=async(c:Tx,p:PlanPayload,senderAddress:string|null)=>{
  if(!(await permission(c,org,j,src)).outreach||caseRfqPlanDigest(p,src.sourceVersion)!==pinnedDigest||!p.suppliers.length||!p.lines.length)throw Error("AGENT_PLAN_OR_LEASE_CHANGED");
  if(await outreachPlanningAllowed(c,org,j.enquiryId,"RFQ_INITIAL",undefined,senderAddress)!==planningScope)throw Error("OUTREACH_GRANT_CHANGED");
  for(const s of p.suppliers)if(await outreachPlanningAllowed(c,org,j.enquiryId,"RFQ_INITIAL",s.supplierEmail,senderAddress)!==planningScope)throw Error("OUTREACH_GRANT_CHANGED");
  const current=await active(c,org,j,src);
  if(p.lines.some(l=>l.supplierIds.length>3||l.toSource<0||l.toSource===0&&(!caseOwner||l.supplierIds.length>0)||!current.some(x=>x.r.id===l.enquiryItemId&&requestedSourcing(x)===l.toSource&&(x.sourceFirst?l.fromStock===0&&l.quantity===x.sourceFirst.quantity&&l.sourceFirstDemandDigest===x.sourceFirst.demandDigest:x.inventoryMode!=="SOURCING_FIRST"&&x.coverage.coverage?.basis!==SOURCE_FIRST_BASIS&&l.sourceFirstDemandDigest===undefined)&&(l.toSource===0||verifiedShortage(x)))))throw Error("AGENT_COVERAGE_CHANGED");
  if(planningScope.startsWith("standing:")){
   // Only the native case's projected, already validated exact shortlist can issue
   // a new durable live grant. Discovery/inspection cannot issue delivery permission.
   if(!caseOwner||!senderAddress||!p.lines.some(l=>l.toSource>0)||p.lines.some(l=>l.toSource>0&&(l.supplierIds.length<1||new Set(l.supplierIds).size!==l.supplierIds.length)))throw Error("VERIFIED_NATIVE_SHORTLIST_REQUIRED");
   const grant=await issueDurableOutreachGrant(c,{organizationId:org,enquiryId:j.enquiryId,jobId:j.jobId,workerId:j.workerId,attempt:j.attempt,sourceId:src.sourceId,sourceVersion:src.sourceVersion,planDigest:arg.data.planDigest,plan:p,senderAddress});
   if(!grant)throw Error("DURABLE_OUTREACH_GRANT_REQUIRED");
   return grant;
  }
  for(const s of p.suppliers)if(await currentOutreachGrant(c,org,j.enquiryId,"RFQ_INITIAL",s.supplierEmail,senderAddress)!==planningScope)throw Error("OUTREACH_GRANT_CHANGED");
  return planningScope;
 };
 const frozen=await freezeOutreachPlan(j.enquiryId,null,verify,planningScope,caseOwner?src.sourceVersion:undefined);
 const grant=frozen.outreachGrantId;if(!grant||grant.startsWith("standing:"))return no("CONTROLLED_DISPATCH_VERIFICATION_REQUIRED");
 const threadIds=frozen.supplierThreads.map(t=>t.threadId);
 const messages=await db.sourcingMessage.findMany({where:{organizationId:org,enquiryId:j.enquiryId,threadId:{in:threadIds},batchId:null,kind:"RFQ_INITIAL"},select:{id:true,decisionJson:true}});
 if(messages.some(m=>parseJson<{responsesOutreachGrant?:string}>(m.decisionJson,{}).responsesOutreachGrant!==grant))return no("OUTREACH_GRANT_CHANGED");
 if(!messages.length)return no("NO_RFQ_QUEUED");
 const exactRfqMessageIds=messages.map(m=>m.id);
 const outcome=await dispatchPendingForEnquiry(j.enquiryId,{exactRfqMessageIds});
 const rows=await db.sourcingMessage.findMany({where:{organizationId:org,enquiryId:j.enquiryId,id:{in:exactRfqMessageIds}},select:{id:true,status:true,outboundMessageId:true,providerMessageId:true,decisionJson:true}});
 const ready=rows.length===exactRfqMessageIds.length&&rows.every(r=>["SENT","SIMULATED"].includes(r.status)&&r.outboundMessageId&&(grant==="recording"||parseJson<{providerSimulated?:boolean}>(r.decisionJson,{}).providerSimulated===false));
 return {ok:ready,code:ready?(grant==="recording"?"RFQ_RECORDED":"RFQ_ACCEPTED_BY_TRANSPORT"):"RFQ_DISPATCH_PENDING",data:{planId:frozen.planId,version:frozen.version,receipts:rows.map(({decisionJson:_decisionJson,...r})=>r),outcome},recordIds:exactRfqMessageIds,evidenceRefs:[src.sourceId],retryable:false};
}
