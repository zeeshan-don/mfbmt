import {hostedSearchCaseSpend} from "./hostedSearchCaseSpend";
import {nativeModelPreflight} from "./modelReadiness";
import {settleNativeIntakeStatus} from "./nativeIntakeStatus";
import {nativeIntakeEnabled} from "./defaultIntakePolicy";
import {randomUUID} from "node:crypto";
import {z} from "zod";
import type {Prisma} from "@prisma/client";
import {db} from "../db";
import {requireTenantId} from "../tenant";
import {parseJson} from "../json";
import {lockCommercialEnquiry} from "../commercial/enquiryLock";
import {mfbmtTrackOnly,nativeSpendTrackOnly,nativeBudgetAllows} from "./nativeSpend";
import {aiBudgetStatus} from "../limits";
import {getRate} from "../costing/fx";
import {env} from "../env";
import {enqueueJob} from "../workflow/jobs";
import {caseRequestSource,decodeExistingResponsesState} from "./responsesAgent";
import {configuredWire,responsesTurn,AgentWireError,type AgentWireConfig} from "./responsesWire";
import {buildCaseFrame,executeNativeCaseAction,pausedSalesScope,pausedIntakeActions,hash,type Memory,type CaseJob} from "./caseActions";
import {driveProcurementCase,scopeEventContinuation,MAX_LIFETIME_CASE_CALLS,type CaseFrame,type CasePorts,type Pick,type Reply,type Scope} from "./casePlanner";
import {reviewCaseWithGovernor} from "./caseGovernor";
import {investigateCase} from "./caseInvestigation";
import {currentVerifiedWorkload,verifiedWorkloadChoice} from "./caseWorkloadContinuation";
import {effectiveStructuredOutputConfig} from "./responsesWire";
import {CasePreflightHold} from "./casePlanner";
import {authorizeCaseOriginalSelection} from "./caseOriginalEvidence";
import {caseTriageKey} from "./caseTriage";
import {recovery} from "./caseRecovery";
import {resumeQueuedNegotiation,negotiationSentAfterCommercialGap} from "./caseQueuedNegotiation";
import {committedBuyerRecoveryCandidate} from "./committedBuyerDraftRecovery";

type Tx=Prisma.TransactionClient;
const ownerKey=(id:string)=>"procurement.case.v2:"+id;
const machineKey=(id:string)=>"procurement.agent.run.v1:"+id;
const setting=(tx:Tx,t:string,key:string)=>tx.appSetting.findUnique({where:{organizationId_key:{organizationId:t,key}},select:{value:true}});
const write=(tx:Tx,organizationId:string,key:string,value:unknown)=>tx.appSetting.upsert({where:{organizationId_key:{organizationId,key}},create:{organizationId,key,value:JSON.stringify(value)},update:{value:JSON.stringify(value)}});
const auth=z.object({enabled:z.literal(true),processor:z.literal("OPENAI_RESPONSES"),agentFirst:z.object({enabled:z.literal(true),maxCalls:z.number().int().min(1).max(96),maxUsd:z.number().positive().max(1000),governor:z.boolean().optional()}).strict()}).passthrough();
const cfgFor=(role:"planner"|"governor"):AgentWireConfig|null=>{
 if(nativeModelPreflight(role).length)return null;
 const c=configuredWire();if(!c||c.provider==="gemini"||c.model!=="gpt-6.2-sol"||c.inputRate<=0||c.outputRate<=0)return null;
 if(role==="planner")return {...c,purpose:"case_planner"};
 const key=process.env.ARGUS_CASE_GOVERNOR_KEY,ir=Number(process.env.ARGUS_CASE_GOVERNOR_INPUT_USD_PER_M),or=Number(process.env.ARGUS_CASE_GOVERNOR_OUTPUT_USD_PER_M);
 if(!key||![ir,or].every(n=>Number.isFinite(n)&&n>0&&n<=10000))return null;
 return {...c,key,model:"gpt-6.3-astra",inputRate:ir,outputRate:or,purpose:"case_governor"};
};
const memory=(v:string|null|undefined)=>{if(!v)return null;const m=parseJson<Memory|null>(v,null);if(!m||!Array.isArray(m.history)||!Number.isSafeInteger(m.revision)||!Number.isSafeInteger(m.calls)||!Number.isFinite(m.charge)||m.charge<0)throw Error("INVALID_CASE_MEMORY");return m};
const rememberFile=(m:Memory,x:import("./caseActions").FileObservation|undefined)=>{if(x)m.files=[...(m.files??[]).filter(y=>y.id!==x.id),x].slice(-24)};
const fileResult=(f:CaseFrame|null,p:Pick,code:string)=>{if(p.operation.spec.name!=="inspect_original_attachment"||!f||typeof f.facts.originalGrant!=="string")return undefined;const a=(f.facts.originalInspections as {id:string;sha256:string}[]|undefined)?.find(a=>a.id===p.args.attachmentId&&a.sha256===p.args.sha256);return a?{id:a.id,sha:a.sha256,grant:f.facts.originalGrant,code}:undefined};
const targets=(p:Pick)=>[...new Set([...((Array.isArray(p.args.lineIds)?p.args.lineIds:[])),...(Array.isArray(p.args.rows)?p.args.rows.map((r:unknown)=>r&&typeof r==="object"&&"lineId" in r?r.lineId:null):[])].filter((id):id is string=>typeof id==="string"&&/^[A-Za-z0-9_.:-]{1,180}$/.test(id)))].slice(0,20);
/** The native tool may time-slice between completed research lines. Persist
 * only actually attempted scope; untouched tail remains in the original worklist.
 * A malformed/unrecognized output may not fabricate an expanded target set. */
