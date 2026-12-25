import type {Prisma} from "@prisma/client";
import type {responsesTurn,AgentWireConfig} from "./responsesWire";
import {db} from "../db";
import {parseJson} from "../json";
import {requireTenantId} from "../tenant";
import {nativeIntakeEnabled} from "./defaultIntakePolicy";
import {isActiveV2Case} from "./activeCaseOwnership";

type Tx=Prisma.TransactionClient;
type Lane="request"|"supplier"|"buyer";
type Job={enquiryId:string;jobId:string;workerId:string;attempt:number;eventId?:string;expectedVersion?:string};
// A genuine, already authorized planner decision. The executor neither invokes a model nor chooses the next tool.
export type CaseStep={
 authorize?:(tx:Tx)=>Promise<void>; pausedReading?:boolean;
 config:AgentWireConfig; args?:Record<string,unknown>; expectedVersion:string; readProven:boolean; tool:string;
 consume:(offered:Record<string,unknown>[])=>Awaited<ReturnType<typeof responsesTurn>>;
 finish:(output:unknown)=>void;
};
type Context={tenant:string;job:Job;lane:Lane;eventId:string;version:string;intent:string;wireTool:string;callId:string;rawArguments:string;replyId:string};
type Proof=Context&{claim:string;entered:boolean;consumed:boolean};
const issued=new WeakMap<CaseStep,Proof>();
const ownerKey=(id:string)=>"procurement.case.v2:"+id;
const canon=(v:unknown):unknown=>Array.isArray(v)?v.map(canon):v!==null&&typeof v==="object"?Object.fromEntries(Object.entries(v).sort(([a],[b])=>a.localeCompare(b)).map(([k,x])=>[k,canon(x)])):v;
function sameArgs(a:unknown,b:unknown){return JSON.stringify(canon(a))===JSON.stringify(canon(b));}
// Durable authority is checked before enrolling a step, on entry to the leaf,
// and by its callback where the existing leaf opens an effect transaction.
async function check(tx:Tx,c:Context,expectedClaim?:string){
 if(!nativeIntakeEnabled()||!await isActiveV2Case(tx,c.tenant,c.job.enquiryId))return null;
 const lease=await tx.backgroundJob.count({where:{id:c.job.jobId,organizationId:c.tenant,lockedBy:c.job.workerId,attempts:c.job.attempt,status:"PROCESSING",leaseExpiresAt:{gt:new Date()}}});
 if(lease!==1)return null;
 const row=await tx.appSetting.findUnique({where:{organizationId_key:{organizationId:c.tenant,key:ownerKey(c.job.enquiryId)}},select:{value:true}});
 const m=parseJson<{claim?:string;held?:boolean;pending?:{job:string;attempt:number;stage:string;decision?:{id:string;issue:string|null;calls:Array<{name:string;call_id:string;arguments:string}>}}}|null>(row?.value??null,null);
 if(!m||m.held||typeof m.claim!=="string"||!m.claim||expectedClaim&&m.claim!==expectedClaim||m.pending?.stage!=="EXECUTING"||m.pending.job!==c.job.jobId||m.pending.attempt!==c.job.attempt)return null;
 const decision=m.pending.decision,call=decision?.calls?.[0];
 if(decision?.id!==c.replyId||decision.issue!==null||decision.calls.length!==1||call?.name!==c.wireTool||call.call_id!==c.callId||call.arguments!==c.rawArguments)return null;
 const events=await tx.sourcingEvent.findMany({where:{organizationId:c.tenant,enquiryId:c.job.enquiryId,type:"PROC_CASE_TOOL_INTENT",payloadJson:{contains:m.claim}},orderBy:{createdAt:"desc"},take:4,select:{payloadJson:true}});
 const exact=events.some(ev=>{const a=parseJson<{claim?:string;event?:string;sourceVersion?:string;tool?:string;intent?:string}>(ev.payloadJson,{});return a.claim===m.claim&&a.event===c.eventId&&a.sourceVersion===c.version&&a.tool===c.wireTool&&a.intent===c.intent});
 return exact?m.claim:null;
}
/** The case action adapter can enroll only the currently persisted, settled plan under the
 * genuine organization's active V2 claim. A plain object with a fake consume callback is
 * not a registered service capability. */
export async function enrollNativeCaseStep(c:Context,step:CaseStep):Promise<CaseStep>{
 if(c.tenant!==await requireTenantId()||c.version!==step.expectedVersion||c.wireTool!==c.lane+"_"+step.tool)throw Error("CASE_STEP_SCOPE_MISMATCH");
 const raw=parseJson<Record<string,unknown>|null>(c.rawArguments,null);
 if(!raw||raw.caseEventId!==c.eventId||raw.caseSourceVersion!==c.version)throw Error("CASE_STEP_SOURCE_MISMATCH");
 const {caseEventId: _event,caseSourceVersion: _version,...args}=raw;
 if(!sameArgs(args,step.args??{}))throw Error("CASE_STEP_ARGUMENTS_CHANGED");
 const claim=await db.$transaction(tx=>check(tx,c));if(!claim)throw Error("CASE_STEP_NOT_CURRENT");
 const proof:Proof={...c,claim,entered:false,consumed:false};
 const previous=step.authorize;
 const registered:CaseStep={...step,authorize:async tx=>{
  if(await check(tx,c,claim)!==claim)throw Error("CASE_STEP_AUTHORITY_CHANGED");
  if(previous)await previous(tx);
 }};
 issued.set(registered,proof);return registered;
}
/** Leaves reject every no-step or forged direct call without looking up a V1 case,
 * recording an old-machine failure, or contacting a provider. */
export const hasRegisteredCaseStep=(step:CaseStep|undefined):step is CaseStep=>!!step&&issued.has(step);
export async function enterNativeCaseStep(step:CaseStep,org:string,j:Job,lane:Lane):Promise<boolean>{
 const p=issued.get(step);
 if(!p||p.entered||p.tenant!==org||p.lane!==lane||p.job.enquiryId!==j.enquiryId||p.job.jobId!==j.jobId||p.job.workerId!==j.workerId||p.job.attempt!==j.attempt||lane!=="request"&&(j.eventId!==p.eventId||j.expectedVersion!==p.version)||!step.authorize)return false;
 p.entered=true;
 try{await db.$transaction(tx=>step.authorize!(tx));return true;}catch{return false;}
}
// The ordinary provider callback is intentionally never invoked: native leaves consume a
// single already billed, registered planner decision or fail closed.
export async function nativeTurn(step:CaseStep|undefined,_ordinary:typeof responsesTurn,_cfg:AgentWireConfig,_input:Record<string,unknown>[],offered:Record<string,unknown>[]){
 const proof=step&&issued.get(step);
 if(!step||!proof?.entered||proof.consumed)throw Error("CASE_STEP_NOT_REGISTERED");
 proof.consumed=true;return step.consume(offered);
}