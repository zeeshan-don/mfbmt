import {randomUUID} from "node:crypto";
import {z} from "zod";
import type {Prisma} from "@prisma/client";
import {db} from "../db";
import {requireTenantId} from "../tenant";
import {parseJson} from "../json";
import {lockCommercialEnquiry} from "../commercial/enquiryLock";
import {aiBudgetStatus} from "../limits";
import {getRate} from "../costing/fx";
import {env} from "../env";
import {enqueueJob} from "../workflow/jobs";
import {caseRequestSource} from "./responsesAgent";
import {configuredWire,responsesTurn,type AgentWireConfig} from "./responsesWire";
import {buildCaseFrame,executeNativeCaseAction,hash,type Memory,type CaseJob} from "./caseActions";
import {driveProcurementCase,type CaseFrame,type CasePorts,type Pick,type Reply,type Scope} from "./casePlanner";
import {reviewCaseWithGovernor} from "./caseGovernor";
import {investigateCase} from "./caseInvestigation";
import {CasePreflightHold} from "./casePlanner";
import {authorizeCaseOriginalSelection} from "./caseOriginalEvidence";
import {caseTriageKey} from "./caseTriage";
import {recovery} from "./caseRecovery";
import {resumeQueuedNegotiation,negotiationSentAfterCommercialGap} from "./caseQueuedNegotiation";

