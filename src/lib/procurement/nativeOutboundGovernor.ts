import {createHash,randomUUID} from "node:crypto";
import type {Prisma} from "@prisma/client";
import {z} from "zod";
import {db} from "../db";
import {requireTenantId} from "../tenant";
import {parseJson} from "../json";
import {lockCommercialEnquiry} from "../commercial/enquiryLock";
import {aiBudgetStatus} from "../limits";
import {getRate} from "../costing/fx";
import {env} from "../env";
import type {GovernorResult} from "../ai/governor";
import {outboundVerdict,outboundGovernorDigest,type OutboundGovernorInput,type NativeOutboundReviewer} from "../unattended/outboundGovernor";
import {nativeBudgetAllows,nativeSpendTrackOnly,mfbmtTrackOnly} from "./nativeSpend";
import {nativeModelPreflight} from "./modelReadiness";
import {configuredWire,responsesTurn,AgentWireError,type AgentWireConfig} from "./responsesWire";
import {preliminaryRecordingEnvironment} from "./durableOutreachGrant";
import {isActiveV2Case} from "./activeCaseOwnership";
import {hostedSearchCaseSpend} from "./hostedSearchCaseSpend";

export const nativeOutboundReviewerTag="NATIVE_ASTRA_RESPONSES_V1";
const rolePolicy=z.object({enabled:z.literal(true),processor:z.literal("OPENAI_RESPONSES"),agentFirst:z.object({enabled:z.literal(true),governor:z.boolean().optional(),maxCalls:z.number().int().positive().max(96),maxUsd:z.number().positive().max(1000)})}).passthrough();
const policyKey="procurement.agent.v1";
type Tx=Prisma.TransactionClient;
type Result=GovernorResult<z.infer<typeof outboundVerdict>>;
type ReviewLedger={v:1;attempts:number;digest:string;requestId:string;startedAt:number;completedAt?:number;result?:Result};
const keyFor=(id:string)=>"procurement.native.outbound-review.v1:"+createHash("sha256").update(id).digest("hex");
const policy=async(c:Tx,org:string)=>rolePolicy.safeParse(parseJson((await c.appSetting.findUnique({where:{organizationId_key:{organizationId:org,key:policyKey}},select:{value:true}}))?.value??null,null));
export async function nativeOutboundReviewRequired(c:Tx,org:string,enquiryId:string){
 // Recording is an isolated loopback-only harness. Existing transport-only
 // fixtures may omit model reviews; the explicit native-review fixture exercises
 // the actual route. No flag can turn off live native semantic review.
 if(preliminaryRecordingEnvironment()&&process.env.ARGUS_NATIVE_OUTBOUND_REVIEW_RECORDING!=="1")return false;
 if(!await c.appSetting.findFirst({where:{organizationId:org,key:"procurement.case.v2:"+enquiryId},select:{key:true}}))return false;
 return await isActiveV2Case(c,org,enquiryId);
}
function configuration():AgentWireConfig|null{
 if(nativeModelPreflight("governor").length)return null;
 const c=configuredWire(),key=process.env.ARGUS_CASE_GOVERNOR_KEY,ir=Number(process.env.ARGUS_CASE_GOVERNOR_INPUT_USD_PER_M),or=Number(process.env.ARGUS_CASE_GOVERNOR_OUTPUT_USD_PER_M);
 if(!c||c.model!=="gpt-6.2-sol"||!key||![ir,or].every(n=>Number.isFinite(n)&&n>0&&n<=10000))return null;
 return {...c,purpose:"outbound_governor",key,model:"gpt-6.3-astra",inputRate:ir,outputRate:or,effort:"medium",maxOutput:Math.min(1600,c.maxOutput),timeoutMs:Math.min(25000,c.timeoutMs)};
}
const failure=(diagnostic:string,reason:"unconfigured"|"budget"|"unavailable"|"invalid"="unavailable"):Result=>({ok:false,reason,diagnostic});
const modelMatches=(expected:string,actual?:string)=>actual===expected||!!actual&&actual.startsWith(expected+"-")&&/^\d{4}-\d{2}-\d{2}$/.test(actual.slice(expected.length+1));
const reviewTool={type:"function",name:"record_outbound_verdict",description:"Record an independent grounded semantic verdict; this function cannot approve, send, modify or choose recipients.",strict:true,parameters:{type:"object",additionalProperties:false,required:["decision","issue","draftExcerpt"],properties:{decision:{type:"string",enum:["PASS","BLOCK","UNVERIFIED"]},issue:{type:"string",enum:["NONE","WRONG_LINE","WRONG_SPEC","WRONG_TERMS","DISCLOSURE","COMMITMENT","MISSING_SOURCE"]},draftExcerpt:{type:"string"}}}};
type Message={id:string;organizationId:string;enquiryId:string;decisionJson:string;body:string;subject:string|null;status:string;updatedAt:Date;outboundMessageId:string|null;operationKey:string;recipient:string};
/** Independent, durable review allowance per actual queued operation; it never
 * increments/resets Sol's case planner counter. Every attempted response has a
 * metering reservation, even when the provider returns no usable token receipt.
 * A concurrent worker cannot create another paid review for the same operation.
 */
