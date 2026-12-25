import {randomUUID} from "node:crypto";
import {expect,it,vi} from "vitest";
import {db,rawDb} from "../src/lib/db";
import {runWithTenant} from "../src/lib/tenant";
import {deriveIntakePolicy} from "../src/lib/procurement/defaultIntakePolicy";
import {ingestInboundMessage,processInboundMessage} from "../src/lib/workflow/enquiry";
import {runNextJob} from "../src/lib/workflow/process";

it("native Sales list/automated headers classify actual demand and irrelevant mail without operational authority",async()=>{
 expect(new URL(process.env.DATABASE_URL!).hostname).toBe("127.0.0.1");expect(process.env.ARGUS_TRANSPORT).toBe("recording");expect(process.env.NODE_OPTIONS).toContain("integration-net-fence");
 const org=(await rawDb.organization.create({data:{name:"Header intake fixture",slug:"header-intake-"+randomUUID()}})).id,sales="sales@fixture.invalid";
 const demand="Please quote the following item.\n1. M6 hex nut DIN 934 zinc-plated steel - 10 PCS",irrelevant="Monthly newsletter: office hours and general company update. No request for quotation.",calls:string[]=[];let phase:"demand"|"irrelevant"="demand",turn=0;
 for(const [k,v] of Object.entries({ARGUS_AGENT_FIRST_ENABLED:"1",ARGUS_RESPONSES_ENABLED:"1",ARGUS_RESPONSES_MODEL:"gpt-6.2-sol",ARGUS_RESPONSES_API_KEY:"fixture-only",ARGUS_RESPONSES_INPUT_USD_PER_M:"2",ARGUS_RESPONSES_OUTPUT_USD_PER_M:"10",ARGUS_RESPONSES_MAX_CALLS:"24",WEB_SEARCH_PROVIDER:"none"}))vi.stubEnv(k,v);
 vi.stubGlobal("fetch",async(url:unknown,init?:RequestInit)=>{
  expect(String(url)).toBe("https://api.openai.com/v1/responses");const q=JSON.parse(String(init?.body));expect(q.model).toBe("gpt-6.2-sol");
  const f=JSON.parse(q.input.filter((v:{role?:string;content?:string})=>v.role==="user"&&v.content?.startsWith('{"task"')).at(-1).content),e=f.events[0];expect(f.facts.headerContentOnly).toBe(true);expect(f.facts.pausedIntake).toBe(false);
  expect(q.tools.every((t:{name:string})=>["request_read_request","request_record_case_disposition","request_save_extracted_demand","wait_for_case_event"].includes(t.name))).toBe(true);
  const next=["request_read_request","request_record_case_disposition","request_save_extracted_demand"][turn++];expect(q.tools.some((t:{name:string})=>t.name===next)).toBe(true);
  const args:Record<string,unknown>={caseEventId:e.id,caseSourceVersion:e.version};if(next==="request_record_case_disposition")Object.assign(args,{disposition:phase==="demand"?"DEMAND":"NON_DEMAND",sourceQuote:phase==="demand"?"Please quote the following item.":irrelevant});
  if(next==="request_save_extracted_demand")Object.assign(args,{sourceId:e.id,sourceVersion:e.version,rows:[{sourceLine:2,description:"M6 hex nut DIN 934 zinc-plated steel",quantityText:"10",unitText:"PCS"}]});
  calls.push(next);return Response.json({id:randomUUID(),model:q.model,status:"completed",output:[{type:"function_call",name:next,arguments:JSON.stringify(args),call_id:randomUUID()}],usage:{input_tokens:1,output_tokens:1}});
 });
 try{await runWithTenant({organizationId:org,source:"test"},async()=>{
  const box=await db.mailboxConnection.create({data:{organizationId:org,provider:"GMAIL",role:"SALES",status:"CONNECTED",address:sales}});
  const p={...deriveIntakePolicy({sales,procurement:null,whatsapp:null,caseCalls:24,monthlyAed:30,research:true,outreach:false})!,agentFirst:{enabled:true,maxCalls:24,maxUsd:.75},allowCommercialData:true};await db.appSetting.create({data:{organizationId:org,key:"procurement.agent.v1",value:JSON.stringify(p)}});
  await db.sourcingPolicy.create({data:{organizationId:org,commercialWorkflow:"OWNER_APPROVAL",outreachEnabled:false}});
  const ingest=(body:string,headers:Record<string,string>)=>ingestInboundMessage({channel:"EMAIL",externalMessageId:randomUUID(),from:randomUUID()+"@first-contact.invalid",to:sales,subject:"Business update",body,headers,nativeSalesOrigin:{provider:"GMAIL",address:sales,connectionId:box.id}});
  const msg=await ingest(demand,{"Auto-Submitted":"auto-generated"}),first=await processInboundMessage(msg.messageId);expect(first.outcome).toBe("neutral_case_created");const id=first.enquiryId!;
  expect((await runNextJob("header-first-worker",{organizationId:org,types:["EXTRACT_ENQUIRY"]})).outcome).toBe("completed");expect(calls).toEqual(["request_read_request","request_record_case_disposition","request_save_extracted_demand"]);
  const rows=await db.enquiryItem.findMany({where:{organizationId:org,enquiryId:id}});expect(rows).toHaveLength(1);expect(rows[0]).toMatchObject({description:"M6 hex nut DIN 934 zinc-plated steel",quantity:10,unit:"pcs",inventoryCheckedAt:null});expect((await db.enquiry.findFirstOrThrow({where:{organizationId:org,id}})).customerEmail).toBeNull();
  expect((await db.message.findFirstOrThrow({where:{organizationId:org,id:msg.messageId}}))).toMatchObject({classification:"RFQ",processingStatus:"PROCESSED"});const billed=await db.billableEnquiryUsage.count({where:{organizationId:org}});
  phase="irrelevant";turn=0;const other=await ingest(irrelevant,{"List-Unsubscribe":"<mailto:unsubscribe@fixture.invalid>"}),next=await processInboundMessage(other.messageId);expect(next.outcome).toBe("neutral_case_created");
  expect((await runNextJob("header-irrelevant-worker",{organizationId:org,types:["EXTRACT_ENQUIRY"]})).outcome).toBe("completed");expect(calls.slice(3)).toEqual(["request_read_request","request_record_case_disposition"]);
  expect(await db.enquiry.findFirstOrThrow({where:{organizationId:org,id:next.enquiryId}})).toMatchObject({status:"IGNORED",classification:"BUSINESS_OTHER"});expect(await db.billableEnquiryUsage.count({where:{organizationId:org}})).toBe(billed);
  const bad=await ingest(demand,{"Auto-Submitted":"auto-generated","Authentication-Results":"fixture; dkim=fail"});expect((await processInboundMessage(bad.messageId)).outcome).toBe("agent_source_held");
  expect(await db.sourcingMessage.count({where:{organizationId:org}})).toBe(0);expect(await db.outboundMessage.count({where:{organizationId:org}})).toBe(0);expect(await db.approval.count({where:{organizationId:org}})).toBe(0);expect(await db.purchaseOrder.count({where:{organizationId:org}})).toBe(0);
  console.log("NATIVE_HEADER_CONTENT_RECEIPT "+JSON.stringify({genuineRows:1,irrelevantIgnored:true,irrelevantUnbilled:true,authenticationFailureHeld:true,inventoryChecked:false,externalEffects:0}));
 });}finally{vi.unstubAllGlobals();vi.unstubAllEnvs();await rawDb.$disconnect();}
},90000);