function completedTargets(pick:Pick,outcome:import("./casePlanner").Outcome){
 const ids=targets(pick);
 if(pick.operation.spec.name!=="research_supplier_candidates"||!outcome.ok||outcome.code!=="SUPPLIER_RESEARCH_RECORDED"||typeof outcome.output!=="string")return ids;
 const unprocessed=parseJson<{data?:{unprocessed?:unknown}}>(outcome.output,{}).data?.unprocessed;
 if(!Array.isArray(unprocessed)||!unprocessed.every(id=>typeof id==="string"&&ids.includes(id)))return ids;
 return ids.filter(id=>!unprocessed.includes(id));
}
const modelMatch=(expected:string,actual?:string|null)=>actual===expected||!!actual&&actual.startsWith(expected+"-")&&/^\d{4}-\d{2}-\d{2}$/.test(actual.slice(expected.length+1));
const enabled=nativeIntakeEnabled;
// Fail closed when an elected case loses its switch/consent. Existing v1/legacy cases are never adopted.
export async function runAgentFirstCase(j:CaseJob,kind:string){
 const tenant=await requireTenantId(),sc:Scope={tenant,enquiry:j.enquiryId},key=ownerKey(j.enquiryId);
 const [owned,neutral,enquiry]=await Promise.all([setting(db,tenant,key),setting(db,tenant,caseTriageKey(j.enquiryId)),db.enquiry.findFirst({where:{organizationId:tenant,id:j.enquiryId},select:{publicRef:true}})]);
 const reserved=!!neutral||!!enquiry?.publicRef.startsWith("CASE-");
 const parkedAnswer=(why:string)=>({ok:true as const,message:"Unified procurement case parked: "+why});
 if(!owned&&!reserved)return null; // includes archived v1, legacy classifier-only and empty prior enquiries
 if(!owned&&!enabled())return parkedAnswer("AGENT_FIRST_DISABLED");
 const locked=<T>(fn:(tx:Tx)=>Promise<T>)=>db.$transaction(async tx=>{
  await lockCommercialEnquiry(tx,j.enquiryId);
  const valid=await tx.backgroundJob.count({where:{organizationId:tenant,id:j.jobId,type:kind,lockedBy:j.workerId,attempts:j.attempt,status:"PROCESSING",leaseExpiresAt:{gt:new Date()}}});
  if(valid!==1)throw Error("CASE_JOB_LEASE_LOST");return fn(tx);
 },{timeout:45000});
 const policy=async(tx:Tx)=>auth.safeParse(parseJson((await setting(tx,tenant,"procurement.agent.v1"))?.value??null,null));
 const elected=await locked(async tx=>{
  const row=await setting(tx,tenant,key);if(row){
   let m:Memory|null=null;try{m=memory(row.value)}catch{return "CORRUPT_OWNERSHIP" as const;}
   const v1=decodeExistingResponsesState((await setting(tx,tenant,machineKey(j.enquiryId)))?.value);
   if(!m||!v1||v1.sourceVersion!==m.version)return "CORRUPT_OWNERSHIP" as const;
   if(m.claim&&!m.held){const p=m.pending;const live=p?await tx.backgroundJob.count({where:{id:p.job,organizationId:tenant,status:"PROCESSING",attempts:p.attempt,leaseExpiresAt:{gt:new Date()}}}):0;
    let action=recovery(p,!!live);
    // The only effect auto-reconciled here is an exact already-confirmed buyer clarification.
    // An unfinished, unknown or mismatched delivery remains on the existing safety hold.
    if(action==="HOLD_EFFECT"&&p?.stage==="EXECUTING"&&p.decision?.issue===null&&p.decision.calls.length===1&&modelMatch("gpt-6.2-sol",p.decision.returnedModel)){
     const call=p.decision.calls[0],args=z.object({caseEventId:z.string(),caseSourceVersion:z.string(),snapshot:z.string().regex(/^[a-f0-9]{64}$/)}).strict().safeParse(parseJson(call.arguments,null));
     if(call.name==="request_send_buyer_clarification"&&args.success&&args.data.caseSourceVersion===m.version){
      const a=args.data,intent=hash(JSON.stringify([tenant,j.enquiryId,a.caseEventId,a.caseSourceVersion,call.name,{snapshot:a.snapshot}])),ck="procurement.case.effect.v2:"+intent;
      const marker=parseJson<{claim?:string;done?:boolean}>((await setting(tx,tenant,ck))?.value??null,{});
      if(marker.done===false&&marker.claim===m.claim){
       const service=await import("./nativeBuyerClarification"),id=await service.recoverConfirmedBuyerClarification(tx,tenant,j.enquiryId,a.caseEventId,a.caseSourceVersion,a.snapshot);
       if(id){p.stage="FINISHED";p.receipt={event:a.caseEventId,version:a.caseSourceVersion,action:"send_buyer_clarification",code:"BUYER_CLARIFICATION_SENT",ok:true,refs:[id]};await write(tx,tenant,ck,{done:true,code:p.receipt.code,refs:[id]});
        const wait=await service.buyerClarificationWaitState(tx,tenant,j.enquiryId,m.version);if(wait?.dependency&&Date.parse(wait.dependency.dueAt??"")>Date.now())await enqueueJob({type:"EXTRACT_ENQUIRY",payload:{enquiryId:j.enquiryId},idempotencyKey:"case-buyer-clarification-deadline:"+wait.dependency.dependencyId,runAfter:new Date(wait.dependency.dueAt!)},tx);
        action="COMMIT_RECEIPT";
       }
      }
     }
    }
    if(action!=="BUSY"){
     if(action==="CLEAR"||action==="REUSE_DECISION"||action==="COMMIT_RECEIPT"){
      if(action==="REUSE_DECISION")m.restore=p;
      if(action==="COMMIT_RECEIPT"&&p?.receipt){rememberFile(m,p.receipt.file);m.history=[...m.history,p.receipt].slice(-96);m.last=p.receipt.code;if(p.receipt.ok&&p.receipt.action==="read_customer_acceptance"){m.reads??={};m.reads[p.receipt.event]=p.receipt.version}}
      delete m.claim;delete m.pending;delete m.eventFingerprint;delete m.activeEventContinuation;
     }else{m.held=true;m.last=action==="HOLD_MODEL"?"MODEL_RECONCILIATION_REQUIRED":"EFFECT_RECONCILIATION_REQUIRED";}
     m.revision++;await write(tx,tenant,key,m);await tx.sourcingEvent.create({data:{organizationId:tenant,enquiryId:sc.enquiry,type:"PROC_CASE_RECOVERY",payloadJson:JSON.stringify({action,revision:m.revision})}});
    }
   }return true}
  if(!enabled()||kind!=="EXTRACT_ENQUIRY"||!(await policy(tx)).success)return false;
  if(await setting(tx,tenant,machineKey(j.enquiryId))||await tx.enquiryItem.count({where:{organizationId:tenant,enquiryId:j.enquiryId}})||await tx.supplierThread.count({where:{organizationId:tenant,enquiryId:j.enquiryId}})||await tx.sourcingOutreachPlan.count({where:{organizationId:tenant,enquiryId:j.enquiryId}}))return false;
  // A valid CASE receipt can elect only its own NEW unclassified message.
  // ENQ-numbered handoffs install both ledgers atomically in the authenticated
  // handoff transaction; a missing ledger there is a damaged ownership, not
  // permission to reconstruct a fresh decision or to take legacy ownership.
  const e=await tx.enquiry.findFirst({where:{organizationId:tenant,id:j.enquiryId},select:{publicRef:true,status:true,classification:true,archivedAt:true}});
  const receipt=await setting(tx,tenant,caseTriageKey(j.enquiryId));
  if(!receipt||!e?.publicRef.startsWith("CASE-")||e.archivedAt||e.status!=="NEW"||e.classification!=="UNCLEAR")return false;
  const src=await caseRequestSource(tx,tenant,j); // verifies parsed receipt, source link, digest, policy and channel
  if(!src.data||src.data.triage!=="PENDING")return false;
  const initial:Memory={version:src.version,revision:0,calls:0,charge:0,last:"READY",history:[]};
  await write(tx,tenant,key,initial);
  await write(tx,tenant,machineKey(j.enquiryId),{version:1,engine:"RESPONSES",sourceVersion:src.version,phase:"READING",calls:0,read:false,lastCode:"AGENT_FIRST_OWNS_CASE"});
  return true;
 });if(elected==="CORRUPT_OWNERSHIP")return parkedAnswer(elected);
 if(!elected)return parkedAnswer("AUTHORIZED_NEUTRAL_SOURCE_REQUIRED");
 const answer=(s:string)=>({ok:true,message:"Unified procurement case: "+s});
 const saved=await locked(tx=>setting(tx,tenant,key));const parked=memory(saved?.value);
 if(parked?.held){
  // A previously billed, exact buyer purchase-draft decision is the only
  // possible re-entry here. It cannot create another sales order, select new
  // terms, spend, dispatch or authorize purchases. All other holds remain set.
  if(enabled()&&["PROCUREMENT_AGENT_BUYER","EXTRACT_ENQUIRY"].includes(kind)&&["TOOL_UNCERTAIN","EFFECT_RECONCILIATION_REQUIRED"].includes(parked.last)){
   const cfg=cfgFor("planner");
   if(cfg){
    const resumed=await locked(async tx=>{
     const m=memory((await setting(tx,tenant,key))?.value);if(!m||!m.pending?.decision||!(await policy(tx)).success)return null;
     const c=await committedBuyerRecoveryCandidate(tx,sc,j,m,true);if(!c)return null;
     const token=randomUUID(),decision=m.pending.decision;
     // Keep the old claim and effect proof in this one-shot journal. The
     // existing native CaseStep consumes the identical settled decision.
     await tx.appSetting.create({data:{organizationId:tenant,key:c.recoveryKey,value:JSON.stringify({v:1,priorClaim:c.oldClaim,claim:token,job:j.jobId,attempt:j.attempt,event:c.pick.event.id,sourceVersion:c.pick.event.version,intent:c.pick.intent,order:c.orderId,state:"EXECUTING"})}});
     await write(tx,tenant,c.markerKey,{claim:token,done:false});
     delete m.held;m.claim=token;m.revision++;m.pending={...m.pending,job:j.jobId,attempt:j.attempt};
     await write(tx,tenant,key,m);
     await tx.sourcingEvent.create({data:{organizationId:tenant,enquiryId:sc.enquiry,type:"PROC_CASE_COMMITTED_BUYER_DRAFT_RECOVERY",payloadJson:JSON.stringify({priorClaim:c.oldClaim,claim:token,order:c.orderId,intent:c.pick.intent,providerInvoked:false,retainedCalls:m.calls,retainedCharge:m.charge})}});
     await tx.sourcingEvent.create({data:{organizationId:tenant,enquiryId:sc.enquiry,type:"PROC_CASE_TOOL_INTENT",payloadJson:JSON.stringify({claim:token,event:c.pick.event.id,sourceVersion:c.pick.event.version,tool:c.pick.call.name,intent:c.pick.intent,recovery:true})}});
     return {...c,token,decision};
    });
    if(resumed){
     try{
      const reply:Reply={...resumed.decision,usage:null,items:[]};
      const result=await executeNativeCaseAction(j,resumed.pick,cfg,reply,true);
      const completed=await locked(async tx=>{
       const m=memory((await setting(tx,tenant,key))?.value);if(!m||m.claim!==resumed.token||m.pending?.stage!=="EXECUTING")return false;
       if(!result.outcome.ok||result.outcome.code!=="ACCEPTED_ORDER_AND_PURCHASE_APPROVALS_PREPARED"||result.outcome.refs[0]!==resumed.orderId)return false;
       const [order,pos]=await Promise.all([tx.salesOrder.findFirst({where:{organizationId:tenant,enquiryId:sc.enquiry,id:resumed.orderId},include:{lines:true}}),tx.purchaseOrder.findMany({where:{organizationId:tenant,salesOrderId:resumed.orderId},include:{lines:true}})]);
       if(!order||!pos.length||new Set(pos.map(p=>p.supplierId)).size!==pos.length||pos.some(p=>p.status!=="AWAITING_APPROVAL"||p.sentAt||!result.outcome.refs.includes(p.id))||result.outcome.refs.length!==pos.length+1)return false;
       for(const p of pos){if(!await tx.approval.findFirst({where:{organizationId:tenant,enquiryId:sc.enquiry,entityId:p.id,type:"SUPPLIER_PO",status:"PENDING",invalidatedAt:null,contentHash:{not:null},boundMailboxRole:"PROCUREMENT",boundRecipient:{not:null}}}))return false;}
       for(const l of order.lines){const rows=pos.flatMap(p=>p.lines.filter(x=>x.salesOrderLineId===l.id));if(!rows.reduce((n,x)=>n.plus(x.quantity),l.procureQuantity.minus(l.procureQuantity)).equals(l.procureQuantity))return false;}
       if(pos.some(p=>p.lines.some(l=>!order.lines.some(x=>x.id===l.salesOrderLineId))))return false;
       const receipt={targetLines:[],event:resumed.pick.event.id,version:resumed.pick.event.version,action:resumed.pick.operation.spec.name,code:result.outcome.code,ok:true,refs:result.outcome.refs};
       m.history=[...m.history,receipt].slice(-96);m.last=receipt.code;m.lastWake=j.jobId;m.revision++;delete m.claim;delete m.pending;delete m.eventFingerprint;delete m.activeEventContinuation;delete m.lastProof;
       await write(tx,tenant,key,m);await write(tx,tenant,resumed.markerKey,{done:true,code:receipt.code,refs:receipt.refs});
       await write(tx,tenant,resumed.recoveryKey,{v:1,priorClaim:resumed.oldClaim,claim:resumed.token,job:j.jobId,intent:resumed.pick.intent,order:resumed.orderId,state:"FINISHED",refs:receipt.refs});
       await tx.sourcingEvent.create({data:{organizationId:tenant,enquiryId:sc.enquiry,type:"PROC_CASE_TOOL_RESULT",payloadJson:JSON.stringify({claim:resumed.token,tool:resumed.pick.call.name,code:receipt.code,intent:resumed.pick.intent,refs:receipt.refs,recovery:true})}});
       return true;
      });
      if(completed)return answer(result.outcome.code);
     }catch{/* A new interruption or any scope mismatch stays on the safety hold. */}
     await locked(async tx=>{const m=memory((await setting(tx,tenant,key))?.value);if(m?.claim===resumed.token){m.held=true;m.last="TOOL_UNCERTAIN";m.revision++;await write(tx,tenant,key,m);await tx.sourcingEvent.create({data:{organizationId:tenant,enquiryId:sc.enquiry,type:"PROC_CASE_HELD",payloadJson:JSON.stringify({claim:resumed.token,why:"TOOL_UNCERTAIN",recovery:true})}});}});
     return answer("TOOL_UNCERTAIN");
    }
   }
  }
  return answer(parked.last);
 }
 if(parked?.claim){const message="Case is held by another active lease; retry this wake without repeating its work.";return {ok:false,message,failure:{kind:"TEMPORARY" as const,retry:true,message}};}
 if(parked?.last==="WAITING"&&parked.lastWake===j.jobId)return answer("ALREADY_WAITING");
 const configurationHold=async(role:"planner"|"governor")=>{
  const codes=nativeModelPreflight(role);if(!codes.length)codes.push("MODEL_ROUTE_NOT_AVAILABLE");
  const message="Unified procurement case: OWNED_CONFIGURATION_HELD ("+role+": "+codes.join(", ")+")";
  const retry=enabled()&&!codes.includes("RESPONSES_EXPLICITLY_DISABLED");
  await locked(async tx=>{await tx.sourcingEvent.createMany({data:[{id:"cfg_"+hash(JSON.stringify([tenant,sc.enquiry,j.jobId,j.attempt,role,codes])),organizationId:tenant,enquiryId:sc.enquiry,type:"PROC_CASE_MODEL_PREFLIGHT",payloadJson:JSON.stringify({role,codes,providerInvoked:false,retryOnExistingJob:retry,attempt:j.attempt})}],skipDuplicates:true});});
  // Same leased job, existing maxAttempts and backoff. Never enqueue per-row jobs
  // or release a different engine. Deliberate operating switches stay parked.
  return retry?{ok:false as const,message,failure:{kind:"TEMPORARY" as const,retry:true,message}}:{ok:true as const,message};
 };
 if(!enabled())return answer("AGENT_FIRST_DISABLED");
 const main=cfgFor("planner");if(!main)return configurationHold("planner");
 let lastFrame:CaseFrame|null=null,lastToken:string|null=null,lastReply:Reply|null=null,lastPick:Pick|null=null,lastCode="",lastWasOk=false,lastRefs:string[]=[];
 let pausedGovernorVersion:string|null=null;
 let chargeId="",reserveUsd=0,selectedGovernor:{version:string;id:string}|null=null;
 const load=async(tx:Tx)=>{const m=memory((await setting(tx,tenant,key))?.value);if(!m)throw Error("CASE_OWNERSHIP_CHANGED");return m};
 const current=async(tx:Tx,m:Memory)=>{
  const p=await policy(tx);if(!enabled()||!p.success)return null;
  const sourcing=await tx.sourcingPolicy.findFirst({where:{organizationId:tenant},select:{pausedAt:true}});
  const paused=sourcing?.pausedAt?kind==="EXTRACT_ENQUIRY"?await pausedSalesScope(tx,tenant,j):null:null;
  if(sourcing?.pausedAt&&!paused)return null;
  let f=await buildCaseFrame(tx,sc,j,m,paused??undefined);if(!f)return null;
  // Preserve paid-test/contractual caps. Ordinary reporting-only native cases
  // may continue an already authenticated immutable inbound event after the
  // original request ceiling; the lifetime counter and spend are never reset.
  const hosted=await hostedSearchCaseSpend(tx,tenant,sc.enquiry),trackOnly=nativeSpendTrackOnly(tenant)||await mfbmtTrackOnly(tx,tenant);
  if(trackOnly&&!paused&&hosted&&(m.activeEventContinuation||!m.claim&&m.calls+hosted.calls>=p.data.agentFirst.maxCalls)){
   const workload=await currentVerifiedWorkload(tx,sc,j,m,f,p.data.agentFirst.maxCalls,m.calls+hosted.calls);
   f=workload??scopeEventContinuation(f,m.eventContinuationCalls??{},m.activeEventContinuation);
   if(!m.claim&&m.calls+hosted.calls>=MAX_LIFETIME_CASE_CALLS&&f.operations.length){f.operations=[];f.facts.eventContinuationExhausted=true;delete f.eventContinuation;}
  }
  f.facts.allowMeteredOutputRecovery=!m.modelOutputRecoveryUsed&&!paused;f.facts.modelOutputRecoveryPending=m.last==="MODEL_OUTPUT_RECOVERY_PENDING";
  return {f,p:p.data.agentFirst,paused,fp:hash(JSON.stringify([f.authorizationStamp,f.facts.stockRows,f.facts.warehouseRecheckPending,f.waits,f.events,f.operations.map(x=>[x.eventId,x.spec.name]),p.data,...(paused?[paused]:[]),...(f.facts.preliminaryIdleCode||f.facts.eventContinuationExhausted||f.eventContinuation?[[f.facts.preliminaryIdleCode,f.facts.eventContinuationExhausted,f.eventContinuation]]:[])]))};
 };
 // HTTP 429 proves that this specific model request was rejected. Only this
 // response may retry automatically, on its existing job and unchanged authority.
 // The conservative cost/call is never refunded; no duplicate job may reset the
 // independent per-case circuit breaker or circumvent its provider cooldown.
 const rateLimitRetry=(until:number)=>{const message="Unified procurement case: CASE_MODEL_RATE_LIMIT_RETRY";return {ok:false as const,message,failure:{kind:"TEMPORARY" as const,retry:true,message,retryAfterMs:Math.max(0,Math.min(900000,until-Date.now()))}};};
 if(parked?.modelRateLimit?.exhausted)return answer("CASE_MODEL_RATE_LIMIT_EXHAUSTED");
 const retry=parked?.modelRateLimit?.jobId?parked.modelRateLimit:null;
 if(retry){
  if(retry.jobId!==j.jobId)return answer("CASE_MODEL_RATE_LIMIT_ORIGINAL_JOB_ONLY");
  const now=Date.now();if(!retry.notBefore||!retry.expiresAt||now>retry.expiresAt||!await locked(async tx=>{const m=memory((await setting(tx,tenant,key))?.value);if(!m||m.claim||m.modelRateLimit?.jobId!==j.jobId)return false;const v=await current(tx,m);return !!v&&v.fp===retry.proof;})){
   await locked(async tx=>{const m=memory((await setting(tx,tenant,key))?.value);if(m&&!m.claim&&m.modelRateLimit?.jobId===j.jobId){m.modelRateLimit={failures:retry.failures,exhausted:true};m.last="CASE_MODEL_RATE_LIMIT_SCOPE_CHANGED_OR_EXPIRED";m.revision++;await write(tx,tenant,key,m);}});return answer("CASE_MODEL_RATE_LIMIT_SCOPE_CHANGED_OR_EXPIRED");
  }
  if(now<retry.notBefore)return rateLimitRetry(retry.notBefore);
 }
 const pinned=async(tx:Tx,claim:string)=>{const m=await load(tx);if(m.claim!==claim||m.held)throw Error("CASE_CLAIM_CHANGED");return m};
 const audit=async(tx:Tx,type:string,data:Record<string,unknown>)=>{await tx.sourcingEvent.create({data:{organizationId:tenant,enquiryId:sc.enquiry,type:"PROC_CASE_"+type,payloadJson:JSON.stringify(data)}})};
 if(parked&&!parked.claim&&!retry){try{
  const mayResume=await locked(async tx=>{
   const p=await policy(tx),s=await tx.sourcingPolicy.findFirst({where:{organizationId:tenant},select:{pausedAt:true}});
   const mark=await setting(tx,tenant,caseTriageKey(j.enquiryId)),fields=parseJson<{heldReplay?:unknown;repairReadOnly?:unknown}|null>(mark?.value,null);
   if(!p.success||s?.pausedAt||mark&&(!fields||Object.hasOwn(fields,"heldReplay")||Object.hasOwn(fields,"repairReadOnly")))return false;
   const src=await caseRequestSource(tx,tenant,j);
   return !!src.data&&src.version===parked.version&&!src.data.readOnlyHeldReplay&&src.data.allowNonbindingRfq;
  });
  if(mayResume){const resumed=await resumeQueuedNegotiation(tenant,j.enquiryId);if(resumed)await locked(async tx=>{await audit(tx,"QUEUED_NEGOTIATION_RESUME",{negotiationId:resumed.id,sent:resumed.sent});});}
 }catch{/* dispatch guards record their own outcome; the case continues on current evidence */}}
 async function billed(cfg:AgentWireConfig,input:Record<string,unknown>[],tools:Record<string,unknown>[],claim:string):Promise<Reply>{
  cfg=effectiveStructuredOutputConfig(cfg,lastFrame,tools);
  const size=Buffer.byteLength(JSON.stringify([input,tools]));if(size>500000)throw new CasePreflightHold("CASE_CONTEXT_LIMIT");
  const estimated=(Math.max(4096,size+4096)*cfg.inputRate+cfg.maxOutput*cfg.outputRate)/1e6; // bounded UTF-8 bytes incl. source image payload + protocol overhead
  if(!(estimated>0&&Number.isFinite(estimated)))throw Error("CASE_INVALID_RATES");
  const outcome=await locked(async tx=>{
   // Serializes the new planner's budget admission across all this tenant's cases.
   await tx.$queryRaw`SELECT "id" FROM "Organization" WHERE "id"=${tenant} FOR UPDATE`;
   await tx.$queryRaw`SELECT "organizationId" FROM "SourcingPolicy" WHERE "organizationId"=${tenant} FOR UPDATE`;
   await tx.$queryRaw`SELECT "key" FROM "AppSetting" WHERE "organizationId"=${tenant} AND "key" IN ('procurement.agent.v1','procurement.reading-consent.v1','procurement.paused-sales-reading-consent.v1','procurement.commercial-consent.v1','commercial.limits') FOR UPDATE`;
   const m=await pinned(tx,claim),v=await current(tx,m);
   if(!v||v.fp!==m.eventFingerprint)return "CASE_AUTHORITY_CHANGED";
   const hosted=await hostedSearchCaseSpend(tx,tenant,sc.enquiry);
   const trackOnly=nativeSpendTrackOnly(tenant)||await mfbmtTrackOnly(tx,tenant);
   const epoch=v.f.eventContinuation;
   const eventAllowed=!!epoch&&trackOnly&&m.activeEventContinuation===epoch.key&&(m.eventContinuationCalls?.[epoch.key]??0)<epoch.maxCalls;
   const workload=v.f.facts.verifiedWorkloadContinuation;
   const caseSpend=trackOnly?m.charge:Math.max(m.charge,(await tx.aiUsage.aggregate({where:{organizationId:tenant,enquiryId:sc.enquiry},_sum:{estimatedCostUsd:true}}))._sum.estimatedCostUsd??0);
   if(!hosted||m.calls+hosted.calls>=MAX_LIFETIME_CASE_CALLS||m.calls+hosted.calls>=v.p.maxCalls&&!eventAllowed||workload&&epoch&&m.calls+hosted.calls>=v.p.maxCalls+epoch.maxCalls||(!trackOnly&&caseSpend+hosted.usd+estimated>v.p.maxUsd))return "CASE_BUDGET_WAIT";
   if(v.paused){
    if(cfg.purpose==="case_planner"){
     if(tools.some(t=>typeof t.name!=="string"||t.name!=="wait_for_case_event"&&(!t.name.startsWith("request_")||!pausedIntakeActions.has(t.name.slice(8)))))return false;
    }else if(cfg.purpose==="case_governor"&&cfg.model==="gpt-6.3-astra"&&v.p.governor&&pausedGovernorVersion){
     // The supervisor receives only pseudonymous tool-status/count observations, never raw files,
     // a buyer identity or other case lanes. Revalidate consent, original and snapshot EACH turn.
     if(!tools.length||tools.some(t=>typeof t.name!=="string"||!["inspect_evidence","direct_corrective_action","escalate_exception"].includes(t.name as string)))return false;
     const g=await investigateCase(tx,sc,m,v.f);
     if(!g||g.snapshotVersion!==pausedGovernorVersion||g.trigger!=="SOURCE_VALIDATION_FAILED"||g.options.length!==1||g.options[0].code!=="RECHECK_SOURCE"||g.options[0].tool!=="request_read_request"||g.options[0].event!==v.paused.sourceId||g.options[0].version!==v.paused.sourceVersion)return false;
    }else return false;
   }
   // A previous tool result containing pixels/cells remains private until its exact native file is reauthorized at this provider turn.
   const proofs:{sourceId:string;sourceVersion:string;attachmentId:string;sha256:string}[]=[];
   for(const item of input){if(item.type!=="function_call_output")continue;const raw=typeof item.output==="string"?item.output:Array.isArray(item.output)?item.output.find(c=>c?.type==="input_text")?.text:null;
    if(typeof raw!=="string")continue;const evidence=parseJson<{code?:string;sourceId:string;sourceVersion:string;attachmentId:string;sha256:string}>(raw,{} as never);if(evidence.code==="ORIGINAL_RASTER_EVIDENCE"||evidence.code==="ORIGINAL_CELL_EVIDENCE")proofs.push(evidence);}
   if(proofs.length){const src=await caseRequestSource(tx,tenant,j);if(!src.data||proofs.length>24)return false;for(const e of proofs){const a=src.data.attachments.find(a=>a.id===e.attachmentId&&a.sha256===e.sha256);if(!a||src.data.sourceId!==e.sourceId||src.version!==e.sourceVersion||(await authorizeCaseOriginalSelection(tenant,sc.enquiry,src.data,a,tx))?.mode!=="CURRENT_ENQUIRY_ORIGINAL_WITH_EMBEDDED_DATA")return false;}}
   const budget=await aiBudgetStatus(),rate=(await getRate("USD","AED").catch(()=>null))?.rate??env.FIXED_USD_AED;
   if(!nativeBudgetAllows(budget,trackOnly)||budget.spentAed===null||!Number.isFinite(rate)||rate<=0||(!trackOnly&&budget.spentAed+estimated*rate>budget.budgetAed))return "CASE_BUDGET_WAIT";
   chargeId=randomUUID();reserveUsd=estimated;
   await tx.aiUsage.create({data:{id:chargeId,organizationId:tenant,enquiryId:sc.enquiry,jobType:"procurement.case."+cfg.purpose,model:cfg.model,provider:"openai",estimatedCostUsd:estimated,success:false,error:"CASE_RESERVED_UNRECONCILED",traceId:claim}});
   if(!m.pending)throw Error("CASE_NO_PENDING_INTENT");m.pending.stage="MODEL_PENDING";m.calls++;m.charge+=estimated;if(eventAllowed&&epoch){m.eventContinuationCalls??={};m.eventContinuationCalls[epoch.key]=(m.eventContinuationCalls[epoch.key]??0)+1;}await write(tx,tenant,key,m);await audit(tx,"MODEL_INTENT",{claim,model:cfg.model,turn:m.calls,maxUsd:estimated,maxOutput:cfg.maxOutput,...(workload?{verifiedWorkload:true}:{}),...(eventAllowed&&epoch?{eventContinuation:epoch.key,eventTurn:m.eventContinuationCalls?.[epoch.key]}:{})});return true;
  });if(outcome!==true)throw new CasePreflightHold(typeof outcome==="string"?outcome:"CASE_SCOPE_OR_BUDGET_HELD");
  let r:Awaited<ReturnType<typeof responsesTurn>>;
  try{r=await responsesTurn(cfg,input,tools);}catch(err){
   if(err instanceof AgentWireError){
    // The request crossed the provider boundary: retain the conservative budget
    // reservation and the normal uncertainty fence. Log only the safe class and status.
    const limited=await locked(async tx=>{const m=await pinned(tx,claim);await tx.aiUsage.update({where:{id:chargeId},data:{error:err.code,success:false}});
     await audit(tx,"MODEL_FAILURE",{claim,role:cfg.purpose,requestedModel:cfg.model,code:err.code,httpStatus:err.httpStatus,chargeReconciled:false});
     if(cfg.purpose!=="case_planner"||err.httpStatus!==429||!err.retryable||err.code!=="MODEL_TEMPORARILY_UNAVAILABLE"||m.pending?.stage!=="MODEL_PENDING"||!m.eventFingerprint)return null;
     const failures=(m.modelRateLimit?.failures??0)+1,delay=Math.min(900000,Math.max(err.retryAfterMs,20000*2**Math.min(6,Math.max(0,j.attempt-1))));
     const now=Date.now(),exhausted=failures>=3;
     // Unlike uncertain transport, the explicit rejection returned no model
     // decision. Clear only the pending intent, retaining the entire charge.
     m.pending.stage="RESERVED";delete m.pending.decision;
     m.modelRateLimit=exhausted?{failures,exhausted:true}:{failures,jobId:j.jobId,proof:m.eventFingerprint,notBefore:now+delay,expiresAt:now+1800000};
     await write(tx,tenant,key,m);await audit(tx,"MODEL_RATE_LIMIT",{claim,failures,exhausted,retryAfterMs:delay,retainedCharge:true});
     return exhausted?"CASE_MODEL_RATE_LIMIT_EXHAUSTED":"CASE_MODEL_RATE_LIMIT_RETRY";
    });
    if(limited)throw new CasePreflightHold(limited);
   }
   throw err;
  }
  await locked(async tx=>{const m=await pinned(tx,claim);const usage=r.usage,actual=usage?(usage.input_tokens*cfg.inputRate+usage.output_tokens*cfg.outputRate)/1e6:reserveUsd;
   await tx.aiUsage.update({where:{id:chargeId},data:{estimatedCostUsd:actual,inputTokens:usage?.input_tokens??0,cachedInputTokens:usage?.input_tokens_details?.cached_tokens??0,outputTokens:usage?.output_tokens??0,success:!!usage&&!r.issue,error:usage?r.issue:"MISSING_PROVIDER_USAGE"}});
   m.charge+=actual-reserveUsd;
   if(m.pending&&usage&&actual<=reserveUsd&&modelMatch(cfg.model,r.returnedModel)){if(cfg.purpose==="case_planner"&&m.modelRateLimit?.jobId===j.jobId)m.modelRateLimit={failures:m.modelRateLimit.failures};m.pending.stage="SETTLED";if(cfg.purpose==="case_planner")m.pending.decision={id:r.id,returnedModel:r.returnedModel,issue:r.issue,calls:r.calls.map(({name,arguments:args,call_id,id})=>({name,arguments:args,call_id,id}))};}
   await write(tx,tenant,key,m);
   await audit(tx,"MODEL_RESULT",{claim,requestedModel:cfg.model,returnedModel:r.returnedModel??null,providerId:r.id,environment:process.env.NODE_ENV==="test"?"TEST":"RUNTIME",inputTokens:usage?.input_tokens,outputTokens:usage?.output_tokens,reasoningTokens:usage?.output_tokens_details?.reasoning_tokens??null,incompleteReason:"incompleteReason" in r?r.incompleteReason:null,tools:r.calls.map(x=>x.name),issue:r.issue});
   if(!usage||actual>reserveUsd||!modelMatch(cfg.model,r.returnedModel))return false;return true;
  }).then(ok=>{if(!ok)throw Error("MODEL_USAGE_RECONCILIATION_REQUIRED")});
  return r;
 }
 if(parked&&["WAITING","SAFETY_REVIEW_REQUIRED","INVALID_WAIT_REVIEW","SUPPLIER_RESPONSE_EXPIRED","BUYER_CLARIFICATION_EXPIRED"].includes(parked.last)&&kind==="EXTRACT_ENQUIRY"&&parked.lastProof&&await locked(async tx=>{const m=await load(tx),v=await current(tx,m);return !!v&&v.fp===parked.lastProof}))return answer(parked.last==="WAITING"?"ALREADY_WAITING":parked.last);
 const ports:CasePorts={
  snapshot:()=>locked(async tx=>{const m=await load(tx);if(m.held||m.claim)return null;const v=await current(tx,m);lastFrame=v?.f??null;return lastFrame}),
  reserve:(_,rev)=>locked(async tx=>{const m=await load(tx),v=await current(tx,m);if(!v||m.held||m.claim||m.revision!==rev||!lastFrame||JSON.stringify(v.f)!==JSON.stringify(lastFrame))return null;
   lastToken=randomUUID();m.claim=lastToken;m.eventFingerprint=v.fp;if(v.f.eventContinuation)m.activeEventContinuation=v.f.eventContinuation.key;else delete m.activeEventContinuation;m.pending={job:j.jobId,attempt:j.attempt,stage:"RESERVED",proof:v.fp};await write(tx,tenant,key,m);return lastToken}),
  infer:async(input,tools)=>{const claim=lastToken;if(!claim)throw Error("CASE_NO_CLAIM");
   const packet=()=>locked(async tx=>{const m=await pinned(tx,claim),v=await current(tx,m);if(!v||v.fp!==m.eventFingerprint)throw new CasePreflightHold("CASE_AUTHORITY_CHANGED");
    if(!v.p.governor)return null;
    if(v.paused){
     const x=await investigateCase(tx,sc,m,v.f);if(!x)return null;
     if(x.options.length===0)return x; // proven exhaustion/missing evidence: local safe hold, no provider
     if(x.trigger!=="SOURCE_VALIDATION_FAILED"||x.options.length!==1||x.options[0].tool!=="request_read_request"||x.options[0].code!=="RECHECK_SOURCE"||x.options[0].event!==v.paused.sourceId||x.options[0].version!==v.paused.sourceVersion)return null;
     return x;
    }
    // Skip the stale review only when this wake is the authenticated revised reply restricted to reading.
    if(v.f.facts.revisedReplyReadOnly===true&&await negotiationSentAfterCommercialGap(tenant,j.enquiryId,m))return null;return investigateCase(tx,sc,m,v.f);});
   const plan=await packet();
   const reuse=await locked(async tx=>{const m=await pinned(tx,claim);if(!m.restore)return null;const v=await current(tx,m);if(!v||v.fp!==m.eventFingerprint)throw new CasePreflightHold("CASE_AUTHORITY_CHANGED");const restore=m.restore;delete m.restore;
    if(plan||restore.proof!==m.eventFingerprint||!restore.decision||!modelMatch(main.model,restore.decision.returnedModel)||v.paused&&restore.decision.calls.some(c=>c.name!=="wait_for_case_event"&&(!c.name.startsWith("request_")||!pausedIntakeActions.has(c.name.slice(8))))){m.held=true;m.last="RESTORED_DECISION_STALE";await write(tx,tenant,key,m);return "hold" as const;}
    const d=restore.decision;m.pending={job:j.jobId,attempt:j.attempt,stage:"SETTLED",proof:restore.proof,decision:d};await write(tx,tenant,key,m);await audit(tx,"DECISION_RESTORED",{providerId:d.id,claim});return d;});
   if(reuse==="hold")throw Error("RESTORED_DECISION_STALE");
   if(reuse)return {...reuse,items:reuse.calls.map(x=>({type:"function_call",...x})),usage:null};
   if(!plan)return billed(main,input,tools,claim);
   const gov=cfgFor("governor");if(!gov)throw new CasePreflightHold("GOVERNOR_CONFIGURATION_REQUIRED");
   pausedGovernorVersion=plan.snapshotVersion;
   const verdict=await reviewCaseWithGovernor({...plan,evidenceCodes:[plan.trigger],turn:async(i,t)=>billed(gov,i,t,claim)});
   const fresh=await packet();if(!fresh||fresh.snapshotVersion!==plan.snapshotVersion)throw new CasePreflightHold("GOVERNOR_EVIDENCE_CHANGED");
   await locked(async tx=>{await pinned(tx,claim);await audit(tx,"GOVERNOR_DIRECTIVE",{claim,snapshot:plan.snapshotVersion,...verdict})});
   if(verdict.kind!=="correct")throw new CasePreflightHold("GOVERNOR_"+verdict.code);
   const correction=fresh.options.find(x=>x.id===verdict.actionId);if(!correction)throw new CasePreflightHold("GOVERNOR_TARGET_CHANGED");
   const selected=tools.filter(x=>x.name===correction.tool||x.name==="wait_for_case_event");
   const result=await billed(main,[...input,{role:"user",content:JSON.stringify({governorDirective:{action:correction.tool,caseEventId:correction.event,caseSourceVersion:correction.version,lineId:correction.line},instruction:correction.tool==="supplier_ask_supplier_clarification"?"The Governor identified one nonbinding clarification as a possible correction. Only choose this exact scoped action or wait; existing owner outreach authority, never the Governor, determines whether delivery is allowed. No new recipient, purchase or commercial commitment.":"Current evidence review authorizes only this corrective check or a wait; it does not authorize a send."})}],selected,claim);
   if(result.calls.length!==1)throw new CasePreflightHold("CORRECTIVE_ACTION_NOT_SELECTED");
   const call=result.calls[0];if(call.name!=="wait_for_case_event"){const args=parseJson<{caseEventId?:string;caseSourceVersion?:string;lineIds?:unknown}>(call.arguments,{});
    if(call.name!==correction.tool||args.caseEventId!==correction.event||args.caseSourceVersion!==correction.version||(correction.line===null?(!["request_read_request","supplier_ask_supplier_clarification"].includes(correction.tool)||Object.keys(args).length!==2):("lineIds" in args&&(!Array.isArray(args.lineIds)||args.lineIds.length!==1||args.lineIds[0]!==correction.line))))throw new CasePreflightHold("CORRECTIVE_ACTION_OUT_OF_SCOPE");
    const check=await packet();if(!check||check.snapshotVersion!==fresh.snapshotVersion)throw new CasePreflightHold("GOVERNOR_EVIDENCE_CHANGED");
    selectedGovernor={version:fresh.snapshotVersion,id:correction.id};
   }return result;
  },
  settle:async(_,claim,reply)=>{if(lastToken!==claim)throw Error("CASE_STALE_RESPONSE");lastReply=reply},
  interrupt:(_,claim,why)=>locked(async tx=>{const m=await load(tx);if(m.claim!==claim)return;m.held=true;m.last=why;m.revision++;await settleNativeIntakeStatus(tx,tenant,j,m,why);await write(tx,tenant,key,m);await audit(tx,"HELD",{why,claim});}),
  execute:async(_,claim,rev,pick)=>{
   const ck="procurement.case.effect.v2:"+pick.intent;
   const pre=await locked(async tx=>{const m=await pinned(tx,claim),v=await current(tx,m);if(!v||v.fp!==m.eventFingerprint||m.revision!==rev||!v.f.operations.some(x=>x.eventId===pick.event.id&&x.spec.name===pick.operation.spec.name))throw new CasePreflightHold("CASE_SNAPSHOT_SUPERSEDED");
    if(!verifiedWorkloadChoice(v.f,pick))throw new CasePreflightHold("WORKLOAD_CURRENT_SOURCE_SCOPE_CHANGED");
    if(v.f.facts.repairResearchOnly===true){
     const args=parseJson<{lineIds?:string[]}>(pick.call.arguments,{}),allowed=v.f.facts.repairPromotionLineIds as string[];
     if(!["get_inventory_coverage","research_supplier_candidates"].includes(pick.operation.spec.name)||!Array.isArray(args.lineIds)||!args.lineIds.length||args.lineIds.length>20||new Set(args.lineIds).size!==args.lineIds.length||args.lineIds.some(id=>!allowed.includes(id)))throw new CasePreflightHold("WORKBOOK_RESEARCH_LINE_SCOPE_CHANGED");
    }
    if(selectedGovernor){const g=await investigateCase(tx,sc,m,v.f);if(g?.snapshotVersion!==selectedGovernor.version||!g.options.some(o=>o.id===selectedGovernor!.id&&o.event===pick.event.id&&o.version===pick.event.version&&o.tool===pick.call.name))throw new CasePreflightHold("GOVERNOR_VERSION_NO_LONGER_CURRENT");}
    if(!m.pending)throw Error("CASE_NO_ACTION_INTENT");m.pending.stage="EXECUTING";await write(tx,tenant,key,m);
    const repeat=pick.operation.effect==="outbound"||/^(prepare_|record_customer|record_issued)/.test(pick.operation.spec.name);
    const row=repeat?await setting(tx,tenant,ck):null;if(row){const u=parseJson<{done?:boolean;code?:string;refs?:string[]}>(row.value,{});if(!u.done||!u.code)throw Error("CASE_EFFECT_UNCERTAIN");return {replay:{code:u.code,refs:u.refs??[]},read:false,repeat}}
    if(repeat)await write(tx,tenant,ck,{claim,done:false});await audit(tx,"TOOL_INTENT",{claim,event:pick.event.id,sourceVersion:pick.event.version,tool:pick.call.name,intent:pick.intent});
    return {read:m.reads?.[pick.event.id]===pick.event.version,repeat,paused:v.paused};
   });
   lastPick=pick;
   if(pre.replay){lastWasOk=true;lastCode=pre.replay.code;lastRefs=pre.replay.refs;return {ref:pick.intent,outcome:{ok:true,code:pre.replay.code,output:JSON.stringify({ok:true,...pre.replay,replay:true}),refs:pre.replay.refs}}}
   if(!lastReply)throw Error("CASE_MODEL_RECEIPT_MISSING");
   const authorize=pick.event.lane==="request"?async(tx:Tx)=>{
    // Close the gap between the outer planned effect and the actual native
    // service's transaction. The authenticated owner action serializes on the
    // organization row; current pause, policy, mailbox and consent rows are
    // pinned before any local source effects are committed.
    await tx.$queryRaw`SELECT "id" FROM "Organization" WHERE "id"=${tenant} FOR UPDATE`;
    await tx.$queryRaw`SELECT "organizationId" FROM "SourcingPolicy" WHERE "organizationId"=${tenant} FOR UPDATE`;
    await tx.$queryRaw`SELECT "key" FROM "AppSetting" WHERE "organizationId"=${tenant} AND "key" IN ('procurement.agent.v1','procurement.reading-consent.v1','procurement.paused-sales-reading-consent.v1','procurement.commercial-consent.v1','commercial.limits') FOR UPDATE`;
    if(pre.paused)await tx.$queryRaw`SELECT "id" FROM "MailboxConnection" WHERE "organizationId"=${tenant} AND "role"='SALES' FOR UPDATE`;
    const m=await pinned(tx,claim),p=await policy(tx),pause=(await tx.sourcingPolicy.findFirst({where:{organizationId:tenant},select:{pausedAt:true}}))?.pausedAt;
    if(!enabled()||!p.success||m.pending?.stage!=="EXECUTING")throw new CasePreflightHold("CASE_AUTHORITY_CHANGED");
    if(pre.paused){
     const actual=await pausedSalesScope(tx,tenant,j);
     if(!pause||!actual||JSON.stringify(actual)!==JSON.stringify(pre.paused)||!pausedIntakeActions.has(pick.operation.spec.name))throw new CasePreflightHold("PAUSED_INTAKE_AUTHORITY_CHANGED");
    }else if(pause)throw new CasePreflightHold("CASE_AUTHORITY_CHANGED");
   }:undefined;
   const result=await executeNativeCaseAction(j,pick,main,lastReply,pre.read,authorize,!!pre.paused);
   await locked(async tx=>{const m=await pinned(tx,claim);if(!m.pending)throw Error("CASE_RESULT_NO_CLAIM");
    m.pending.stage="FINISHED";m.pending.receipt={file:fileResult(lastFrame,pick,result.outcome.code),targetLines:completedTargets(pick,result.outcome),event:pick.event.id,version:pick.event.version,action:pick.operation.spec.name,code:result.outcome.code,ok:result.outcome.ok,refs:result.outcome.refs};await write(tx,tenant,key,m);if(pre.repeat&&result.outcome.ok)await write(tx,tenant,ck,{done:true,code:result.outcome.code,refs:result.outcome.refs});
     // A deterministic pre-dispatch refusal (for example an outreach recipient cap or
     // shortlist scope refusal) committed no external effect, so it is a known outcome,
     // not an uncertain one. Clear the pending marker so a repeat is re-evaluated and
     // returns the same deterministic refusal instead of CASE_EFFECT_UNCERTAIN.
     else if(pre.repeat&&!result.outcome.ok&&/^(DURABLE_OUTREACH_[A-Z_]+|SHORTLIST_[A-Z_]+|OUTREACH_GRANT_CHANGED|AGENT_PLAN_OR_LEASE_CHANGED|AGENT_COVERAGE_CHANGED|VERIFIED_NATIVE_SHORTLIST_REQUIRED|CONTROLLED_DISPATCH_VERIFICATION_REQUIRED)$/.test(result.outcome.code))await tx.appSetting.deleteMany({where:{organizationId:tenant,key:ck}});await audit(tx,"TOOL_RESULT",{claim,event:pick.event.id,tool:pick.call.name,code:result.outcome.code,intent:pick.intent,refs:result.outcome.refs});});
   lastWasOk=result.outcome.ok;lastCode=result.outcome.code;lastRefs=result.outcome.refs;return result;
  },
  close:(_,claim,code,proof)=>locked(async tx=>{const m=await pinned(tx,claim);
   if(code==="MODEL_OUTPUT_RECOVERY_PENDING"){if(m.modelOutputRecoveryUsed||m.pending?.stage!=="SETTLED"||m.pending.decision?.issue!=="MODEL_RESPONSE_INCOMPLETE"||!lastReply?.usage||lastReply.incompleteReason!=="max_output_tokens"||lastReply.calls.length||m.pending.decision.calls.length)throw Error("MODEL_OUTPUT_RECOVERY_NOT_PROVEN");m.modelOutputRecoveryUsed=true;await audit(tx,"MODEL_OUTPUT_RECOVERY",{claim,providerId:lastReply.id,priorCountRetained:m.calls,priorSpendRetained:m.charge,reason:lastReply.incompleteReason});}
   if(code==="WAITING"){const cur=await current(tx,m);if(!proof||!cur||cur.fp!==m.eventFingerprint||!cur.f.waits?.some(d=>d.dependencyId===proof.dependencyId&&d.wakeOn===proof.wakeOn))throw new CasePreflightHold("CASE_SNAPSHOT_SUPERSEDED");await audit(tx,"WAIT_DEPENDENCY",{dependencyId:proof.dependencyId,wakeOn:proof.wakeOn,dueAt:proof.dueAt});
    // A timer merely wakes the same native case. Only a later model-selected,
    // source- and consent-bound outbound action may queue a reminder.
    if(!cur.paused)for(const wake of cur.f.waits??[]){const due=Date.parse(wake.dueAt??"");if(["SUPPLIER_FOLLOWUP_DUE","SUPPLIER_REPLY_RECEIVED","BUYER_CLARIFICATION_RECEIVED"].includes(wake.wakeOn)&&Number.isFinite(due)&&due>Date.now())await enqueueJob({type:"EXTRACT_ENQUIRY",payload:{enquiryId:j.enquiryId},idempotencyKey:(wake.wakeOn==="SUPPLIER_FOLLOWUP_DUE"?"case-reminder-due:":wake.wakeOn==="BUYER_CLARIFICATION_RECEIVED"?"case-buyer-clarification-deadline:":"case-supplier-response-deadline:")+wake.dependencyId,runAfter:new Date(due)},tx);}
   }
   if(lastPick&&lastCode===code){const file=fileResult(lastFrame,lastPick,code);rememberFile(m,file);m.history.push({...(file?{file}:{}),targetLines:m.pending?.receipt?.targetLines??targets(lastPick),event:lastPick.event.id,version:lastPick.event.version,action:lastPick.operation.spec.name,code,ok:lastWasOk,refs:lastRefs});if(lastWasOk&&lastPick.operation.spec.name==="read_customer_acceptance"){m.reads??={};m.reads[lastPick.event.id]=lastPick.event.version}m.history=m.history.slice(-96)}
   if(m.pending?.stage==="MODEL_PENDING"){m.held=true;m.last="MODEL_RECONCILIATION_REQUIRED";m.revision++;await settleNativeIntakeStatus(tx,tenant,j,m,m.last);await write(tx,tenant,key,m);await audit(tx,"HELD",{claim,why:m.last});return;}await settleNativeIntakeStatus(tx,tenant,j,m,code);if(["WAITING","SAFETY_REVIEW_REQUIRED","INVALID_WAIT_REVIEW","SUPPLIER_RESPONSE_EXPIRED","BUYER_CLARIFICATION_EXPIRED"].includes(code))m.lastProof=m.eventFingerprint;else delete m.lastProof;delete m.claim;delete m.pending;delete m.eventFingerprint;delete m.activeEventContinuation;m.revision++;m.last=code;m.lastWake=j.jobId;await write(tx,tenant,key,m);await audit(tx,"CHECKPOINT",{claim,code,rev:m.revision});lastPick=null;lastReply=null;lastToken=null;lastCode="";selectedGovernor=null;lastRefs=[];}),
 };
 const verdict=await driveProcurementCase(sc,ports,10,Date.now()+120000);
 if(verdict==="GOVERNOR_CONFIGURATION_REQUIRED")return configurationHold("governor");
 if(verdict==="CASE_MODEL_RATE_LIMIT_RETRY"){const m=await locked(load);return rateLimitRetry(m.modelRateLimit?.notBefore??Date.now());}
 if(verdict==="CASE_MODEL_RATE_LIMIT_EXHAUSTED"){const message="Unified procurement case: CASE_MODEL_RATE_LIMIT_EXHAUSTED";return {ok:false as const,message,failure:{kind:"TEMPORARY" as const,retry:false,message}};}
 if(verdict==="CASE_BUDGET_WAIT"){const message="Unified procurement case: CASE_BUDGET_WAIT (budget or configured call limit reached; no uncertain tool effect)";return {ok:false as const,message,failure:{kind:"TEMPORARY" as const,retry:true,message}};}
  if(verdict==="TOOL_UNCERTAIN")await locked(async tx=>{
  const m=memory((await setting(tx,tenant,key))?.value);if(!m)return;
  const c=await committedBuyerRecoveryCandidate(tx,sc,j,m,false);if(!c)return;
  // A single exact worker wake, not a new model invocation or blanket retry.
  await enqueueJob({type:"PROCUREMENT_AGENT_BUYER",payload:{enquiryId:j.enquiryId,eventId:c.pick.event.id},idempotencyKey:"committed-buyer-recovery:"+c.pick.intent,runAfter:new Date()},tx);
 });
 if(verdict==="TURN_LIMIT"||verdict==="CASE_SNAPSHOT_SUPERSEDED")await locked(async tx=>{const m=await load(tx);if(!m.held&&!m.claim&&!await setting(tx,tenant,"procurement.workbook.research-promotion.v1:"+j.enquiryId))await enqueueJob({type:"EXTRACT_ENQUIRY",payload:{enquiryId:j.enquiryId},idempotencyKey:"case-continuation:"+j.enquiryId+":"+m.revision,runAfter:new Date(Date.now()+1000)},tx)});
 return answer(verdict);
}
