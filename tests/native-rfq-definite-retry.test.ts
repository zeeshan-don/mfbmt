import {saveWorkspaceAutomationConfig} from "../src/lib/automation/workspaceControls";
import { createHash,randomUUID } from "node:crypto";
import ExcelJS from "exceljs";
import { expect,it,vi } from "vitest";
import { db,rawDb } from "../src/lib/db";
import { runWithTenant } from "../src/lib/tenant";
import { saveMailboxConnection } from "../src/lib/email/mailboxes";
import { deriveIntakePolicy } from "../src/lib/procurement/defaultIntakePolicy";
import { ingestInboundMessage,processInboundMessage } from "../src/lib/workflow/enquiry";
import { runNextJob } from "../src/lib/workflow/process";
import {dispatchPendingForEnquiry,retryFailedSafeMessage} from "../src/lib/unattended/planning";
import { configureRecordingTransport,getRecordingProviderReceipts,resetRecordedTransportMessages } from "../src/lib/unattended/transport";

const synthetic=vi.hoisted(()=>({rejectOnce:true,attempts:0}));
vi.mock("../src/lib/unattended/transport",async importOriginal=>{
 const original=await importOriginal<typeof import("../src/lib/unattended/transport")>();
 return {...original,deliverThroughTransport:async(input:Parameters<typeof original.deliverThroughTransport>[0])=>{
  synthetic.attempts++;
  if(synthetic.rejectOnce){synthetic.rejectOnce=false;return {outcome:"FAILED_SAFE" as const,error:"Outlook: Daily Message / Recipient limit exceeded (RefuseQuota)"};}
  return original.deliverThroughTransport(input);
 }};
});

