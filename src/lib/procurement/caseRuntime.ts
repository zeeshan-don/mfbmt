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
import {reviewCaseWithGovernor,type GovernorCandidate,type GovernorObservation} from "./caseGovernor";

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
const enabled=()=>process.env.ARGUS_AGENT_FIRST_ENABLED==="1";
// Fail closed when an elected case loses its switch/consent. Existing v1/legacy cases are never adopted.
export async function runAgentFirstCase(j:CaseJob,kind:string){
 const tenant=await requireTenantId(),sc:Scope={tenant,enquiry:j.enquiryId},key=ownerKey(j.enquiryId);
 const owned=await setting(db,tenant,key);if(!owned&&!enabled())return null;
 const locked=<T>(fn:(tx:Tx)=>Promise<T>)=>db.$transaction(async tx=>{
  await lockCommercialEnquiry(tx,j.enquiryId);
  const valid=await tx.backgroundJob.count({where:{organizationId:tenant,id:j.jobId,type:kind,lockedBy:j.workerId,attempts:j.attempt,status:"PROCESSING",leaseExpiresAt:{gt:new Date()}}});
  if(valid!==1)throw Error("CASE_JOB_LEASE_LOST");return fn(tx);
 },{timeout:45000});
 const policy=async(tx:Tx)=>auth.safeParse(parseJson((await setting(tx,tenant,"procurement.agent.v1"))?.value??null,null));
 const elected=await locked(async tx=>{
  const row=await setting(tx,tenant,key);if(row){memory(row.value);return true}
  if(!enabled()||kind!=="EXTRACT_ENQUIRY"||!(await policy(tx)).success)return false;
  if(await setting(tx,tenant,machineKey(j.enquiryId))||await tx.enquiryItem.count({where:{organizationId:tenant,enquiryId:j.enquiryId}})||await tx.supplierThread.count({where:{organizationId:tenant,enquiryId:j.enquiryId}})||await tx.sourcingOutreachPlan.count({where:{organizationId:tenant,enquiryId:j.enquiryId}}))return false;
  const src=await caseRequestSource(tx,tenant,j);
  const initial:Memory={version:src.version,revision:0,calls:0,charge:0,last:src.data?"READY":"SOURCE_HELD",history:[]};
  if(!src.data)initial.held=true;
  await write(tx,tenant,key,initial);
  await write(tx,tenant,machineKey(j.enquiryId),{version:1,engine:"RESPONSES",sourceVersion:src.version,phase:"READING",calls:0,read:false,lastCode:"AGENT_FIRST_OWNS_CASE"});
  return true;
 });if(!elected)return null;
 const answer=(s:string)=>({ok:true,message:"Unified procurement case: "+s});
 const main=cfgFor("planner");if(!enabled()||!main)return answer("OWNED_CONFIGURATION_HELD");
 let lastFrame:CaseFrame|null=null,lastToken:string|null=null,lastReply:Reply|null=null,lastPick:Pick|null=null,lastCode="",lastWasOk=false;
 let chargeId="",reserveUsd=0;
 const load=async(tx:Tx)=>{const m=memory((await setting(tx,tenant,key))?.value);if(!m)throw Error("CASE_OWNERSHIP_CHANGED");return m};
 const current=async(tx:Tx,m:Memory)=>{const p=await policy(tx);if(!enabled()||!p.success)return null;const f=await buildCaseFrame(tx,sc,j,m);return f&&{f,p:p.data.agentFirst,fp:hash(JSON.stringify([f.events,f.operations.map(x=>[x.eventId,x.spec.name]),p.data]))}};
 const pinned=async(tx:Tx,claim:string)=>{const m=await load(tx);if(m.claim!==claim||m.held)throw Error("CASE_CLAIM_CHANGED");return m};
 const audit=async(tx:Tx,type:string,data:Record<string,unknown>)=>{await tx.sourcingEvent.create({data:{organizationId:tenant,enquiryId:sc.enquiry,type:"PROC_CASE_"+type,payloadJson:JSON.stringify(data)}})};
 async function billed(cfg:AgentWireConfig,input:Record<string,unknown>[],tools:Record<string,unknown>[],claim:string):Promise<Reply>{
  const size=Buffer.byteLength(JSON.stringify([input,tools]));if(size>500000)throw Error("CASE_CONTEXT_LIMIT");
  const estimated=(Math.max(4096,size+4096)*cfg.inputRate+cfg.maxOutput*cfg.outputRate)/1e6; // bounded UTF-8 bytes incl. source image payload + protocol overhead
  if(!(estimated>0&&Number.isFinite(estimated)))throw Error("CASE_INVALID_RATES");
  const outcome=await locked(async tx=>{
   // Serializes the new planner's budget admission across all this tenant's cases.
   await tx.$queryRaw`SELECT "id" FROM "Organization" WHERE "id"=${tenant} FOR UPDATE`;
   const m=await pinned(tx,claim),v=await current(tx,m);
   if(!v||v.fp!==m.eventFingerprint||m.calls>=v.p.maxCalls||m.charge+estimated>v.p.maxUsd)return false;
   const budget=await aiBudgetStatus(),rate=(await getRate("USD","AED").catch(()=>null))?.rate??env.FIXED_USD_AED;
   if(!budget.allowed||budget.spentAed===null||!Number.isFinite(rate)||rate<=0||budget.spentAed+estimated*rate>budget.budgetAed)return false;
   chargeId=randomUUID();reserveUsd=estimated;
   await tx.aiUsage.create({data:{id:chargeId,organizationId:tenant,enquiryId:sc.enquiry,jobType:"procurement.case."+cfg.purpose,model:cfg.model,provider:"openai",estimatedCostUsd:estimated,success:false,error:"CASE_RESERVED_UNRECONCILED",traceId:claim}});
   m.calls++;m.charge+=estimated;await write(tx,tenant,key,m);await audit(tx,"MODEL_INTENT",{claim,model:cfg.model,turn:m.calls,maxUsd:estimated});return true;
  });if(!outcome)throw Error("CASE_SCOPE_OR_BUDGET_HELD");
  const r=await responsesTurn(cfg,input,tools);
  await locked(async tx=>{const m=await pinned(tx,claim);const usage=r.usage,actual=usage?(usage.input_tokens*cfg.inputRate+usage.output_tokens*cfg.outputRate)/1e6:reserveUsd;
   await tx.aiUsage.update({where:{id:chargeId},data:{estimatedCostUsd:actual,inputTokens:usage?.input_tokens??0,outputTokens:usage?.output_tokens??0,success:!!usage&&!r.issue,error:usage?r.issue:"MISSING_PROVIDER_USAGE"}});
   m.charge+=actual-reserveUsd;await write(tx,tenant,key,m);
   await audit(tx,"MODEL_RESULT",{claim,model:cfg.model,providerId:r.id,inputTokens:usage?.input_tokens,outputTokens:usage?.output_tokens,tools:r.calls.map(x=>x.name),issue:r.issue});
   if(!usage||actual>reserveUsd) return false;return true;
  }).then(ok=>{if(!ok)throw Error("MODEL_USAGE_RECONCILIATION_REQUIRED")});
  return r;
 }
 const ports:CasePorts={
  snapshot:()=>locked(async tx=>{const m=await load(tx);if(m.held||m.claim)return null;const v=await current(tx,m);lastFrame=v?.f??null;return lastFrame}),
  reserve:(_,rev)=>locked(async tx=>{const m=await load(tx),v=await current(tx,m);if(!v||m.held||m.claim||m.revision!==rev||!lastFrame||JSON.stringify(v.f)!==JSON.stringify(lastFrame))return null;
   lastToken=randomUUID();m.claim=lastToken;m.eventFingerprint=v.fp;await write(tx,tenant,key,m);return lastToken}),
  infer:async(input,tools)=>{if(!lastToken)throw Error("CASE_NO_CLAIM");return billed(main,input,tools,lastToken)},
  settle:async(_,claim,reply)=>{if(lastToken!==claim)throw Error("CASE_STALE_RESPONSE");lastReply=reply},
  interrupt:(_,claim,why)=>locked(async tx=>{const m=await load(tx);if(m.claim!==claim)return;m.held=true;m.last=why;m.revision++;await write(tx,tenant,key,m);await audit(tx,"HELD",{why,claim});}),
  execute:async(_,claim,rev,pick)=>{
   const ck="procurement.case.effect.v2:"+pick.intent;
   const pre=await locked(async tx=>{const m=await pinned(tx,claim),v=await current(tx,m);if(!v||v.fp!==m.eventFingerprint||m.revision!==rev||!v.f.operations.some(x=>x.eventId===pick.event.id&&x.spec.name===pick.operation.spec.name))throw Error("CASE_STALE_ACTION");
    const repeat=pick.operation.effect==="outbound"||/^(prepare_|record_customer|record_issued)/.test(pick.operation.spec.name);
    const row=repeat?await setting(tx,tenant,ck):null;if(row){const u=parseJson<{done?:boolean;code?:string;refs?:string[]}>(row.value,{});if(!u.done||!u.code)throw Error("CASE_EFFECT_UNCERTAIN");return {replay:{code:u.code,refs:u.refs??[]},read:false,repeat}}
    if(repeat)await write(tx,tenant,ck,{claim,done:false});await audit(tx,"TOOL_INTENT",{claim,event:pick.event.id,sourceVersion:pick.event.version,tool:pick.call.name,intent:pick.intent});
    return {read:m.history.some(r=>r.event===pick.event.id&&r.version===pick.event.version&&r.action==="read_customer_acceptance"&&r.ok),repeat};
   });
   lastPick=pick;
   if(pre.replay){lastWasOk=true;lastCode=pre.replay.code;return {ref:pick.intent,outcome:{ok:true,code:pre.replay.code,output:JSON.stringify({ok:true,...pre.replay,replay:true}),refs:pre.replay.refs}}}
   if(!lastReply)throw Error("CASE_MODEL_RECEIPT_MISSING");
   const result=await executeNativeCaseAction(j,pick,main,lastReply,pre.read);
   await locked(async tx=>{await pinned(tx,claim);if(pre.repeat&&result.outcome.ok)await write(tx,tenant,ck,{done:true,code:result.outcome.code,refs:result.outcome.refs});await audit(tx,"TOOL_RESULT",{claim,event:pick.event.id,tool:pick.call.name,code:result.outcome.code,intent:pick.intent,refs:result.outcome.refs});});
   lastWasOk=result.outcome.ok;lastCode=result.outcome.code;return result;
  },
  close:(_,claim,code)=>locked(async tx=>{const m=await pinned(tx,claim);if(lastPick&&lastCode===code){m.history.push({event:lastPick.event.id,version:lastPick.event.version,action:lastPick.operation.spec.name,code,ok:lastWasOk,refs:[]});m.history=m.history.slice(-96)}
   delete m.claim;delete m.eventFingerprint;m.revision++;m.last=code;await write(tx,tenant,key,m);await audit(tx,"CHECKPOINT",{claim,code,rev:m.revision});lastPick=null;lastReply=null;lastToken=null;lastCode="";}),
 };
 const verdict=await driveProcurementCase(sc,ports);
 if(verdict==="TURN_LIMIT")await locked(async tx=>{const m=await load(tx);if(!m.held&&!m.claim)await enqueueJob({type:"EXTRACT_ENQUIRY",payload:{enquiryId:j.enquiryId},idempotencyKey:"case-continuation:"+j.enquiryId+":"+m.revision,runAfter:new Date(Date.now()+1000)},tx)});
 return answer(verdict);
}
