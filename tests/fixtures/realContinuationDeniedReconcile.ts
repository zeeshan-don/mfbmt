import {createHash} from "node:crypto";
import {Prisma} from "@prisma/client";
import {db} from "../../src/lib/db";
import {lockCommercialEnquiry} from "../../src/lib/commercial/enquiryLock";
const sha=(b:Buffer|string)=>createHash("sha256").update(b).digest("hex");
export const stoppedContinuationSeals={
 dump:"4b66cfd9d690c7d2b6e00230ee70915ca9f1e8c6cf4db47f191b1178d95c5d20",
 gate:"3ff61f72c72f9b3d308164c1312283a7d7429d488c67226c30598884c810424e",
 final:"6a750a4fe9e31906185208a210d4dfb9fde5601f3546796daf18cf245628f46d",
 harness:"bd94bb99ee90b669aa539e9d2d1d17e33edb95825319c2a48b5b81182643bd74",
 historicalGate:"5a0e4d67f02a020a8daee096259f74e7e956f1d556ca3818c91ee432bed25f8d"
} as const;
export const stoppedDenialAction="procurement.case.fixture_continuation_cap_denial_reconciled";
type Material={dump:Buffer;gate:Buffer;final:Buffer;harness:Buffer;historicalGate:Buffer};
const equal=(a:unknown,b:unknown)=>JSON.stringify(a)===JSON.stringify(b);
const near=(a:number,b:number)=>Math.abs(a-b)<1e-9;
const parsed=(v:string)=>JSON.parse(v);
const signature=(x:any)=>JSON.stringify([x.model,x.inputTokens,x.cachedInputTokens,x.outputTokens,Math.round(Number(x.estimatedCostUsd)*1e6)]);
/** ONLY the exact synthetic stopped acceptance receipt and immutable independent
 * cumulative gate prove the local pre-dispatch denial. No generic production
 * refund or exception-string inference. No rewriting historical receipts. */