it.each(["retry","consumed"] as const)("native grouped RFQ %s preserves exact definite quota-rejection and provider receipt authority",async mode=>{
 const url=new URL(process.env.DATABASE_URL!);expect(url.hostname).toBe("127.0.0.1");expect(url.pathname).toMatch(/^\/argus_vt_[0-9a-f]{12}_test_/);expect(process.env.ARGUS_TRANSPORT).toBe("recording");expect(process.env.NODE_OPTIONS).toContain("integration-net-fence");
 const org=(await rawDb.organization.create({data:{name:"RFQ recording fixture",slug:"rfq-durability-"+randomUUID(),defaultCurrency:"AED"}})).id;
 const sales="sales@rfq-fixture.test",buyer="buyer@rfq-fixture.test",proc="proc@rfq-fixture.test",recipient="quotes@valves-fixture.test",subject="Please quote attached workbook";
 const products=["Gate valve DN25 SS316","Gate valve DN50 SS316"],book=new ExcelJS.Workbook(),sheet=book.addWorksheet("Request");
 sheet.addRows([["Line","Product description","Quantity","Unit"],[1,products[0],10,"PCS"],[2,products[1],20,"PCS"]]);const bytes=Buffer.from(await book.xlsx.writeBuffer());
 const actions=["read_request","inspect_original_attachment","record_case_disposition","save_extracted_demand","get_inventory_coverage","research_supplier_candidates","inspect_supplier_shortlist","choose_supplier_shortlist","prepare_and_queue_rfq"],calls:string[]=[];
 for(const [k,v] of Object.entries({ARGUS_RESPONSES_ENABLED:"1",ARGUS_AGENT_FIRST_ENABLED:"1",ARGUS_RESPONSES_MODEL:"gpt-6.2-sol",ARGUS_RESPONSES_API_KEY:"fixture-only",ARGUS_RESPONSES_INPUT_USD_PER_M:"2",ARGUS_RESPONSES_OUTPUT_USD_PER_M:"10",ARGUS_RESPONSES_MAX_TURNS:"16",ARGUS_RESPONSES_MAX_CALLS:"24",ARGUS_RESPONSES_PUBLIC_SEARCH:"0",WEB_SEARCH_PROVIDER:"none"}))vi.stubEnv(k,v);
 vi.stubGlobal("fetch",async(input:RequestInfo|URL,init?:RequestInit)=>{
  const u=new URL(typeof input==="string"||input instanceof URL?input.toString():input.url);if(u.href!=="https://api.openai.com/v1/responses"||init?.method!=="POST")throw Error("No external network in fixture");
  const q=JSON.parse(String(init.body));expect(q.model).toBe("gpt-6.2-sol");
  const f=JSON.parse(q.input.filter((v:{role?:string;content?:string})=>v.role==="user"&&v.content?.startsWith('{"task"')).at(-1).content),e=f.events[0],action=actions[calls.length]??"wait",name=action==="wait"?"wait_for_case_event":"request_"+action;
  expect(q.tools.some((t:{name:string})=>t.name===name),JSON.stringify({action,tools:q.tools.map((x:{name:string})=>x.name),facts:f.facts})).toBe(true);
  const args:Record<string,unknown>=action==="wait"?{dependencyId:"HOLD",wakeOn:"SAFETY_REVIEW"}:{caseEventId:e.id,caseSourceVersion:e.version},att=f.facts.originalInspections[0];
  if(action==="inspect_original_attachment")Object.assign(args,{attachmentId:att.id,sha256:att.sha256});
  if(action==="record_case_disposition")Object.assign(args,{disposition:"DEMAND",sourceQuote:subject});
  if(action==="save_extracted_demand")Object.assign(args,{sourceId:att.id,worksheetRows:[2,3]});
  if(action==="get_inventory_coverage"||action==="research_supplier_candidates")Object.assign(args,{lineIds:f.facts.stockRows.map((r:{lineId:string})=>r.lineId)});
  if(action==="choose_supplier_shortlist"||action==="prepare_and_queue_rfq"){
   const prev=JSON.parse(q.input.filter((v:{type?:string})=>v.type==="function_call_output").at(-1).output);
   if(action==="choose_supplier_shortlist"){
    expect(prev.code).toBe("SHORTLIST_CANDIDATES_INSPECTED");expect(prev.data.lines).toHaveLength(2);
    Object.assign(args,{evidenceVersion:prev.data.evidenceVersion,lines:prev.data.lines.map((l:{lineId:string;candidates:Array<{candidateId:string;evidence:Array<{evidenceId:string}>}>})=>({lineId:l.lineId,choices:[{candidateId:l.candidates[0].candidateId,evidenceId:l.candidates[0].evidence[0].evidenceId,reasonCodes:["PRODUCT_MATCH"]}]}))});
   }else Object.assign(args,{planDigest:prev.data.planDigest});
  }
  calls.push(name);return Response.json({id:"fixture-"+calls.length,model:q.model,status:"completed",output:[{type:"function_call",name,arguments:JSON.stringify(args),call_id:"call-"+calls.length}],usage:{input_tokens:1,output_tokens:1}});
 });
 resetRecordedTransportMessages();configureRecordingTransport({mode:"record"});synthetic.rejectOnce=true;synthetic.attempts=0;
 try{await runWithTenant({organizationId:org,source:"test"},async()=>{
  const owner=await db.user.create({data:{organizationId:org,email:randomUUID()+"@fixture.test",name:"Fixture owner",role:"OWNER",passwordHash:"fixture",isActive:true}});
  await db.contact.create({data:{email:buyer,kind:"CUSTOMER",name:"Fixture buyer"}});
  let mailboxId="";
  for(const [role,address] of [["SALES",sales],["PROCUREMENT",proc]] as const){const box=await saveMailboxConnection({role,provider:"GMAIL",address,status:"CONNECTED",config:{accountEmail:address,googleSubject:"fixture-"+role,sendingEnabled:role==="PROCUREMENT",grantedScopes:["https://www.googleapis.com/auth/gmail.readonly",...(role==="PROCUREMENT"?["https://www.googleapis.com/auth/gmail.send"]:[])]},secrets:{ACCESS_TOKEN:"fixture-only",REFRESH_TOKEN:"fixture-only",EXPIRES_AT:String(Date.now()+3600000)}});if(role==="SALES")mailboxId=box.id;}
  const supplier=await db.supplier.create({data:{name:"Fixture valve supplier",email:recipient,domain:"valves-fixture.test",status:"ACTIVE",identityStatus:"VERIFIED"}});
  const location=await db.inventoryLocation.create({data:{name:"Fixture warehouse",code:"QA"}});
  const bindings=[];
  for(const [i,description] of products.entries()){const product=await db.product.create({data:{name:description,sku:"QA-"+i,category:"Valves",unit:"pcs"}});
   await db.inventoryStock.create({data:{productId:product.id,locationId:location.id,quantityOnHand:0,quantityReserved:0,lastUpdatedAt:new Date(Date.now()-1000)}});
   await db.supplierProduct.create({data:{supplierId:supplier.id,productId:product.id,title:description,sku:"SELLER-"+i,lastSeenAt:new Date(Date.now()-1000),sourceUrl:"https://valves-fixture.test/catalogue/"+i}});
   bindings.push({buyerAddress:buyer,description,orderUnit:"PCS",productId:product.id,sku:product.sku,validUntil:new Date(Date.now()+7*86400000).toISOString()});}
  const policy={...deriveIntakePolicy({sales,procurement:proc,whatsapp:null,caseCalls:24,monthlyAed:30,research:false,outreach:true})!,agentFirst:{enabled:true,maxCalls:24,maxUsd:.75}};
  await db.appSetting.create({data:{key:"procurement.agent.v1",value:JSON.stringify(policy)}});
  await db.sourcingPolicy.create({data:{organizationId:org,commercialWorkflow:"OWNER_APPROVAL",outreachEnabled:true,sourcingMode:"LEGACY_ENQUIRY",escalationJson:JSON.stringify({allowFreshSearch:false,optionInventoryBindings:bindings})}});
  expect((await saveWorkspaceAutomationConfig({sourcing:"auto",mail:"auto",negotiation:"off"},{id:owner.id,label:"Fixture owner",role:"OWNER"},org)).config.mail).toBe("auto");
  const intake=await ingestInboundMessage({channel:"EMAIL",externalMessageId:randomUUID(),from:buyer,to:sales,subject,body:"",nativeSalesOrigin:{provider:"GMAIL",address:sales,connectionId:mailboxId},attachments:[{filename:"request.xlsx",buffer:bytes}]});
  const admitted=await processInboundMessage(intake.messageId);expect(admitted.outcome).toBe("neutral_case_created");const id=admitted.enquiryId!;
  await runNextJob("native-rfq-original",{organizationId:org,types:["EXTRACT_ENQUIRY"]});
  const state=async()=>JSON.parse((await db.appSetting.findFirstOrThrow({where:{key:"procurement.case.v2:"+id}})).value);
  expect(calls.slice(0,actions.length),JSON.stringify(await state())).toEqual(actions.map(a=>"request_"+a));
  const row=await db.sourcingMessage.findFirstOrThrow({where:{enquiryId:id,kind:"RFQ_INITIAL"}});expect(await db.sourcingMessage.count({where:{enquiryId:id,kind:"RFQ_INITIAL"}})).toBe(1);expect(row.recipient).toBe(recipient);for(const p of products)expect(row.body).toContain(p);
  expect(row).toMatchObject({status:"FAILED_SAFE",providerMessageId:null,providerThreadId:null,sentAt:null});
  const out=()=>db.outboundMessage.findUniqueOrThrow({where:{id:row.outboundMessageId!}});
  expect(await out()).toMatchObject({status:"FAILED_SAFE",attempts:1,nextAttemptAt:null,providerMessageId:null,sentAt:null});
  expect(synthetic.attempts).toBe(1);expect(getRecordingProviderReceipts("PROCUREMENT")).toHaveLength(0);
  const exact={exactRfqMessageIds:[row.id]},retry=()=>retryFailedSafeMessage({messageId:row.id,actorId:owner.id,actorLabel:"Fixture owner"});
  expect(await dispatchPendingForEnquiry(id)).toMatchObject({attempted:0,sent:0});
  expect(await dispatchPendingForEnquiry(id,exact)).toMatchObject({attempted:0,sent:0});
  // Copied message error cannot bypass the provider ledger quota hold.
  await db.sourcingMessage.update({where:{id:row.id},data:{error:null}});
  expect(await dispatchPendingForEnquiry(id,exact)).toMatchObject({attempted:0,sent:0});
  expect(synthetic.attempts).toBe(1);
  expect(await retryFailedSafeMessage({messageId:row.id,actorLabel:"Unverified actor"})).toMatchObject({requeued:false});
  expect(await retryFailedSafeMessage({messageId:row.id,actorId:"wrong-owner",actorLabel:"Unverified actor"})).toMatchObject({requeued:false});
  await db.sourcingPolicy.update({where:{organizationId:org},data:{outreachEnabled:false}});
  expect(await retry()).toMatchObject({requeued:false});
  await db.sourcingPolicy.update({where:{organizationId:org},data:{outreachEnabled:true}});
  if(mode==="consumed"){
   // A consumed live reservation is never removed or reused, even if the
   // provider ledger says the request did not complete.
   const key="procurement.verified-outreach.claim.v1:"+createHash("sha256").update(JSON.stringify(row.id)).digest("hex");
   await db.appSetting.create({data:{organizationId:org,key,value:JSON.stringify({grantId:"synthetic-consumed",operation:row.id})}});
   expect(await retry()).toMatchObject({requeued:false});
   expect(await db.appSetting.findUnique({where:{organizationId_key:{organizationId:org,key}}})).not.toBeNull();
   expect(await out()).toMatchObject({status:"FAILED_SAFE",attempts:1});
  }else{
   expect(await retry()).toEqual({requeued:true});
   expect(await out()).toMatchObject({status:"PENDING",attempts:1});
   expect(await dispatchPendingForEnquiry(id)).toMatchObject({attempted:0,sent:0});
   const concurrent=await Promise.all([1,2,3].map(()=>dispatchPendingForEnquiry(id,exact)));
   expect(concurrent.reduce((total,item)=>total+item.sent,0)).toBe(1);
   expect(concurrent.reduce((total,item)=>total+item.attempted,0)).toBe(1);
   expect(await dispatchPendingForEnquiry(id,exact)).toMatchObject({attempted:0,sent:0});
   expect(await retry()).toMatchObject({requeued:false});
   expect(await out()).toMatchObject({status:"SENT",attempts:2,providerMessageId:expect.any(String)});
   const receipts=getRecordingProviderReceipts("PROCUREMENT");expect(receipts).toHaveLength(1);expect(receipts[0]).toMatchObject({to:recipient,from:proc});
  }
  // A historical batch row can remain visible, but neither generic nor
  // explicitly addressed dispatch can send it.
  const old=await db.enquiry.create({data:{organizationId:org,publicRef:"ENQ-HISTORY",channel:"MANUAL",rawText:"Retained historical fixture",classification:"RFQ",status:"READY"}});
  const batch=await db.sourcingBatch.create({data:{organizationId:org,supplierId:supplier.id,supplierName:supplier.name,supplierEmail:recipient,correlationToken:randomUUID(),operationKey:"history-batch",status:"QUEUED"}});
  const ledger=await db.outboundMessage.create({data:{organizationId:org,operationKey:"history-batch-mail",kind:"SUPPLIER_RFQ",channel:"EMAIL",recipient,subject:"History",body:"Retained exact historical draft",status:"PENDING"}});
  const historical=await db.sourcingMessage.create({data:{organizationId:org,enquiryId:old.id,batchId:batch.id,kind:"RFQ_INITIAL",operationKey:ledger.operationKey,recipient,subject:ledger.subject,body:ledger.body,outboundMessageId:ledger.id,status:"QUEUED"}});
  const attempts=synthetic.attempts;
  expect(await dispatchPendingForEnquiry(old.id)).toMatchObject({attempted:0,sent:0});
  expect(await dispatchPendingForEnquiry(old.id,{exactRfqMessageIds:[historical.id]})).toMatchObject({attempted:0,sent:0});
  expect(await db.outboundMessage.findUniqueOrThrow({where:{id:ledger.id}})).toMatchObject({status:"PENDING",attempts:0});
  expect(synthetic.attempts).toBe(attempts);
  expect(await db.sourcingMessage.count({where:{enquiryId:id,kind:"RFQ_INITIAL"}})).toBe(1);
  expect(await db.approval.count()).toBe(0);expect(await db.purchaseOrder.count()).toBe(0);
 });}finally{configureRecordingTransport(null);vi.unstubAllGlobals();vi.unstubAllEnvs();await rawDb.$disconnect();}
},180000);
