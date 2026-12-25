import {it,expect,vi} from "vitest";
import {randomUUID} from "node:crypto";
import {db} from "../src/lib/db";
import {deriveIntakePolicy} from "../src/lib/procurement/defaultIntakePolicy";
import {ingestInboundMessage,processInboundMessage} from "../src/lib/workflow/enquiry";
import {runNextJob} from "../src/lib/workflow/process";
it("retries the same elected enquiry after an absent planner credential is supplied; no legacy model, duplicate or row review",async()=>{
 expect(new URL(process.env.DATABASE_URL!).hostname).toBe("127.0.0.1");
 expect(process.env.ARGUS_TRANSPORT).toBe("recording");
 const org="org_mfbmt",sales="preflight-sales@local.invalid";
 const box=await db.mailboxConnection.create({data:{organizationId:org,address:sales,role:"SALES",provider:"GMAIL",status:"CONNECTED"}});
 const p=deriveIntakePolicy({sales,procurement:null,whatsapp:null,caseCalls:8,monthlyAed:100,research:false,outreach:false})!;
 await db.appSetting.upsert({where:{organizationId_key:{organizationId:org,key:"procurement.agent.v1"}},create:{organizationId:org,key:"procurement.agent.v1",value:JSON.stringify(p)},update:{value:JSON.stringify(p)}});
 await db.sourcingPolicy.upsert({where:{organizationId:org},create:{organizationId:org,commercialWorkflow:"OWNER_APPROVAL",sourcingMode:"LEGACY_ENQUIRY",outreachEnabled:false},update:{commercialWorkflow:"OWNER_APPROVAL",sourcingMode:"LEGACY_ENQUIRY",outreachEnabled:false,pausedAt:null}});
 try{
  for(const [k,v] of Object.entries({ARGUS_AGENT_FIRST_ENABLED:"1",ARGUS_RESPONSES_ENABLED:"1",ARGUS_RESPONSES_API_KEY:"",ARGUS_RESPONSES_MODEL:"gpt-6.2-sol",ARGUS_RESPONSES_INPUT_USD_PER_M:"2",ARGUS_RESPONSES_OUTPUT_USD_PER_M:"10",ARGUS_RESPONSES_REASONING:"low"}))vi.stubEnv(k,v);
  const wire=vi.fn(async()=>Response.json({id:"test-only-preflight",model:"gpt-6.2-sol",status:"completed",output:[{type:"function_call",name:"wait_for_case_event",call_id:"test-only-wait",arguments:JSON.stringify({dependencyId:"HOLD",wakeOn:"SAFETY_REVIEW"})}],usage:{input_tokens:3,output_tokens:2}}));vi.stubGlobal("fetch",wire);
  const m=await ingestInboundMessage({channel:"EMAIL",externalMessageId:randomUUID(),from:"new-buyer@local.invalid",to:sales,subject:"Request for quotation",body:"Please quote 12 PCS M10 bolt.",nativeSalesOrigin:{provider:"GMAIL",address:sales,connectionId:box.id}});
  const q=await processInboundMessage(m.messageId);expect(q.outcome).toBe("neutral_case_created");const enquiryId=q.enquiryId!;
  const j=await db.backgroundJob.findFirstOrThrow({where:{organizationId:org,type:"EXTRACT_ENQUIRY",payloadJson:{contains:enquiryId}}});
  const scope={organizationId:org,types:["EXTRACT_ENQUIRY"] as const};
  expect(await runNextJob("missing-key",scope)).toMatchObject({jobId:j.id,outcome:"retry"});
  expect(wire).not.toHaveBeenCalled();
  const pre=await db.sourcingEvent.findMany({where:{enquiryId,type:"PROC_CASE_MODEL_PREFLIGHT"}});expect(pre).toHaveLength(1);
  expect(JSON.parse(pre[0].payloadJson)).toMatchObject({role:"planner",codes:["SOL_CREDENTIAL_NOT_SET"],providerInvoked:false,retryOnExistingJob:true,attempt:1});
  vi.stubEnv("ARGUS_RESPONSES_API_KEY","fixture-local-only");
  await db.backgroundJob.update({where:{id:j.id},data:{runAfter:new Date(Date.now()-1000)}});
  expect(await runNextJob("fixed-key",scope)).toMatchObject({jobId:j.id,outcome:"completed"});expect(wire).toHaveBeenCalledTimes(1);
  expect(await db.backgroundJob.findUnique({where:{id:j.id}})).toMatchObject({attempts:2,status:"COMPLETED"});
  expect(await db.enquiry.count({where:{id:enquiryId}})).toBe(1);expect(await db.approval.count({where:{enquiryId}})).toBe(0);
  expect(await db.sourcingEvent.count({where:{enquiryId,type:"PROC_CASE_MODEL_RESULT"}})).toBe(1);
  expect(await db.outboundMessage.count({where:{organizationId:org}})).toBe(0);
 }finally{vi.unstubAllGlobals();vi.unstubAllEnvs();}
},90000);
