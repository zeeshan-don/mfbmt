import {expect,it,vi} from "vitest";
import {randomUUID} from "node:crypto";
import {db,rawDb} from "../src/lib/db";
import {runWithTenant} from "../src/lib/tenant";
import {deriveIntakePolicy} from "../src/lib/procurement/defaultIntakePolicy";
import {ingestInboundMessage,processInboundMessage} from "../src/lib/workflow/enquiry";
import {runNextJob} from "../src/lib/workflow/process";
import {enqueueJob} from "../src/lib/workflow/jobs";
import {getRecordedTransportMessages,resetRecordedTransportMessages} from "../src/lib/unattended/transport";

// Exact native provider-boundary behavior. Only explicit HTTP 429 permits an
// automatic retry; ambiguous responses must remain reconciled/held.
it.each(["429-recover","429-exhaust","429-revoked","429-expired","429-budget","timeout","malformed","refusal"] as const)("native planner provider-fault observation: %s",async mode=>{
 expect(new URL(process.env.DATABASE_URL!).hostname).toBe("127.0.0.1");expect(process.env.ARGUS_TRANSPORT).toBe("recording");expect(process.env.NODE_OPTIONS).toContain("integration-net-fence");
 const org=(await rawDb.organization.create({data:{name:"Native fault fixture",slug:"native-provider-fault-"+randomUUID()}})).id;
 const sales="sales@native-fault.invalid",buyer="buyer@native-fault.invalid";
 for(const [k,v] of Object.entries({ARGUS_AGENT_FIRST_ENABLED:"1",ARGUS_RESPONSES_ENABLED:"1",ARGUS_RESPONSES_API_KEY:"fixture-only",ARGUS_RESPONSES_MODEL:"gpt-6.2-sol",ARGUS_RESPONSES_INPUT_USD_PER_M:"2",ARGUS_RESPONSES_OUTPUT_USD_PER_M:"10",ARGUS_RESPONSES_REASONING:"low",ARGUS_RESPONSES_PUBLIC_SEARCH:"0",WEB_SEARCH_PROVIDER:"none"}))vi.stubEnv(k,v);
 let providerCalls=0;const wire=vi.fn(async(input:RequestInfo|URL,init?:RequestInit)=>{
  const url=new URL(typeof input==="string"||input instanceof URL?input.toString():input.url);expect(url.href).toBe("https://api.openai.com/v1/responses");expect(init?.method).toBe("POST");const request=JSON.parse(String(init?.body));expect(request.model).toBe("gpt-6.2-sol");providerCalls++;
  if(mode.startsWith("429")){
   if(providerCalls===1||mode==="429-exhaust")return Response.json({error:"recorded rate limit"},{status:429,headers:{"retry-after":"90"}});
   if(mode!=="429-recover")throw Error("Retry invoked after authority, expiry or budget changed");
   const frame=JSON.parse(request.input.findLast((v:{role?:string;content?:string})=>v.role==="user"&&v.content?.startsWith('{"task"')).content),e=frame.events[0];
   const name=providerCalls===2?"request_read_request":"wait_for_case_event",args=providerCalls===2?{caseEventId:e.id,caseSourceVersion:e.version}:{dependencyId:"HOLD",wakeOn:"SAFETY_REVIEW"};
   expect(request.tools.some((t:{name:string})=>t.name===name)).toBe(true);
   return Response.json({id:"recorded-recovered-"+providerCalls,model:"gpt-6.2-sol",status:"completed",output:[{type:"function_call",name,arguments:JSON.stringify(args),call_id:"call-"+providerCalls}],usage:{input_tokens:4,output_tokens:2}});
  }
  if(providerCalls>1)throw Error("Unexpected repeated provider request during a held fault");
  if(mode==="timeout")throw new DOMException("recorded fixture timeout","TimeoutError");
  if(mode==="malformed")return new Response("{",{status:200});
  return Response.json({id:"recorded-refusal",model:"gpt-6.2-sol",status:"completed",output:[{type:"message",id:"refused",role:"assistant",content:[{type:"refusal",refusal:"Recorded refusal"}]}],usage:{input_tokens:4,output_tokens:2}});
 });vi.stubGlobal("fetch",wire);resetRecordedTransportMessages();
 try{await runWithTenant({organizationId:org,source:"test"},async()=>{
  const box=await db.mailboxConnection.create({data:{organizationId:org,address:sales,role:"SALES",provider:"GMAIL",status:"CONNECTED"}});
  const p=deriveIntakePolicy({sales,procurement:null,whatsapp:null,caseCalls:8,monthlyAed:100,research:false,outreach:false})!;
  await db.appSetting.create({data:{organizationId:org,key:"procurement.agent.v1",value:JSON.stringify(p)}});
  await db.sourcingPolicy.create({data:{organizationId:org,commercialWorkflow:"OWNER_APPROVAL",sourcingMode:"LEGACY_ENQUIRY",outreachEnabled:false}});
  const m=await ingestInboundMessage({channel:"EMAIL",externalMessageId:randomUUID(),from:buyer,to:sales,subject:"Request for quotation",body:"Please quote 12 PCS M10 bolt.",nativeSalesOrigin:{provider:"GMAIL",address:sales,connectionId:box.id}});
  const admitted=await processInboundMessage(m.messageId);expect(admitted.outcome).toBe("neutral_case_created");const enquiryId=admitted.enquiryId!;
  const scope={organizationId:org,types:["EXTRACT_ENQUIRY"] as const};
  const j=await db.backgroundJob.findFirstOrThrow({where:{organizationId:org,type:"EXTRACT_ENQUIRY",payloadJson:{contains:enquiryId}}});
  const first=await runNextJob("native-fault-original",scope),state=()=>db.appSetting.findFirstOrThrow({where:{organizationId:org,key:"procurement.case.v2:"+enquiryId}}).then(r=>JSON.parse(r.value));
  expect(providerCalls).toBe(1);const before=await state();
  if(mode.startsWith("429")){
   expect(first).toMatchObject({jobId:j.id,outcome:"retry"});expect(before).toMatchObject({last:"CASE_MODEL_RATE_LIMIT_RETRY",calls:1,modelRateLimit:{failures:1,jobId:j.id}});expect(before.held).not.toBe(true);expect(before.claim).toBeUndefined();expect(before.pending).toBeUndefined();
   const due=await db.backgroundJob.findUniqueOrThrow({where:{id:j.id}});expect(due.status).toBe("QUEUED");expect(due.runAfter.valueOf()-Date.now()).toBeGreaterThan(80000);
   const charge=await db.aiUsage.findFirstOrThrow({where:{organizationId:org,enquiryId}});expect(charge).toMatchObject({success:false,error:"MODEL_TEMPORARILY_UNAVAILABLE",inputTokens:0,outputTokens:0});expect(Number(charge.estimatedCostUsd)).toBeCloseTo(before.charge,8);
   const failures=await db.sourcingEvent.findMany({where:{organizationId:org,enquiryId,type:"PROC_CASE_MODEL_FAILURE"}});expect(failures).toHaveLength(1);expect(JSON.parse(failures[0].payloadJson)).toMatchObject({code:"MODEL_TEMPORARILY_UNAVAILABLE",httpStatus:429,chargeReconciled:false});
   // Duplicate queue IDs and ordinary early polling cannot bypass cooldown.
   const dup=await enqueueJob({type:"EXTRACT_ENQUIRY",payload:{enquiryId},idempotencyKey:"attempt-to-bypass-cooldown:"+enquiryId});expect(await runNextJob("duplicate-before-cooldown",scope)).toMatchObject({jobId:dup.id,outcome:"completed"});expect(providerCalls).toBe(1);expect((await runNextJob("early-original",scope)).ran).toBe(false);
   if(mode==="429-revoked")await db.appSetting.update({where:{organizationId_key:{organizationId:org,key:"procurement.agent.v1"}},data:{value:JSON.stringify({...p,allowSalesText:false})}});
   if(mode==="429-budget")await db.appSetting.upsert({where:{organizationId_key:{organizationId:org,key:"commercial.limits"}},create:{organizationId:org,key:"commercial.limits",value:JSON.stringify({monthlyAiBudgetAed:0})},update:{value:JSON.stringify({monthlyAiBudgetAed:0})}});
   const nativeNow=Date.now.bind(Date);let simulated=mode==="429-expired"?before.modelRateLimit.expiresAt+1:before.modelRateLimit.notBefore+1000;
   const clock=vi.spyOn(Date,"now").mockImplementation(()=>Math.max(nativeNow(),simulated));
   let resumed;try{
    await db.backgroundJob.update({where:{id:j.id},data:{runAfter:new Date(0)}});resumed=await runNextJob("fresh-after-provider-cooldown",scope);
    if(mode==="429-exhaust"){
     expect(resumed).toMatchObject({jobId:j.id,outcome:"retry"});expect(providerCalls).toBe(2);const checkpoint=await state();expect(checkpoint.modelRateLimit.failures).toBe(2);
     simulated=checkpoint.modelRateLimit.notBefore+1000;await db.backgroundJob.update({where:{id:j.id},data:{runAfter:new Date(0)}});resumed=await runNextJob("fresh-final-rate-limit",scope);
    }
   }finally{clock.mockRestore();}
   const end=await state(),allUsage=await db.aiUsage.findMany({where:{organizationId:org,enquiryId}});
   if(mode==="429-recover"){
    expect(resumed).toMatchObject({jobId:j.id,outcome:"completed"});expect(providerCalls).toBe(3);expect(end).toMatchObject({last:"SAFETY_REVIEW_REQUIRED",calls:3,modelRateLimit:{failures:1}});expect(end.modelRateLimit.jobId).toBeUndefined();expect(end.history.filter((h:{code:string})=>h.code==="CURRENT_REQUEST")).toHaveLength(1);expect(allUsage).toHaveLength(3);
   }else if(mode==="429-exhaust"){
    expect(resumed).toMatchObject({jobId:j.id,outcome:"failed"});expect(providerCalls).toBe(3);expect(end).toMatchObject({last:"CASE_MODEL_RATE_LIMIT_EXHAUSTED",modelRateLimit:{failures:3,exhausted:true}});expect(allUsage).toHaveLength(3);expect(allUsage.every(u=>u.error==="MODEL_TEMPORARILY_UNAVAILABLE")).toBe(true);expect(await db.backgroundJob.findUniqueOrThrow({where:{id:j.id}})).toMatchObject({status:"FAILED",attempts:3});const e=await enqueueJob({type:"EXTRACT_ENQUIRY",payload:{enquiryId},idempotencyKey:"after-circuit-open:"+enquiryId});expect(await runNextJob("after-circuit-open",scope)).toMatchObject({jobId:e.id,outcome:"completed"});expect(providerCalls).toBe(3);
   }else if(mode==="429-budget"){
    expect(resumed).toMatchObject({jobId:j.id,outcome:"retry"});expect(providerCalls).toBe(1);expect(end.last).toBe("CASE_BUDGET_WAIT");expect(allUsage).toHaveLength(1);
   }else{
    expect(resumed).toMatchObject({jobId:j.id,outcome:"completed"});expect(providerCalls).toBe(1);expect(end).toMatchObject({last:"CASE_MODEL_RATE_LIMIT_SCOPE_CHANGED_OR_EXPIRED",modelRateLimit:{failures:1,exhausted:true}});expect(allUsage).toHaveLength(1);
   }
   expect(Number(end.charge)).toBeCloseTo(allUsage.reduce((n,u)=>n+Number(u.estimatedCostUsd),0),8);
   console.log("NATIVE_RATE_LIMIT_RECEIPT "+JSON.stringify({mode,first:first.outcome,resumed:resumed?.outcome,providerCalls,last:end.last,failures:end.modelRateLimit.failures,usage:allUsage.length,outbound:0}));
  }else{
  expect(first).toMatchObject({jobId:j.id,outcome:"completed"});
  const failure=mode==="timeout"?"MODEL_CONNECTION_UNAVAILABLE":mode==="malformed"?"MODEL_RESPONSE_INVALID":"MODEL_REFUSED";
  const usage=await db.aiUsage.findMany({where:{organizationId:org,enquiryId}});expect(usage).toHaveLength(1);expect(usage[0]).toMatchObject({model:"gpt-6.2-sol",success:false,error:failure});expect(Number(usage[0].estimatedCostUsd)).toBeGreaterThan(0);
  if(mode==="refusal"){
   expect(before.last).toBe("NO_ACTION");expect(before.held).not.toBe(true);expect(usage[0]).toMatchObject({inputTokens:4,outputTokens:2});
   const results=await db.sourcingEvent.findMany({where:{organizationId:org,enquiryId,type:"PROC_CASE_MODEL_RESULT"}});expect(results).toHaveLength(1);expect(JSON.parse(results[0].payloadJson)).toMatchObject({issue:"MODEL_REFUSED",returnedModel:"gpt-6.2-sol"});
  }else{
   expect(before).toMatchObject({last:"MODEL_UNCERTAIN",held:true,calls:1,pending:{stage:"MODEL_PENDING"}});expect(Number(usage[0].estimatedCostUsd)).toBeCloseTo(before.charge,8);expect(usage[0]).toMatchObject({inputTokens:0,outputTokens:0});
   const failures=await db.sourcingEvent.findMany({where:{organizationId:org,enquiryId,type:"PROC_CASE_MODEL_FAILURE"}});expect(failures).toHaveLength(1);expect(JSON.parse(failures[0].payloadJson)).toMatchObject({code:failure,chargeReconciled:false});
   // Reawaken through the normal leased worker, not by resetting internal state.
   const fresh=await enqueueJob({type:"EXTRACT_ENQUIRY",payload:{enquiryId},idempotencyKey:"fault-redelivery:"+enquiryId});expect(await runNextJob("native-fault-fresh-worker",scope)).toMatchObject({jobId:fresh.id,outcome:"completed"});expect(providerCalls).toBe(1);expect(await state()).toEqual(before);
  }
  expect(await db.backgroundJob.count({where:{organizationId:org,status:"QUEUED",type:"EXTRACT_ENQUIRY"}})).toBe(0);
  expect(await db.aiUsage.count({where:{organizationId:org,enquiryId}})).toBe(1);
  console.log("NATIVE_PROVIDER_FAULT_RECEIPT "+JSON.stringify({mode,first:first.outcome,providerCalls,last:before.last,held:!!before.held,usage:{error:usage[0].error,reservedUsd:usage[0].estimatedCostUsd},queuedRetries:0,outbound:0}));}
  expect(await db.enquiry.count({where:{organizationId:org}})).toBe(1);expect(await db.enquiryItem.count({where:{organizationId:org,enquiryId}})).toBe(0);
  expect(await db.sourcingMessage.count({where:{organizationId:org}})).toBe(0);expect(await db.outboundMessage.count({where:{organizationId:org}})).toBe(0);expect(await db.approval.count({where:{organizationId:org}})).toBe(0);expect(await db.customerQuotation.count({where:{organizationId:org}})).toBe(0);expect(await db.purchaseOrder.count({where:{organizationId:org}})).toBe(0);expect(getRecordedTransportMessages()).toHaveLength(0);
 });}finally{vi.unstubAllGlobals();vi.unstubAllEnvs();}
},90000);