type Tx=Prisma.TransactionClient;
const ownerKey=(id:string)=>"procurement.case.v2:"+id;
const machineKey=(id:string)=>"procurement.agent.run.v1:"+id;
const setting=(tx:Tx,t:string,key:string)=>tx.appSetting.findUnique({where:{organizationId_key:{organizationId:t,key}},select:{value:true}});
const write=(tx:Tx,organizationId:string,key:string,value:unknown)=>tx.appSetting.upsert({where:{organizationId_key:{organizationId,key}},create:{organizationId,key,value:JSON.stringify(value)},update:{value:JSON.stringify(value)}});
const auth=z.object({enabled:z.literal(true),processor:z.literal("OPENAI_RESPONSES"),agentFirst:z.object({enabled:z.literal(true),maxCalls:z.number().int().min(1).max(96),maxUsd:z.number().positive().max(1000),governor:z.boolean().optional()}).strict()}).passthrough();
const cfgFor=(role:"planner"|"governor"):AgentWireConfig|null=>{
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
const modelMatch=(expected:string,actual?:string|null)=>actual===expected||!!actual&&actual.startsWith(expected+"-")&&/^\d{4}-\d{2}-\d{2}$/.test(actual.slice(expected.length+1));
const enabled=()=>process.env.ARGUS_AGENT_FIRST_ENABLED==="1";
// Fail closed when an elected case loses its switch/consent. Existing v1/legacy cases are never adopted.
export async function runAgentFirstCase(j:CaseJob,kind:string){
 const tenant=await requireTenantId(),sc:Scope={tenant,enquiry:j.enquiryId},key=ownerKey(j.enquiryId);
 const owned=await setting(db,tenant,key),neutral=await setting(db,tenant,caseTriageKey(j.enquiryId));if(!owned&&!enabled())return neutral?{ok:true,message:"Neutral case parked; agent-first disabled."}:null;
 const locked=<T>(fn:(tx:Tx)=>Promise<T>)=>db.$transaction(async tx=>{
  await lockCommercialEnquiry(tx,j.enquiryId);
  const valid=await tx.backgroundJob.count({where:{organizationId:tenant,id:j.jobId,type:kind,lockedBy:j.workerId,attempts:j.attempt,status:"PROCESSING",leaseExpiresAt:{gt:new Date()}}});
  if(valid!==1)throw Error("CASE_JOB_LEASE_LOST");return fn(tx);
 },{timeout:45000});
 const policy=async(tx:Tx)=>auth.safeParse(parseJson((await setting(tx,tenant,"procurement.agent.v1"))?.value??null,null));
 const elected=await locked(async tx=>{
  const row=await setting(tx,tenant,key);if(row){const m=memory(row.value)!;
   if(m.claim&&!m.held){const p=m.pending;const live=p?await tx.backgroundJob.count({where:{id:p.job,organizationId:tenant,status:"PROCESSING",attempts:p.attempt,leaseExpiresAt:{gt:new Date()}}}):0;
    const action=recovery(p,!!live);if(action!=="BUSY"){
     if(action==="CLEAR"||action==="REUSE_DECISION"||action==="COMMIT_RECEIPT"){
      if(action==="REUSE_DECISION")m.restore=p;
      if(action==="COMMIT_RECEIPT"&&p?.receipt){rememberFile(m,p.receipt.file);m.history=[...m.history,p.receipt].slice(-96);m.last=p.receipt.code;if(p.receipt.ok&&p.receipt.action==="read_customer_acceptance"){m.reads??={};m.reads[p.receipt.event]=p.receipt.version}}
      delete m.claim;delete m.pending;delete m.eventFingerprint;
     }else{m.held=true;m.last=action==="HOLD_MODEL"?"MODEL_RECONCILIATION_REQUIRED":"EFFECT_RECONCILIATION_REQUIRED";}
     m.revision++;await write(tx,tenant,key,m);await tx.sourcingEvent.create({data:{organizationId:tenant,enquiryId:sc.enquiry,type:"PROC_CASE_RECOVERY",payloadJson:JSON.stringify({action,revision:m.revision})}});
    }
   }return true}
  if(!enabled()||kind!=="EXTRACT_ENQUIRY"||!(await policy(tx)).success)return false;
  if(await setting(tx,tenant,machineKey(j.enquiryId))||await tx.enquiryItem.count({where:{organizationId:tenant,enquiryId:j.enquiryId}})||await tx.supplierThread.count({where:{organizationId:tenant,enquiryId:j.enquiryId}})||await tx.sourcingOutreachPlan.count({where:{organizationId:tenant,enquiryId:j.enquiryId}}))return false;
  const src=await caseRequestSource(tx,tenant,j);
  const initial:Memory={version:src.version,revision:0,calls:0,charge:0,last:src.data?"READY":"SOURCE_HELD",history:[]};
  if(!src.data)initial.held=true;
  await write(tx,tenant,key,initial);
  await write(tx,tenant,machineKey(j.enquiryId),{version:1,engine:"RESPONSES",sourceVersion:src.version,phase:"READING",calls:0,read:false,lastCode:"AGENT_FIRST_OWNS_CASE"});
  return true;
 });if(!elected)return neutral?{ok:true,message:"Neutral case parked; authorized agent lease required."}:null;
 const answer=(s:string)=>({ok:true,message:"Unified procurement case: "+s});
 const saved=await locked(tx=>setting(tx,tenant,key));const parked=memory(saved?.value);if(parked?.held)return answer(parked.last);if(parked?.claim){const message="Case is held by another active lease; retry this wake without repeating its work.";return {ok:false,message,failure:{kind:"TEMPORARY" as const,retry:true,message}};}
 if(parked?.last==="WAITING"&&parked.lastWake===j.jobId)return answer("ALREADY_WAITING");
 const main=cfgFor("planner");if(!enabled()||!main)return answer("OWNED_CONFIGURATION_HELD");
 let lastFrame:CaseFrame|null=null,lastToken:string|null=null,lastReply:Reply|null=null,lastPick:Pick|null=null,lastCode="",lastWasOk=false,lastRefs:string[]=[];
 let chargeId="",reserveUsd=0,selectedGovernor:{version:string;id:string}|null=null;
 const load=async(tx:Tx)=>{const m=memory((await setting(tx,tenant,key))?.value);if(!m)throw Error("CASE_OWNERSHIP_CHANGED");return m};
 const current=async(tx:Tx,m:Memory)=>{const p=await policy(tx);if(!enabled()||!p.success||(await tx.sourcingPolicy.findFirst({where:{organizationId:tenant},select:{pausedAt:true}}))?.pausedAt)return null;const f=await buildCaseFrame(tx,sc,j,m);return f&&{f,p:p.data.agentFirst,fp:hash(JSON.stringify([f.authorizationStamp,f.facts.stockRows,f.facts.warehouseRecheckPending,f.waits,f.events,f.operations.map(x=>[x.eventId,x.spec.name]),p.data]))}};
 const pinned=async(tx:Tx,claim:string)=>{const m=await load(tx);if(m.claim!==claim||m.held)throw Error("CASE_CLAIM_CHANGED");return m};
 const audit=async(tx:Tx,type:string,data:Record<string,unknown>)=>{await tx.sourcingEvent.create({data:{organizationId:tenant,enquiryId:sc.enquiry,type:"PROC_CASE_"+type,payloadJson:JSON.stringify(data)}})};
 if(parked&&!parked.claim){try{const resumed=await resumeQueuedNegotiation(tenant,j.enquiryId);if(resumed)await locked(async tx=>{await audit(tx,"QUEUED_NEGOTIATION_RESUME",{negotiationId:resumed.id,sent:resumed.sent});});}catch{/* dispatch guards record their own outcome; the case continues on current evidence */}}
 async function billed(cfg:AgentWireConfig,input:Record<string,unknown>[],tools:Record<string,unknown>[],claim:string):Promise<Reply>{
  const size=Buffer.byteLength(JSON.stringify([input,tools]));if(size>500000)throw new CasePreflightHold("CASE_CONTEXT_LIMIT");
  const estimated=(Math.max(4096,size+4096)*cfg.inputRate+cfg.maxOutput*cfg.outputRate)/1e6; // bounded UTF-8 bytes incl. source image payload + protocol overhead
  if(!(estimated>0&&Number.isFinite(estimated)))throw Error("CASE_INVALID_RATES");
  const outcome=await locked(async tx=>{
   // Serializes the new planner's budget admission across all this tenant's cases.
   await tx.$queryRaw`SELECT "id" FROM "Organization" WHERE "id"=${tenant} FOR UPDATE`;
   const m=await pinned(tx,claim),v=await current(tx,m);
   if(!v||v.fp!==m.eventFingerprint||m.calls>=v.p.maxCalls||m.charge+estimated>v.p.maxUsd)return false;
   // A previous tool result containing pixels/cells remains private until its exact native file is reauthorized at this provider turn.
   const proofs:{sourceId:string;sourceVersion:string;attachmentId:string;sha256:string}[]=[];
   for(const item of input){if(item.type!=="function_call_output")continue;const raw=typeof item.output==="string"?item.output:Array.isArray(item.output)?item.output.find(c=>c?.type==="input_text")?.text:null;
    if(typeof raw!=="string")continue;const evidence=parseJson<{code?:string;sourceId:string;sourceVersion:string;attachmentId:string;sha256:string}>(raw,{} as never);if(evidence.code==="ORIGINAL_RASTER_EVIDENCE"||evidence.code==="ORIGINAL_CELL_EVIDENCE")proofs.push(evidence);}
   if(proofs.length){const src=await caseRequestSource(tx,tenant,j);if(!src.data||proofs.length>24)return false;for(const e of proofs){const a=src.data.attachments.find(a=>a.id===e.attachmentId&&a.sha256===e.sha256);if(!a||src.data.sourceId!==e.sourceId||src.version!==e.sourceVersion||(await authorizeCaseOriginalSelection(tenant,sc.enquiry,src.data,a,tx))?.mode!=="CURRENT_ENQUIRY_ORIGINAL_WITH_EMBEDDED_DATA")return false;}}
   const budget=await aiBudgetStatus(),rate=(await getRate("USD","AED").catch(()=>null))?.rate??env.FIXED_USD_AED;
   if(!budget.allowed||budget.spentAed===null||!Number.isFinite(rate)||rate<=0||budget.spentAed+estimated*rate>budget.budgetAed)return false;
   chargeId=randomUUID();reserveUsd=estimated;
   await tx.aiUsage.create({data:{id:chargeId,organizationId:tenant,enquiryId:sc.enquiry,jobType:"procurement.case."+cfg.purpose,model:cfg.model,provider:"openai",estimatedCostUsd:estimated,success:false,error:"CASE_RESERVED_UNRECONCILED",traceId:claim}});
   if(!m.pending)throw Error("CASE_NO_PENDING_INTENT");m.pending.stage="MODEL_PENDING";m.calls++;m.charge+=estimated;await write(tx,tenant,key,m);await audit(tx,"MODEL_INTENT",{claim,model:cfg.model,turn:m.calls,maxUsd:estimated});return true;
  });if(!outcome)throw new CasePreflightHold("CASE_SCOPE_OR_BUDGET_HELD");
  const r=await responsesTurn(cfg,input,tools);
  await locked(async tx=>{const m=await pinned(tx,claim);const usage=r.usage,actual=usage?(usage.input_tokens*cfg.inputRate+usage.output_tokens*cfg.outputRate)/1e6:reserveUsd;
   await tx.aiUsage.update({where:{id:chargeId},data:{estimatedCostUsd:actual,inputTokens:usage?.input_tokens??0,cachedInputTokens:usage?.input_tokens_details?.cached_tokens??0,outputTokens:usage?.output_tokens??0,success:!!usage&&!r.issue,error:usage?r.issue:"MISSING_PROVIDER_USAGE"}});
   m.charge+=actual-reserveUsd;
   if(m.pending&&usage&&actual<=reserveUsd&&modelMatch(cfg.model,r.returnedModel)){m.pending.stage="SETTLED";if(cfg.purpose==="case_planner")m.pending.decision={id:r.id,returnedModel:r.returnedModel,issue:r.issue,calls:r.calls.map(({name,arguments:args,call_id,id})=>({name,arguments:args,call_id,id}))};}
   await write(tx,tenant,key,m);
   await audit(tx,"MODEL_RESULT",{claim,requestedModel:cfg.model,returnedModel:r.returnedModel??null,providerId:r.id,environment:process.env.NODE_ENV==="test"?"TEST":"RUNTIME",inputTokens:usage?.input_tokens,outputTokens:usage?.output_tokens,tools:r.calls.map(x=>x.name),issue:r.issue});
   if(!usage||actual>reserveUsd||!modelMatch(cfg.model,r.returnedModel))return false;return true;
  }).then(ok=>{if(!ok)throw Error("MODEL_USAGE_RECONCILIATION_REQUIRED")});
  return r;
 }
 if(parked&&["WAITING","SAFETY_REVIEW_REQUIRED","INVALID_WAIT_REVIEW"].includes(parked.last)&&kind==="EXTRACT_ENQUIRY"&&parked.lastProof&&await locked(async tx=>{const m=await load(tx),v=await current(tx,m);return !!v&&v.fp===parked.lastProof}))return answer(parked.last==="WAITING"?"ALREADY_WAITING":parked.last);
 const ports:CasePorts={
  snapshot:()=>locked(async tx=>{const m=await load(tx);if(m.held||m.claim)return null;const v=await current(tx,m);lastFrame=v?.f??null;return lastFrame}),
  reserve:(_,rev)=>locked(async tx=>{const m=await load(tx),v=await current(tx,m);if(!v||m.held||m.claim||m.revision!==rev||!lastFrame||JSON.stringify(v.f)!==JSON.stringify(lastFrame))return null;
   lastToken=randomUUID();m.claim=lastToken;m.eventFingerprint=v.fp;m.pending={job:j.jobId,attempt:j.attempt,stage:"RESERVED",proof:v.fp};await write(tx,tenant,key,m);return lastToken}),
  infer:async(input,tools)=>{const claim=lastToken;if(!claim)throw Error("CASE_NO_CLAIM");
   const packet=()=>locked(async tx=>{const m=await pinned(tx,claim),v=await current(tx,m);if(!v||v.fp!==m.eventFingerprint)throw new CasePreflightHold("CASE_AUTHORITY_CHANGED");
    if(!v.p.governor)return null;
    // Skip the stale review only when this wake is the authenticated revised reply restricted to reading.
    if(v.f.facts.revisedReplyReadOnly===true&&await negotiationSentAfterCommercialGap(tenant,j.enquiryId,m))return null;return investigateCase(tx,sc,m,v.f);});
   const plan=await packet();
   const reuse=await locked(async tx=>{const m=await pinned(tx,claim);if(!m.restore)return null;const restore=m.restore;delete m.restore;
    if(plan||restore.proof!==m.eventFingerprint||!restore.decision||!modelMatch(main.model,restore.decision.returnedModel)){m.held=true;m.last="RESTORED_DECISION_STALE";await write(tx,tenant,key,m);return "hold" as const;}
    const d=restore.decision;m.pending={job:j.jobId,attempt:j.attempt,stage:"SETTLED",proof:restore.proof,decision:d};await write(tx,tenant,key,m);await audit(tx,"DECISION_RESTORED",{providerId:d.id,claim});return d;});
   if(reuse==="hold")throw Error("RESTORED_DECISION_STALE");
   if(reuse)return {...reuse,items:reuse.calls.map(x=>({type:"function_call",...x})),usage:null};
   if(!plan)return billed(main,input,tools,claim);
   const gov=cfgFor("governor");if(!gov)throw new CasePreflightHold("GOVERNOR_CONFIGURATION_REQUIRED");
   const verdict=await reviewCaseWithGovernor({...plan,evidenceCodes:[plan.trigger],turn:async(i,t)=>billed(gov,i,t,claim)});
   const fresh=await packet();if(!fresh||fresh.snapshotVersion!==plan.snapshotVersion)throw new CasePreflightHold("GOVERNOR_EVIDENCE_CHANGED");
   await locked(async tx=>{await pinned(tx,claim);await audit(tx,"GOVERNOR_DIRECTIVE",{claim,snapshot:plan.snapshotVersion,...verdict})});
   if(verdict.kind!=="correct")throw new CasePreflightHold("GOVERNOR_"+verdict.code);
   const correction=fresh.options.find(x=>x.id===verdict.actionId);if(!correction)throw new CasePreflightHold("GOVERNOR_TARGET_CHANGED");
   const selected=tools.filter(x=>x.name===correction.tool||x.name==="wait_for_case_event");
   const result=await billed(main,[...input,{role:"user",content:JSON.stringify({governorDirective:{action:correction.tool,caseEventId:correction.event,caseSourceVersion:correction.version,lineId:correction.line},instruction:"Current evidence review authorizes only this corrective check or a wait; it does not authorize a send."})}],selected,claim);
   if(result.calls.length!==1)throw new CasePreflightHold("CORRECTIVE_ACTION_NOT_SELECTED");
   const call=result.calls[0];if(call.name!=="wait_for_case_event"){const args=parseJson<{caseEventId?:string;caseSourceVersion?:string;lineIds?:unknown}>(call.arguments,{});
    if(call.name!==correction.tool||args.caseEventId!==correction.event||args.caseSourceVersion!==correction.version||(correction.line===null?(correction.tool!=="request_read_request"||Object.keys(args).length!==2):("lineIds" in args&&(!Array.isArray(args.lineIds)||args.lineIds.length!==1||args.lineIds[0]!==correction.line))))throw new CasePreflightHold("CORRECTIVE_ACTION_OUT_OF_SCOPE");
    const check=await packet();if(!check||check.snapshotVersion!==fresh.snapshotVersion)throw new CasePreflightHold("GOVERNOR_EVIDENCE_CHANGED");
    selectedGovernor={version:fresh.snapshotVersion,id:correction.id};
   }return result;
  },
  settle:async(_,claim,reply)=>{if(lastToken!==claim)throw Error("CASE_STALE_RESPONSE");lastReply=reply},
  interrupt:(_,claim,why)=>locked(async tx=>{const m=await load(tx);if(m.claim!==claim)return;m.held=true;m.last=why;m.revision++;await write(tx,tenant,key,m);await audit(tx,"HELD",{why,claim});}),
  execute:async(_,claim,rev,pick)=>{
   const ck="procurement.case.effect.v2:"+pick.intent;
   const pre=await locked(async tx=>{const m=await pinned(tx,claim),v=await current(tx,m);if(!v||v.fp!==m.eventFingerprint||m.revision!==rev||!v.f.operations.some(x=>x.eventId===pick.event.id&&x.spec.name===pick.operation.spec.name))throw new CasePreflightHold("CASE_SNAPSHOT_SUPERSEDED");
    if(selectedGovernor){const g=await investigateCase(tx,sc,m,v.f);if(g?.snapshotVersion!==selectedGovernor.version||!g.options.some(o=>o.id===selectedGovernor!.id&&o.event===pick.event.id&&o.version===pick.event.version&&o.tool===pick.call.name))throw new CasePreflightHold("GOVERNOR_VERSION_NO_LONGER_CURRENT");}
    if(!m.pending)throw Error("CASE_NO_ACTION_INTENT");m.pending.stage="EXECUTING";await write(tx,tenant,key,m);
    const repeat=pick.operation.effect==="outbound"||/^(prepare_|record_customer|record_issued)/.test(pick.operation.spec.name);
    const row=repeat?await setting(tx,tenant,ck):null;if(row){const u=parseJson<{done?:boolean;code?:string;refs?:string[]}>(row.value,{});if(!u.done||!u.code)throw Error("CASE_EFFECT_UNCERTAIN");return {replay:{code:u.code,refs:u.refs??[]},read:false,repeat}}
    if(repeat)await write(tx,tenant,ck,{claim,done:false});await audit(tx,"TOOL_INTENT",{claim,event:pick.event.id,sourceVersion:pick.event.version,tool:pick.call.name,intent:pick.intent});
    return {read:m.reads?.[pick.event.id]===pick.event.version,repeat};
   });
   lastPick=pick;
   if(pre.replay){lastWasOk=true;lastCode=pre.replay.code;lastRefs=pre.replay.refs;return {ref:pick.intent,outcome:{ok:true,code:pre.replay.code,output:JSON.stringify({ok:true,...pre.replay,replay:true}),refs:pre.replay.refs}}}
   if(!lastReply)throw Error("CASE_MODEL_RECEIPT_MISSING");
   const result=await executeNativeCaseAction(j,pick,main,lastReply,pre.read);
   await locked(async tx=>{const m=await pinned(tx,claim);if(!m.pending)throw Error("CASE_RESULT_NO_CLAIM");
    m.pending.stage="FINISHED";m.pending.receipt={file:fileResult(lastFrame,pick,result.outcome.code),targetLines:targets(pick),event:pick.event.id,version:pick.event.version,action:pick.operation.spec.name,code:result.outcome.code,ok:result.outcome.ok,refs:result.outcome.refs};await write(tx,tenant,key,m);if(pre.repeat&&result.outcome.ok)await write(tx,tenant,ck,{done:true,code:result.outcome.code,refs:result.outcome.refs});
     // A deterministic pre-dispatch refusal (for example an outreach recipient cap or
     // shortlist scope refusal) committed no external effect, so it is a known outcome,
     // not an uncertain one. Clear the pending marker so a repeat is re-evaluated and
     // returns the same deterministic refusal instead of CASE_EFFECT_UNCERTAIN.
     else if(pre.repeat&&!result.outcome.ok&&/^(DURABLE_OUTREACH_[A-Z_]+|SHORTLIST_[A-Z_]+|OUTREACH_GRANT_CHANGED|AGENT_PLAN_OR_LEASE_CHANGED|AGENT_COVERAGE_CHANGED|VERIFIED_NATIVE_SHORTLIST_REQUIRED|CONTROLLED_DISPATCH_VERIFICATION_REQUIRED)$/.test(result.outcome.code))await tx.appSetting.deleteMany({where:{organizationId:tenant,key:ck}});await audit(tx,"TOOL_RESULT",{claim,event:pick.event.id,tool:pick.call.name,code:result.outcome.code,intent:pick.intent,refs:result.outcome.refs});});
   lastWasOk=result.outcome.ok;lastCode=result.outcome.code;lastRefs=result.outcome.refs;return result;
  },
  close:(_,claim,code,proof)=>locked(async tx=>{const m=await pinned(tx,claim);
   if(code==="WAITING"){const cur=await current(tx,m);if(!proof||!cur||cur.fp!==m.eventFingerprint||!cur.f.waits?.some(d=>d.dependencyId===proof.dependencyId&&d.wakeOn===proof.wakeOn))throw new CasePreflightHold("CASE_SNAPSHOT_SUPERSEDED");await audit(tx,"WAIT_DEPENDENCY",{dependencyId:proof.dependencyId,wakeOn:proof.wakeOn,dueAt:proof.dueAt})}
   if(lastPick&&lastCode===code){const file=fileResult(lastFrame,lastPick,code);rememberFile(m,file);m.history.push({...(file?{file}:{}),targetLines:targets(lastPick),event:lastPick.event.id,version:lastPick.event.version,action:lastPick.operation.spec.name,code,ok:lastWasOk,refs:lastRefs});if(lastWasOk&&lastPick.operation.spec.name==="read_customer_acceptance"){m.reads??={};m.reads[lastPick.event.id]=lastPick.event.version}m.history=m.history.slice(-96)}
   if(m.pending?.stage==="MODEL_PENDING"){m.held=true;m.last="MODEL_RECONCILIATION_REQUIRED";m.revision++;await write(tx,tenant,key,m);await audit(tx,"HELD",{claim,why:m.last});return;}if(["WAITING","SAFETY_REVIEW_REQUIRED","INVALID_WAIT_REVIEW"].includes(code))m.lastProof=m.eventFingerprint;else delete m.lastProof;delete m.claim;delete m.pending;delete m.eventFingerprint;m.revision++;m.last=code;m.lastWake=j.jobId;await write(tx,tenant,key,m);await audit(tx,"CHECKPOINT",{claim,code,rev:m.revision});lastPick=null;lastReply=null;lastToken=null;lastCode="";selectedGovernor=null;lastRefs=[];}),
 };
 const verdict=await driveProcurementCase(sc,ports,10);
 if(verdict==="TURN_LIMIT"||verdict==="CASE_SNAPSHOT_SUPERSEDED")await locked(async tx=>{const m=await load(tx);if(!m.held&&!m.claim)await enqueueJob({type:"EXTRACT_ENQUIRY",payload:{enquiryId:j.enquiryId},idempotencyKey:"case-continuation:"+j.enquiryId+":"+m.revision,runAfter:new Date(Date.now()+1000)},tx)});
 return answer(verdict);
}