export function nativeOutboundReviewer(message:Message,input:OutboundGovernorInput):NativeOutboundReviewer{
 return async options=>{
  const org=message.organizationId,enquiryId=message.enquiryId;
  if(await requireTenantId()!==org||options.enquiryId!==enquiryId)return failure("NATIVE_REVIEW_SCOPE_CHANGED");
  const cfg=configuration();if(!cfg)return failure("NATIVE_GOVERNOR_CONFIGURATION_REQUIRED","unconfigured");
  const digest=outboundGovernorDigest(input),key=keyFor(message.id);
  // Keep the complete redacted evidence as structured JSON, avoiding another quoted JSON layer.
  let evidence:unknown;try{evidence=JSON.parse(options.user);}catch{return failure("NATIVE_REVIEW_EVIDENCE_INVALID","invalid");}
  if(!evidence||typeof evidence!=="object"||Array.isArray(evidence))return failure("NATIVE_REVIEW_EVIDENCE_INVALID","invalid");
  const request=[{role:"user",content:JSON.stringify({task:options.system+" Return the one record_outbound_verdict tool only.",untrustedEvidence:evidence,sourceDigest:digest})}];
  const size=Buffer.byteLength(JSON.stringify([request,reviewTool]));
  if(size>100000)return failure("NATIVE_REVIEW_CONTEXT_LIMIT","invalid");
  const reserved=(Math.max(4096,size+4096)*cfg.inputRate+cfg.maxOutput*cfg.outputRate)/1e6,requestId=randomUUID();
  if(!(Number.isFinite(reserved)&&reserved>0))return failure("NATIVE_GOVERNOR_CONFIGURATION_REQUIRED","unconfigured");
  const start=Date.now();
  const admit=await db.$transaction(async c=>{
   await lockCommercialEnquiry(c,enquiryId);
   await c.$queryRaw`SELECT "id" FROM "Organization" WHERE "id"=${org} FOR UPDATE`;
   const p=await policy(c,org),s=await c.sourcingPolicy.findFirst({where:{organizationId:org},select:{pausedAt:true}});
   if(!p.success||s?.pausedAt||!await isActiveV2Case(c,org,enquiryId)||!await c.sourcingMessage.findFirst({where:{organizationId:org,enquiryId,id:message.id,status:message.status,updatedAt:message.updatedAt,decisionJson:message.decisionJson,body:message.body,subject:message.subject,outboundMessageId:message.outboundMessageId},select:{id:true}}))return {result:failure("NATIVE_REVIEW_SCOPE_CHANGED")};
   const out=message.outboundMessageId?await c.outboundMessage.findFirst({where:{organizationId:org,id:message.outboundMessageId,operationKey:message.operationKey,recipient:message.recipient,subject:message.subject,body:message.body,relatedType:"Enquiry",relatedId:enquiryId,status:{in:["PENDING","FAILED_SAFE"]},providerMessageId:null,providerThreadId:null,sentAt:null,claimToken:null},select:{status:true,attempts:true,maxAttempts:true}}):null;
   if(!out||out.status==="PENDING"&&out.attempts!==0||out.attempts>=out.maxAttempts)return {result:failure("NATIVE_REVIEW_SCOPE_CHANGED")};
   const row=await c.appSetting.findUnique({where:{organizationId_key:{organizationId:org,key}},select:{value:true}}),old=parseJson<ReviewLedger|null>(row?.value??null,null);
   if(row&&(!old||old.v!==1||!Number.isInteger(old.attempts)||old.attempts<1||old.attempts>3||!/^[a-f0-9]{64}$/.test(old.digest)||!Number.isFinite(old.startedAt)))return {result:failure("NATIVE_REVIEW_SCOPE_CHANGED")};
   // Exact persisted semantic verdict can be recovered after a worker loses
   // its response, but cannot be reused for a changed message/source digest.
   if(old?.digest===digest&&old.completedAt&&old.result?.ok&&start-old.completedAt>=0&&start-old.completedAt<3600000&&outboundVerdict.safeParse(old.result.data).success)return {result:old.result};
   if(old&&!old.completedAt&&start-old.startedAt<90000)return {result:failure("NATIVE_REVIEW_IN_FLIGHT")};
   if(old?.completedAt&&old.result&&!old.result.ok&&start-old.completedAt<300000)return {result:old.result};
   if((old?.attempts??0)>=3)return {result:failure("NATIVE_REVIEW_LIMIT")};
   const trackOnly=nativeSpendTrackOnly(org)||await mfbmtTrackOnly(c,org),budget=await aiBudgetStatus(),rate=(await getRate("USD","AED").catch(()=>null))?.rate??env.FIXED_USD_AED;
   const costs=await c.aiUsage.aggregate({where:{organizationId:org,enquiryId},_sum:{estimatedCostUsd:true}});
   const reviewCount=await c.aiUsage.count({where:{organizationId:org,enquiryId,jobType:"procurement.case.outbound_governor"}});
   const controlled=process.env.ARGUS_RESPONSES_OUTREACH_GRANT!==undefined||!!process.env.ARGUS_CONTROLLED_MAIL_ROUTE;
   const owner=parseJson<{calls?:number}>((await c.appSetting.findUnique({where:{organizationId_key:{organizationId:org,key:"procurement.case.v2:"+enquiryId}},select:{value:true}}))?.value??null,{});
   if(reviewCount>=96||controlled&&(!Number.isSafeInteger(owner.calls)||owner.calls!+reviewCount>=p.data.agentFirst.maxCalls))return {result:failure("NATIVE_REVIEW_LIMIT")};
   const hosted=await hostedSearchCaseSpend(c,org,enquiryId);
   if(!hosted||!nativeBudgetAllows(budget,trackOnly)||budget.spentAed===null||!Number.isFinite(rate)||rate<=0||!trackOnly&&(budget.spentAed+reserved*rate>budget.budgetAed||(costs._sum.estimatedCostUsd??0)+reserved>p.data.agentFirst.maxUsd))return {result:failure("NATIVE_REVIEW_SPENDING_AUTHORITY","budget")};
   const pending:ReviewLedger={v:1,attempts:(old?.attempts??0)+1,digest,requestId,startedAt:start};
   await c.aiUsage.create({data:{id:requestId,organizationId:org,enquiryId,jobType:"procurement.case.outbound_governor",provider:"openai",model:cfg.model,estimatedCostUsd:reserved,success:false,error:"OUTBOUND_REVIEW_RESERVED_UNRECONCILED",traceId:requestId,capability:"governor"}});
   await c.appSetting.upsert({where:{organizationId_key:{organizationId:org,key}},create:{organizationId:org,key,value:JSON.stringify(pending)},update:{value:JSON.stringify(pending)}});
   return {pending};
  },{timeout:20000,isolationLevel:"Serializable"}).catch(()=>({result:failure("NATIVE_REVIEW_IN_FLIGHT")}));
  if("result" in admit)return admit.result!;
  let result:Result=failure("NATIVE_REVIEW_VERDICT_INVALID","invalid"),usage:{input_tokens:number;output_tokens:number;input_tokens_details?:{cached_tokens?:number}}|null=null,httpStatus:number|null=null;
  try{
   const r=await responsesTurn(cfg,request,[reviewTool]);usage=r.usage;
   if(!modelMatches(cfg.model,r.returnedModel))result=failure("NATIVE_GOVERNOR_MODEL_MISMATCH","invalid");
   else if(!usage)result=failure("NATIVE_REVIEW_USAGE_UNRECONCILED");
   else if(!r.issue&&r.calls.length===1&&r.calls[0].name===reviewTool.name){const verdict=outboundVerdict.safeParse(JSON.parse(r.calls[0].arguments));if(verdict.success)result={ok:true,data:verdict.data};}
  }catch(error){if(error instanceof AgentWireError){httpStatus=error.httpStatus;result=failure(error.code);}else result=failure("NATIVE_REVIEW_VERDICT_INVALID","invalid");}
  const actual=usage?(usage.input_tokens*cfg.inputRate+usage.output_tokens*cfg.outputRate)/1e6:null;
  try{
   await db.$transaction(async c=>{
    await lockCommercialEnquiry(c,enquiryId);
    const old=await c.appSetting.findUnique({where:{organizationId_key:{organizationId:org,key}},select:{value:true}});
    const cur=parseJson<ReviewLedger|null>(old?.value??null,null);
    if(!cur||cur.requestId!==requestId||cur.digest!==digest||cur.completedAt)throw Error("OUTBOUND_REVIEW_CLAIM_CHANGED");
    const cost=actual!==null&&Number.isFinite(actual)&&actual>=0?actual:reserved;
    await c.aiUsage.update({where:{id:requestId},data:{...(usage?{inputTokens:usage.input_tokens,cachedInputTokens:usage.input_tokens_details?.cached_tokens??0,outputTokens:usage.output_tokens}:{}),estimatedCostUsd:cost,success:result.ok,error:result.ok?null:result.diagnostic??result.reason,latencyMs:Date.now()-start}});
    await c.appSetting.update({where:{organizationId_key:{organizationId:org,key}},data:{value:JSON.stringify({...cur,completedAt:Date.now(),result})}});
    await c.sourcingEvent.create({data:{organizationId:org,enquiryId,type:"NATIVE_OUTBOUND_GOVERNOR_RESULT",payloadJson:JSON.stringify({messageId:message.id,reviewer:nativeOutboundReviewerTag,digest,model:cfg.model,attempt:cur.attempts,ok:result.ok,decision:result.ok?result.data.decision:null,code:result.ok?null:result.diagnostic??result.reason,httpStatus,costUsd:cost,usageReconciled:actual!==null})}});
   },{timeout:15000});
  }catch{return failure("NATIVE_REVIEW_SETTLEMENT_UNCERTAIN");}
  return result;
 };
}

