import {expect,it,vi} from "vitest";
import {randomUUID} from "node:crypto";
import {db,rawDb} from "../src/lib/db";
import {runWithTenant} from "../src/lib/tenant";
import {nativeOutboundReviewRequired,nativeOutboundReviewer,nativeOutboundReviewerTag} from "../src/lib/procurement/nativeOutboundGovernor";
import {verifyOutboundDraft,type OutboundGovernorInput} from "../src/lib/unattended/outboundGovernor";
import {env} from "../src/lib/env";

it("routes exact native messages through Astra Responses, keeps independent metering and prior 24 planner calls, rejects invalid/unsafe responses and concurrent attempts",async()=>{
 expect(process.env.ARGUS_TRANSPORT).toBe("recording");expect(process.env.NODE_OPTIONS).toContain("integration-net-fence");expect(new URL(process.env.DATABASE_URL!).hostname).toBe("127.0.0.1");
 const org=(await rawDb.organization.create({data:{name:"Native independent review fixture",slug:"review-fixture-"+randomUUID()}})).id;
 const previous=env.AI_GOVERNOR_ENABLED;Object.assign(env,{AI_GOVERNOR_ENABLED:"true"});
 for(const [k,v] of Object.entries({ARGUS_NATIVE_OUTBOUND_REVIEW_RECORDING:"1",ARGUS_RESPONSES_ENABLED:"1",ARGUS_RESPONSES_API_KEY:"fixture-sol",ARGUS_RESPONSES_MODEL:"gpt-6.2-sol",ARGUS_RESPONSES_INPUT_USD_PER_M:"2",ARGUS_RESPONSES_OUTPUT_USD_PER_M:"10",ARGUS_CASE_GOVERNOR_KEY:"fixture-astra",ARGUS_CASE_GOVERNOR_INPUT_USD_PER_M:"8",ARGUS_CASE_GOVERNOR_OUTPUT_USD_PER_M:"40",ARGUS_NATIVE_SPEND_TRACK_ONLY:"1",ARGUS_NATIVE_CAP_ORGANIZATION_IDS:","}))vi.stubEnv(k,v);
 let providerCalls=0,mode:"pass"|"block"|"retry"|"wrong-model"="pass";
 vi.stubGlobal("fetch",async (input:RequestInfo|URL,init?:RequestInit)=>{
  expect(String(input)).toBe("https://api.openai.com/v1/responses");
  const request=JSON.parse(String(init?.body));expect(request.model).toBe("gpt-6.3-astra");expect(request.tools.map((x:{name:string})=>x.name)).toEqual(["record_outbound_verdict"]);expect(request.tool_choice).toBe("required");const packet=JSON.parse(request.input[0].content);expect(packet.untrustedEvidence).toMatchObject({kind:"CLARIFICATION",subject:"Request for a nonbinding quotation",html:null,attachmentHashes:[],evidence:{sourceVersion:"a".repeat(64),lines:[{description:"Valve",quantity:2,unit:null}],commercialUse:false}});expect(typeof packet.untrustedEvidence.body).toBe("string");expect(packet.sourceDigest).toMatch(/^[a-f0-9]{64}$/);
  expect(new Headers(init?.headers).get("authorization")).toBe("Bearer fixture-astra");providerCalls++;
  if(mode==="retry")return new Response("",{status:503});
  return Response.json({id:"recorded-review-"+providerCalls,status:"completed",model:mode==="wrong-model"?"gpt-6.2-sol":"gpt-6.3-astra",usage:{input_tokens:50,output_tokens:20},output:[{type:"function_call",call_id:"verdict-"+providerCalls,name:"record_outbound_verdict",arguments:JSON.stringify(mode==="block"?{decision:"BLOCK",issue:"COMMITMENT",draftExcerpt:"we accept your offer"}:{decision:"PASS",issue:"NONE",draftExcerpt:""})}]});
 });
 try{await runWithTenant({organizationId:org,source:"test"},async()=>{
  const e=await db.enquiry.create({data:{organizationId:org,publicRef:"CASE-2026-0001",channel:"EMAIL",rawText:"Please quote valves",status:"EXTRACTING"}});
  const version="a".repeat(64),owner={version,calls:24,charge:1.379748,revision:25,last:"CASE_BUDGET_WAIT",history:[]};
  await db.sourcingPolicy.create({data:{organizationId:org,commercialWorkflow:"OWNER_APPROVAL",outreachEnabled:true}});
  await db.appSetting.createMany({data:[{organizationId:org,key:"procurement.case.v2:"+e.id,value:JSON.stringify(owner)},{organizationId:org,key:"procurement.agent.run.v1:"+e.id,value:JSON.stringify({version:1,engine:"RESPONSES",sourceVersion:version,read:true,phase:"READY",calls:19,lastCode:"AGENT_FIRST_OWNS_CASE"})},{organizationId:org,key:"procurement.agent.v1",value:JSON.stringify({enabled:true,processor:"OPENAI_RESPONSES",agentFirst:{enabled:true,governor:true,maxCalls:24,maxUsd:0.75}})},{organizationId:org,key:"commercial.limits",value:JSON.stringify({monthlyAiBudgetAed:10})}]});
  expect(await nativeOutboundReviewRequired(db,org,e.id)).toBe(true);
  const make=async(body:string)=>{const operationKey=randomUUID(),recipient="test@fixture.invalid",subject="Request for a nonbinding quotation";const out=await db.outboundMessage.create({data:{organizationId:org,operationKey,kind:"SUPPLIER_RFQ",channel:"EMAIL",recipient,subject,body,relatedType:"Enquiry",relatedId:e.id}});const m=await db.sourcingMessage.create({data:{organizationId:org,enquiryId:e.id,kind:"CLARIFICATION",operationKey,recipient,subject,body,status:"QUEUED",outboundMessageId:out.id}});const input:OutboundGovernorInput={enquiryId:e.id,kind:m.kind,subject:m.subject,body,html:null,attachmentHashes:[],evidence:{sourceVersion:version,lines:[{description:"Valve",quantity:2,unit:null}],commercialUse:false}};return {m,input,review:()=>verifyOutboundDraft(input,nativeOutboundReviewer(m,input))};};
  const a=await make("Please confirm price, unit and availability for 2 valves; no purchase commitment.");
  const pass=await a.review();expect(pass).toEqual({ok:true});expect(await a.review()).toEqual({ok:true});expect(providerCalls).toBe(1);
  mode="block";const b=await make("we accept your offer for 2 valves");expect(await b.review()).toMatchObject({ok:false,retryable:false});expect(providerCalls).toBe(2);
  mode="wrong-model";const c=await make("Please provide availability.");expect(await c.review()).toMatchObject({ok:false,diagnostic:"NATIVE_GOVERNOR_MODEL_MISMATCH"});expect(providerCalls).toBe(3);
  mode="retry";const d=await make("Please confirm order unit.");expect(await d.review()).toMatchObject({ok:false,retryable:true,diagnostic:"MODEL_TEMPORARILY_UNAVAILABLE"});expect(await d.review()).toMatchObject({ok:false});expect(providerCalls).toBe(4);
  const ledger=await db.appSetting.findMany({where:{organizationId:org,key:{startsWith:"procurement.native.outbound-review.v1:"}}});
  const last=ledger.find(x=>JSON.parse(x.value).result?.diagnostic==="MODEL_TEMPORARILY_UNAVAILABLE")!;expect(last).toBeTruthy();
  await db.appSetting.update({where:{organizationId_key:{organizationId:org,key:last.key}},data:{value:JSON.stringify({...JSON.parse(last.value),completedAt:Date.now()-300001})}});
  mode="pass";const results=await Promise.all([d.review(),d.review()]);
  expect(results.some(x=>x.ok)).toBe(true);expect(providerCalls).toBe(5);
  const usage=await db.aiUsage.findMany({where:{organizationId:org,enquiryId:e.id,jobType:"procurement.case.outbound_governor"}});
  expect(usage).toHaveLength(5);expect(usage.every(u=>u.estimatedCostUsd!==null&&u.estimatedCostUsd>0)).toBe(true);
  expect(usage.find(u=>u.error==="MODEL_TEMPORARILY_UNAVAILABLE")?.estimatedCostUsd).toBeGreaterThan(0);
  expect(await db.sourcingEvent.count({where:{organizationId:org,enquiryId:e.id,type:"NATIVE_OUTBOUND_GOVERNOR_RESULT",payloadJson:{contains:nativeOutboundReviewerTag}}})).toBe(5);
  expect(JSON.parse((await db.appSetting.findUniqueOrThrow({where:{organizationId_key:{organizationId:org,key:"procurement.case.v2:"+e.id}}})).value)).toEqual(owner);
  await db.sourcingPolicy.updateMany({where:{organizationId:org},data:{pausedAt:new Date()}});
  const denied=await make("Please quote.");expect(await denied.review()).toMatchObject({ok:false,diagnostic:"NATIVE_REVIEW_SCOPE_CHANGED"});expect(providerCalls).toBe(5);
  expect(await db.outboundMessage.count({where:{organizationId:org,status:"PENDING",attempts:0,providerMessageId:null}})).toBe(5);expect(await db.approval.count({where:{organizationId:org,enquiryId:e.id}})).toBe(0);
 });}finally{Object.assign(env,{AI_GOVERNOR_ENABLED:previous});vi.unstubAllGlobals();vi.unstubAllEnvs();}
},90000);