export async function reconcileRealContinuationDeniedReservation(a:{org:string;id:string;ownerId:string;material:Material}){
 const {org,id,ownerId,material}=a;
 const u=new URL(process.env.DATABASE_URL??"invalid://missing");
 if(u.hostname!=="127.0.0.1"||!/^\/argus_vt_[0-9a-f]{12}_test_[0-9a-f]{16}$/.test(u.pathname)||process.env.DATABASE_URL!==process.env.TEST_DATABASE_URL||process.env.ARGUS_TRANSPORT!=="recording"||!process.env.NODE_OPTIONS?.includes("integration-net-fence")||process.env.ARGUS_CONTROLLED_REAL||process.env.ARGUS_CONTROLLED_GATE_DIR||process.env.ARGUS_CONTROLLED_ENV_FILE)throw Error("Exact isolated recording fixture required");
 if(Object.entries(stoppedContinuationSeals).some(([k,v])=>sha(material[k as keyof Material])!==v))return false;
 const sealed=parsed(material.final.toString("utf8")),gateText=material.gate.toString("utf8"),oldText=material.historicalGate.toString("utf8");
 if(!gateText.startsWith(oldText)||sealed.caseId!==id||sealed.dry!==false||sealed.stopped!=="Continuation count ceiling"||sealed.attemptedProviders!==18||sealed.trace?.length!==18||sealed.eventFrames?.length!==18)return false;
 const harness=material.harness.toString("utf8"),denialAnchor=harness.indexOf('stopped="Continuation count ceiling";throw Error(stopped);'),dispatchAnchor=harness.indexOf("attemptedProviders++;const response=await provider(input,init)");
 if(denialAnchor<0||dispatchAnchor<=denialAnchor)return false;
 const journal=gateText.trim().split(/\r?\n/).map(parsed),settles=journal.filter((x:any)=>x.kind==="settle"),reserves=journal.filter((x:any)=>x.kind==="reserve");
 if(journal.length!==60||settles.length!==30||reserves.length!==30||settles.filter((x:any)=>x.model==="gpt-6.2-sol").length!==25||settles.filter((x:any)=>x.model==="gpt-6.3-astra").length!==5||settles.reduce((n:number,x:any)=>n+x.retainedMicros,0)!==454879)return false;
 for(let i=0;i<30;i++){const r=journal[i*2],s=journal[i*2+1];if(r.kind!=="reserve"||s.kind!=="settle"||r.id!==s.id||r.model!==s.model||s.status!=="completed"||s.httpStatus!==200||r.retryOf!==undefined||s.retainedMicros!==s.estimatedMicros)return false;}
 if(new Set(settles.map((x:any)=>x.responseId)).size!==30||!equal(sealed.trace.map((x:any)=>x.providerId),settles.slice(12).map((x:any)=>x.responseId)))return false;
 const key="procurement.case.v2:"+id,sealedMemory=parsed(sealed.settings.find((s:any)=>s.key===key).value),deniedUsd=.048286,priorCase=.369318,settledCase=.321032;
 if(sealedMemory.calls!==26||sealedMemory.last!=="MODEL_UNCERTAIN"||sealedMemory.held!==true||sealedMemory.pending?.stage!=="MODEL_PENDING"||!near(sealedMemory.charge,priorCase)||sealed.quoteCount!==1||sealed.purchaseCount!==0||sealed.salesOrders.length!==0||sealed.billable.length!==1||sealed.quotations[0].status!=="SENT"||!near(Number(sealed.quotations[0].total),471.24)||sealed.stockReservations.length!==3||sealed.stockReservations.some((r:any)=>r.status!=="ACTIVE"))return false;
 return db.$transaction(async tx=>{
  await lockCommercialEnquiry(tx,id);
  if(!await tx.user.findFirst({where:{id:ownerId,organizationId:org,role:"OWNER",email:{endsWith:".test"}},select:{id:true}}))return false;
  const row=await tx.appSetting.findFirstOrThrow({where:{organizationId:org,key}}),m=parsed(row.value);
  const usage=await tx.aiUsage.findMany({where:{organizationId:org,enquiryId:id}}),events=await tx.sourcingEvent.findMany({where:{organizationId:org,enquiryId:id,type:{in:["PROC_CASE_MODEL_INTENT","PROC_CASE_MODEL_RESULT","PROC_CASE_MODEL_FAILURE","NATIVE_OUTBOUND_GOVERNOR_RESULT"]}}}),pe=events.map(x=>({type:x.type,...parsed(x.payloadJson)}));
  if(usage.length!==31||m.calls!==26||m.claim!==sealedMemory.claim||m.held!==true||m.pending?.stage!=="MODEL_PENDING"||!equal({...m,charge:priorCase},sealedMemory))return false;
  const denial=usage.filter(x=>x.model==="gpt-6.2-sol"&&!x.success&&x.traceId===m.claim&&x.inputTokens===0&&x.cachedInputTokens===0&&x.outputTokens===0),intents=pe.filter(x=>x.type==="PROC_CASE_MODEL_INTENT"&&x.claim===m.claim&&x.model==="gpt-6.2-sol"&&x.turn===26&&near(x.maxUsd,deniedUsd)),fail=pe.filter(x=>x.type==="PROC_CASE_MODEL_FAILURE"&&x.claim===m.claim&&x.requestedModel==="gpt-6.2-sol"&&x.code==="MODEL_CONNECTION_UNAVAILABLE"&&x.chargeReconciled===false);
  if(denial.length!==1||intents.length!==1||fail.length!==1||pe.some(x=>x.type==="PROC_CASE_MODEL_RESULT"&&x.claim===m.claim))return false;
  const charge=denial[0],success=usage.filter(x=>x.success);
  const actualSignatures=settles.map((s:any)=>signature({model:s.model,inputTokens:s.input,cachedInputTokens:s.cached,outputTokens:s.output,estimatedCostUsd:(s.input*(s.model==="gpt-6.2-sol"?2:8)+s.output*(s.model==="gpt-6.2-sol"?10:40))/1e6})).sort();
  if(!equal(success.map(signature).sort(),actualSignatures))return false;
  for(const s of settles.filter((x:any)=>x.model==="gpt-6.2-sol")){const ev=pe.filter(x=>x.type==="PROC_CASE_MODEL_RESULT"&&x.providerId===s.responseId&&x.returnedModel===s.model);if(ev.length!==1||!success.some(z=>z.traceId===ev[0].claim&&z.model===s.model&&z.inputTokens===s.input&&z.outputTokens===s.output))return false;}
  const outboundPasses=pe.filter(x=>x.type==="NATIVE_OUTBOUND_GOVERNOR_RESULT"&&x.ok===true&&x.decision==="PASS"&&x.model==="gpt-6.3-astra"&&x.usageReconciled===true);
  if(outboundPasses.length!==5||new Set(outboundPasses.map(x=>x.digest)).size!==5)return false;
  const [quote,approvals,stock,bills,orders,purchases,messages]=await Promise.all([
   tx.customerQuotation.findMany({where:{organizationId:org,enquiryId:id},include:{items:true}}),tx.approval.findMany({where:{organizationId:org,enquiryId:id}}),tx.stockReservation.findMany({where:{organizationId:org,enquiryItem:{enquiryId:id}}}),tx.billableEnquiryUsage.count({where:{organizationId:org,enquiryId:id}}),tx.salesOrder.count({where:{organizationId:org,enquiryId:id}}),tx.purchaseOrder.count({where:{organizationId:org,enquiryId:id}}),tx.sourcingMessage.findMany({where:{organizationId:org,enquiryId:id}})
  ]);
  if(quote.length!==1||quote[0].status!=="SENT"||quote[0].id!==sealed.quotations[0].id||quote[0].providerMessageId!==sealed.quotations[0].providerMessageId||quote[0].items.length!==7||!near(Number(quote[0].total),471.24)||approvals.length!==1||approvals[0].type!=="CUSTOMER_QUOTATION"||approvals[0].status!=="APPROVED"||stock.length!==3||stock.some(r=>r.status!=="ACTIVE")||bills!==1||orders!==0||purchases!==0||messages.length!==sealed.outbound.length||messages.filter(x=>x.kind==="PROCUREMENT_AGENT_BUYER"&&x.status==="RECEIVED").length!==1||messages.filter(x=>x.status==="SENT").length!==5)return false;
  if(await tx.outboundMessage.count({where:{organizationId:org,status:{in:["UNKNOWN","SENDING"]}}}))return false;
  const proof={...stoppedContinuationSeals,usageId:charge.id,claim:m.claim,originalError:"MODEL_CONNECTION_UNAVAILABLE",providerDispatch:false,historicalProviderCalls:12,continuationProviderCalls:18,actualProviderUsd:.454879,originalEstimatedUsd:deniedUsd,reconciledEstimatedUsd:0,priorCaseChargeUsd:priorCase,reconciledCaseChargeUsd:settledCase,retainedCalls:26,recordedOnly:true};
  const audit=await tx.auditLog.findMany({where:{organizationId:org,entityType:"Enquiry",entityId:id,action:stoppedDenialAction}});
  if(audit.length)return audit.length===1&&equal(parsed(audit[0].metaJson),proof)&&near(m.charge,settledCase)&&charge.estimatedCostUsd===0&&charge.error==="FIXTURE_CONFIRMED_PRE_DISPATCH_DENIAL";
  if(!near(m.charge,priorCase)||!near(Number(charge.estimatedCostUsd),deniedUsd)||charge.error!=="MODEL_CONNECTION_UNAVAILABLE")return false;
  const updated=await tx.aiUsage.updateMany({where:{id:charge.id,organizationId:org,enquiryId:id,traceId:m.claim,success:false,error:charge.error,estimatedCostUsd:deniedUsd},data:{estimatedCostUsd:0,error:"FIXTURE_CONFIRMED_PRE_DISPATCH_DENIAL"}});
  if(updated.count!==1)throw Error("EXACT_DENIAL_USAGE_CHANGED");
  await tx.appSetting.update({where:{organizationId_key:{organizationId:org,key}},data:{value:JSON.stringify({...m,charge:settledCase})}});
  await tx.auditLog.create({data:{organizationId:org,actorId:ownerId,actorLabel:"Synthetic offline reconciliation",entityType:"Enquiry",entityId:id,action:stoppedDenialAction,metaJson:JSON.stringify(proof)}});
  await tx.sourcingEvent.create({data:{organizationId:org,enquiryId:id,type:"PROC_CASE_FIXTURE_CONTINUATION_DENIAL_RECONCILED",payloadJson:JSON.stringify(proof)}});
  return true;
 });
}

