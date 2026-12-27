import {randomUUID} from "node:crypto";
import {expect,it,vi} from "vitest";
import {db,rawDb} from "../src/lib/db";
import {runWithTenant} from "../src/lib/tenant";
import {deriveIntakePolicy} from "../src/lib/procurement/defaultIntakePolicy";
import {ingestInboundMessage,processInboundMessage} from "../src/lib/workflow/enquiry";
import {runNextJob} from "../src/lib/workflow/process";
import {procurementWorkListScope} from "../src/lib/enquiries/procurementListScope";

it("classifies ordinary multi-table layout mail and recovers a parked newsletter without hiding genuine first-contact requests",async()=>{
 expect(new URL(process.env.DATABASE_URL!).hostname).toBe("127.0.0.1");expect(process.env.ARGUS_TRANSPORT).toBe("recording");expect(process.env.NODE_OPTIONS).toContain("integration-net-fence");
 const org=(await rawDb.organization.create({data:{name:"Layout intake fixture",slug:"layout-intake-"+randomUUID()}})).id,sales="sales@fixture.invalid";
 const table="<table><tr><th>Info</th><th>Status</th></tr><tr><td>Account</td><td>Ready</td></tr></table><table><tr><th>News</th><th>Details</th></tr><tr><td>Update</td><td>Available</td></tr></table>";
 const flat="\nInfo Status\nAccount Ready\nNews Details\nUpdate Available";
 const ordinary="Your account statement is available.",promo="Our monthly promotions newsletter is ready.",possible="Please quote our requirements in these tables.",rfq="Please quote the following item.\n1. M6 hex nut DIN 934 - 10 PCS";
 let firstLine="",kind:"other"|"mixed"|"demand"="other",turn=0;const calls:string[]=[];
 for(const [k,v] of Object.entries({ARGUS_AGENT_FIRST_ENABLED:"1",ARGUS_RESPONSES_ENABLED:"1",ARGUS_RESPONSES_MODEL:"gpt-6.2-sol",ARGUS_RESPONSES_API_KEY:"fixture-only",ARGUS_RESPONSES_INPUT_USD_PER_M:"2",ARGUS_RESPONSES_OUTPUT_USD_PER_M:"10",ARGUS_RESPONSES_MAX_CALLS:"24",WEB_SEARCH_PROVIDER:"none"}))vi.stubEnv(k,v);
 vi.stubGlobal("fetch",async(url:unknown,init?:RequestInit)=>{
  expect(String(url)).toBe("https://api.openai.com/v1/responses");const q=JSON.parse(String(init?.body));expect(q.model).toBe("gpt-6.2-sol");
  const f=JSON.parse(q.input.filter((v:{role?:string;content?:string})=>v.role==="user"&&v.content?.startsWith('{"task"')).at(-1).content),e=f.events[0],next=["request_read_request","request_record_case_disposition","request_save_extracted_demand","request_get_inventory_coverage","wait_for_case_event"][turn++];
  if(kind!=="demand"){expect(f.facts.layoutContentOnly).toBe(true);expect(q.tools.every((t:{name:string})=>["request_read_request","request_record_case_disposition","wait_for_case_event"].includes(t.name))).toBe(true);}
  const args:Record<string,unknown>={caseEventId:e.id,caseSourceVersion:e.version};
  if(next==="request_record_case_disposition")Object.assign(args,{disposition:kind==="other"?"NON_DEMAND":"DEMAND",sourceQuote:firstLine});
  if(next==="request_save_extracted_demand")Object.assign(args,{sourceId:e.id,sourceVersion:e.version,rows:[{sourceLine:2,description:"M6 hex nut DIN 934",quantityText:"10",unitText:"PCS"}]});
  if(next==="request_get_inventory_coverage")Object.assign(args,{lineIds:f.facts.stockRows.map((r:{lineId:string})=>r.lineId)});
  if(next==="wait_for_case_event"){for(const k of Object.keys(args))delete args[k];Object.assign(args,{dependencyId:"HOLD",wakeOn:"SAFETY_REVIEW"});}
  calls.push(next);return Response.json({id:"layout-"+randomUUID(),model:q.model,status:"completed",output:[{type:"function_call",name:next,arguments:JSON.stringify(args),call_id:randomUUID()}],usage:{input_tokens:1,output_tokens:1}});
 });
 try{await runWithTenant({organizationId:org,source:"test"},async()=>{
  const box=await db.mailboxConnection.create({data:{organizationId:org,provider:"GMAIL",role:"SALES",status:"CONNECTED",address:sales}});
  const p=deriveIntakePolicy({sales,procurement:null,whatsapp:null,caseCalls:24,monthlyAed:30,research:false,outreach:false})!;
  await db.appSetting.create({data:{organizationId:org,key:"procurement.agent.v1",value:JSON.stringify(p)}});
  await db.sourcingPolicy.create({data:{organizationId:org,commercialWorkflow:"OWNER_APPROVAL",outreachEnabled:false}});
  const intake=async(line:string,layout:boolean,headers:Record<string,string>={})=>{
   const input=await ingestInboundMessage({channel:"EMAIL",externalMessageId:randomUUID(),from:randomUUID()+"@new-first-contact.invalid",to:sales,subject:"Business update",body:layout?line+flat:line,...(layout?{bodyHtml:"<html><body><p>"+line+"</p>"+table+"</body></html>"}:{}),headers,nativeSalesOrigin:{provider:"GMAIL",address:sales,connectionId:box.id}});
   const msg=await db.message.findUniqueOrThrow({where:{id:input.messageId}});if(layout)expect(JSON.parse(msg.bodyTablesJson!)).toHaveLength(2);
   const r=await processInboundMessage(input.messageId);expect(r.outcome).toBe("neutral_case_created");return {id:r.enquiryId!,msg};
  };
  const run=async(line:string,k:typeof kind)=>{firstLine=line;kind=k;turn=0;const j=await runNextJob("layout-"+randomUUID(),{organizationId:org,types:["EXTRACT_ENQUIRY"]});expect(j.outcome).toBe("completed");};
  const a=await intake(ordinary,true);await run(ordinary,"other");
  const b=await intake(promo,true,{"List-Unsubscribe":"<mailto:unsubscribe@fixture.invalid>"});
  const old=await db.backgroundJob.findUniqueOrThrow({where:{organizationId_idempotencyKey:{organizationId:org,idempotencyKey:"neutral-case:"+b.msg.id}}});
  await db.backgroundJob.update({where:{id:old.id},data:{status:"COMPLETED",attempts:1,progress:"Unified procurement case parked: AUTHORIZED_NEUTRAL_SOURCE_REQUIRED"}});
  await run(promo,"other");
  expect(await db.backgroundJob.count({where:{organizationId:org,idempotencyKey:"neutral-layout-recovery:v1:"+old.id}})).toBe(1);
  expect((await runNextJob("layout-idle",{organizationId:org,types:["EXTRACT_ENQUIRY"]})).ran).toBe(false);
  const c=await intake(possible,true);await run(possible,"mixed");
  const genuine=await intake(rfq,false);await run(rfq.split("\n")[0],"demand");
  const list=await db.enquiry.findMany({where:{organizationId:org,...procurementWorkListScope},select:{id:true}});
  expect(list.map(x=>x.id).sort()).toEqual([c.id,genuine.id].sort());
  for(const non of [a,b]){
   expect(await db.enquiry.findUniqueOrThrow({where:{id:non.id},select:{classification:true,status:true}})).toEqual({classification:"BUSINESS_OTHER",status:"IGNORED"});
   const saved=await db.message.findUniqueOrThrow({where:{id:non.msg.id}});expect(saved.body).toBe(non.msg.body);expect(saved.bodyRetained).toBe(true);expect(saved.bodyTablesJson).toBe(non.msg.bodyTablesJson);expect(saved.processingStatus).toBe("PROCESSED");
   expect(await db.billableEnquiryUsage.count({where:{organizationId:org,enquiryId:non.id}})).toBe(0);
   expect(await db.enquiryItem.count({where:{organizationId:org,enquiryId:non.id}})).toBe(0);
  }
  expect(await db.enquiry.findUniqueOrThrow({where:{id:c.id},select:{status:true}})).toEqual({status:"NEEDS_REVIEW"});expect(await db.enquiryItem.count({where:{organizationId:org,enquiryId:c.id}})).toBe(0);
  const items=await db.enquiryItem.findMany({where:{organizationId:org,enquiryId:genuine.id}});expect(items).toHaveLength(1);expect(items[0]).toMatchObject({description:"M6 hex nut DIN 934",quantity:10,unit:"pcs"});
  expect(await db.sourcingMessage.count({where:{organizationId:org}})).toBe(0);expect(await db.outboundMessage.count({where:{organizationId:org}})).toBe(0);expect(await db.customerQuotation.count({where:{organizationId:org}})).toBe(0);
  expect(await db.sourcingEvent.count({where:{organizationId:org,type:"PROC_CASE_NEUTRAL_LAYOUT_RECOVERY"}})).toBe(1);
 });}finally{vi.unstubAllGlobals();vi.unstubAllEnvs();await rawDb.$disconnect();}
},120000);
