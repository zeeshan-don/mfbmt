import {saveWorkspaceAutomationConfig} from "../src/lib/automation/workspaceControls";
import {expect,it,vi} from "vitest";
import {randomUUID} from "node:crypto";
import ExcelJS from "exceljs";
import {db,rawDb} from "../src/lib/db";
import {runWithTenant} from "../src/lib/tenant";
import {saveMailboxConnection} from "../src/lib/email/mailboxes";
import {nativeReadingPreview,provisionNativeReading} from "../src/lib/procurement/existingTenantIntakePolicy";
import {setVerifiedOutreachPolicy} from "../src/lib/procurement/durableOutreachOwner";
import {ingestInboundMessage,processInboundMessage} from "../src/lib/workflow/enquiry";
import {runNextJob} from "../src/lib/workflow/process";
import {configureRecordingTransport,getRecordedTransportMessages,getRecordingProviderReceipts,resetRecordedTransportMessages} from "../src/lib/unattended/transport";
const form=(v:Record<string,string>)=>{const f=new FormData();for(const [k,x] of Object.entries(v))f.set(k,x);return f;};
const injection=vi.hoisted(()=>({afterQueue:null as null|((ids:readonly string[])=>Promise<void>)}));
vi.mock("../src/lib/unattended/planning",async importOriginal=>{
 const actual=await importOriginal<typeof import("../src/lib/unattended/planning")>();
 return {...actual,dispatchPendingForEnquiry:async(...args:Parameters<typeof actual.dispatchPendingForEnquiry>)=>{
  if(injection.afterQueue&&args[1]?.exactPreliminaryMessageIds){
   const hook=injection.afterQueue;injection.afterQueue=null;await hook(args[1].exactPreliminaryMessageIds);
   return {attempted:0,sent:0,failedSafe:0,uncertain:0,blocked:0,skipped:0};
  }
  return actual.dispatchPendingForEnquiry(...args);
 }};
});
it.each(["replace","claimed","sent","mismatch","revoked"] as const)("native stale preliminary reservation replacement: %s",async mode=>{
 expect(process.env.ARGUS_TRANSPORT).toBe("recording");expect(new URL(process.env.DATABASE_URL!).hostname).toBe("127.0.0.1");expect(process.env.NODE_OPTIONS).toContain("integration-net-fence");
 const org=(await rawDb.organization.create({data:{name:"Native preliminary fixture",slug:"native-preliminary-"+randomUUID()}})).id;
 const sales="sales@preliminary.invalid",proc="procurement@preliminary.invalid",buyer="buyer@private-fixture.invalid",recipient="sales@vendor.invalid",alternate="quotes@alternate.invalid",subject="Please quote attached workbook";
 const b=new ExcelJS.Workbook(),s=b.addWorksheet("Requested items");s.addRows([["Line","Product description","Quantity","Unit"],[1,"M6 hex nut DIN 934 zinc-plated steel",10,""],[2,"M8 hex nut DIN 934 zinc-plated steel",20,"PCS"]]);const bytes=Buffer.from(await b.xlsx.writeBuffer());
 const calls:string[]=[];const steps=["read_request","inspect_original_attachment","record_case_disposition","save_extracted_demand","get_inventory_coverage","research_supplier_candidates"];
 for(const [k,v] of Object.entries({ARGUS_RESPONSES_ENABLED:"1",ARGUS_AGENT_FIRST_ENABLED:"1",ARGUS_RESPONSES_MODEL:"gpt-6.2-sol",ARGUS_RESPONSES_API_KEY:"fixture-only",ARGUS_RESPONSES_INPUT_USD_PER_M:"2",ARGUS_RESPONSES_OUTPUT_USD_PER_M:"10",ARGUS_RESPONSES_MAX_TURNS:"16",ARGUS_RESPONSES_MAX_CALLS:"24",ARGUS_RESPONSES_PUBLIC_SEARCH:"0",WEB_SEARCH_PROVIDER:"none"}))vi.stubEnv(k,v);
 resetRecordedTransportMessages();configureRecordingTransport({mode:"record"});
 try{await runWithTenant({organizationId:org,source:"test"},async()=>{
  const owner=await db.user.create({data:{name:"Fixture owner",email:randomUUID()+"@fixture.invalid",role:"OWNER",isActive:true,passwordHash:"fixture"}}),actor={id:owner.id,organizationId:org,role:"OWNER"};
  const boxes=[];for(const [role,address] of [["SALES",sales],["PROCUREMENT",proc]] as const)boxes.push(await saveMailboxConnection({role,provider:"GMAIL",address,status:"CONNECTED",config:{accountEmail:address,googleSubject:"fixture-"+role,grantedScopes:["https://www.googleapis.com/auth/gmail.readonly",...(role==="PROCUREMENT"?["https://www.googleapis.com/auth/gmail.send"]:[])],sendingEnabled:role==="PROCUREMENT"},secrets:{ACCESS_TOKEN:"fixture-only",REFRESH_TOKEN:"fixture-only",EXPIRES_AT:String(Date.now()+3600000)}}));
  await db.sourcingPolicy.create({data:{organizationId:org,commercialWorkflow:"OWNER_APPROVAL",outreachEnabled:true}});await db.appSetting.create({data:{organizationId:org,key:"commercial.limits",value:JSON.stringify({monthlyAiBudgetAed:30,webSearchEnabled:false})}});
  expect((await saveWorkspaceAutomationConfig({sourcing:"auto",mail:"auto",negotiation:"off"},{id:owner.id,label:"Fixture owner",role:"OWNER"},org)).config.mail).toBe("auto");
  const preview=await nativeReadingPreview(actor);expect(preview).toMatchObject({status:"AUTHORIZE"});expect(await provisionNativeReading(actor,preview!.stamp,true)).toBe("READY");
  const v={mode:"enable",mailboxConnectionId:boxes[1].id,maxRecipientsPerEnquiry:"3",maxSendsPerEnquiry:"3",maxSendsPerDay:"3",validDays:"1",confirm:"yes",negotiation:"no",preliminaryOptions:"yes"};expect(await setVerifiedOutreachPolicy(actor,form(v))).toMatchObject({ok:true,enabled:true});
  const vendor=await db.supplier.create({data:{name:"Verified industrial supplier",email:recipient,status:"ACTIVE",identityStatus:"VERIFIED",lastVerifiedAt:new Date(Date.now()-1000)}});
  await db.supplierProduct.create({data:{organizationId:org,supplierId:vendor.id,title:"M6 M8 zinc plated steel hex nut DIN 934 industrial fasteners"}});
  const other=await db.supplier.create({data:{name:"Alternate verified industrial supplier",email:alternate,status:"ACTIVE",identityStatus:"VERIFIED",lastVerifiedAt:new Date(Date.now()-1000)}});
  await db.supplierProduct.create({data:{organizationId:org,supplierId:other.id,title:"M6 M8 zinc plated steel hex nut DIN 934 industrial fasteners"}});
  let oldId="",oldLedger="",oldOp="";
  injection.afterQueue=async ids=>{
   expect(ids).toHaveLength(1);const m=await db.sourcingMessage.findUniqueOrThrow({where:{id:ids[0]}});
   expect(m).toMatchObject({recipient,status:"QUEUED"});oldId=m.id;oldLedger=m.outboundMessageId!;oldOp=m.operationKey;
   expect(await db.outboundMessage.findUniqueOrThrow({where:{id:oldLedger}})).toMatchObject({status:"PENDING",attempts:0,claimToken:null});
   await db.supplier.update({where:{id:vendor.id},data:{doNotContact:true}});
   if(mode==="claimed")await db.outboundMessage.update({where:{id:oldLedger},data:{status:"SENDING",attempts:1,claimToken:"synthetic-claim",claimedAt:new Date(),leaseExpiresAt:new Date(Date.now()+60000)}});
   if(mode==="sent"){
    const sentAt=new Date();await db.outboundMessage.update({where:{id:oldLedger},data:{status:"SENT",attempts:1,providerMessageId:"fixture-prior-accepted",sentAt}});
    await db.sourcingMessage.update({where:{id:m.id},data:{status:"SENT",providerMessageId:"fixture-prior-accepted",sentAt}});
   }
   if(mode==="mismatch")await db.outboundMessage.update({where:{id:oldLedger},data:{body:"Different retained fixture body"}});
   if(mode==="revoked")await setVerifiedOutreachPolicy(actor,form({mode:"revoke"}));
  };
  const intake=await ingestInboundMessage({channel:"EMAIL",externalMessageId:randomUUID(),from:buyer,to:sales,subject,body:"",nativeSalesOrigin:{provider:"GMAIL",connectionId:boxes[0].id,address:sales},attachments:[{filename:"fixture.xlsx",buffer:bytes}]});
  const admitted=await processInboundMessage(intake.messageId);expect(admitted.outcome).toBe("neutral_case_created");const id=admitted.enquiryId!;
  vi.stubGlobal("fetch",async(input:RequestInfo|URL,init?:RequestInit)=>{
   const url=new URL(typeof input==="string"||input instanceof URL?input.toString():input.url);expect(url.href).toBe("https://api.openai.com/v1/responses");expect(init?.method).toBe("POST");const q=JSON.parse(String(init?.body));expect(q.model).toBe("gpt-6.2-sol");
   const frame=JSON.parse(q.input.filter((v:{role?:string;content?:string})=>v.role==="user"&&v.content?.startsWith('{"task"')).at(-1).content),e=frame.events[0],offered=q.tools.map((x:{name:string})=>x.name);
   const next=steps[calls.length]??(calls.length===steps.length||calls.length===steps.length+1&&mode==="replace"?"prepare_and_queue_preliminary_options":"wait");const name=next==="wait"?"wait_for_case_event":"request_"+next;
   expect(offered,JSON.stringify({calls,next,offered,recent:frame.facts.recent,preliminaryOptions:frame.facts.preliminaryOptions})).toContain(name);
   const args:Record<string,unknown>=next==="wait"?{dependencyId:"HOLD",wakeOn:"SAFETY_REVIEW"}:{caseEventId:e.id,caseSourceVersion:e.version},a=frame.facts.originalInspections?.[0];
   if(next==="inspect_original_attachment")Object.assign(args,{attachmentId:a.id,sha256:a.sha256});if(next==="record_case_disposition")Object.assign(args,{disposition:"DEMAND",sourceQuote:subject});if(next==="save_extracted_demand")Object.assign(args,{sourceId:a.id,worksheetRows:[2,3]});
   if(next==="get_inventory_coverage"||next==="research_supplier_candidates")Object.assign(args,{lineIds:frame.facts.stockRows.map((r:{lineId:string})=>r.lineId)});
   if(next==="prepare_and_queue_preliminary_options"){
    const options=frame.facts.preliminaryOptions,first=calls.length===steps.length;
    const selected=options.groups.find((g:{supplierId:string})=>g.supplierId===(first?vendor.id:other.id));expect(selected).toBeTruthy();expect(selected.lineIds).toHaveLength(2);
    expect(JSON.stringify(options)).not.toContain(first?recipient:alternate);
    if(!first)expect(options.replacesUnattemptedStaleDraft).toBe(true);
    Object.assign(args,{snapshot:options.snapshot,groupIds:[selected.groupId]});
   }
   if(next==="wait")expect(offered).not.toContain("request_prepare_and_queue_preliminary_options");
   calls.push(name);return Response.json({id:"fixture-"+calls.length,model:q.model,status:"completed",output:[{type:"function_call",name,arguments:JSON.stringify(args),call_id:"fixture-"+calls.length}],usage:{input_tokens:1,output_tokens:1}});
  });
  await runNextJob("native-stale-options-worker",{organizationId:org,types:["EXTRACT_ENQUIRY"]});
  expect(oldId).toBeTruthy();
  const before=await db.sourcingMessage.findUniqueOrThrow({where:{id:oldId}});
  const ledger=await db.outboundMessage.findUniqueOrThrow({where:{id:oldLedger}});
  const retired=await db.appSetting.findMany({where:{organizationId:org,key:{startsWith:"procurement.verified-outreach.options-retired.v1:"}}});
  const rows=await db.sourcingMessage.findMany({where:{organizationId:org,enquiryId:id,kind:"CLARIFICATION"},orderBy:{createdAt:"asc"}});
  if(mode==="replace"){
   expect(retired).toHaveLength(1);expect(rows).toHaveLength(2);
   expect(before).toMatchObject({status:"CANCELLED",operationKey:oldOp,providerMessageId:null,sentAt:null});expect(ledger).toMatchObject({status:"CANCELLED",attempts:0,providerMessageId:null});
   const next=rows.find(r=>r.id!==oldId)!;expect(next.operationKey).not.toBe(oldOp);expect(next).toMatchObject({recipient:alternate,status:"SENT"});
   const recorded=getRecordingProviderReceipts("PROCUREMENT");expect(recorded).toHaveLength(1);expect(recorded[0].to).toBe(alternate);
   expect(calls.filter(x=>x==="request_prepare_and_queue_preliminary_options")).toHaveLength(2);
  }else{
   expect(retired).toHaveLength(0);expect(rows).toHaveLength(1);
   expect(calls.filter(x=>x==="request_prepare_and_queue_preliminary_options")).toHaveLength(1);
   expect(getRecordedTransportMessages()).toHaveLength(0);expect(before.operationKey).toBe(oldOp);
   expect(ledger.status).toBe(mode==="claimed"?"SENDING":mode==="sent"?"SENT":"PENDING");
  }
  expect(await db.purchaseOrder.count()).toBe(0);expect(await db.approval.count()).toBe(0);
 });}finally{injection.afterQueue=null;vi.unstubAllGlobals();vi.unstubAllEnvs();configureRecordingTransport(null);}
},180000);
