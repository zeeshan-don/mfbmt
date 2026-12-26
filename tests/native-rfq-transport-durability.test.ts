import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import ExcelJS from "exceljs";
import { expect,it,vi } from "vitest";
import { db,rawDb } from "../src/lib/db";
import { runWithTenant } from "../src/lib/tenant";
import {saveWorkspaceAutomationConfig} from "../src/lib/automation/workspaceControls";
import { saveMailboxConnection } from "../src/lib/email/mailboxes";
import { deriveIntakePolicy } from "../src/lib/procurement/defaultIntakePolicy";
import { ingestInboundMessage,processInboundMessage } from "../src/lib/workflow/enquiry";
import { runNextJob } from "../src/lib/workflow/process";
import { enqueueJob } from "../src/lib/workflow/jobs";
import { configureRecordingTransport,getRecordedTransportMessages,getRecordingProviderReceipts,resetRecordedTransportMessages } from "../src/lib/unattended/transport";

it.each(["lost-ack","throw"] as const)("native grouped RFQ %s parks on unknown delivery across fresh-process wake and revoked outreach",async mode=>{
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
  const f=JSON.parse(q.input.filter((v:{role?:string;content?:string})=>v.role==="user"&&v.content?.startsWith('{"task"')).at(-1).content),e=f.events[0],action=actions[calls.length],name="request_"+action;
  expect(q.tools.some((t:{name:string})=>t.name===name),JSON.stringify({action,tools:q.tools.map((x:{name:string})=>x.name),facts:f.facts})).toBe(true);
  const args:Record<string,unknown>={caseEventId:e.id,caseSourceVersion:e.version},att=f.facts.originalInspections[0];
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
 resetRecordedTransportMessages();configureRecordingTransport(mode==="lost-ack"?{mode:"record",failAfter:0}:{mode:"throw"});
 try{await runWithTenant({organizationId:org,source:"test"},async()=>{
  const owner=await db.user.create({data:{organizationId:org,name:"Fixture owner",email:randomUUID()+"@fixture.test",role:"OWNER",isActive:true,passwordHash:"fixture"}});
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
  expect(calls,JSON.stringify(await state())).toEqual(actions.map(a=>"request_"+a));
  const row=await db.sourcingMessage.findFirstOrThrow({where:{enquiryId:id,kind:"RFQ_INITIAL"}});expect(await db.sourcingMessage.count({where:{enquiryId:id,kind:"RFQ_INITIAL"}})).toBe(1);expect(row.recipient).toBe(recipient);for(const p of products)expect(row.body).toContain(p);
  expect(row.status).toBe("UNCERTAIN");expect(row.providerMessageId).toBeNull();
  const outbound=await db.outboundMessage.findUniqueOrThrow({where:{id:row.outboundMessageId!}});expect(outbound.status).toBe("UNKNOWN");expect(outbound.attempts).toBe(1);
  expect(getRecordedTransportMessages()).toHaveLength(mode==="lost-ack"?1:0);
  const accepted=getRecordingProviderReceipts("PROCUREMENT");expect(accepted).toHaveLength(mode==="lost-ack"?1:0);if(accepted.length)expect(accepted[0]).toMatchObject({to:recipient,from:proc});
  const wake=async(label:string)=>{
   await enqueueJob({type:"EXTRACT_ENQUIRY",payload:{enquiryId:id},idempotencyKey:"rfq-fresh-wake:"+label+":"+id});
   const program="import {runWithTenant} from './src/lib/tenant';import {runNextJob} from './src/lib/workflow/process';import {getRecordedTransportMessages} from './src/lib/unattended/transport';import {rawDb} from './src/lib/db'; (async()=>{globalThis.fetch=async()=>{throw Error('Unexpected network on fresh worker')};const org=process.env.TEST_RFQ_ORG!;const r=await runWithTenant({organizationId:org,source:'test'},()=>runNextJob('rfq-fresh-process',{organizationId:org,types:['EXTRACT_ENQUIRY']}));console.log('RFQ_FRESH '+JSON.stringify({r,recorded:getRecordedTransportMessages().length}));await rawDb.\$disconnect()})().catch(e=>{console.error(e);process.exit(1)})";
   const child=spawnSync(process.execPath,[resolve("node_modules/tsx/dist/cli.mjs"),"-e",program],{cwd:process.cwd(),env:{...process.env,TEST_RFQ_ORG:org},encoding:"utf8",timeout:40000,windowsHide:true});
   expect(child.status,child.stdout+child.stderr).toBe(0);const line=child.stdout.split(/\r?\n/).find(x=>x.startsWith("RFQ_FRESH "));expect(line,child.stdout).toBeTruthy();const result=JSON.parse(line!.slice(10));expect(result.recorded).toBe(0);expect(result.r.ran).toBe(true);
  };
  const before=await state();const usage=await db.aiUsage.count();await wake("restart");expect(await db.aiUsage.count()).toBe(usage);
  await db.appSetting.update({where:{organizationId_key:{organizationId:org,key:"procurement.agent.v1"}},data:{value:JSON.stringify({...policy,allowNonbindingRfq:false})}});
  await db.sourcingPolicy.update({where:{organizationId:org},data:{outreachEnabled:false}});await wake("revoked");expect(await db.aiUsage.count()).toBe(usage);
  expect(await db.sourcingMessage.count({where:{enquiryId:id,kind:"RFQ_INITIAL"}})).toBe(1);
  expect(await db.sourcingMessage.findUniqueOrThrow({where:{id:row.id}})).toMatchObject({status:"UNCERTAIN",providerMessageId:null});
  expect(await db.outboundMessage.findUniqueOrThrow({where:{id:outbound.id}})).toMatchObject({status:"UNKNOWN",attempts:1});
  expect(await db.outboundMessage.count()).toBe(1);expect(await db.sourcingOfferVersion.count()).toBe(0);expect(await db.approval.count()).toBe(0);expect(await db.purchaseOrder.count()).toBe(0);
  console.log("NATIVE_RFQ_DURABILITY "+JSON.stringify({mode,groups:1,rows:2,recordedProviderAcceptances:accepted.length,initial:before.last,final:(await state()).last,modelCalls:calls.length,attempts:1,revoked:true,reconciled:false}));
 });}finally{configureRecordingTransport(null);vi.unstubAllGlobals();vi.unstubAllEnvs();await rawDb.$disconnect();}
},180000);
