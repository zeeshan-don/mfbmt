import {expect,it,vi} from "vitest";
import {createHash,randomUUID} from "node:crypto";
import ExcelJS from "exceljs";
import {db,rawDb} from "../src/lib/db";
import {runWithTenant} from "../src/lib/tenant";
import {saveMailboxConnection} from "../src/lib/email/mailboxes";
import {deriveIntakePolicy} from "../src/lib/procurement/defaultIntakePolicy";

import {ingestInboundMessage,processInboundMessage} from "../src/lib/workflow/enquiry";
import {runNextJob} from "../src/lib/workflow/process";
import {importInventory,guessMapping} from "../src/lib/inventory/import";
import {stockQuoteBlock} from "../src/lib/procurement/stockDraftEvidence";
import {approveAndSendApproval} from "../src/lib/workflow/approvals";
import {getRecordedTransportMessages,resetRecordedTransportMessages} from "../src/lib/unattended/transport";
import {saveAttachmentForOrganization} from "../src/lib/storage";

import {exerciseNativeOwnerRevision} from "./fixtures/nativeOwnerQuoteRevision";
it.each([false,true])("normal native attached-only stock schedule binds exact quotation and sends only after owner approval; owner-revision=%s",async(revision)=>{
 expect(new URL(process.env.DATABASE_URL!).hostname).toBe("127.0.0.1");expect(process.env.ARGUS_TRANSPORT).toBe("recording");expect(process.env.NODE_OPTIONS).toContain("integration-net-fence");
 const org=(await rawDb.organization.create({data:{name:"Attached stocked recording fixture",slug:"attached-stock-"+randomUUID(),defaultCurrency:"AED",taxEnabled:false,taxRatePct:0,minMarginPct:0}})).id;
 const wording="M8 flat washer DIN 125 A zinc-plated steel",sales="sales@attached-fixture.invalid",buyer="buyer@attached-fixture.invalid",subject="Please quote attached workbook";
 const book=new ExcelJS.Workbook(),sheet=book.addWorksheet("Requested items");sheet.addRows([["Line","Product description","Quantity","Unit"],[1,wording,12,"PCS"]]);
 const bytes=Buffer.from(await book.xlsx.writeBuffer());
 const steps=["read_request","inspect_original_attachment","record_case_disposition","save_extracted_demand","get_inventory_coverage","calculate_commercial_plan","prepare_customer_quotation","wait"],calls:string[]=[];
 for(const [k,v] of Object.entries({ARGUS_RESPONSES_ENABLED:"1",ARGUS_AGENT_FIRST_ENABLED:"1",ARGUS_RESPONSES_MODEL:"gpt-6.2-sol",ARGUS_RESPONSES_API_KEY:"fixture-only",ARGUS_RESPONSES_INPUT_USD_PER_M:"2",ARGUS_RESPONSES_OUTPUT_USD_PER_M:"10",ARGUS_RESPONSES_MAX_TURNS:"16",ARGUS_RESPONSES_MAX_CALLS:"24",ARGUS_RESPONSES_PUBLIC_SEARCH:"0",WEB_SEARCH_PROVIDER:"none"}))vi.stubEnv(k,v);
 vi.stubGlobal("fetch",async(input:RequestInfo|URL,init?:RequestInit)=>{
  const url=new URL(typeof input==="string"||input instanceof URL?input.toString():input.url);if(url.href!=="https://api.openai.com/v1/responses"||init?.method!=="POST")throw Error("Only the recorded model adapter is permitted.");
  const q=JSON.parse(String(init.body));expect(q.model).toBe("gpt-6.2-sol");
  const frame=JSON.parse(q.input.filter((v:{role?:string;content?:string})=>v.role==="user"&&v.content?.startsWith('{"task"')).at(-1).content),e=frame.events[0],next=steps[calls.length],name=next==="wait"?"wait_for_case_event":"request_"+next;
  expect(q.tools.some((t:{name:string})=>t.name===name),JSON.stringify({next,tools:q.tools.map((x:{name:string})=>x.name),facts:frame.facts})).toBe(true);
  const args:Record<string,unknown>=next==="wait"?(()=>{const dependency=frame.waitDependencies.find((d:{wakeOn:string})=>d.wakeOn==="OWNER_DECISION_RECORDED");expect(dependency).toBeTruthy();return {dependencyId:dependency.dependencyId,wakeOn:dependency.wakeOn};})():{caseEventId:e.id,caseSourceVersion:e.version},att=frame.facts.originalInspections[0];
  if(next==="inspect_original_attachment")Object.assign(args,{attachmentId:att.id,sha256:att.sha256});
  if(next==="record_case_disposition")Object.assign(args,{disposition:"DEMAND",sourceQuote:subject});
  if(next==="save_extracted_demand")Object.assign(args,{sourceId:att.id,worksheetRows:[2]});
  if(next==="get_inventory_coverage"||next==="calculate_commercial_plan")Object.assign(args,{lineIds:frame.facts.stockRows.map((r:{lineId:string})=>r.lineId)});
  if(next==="prepare_customer_quotation"){const prev=JSON.parse(q.input.filter((v:{type?:string})=>v.type==="function_call_output").at(-1).output);expect(prev.code).toBe("VERIFIED_STOCK_COST_PLAN");expect(prev.data).toMatchObject({costTotal:"24.00",sellingTotal:"28.80",purchaseQuantity:0});Object.assign(args,{planDigest:prev.data.digest});}
  calls.push(name);return Response.json({id:"fixture-"+calls.length,model:q.model,status:"completed",output:[{type:"function_call",name,arguments:JSON.stringify(args),call_id:"call-"+calls.length}],usage:{input_tokens:1,output_tokens:1}});
 });
 resetRecordedTransportMessages();
 try{await runWithTenant({organizationId:org,source:"test"},async()=>{
  const owner=await db.user.create({data:{name:"Fixture owner",email:randomUUID()+"@fixture.invalid",role:"OWNER",isActive:true,passwordHash:"fixture"}});
  await db.contact.create({data:{email:buyer,kind:"CUSTOMER",name:"Fixture buyer",companyName:"Fixture buyer"}});
  const mailbox=await saveMailboxConnection({role:"SALES",provider:"GMAIL",address:sales,status:"CONNECTED",config:{accountEmail:sales,googleSubject:"fixture-sales",grantedScopes:["https://www.googleapis.com/auth/gmail.readonly","https://www.googleapis.com/auth/gmail.send"],sendingEnabled:true},secrets:{ACCESS_TOKEN:"fixture-only",REFRESH_TOKEN:"fixture-only",EXPIRES_AT:String(Date.now()+3600000)}});
  await db.sourcingPolicy.create({data:{organizationId:org,commercialWorkflow:"OWNER_APPROVAL",outreachEnabled:false}});
  const policy={...deriveIntakePolicy({sales,procurement:null,whatsapp:null,caseCalls:24,monthlyAed:30,research:false,outreach:false})!,allowCommercialData:true,stockQuotationTerms:{paymentTerms:"Thirty days from invoice",deliveryTerms:"Ex warehouse, customer collection only",collectionLocation:"Controlled warehouse",readyInDays:2,validDays:1}};
  await db.appSetting.create({data:{organizationId:org,key:"procurement.agent.v1",value:JSON.stringify(policy)}});
  await db.pricingRule.create({data:{type:"PERCENT_MARKUP",value:20,scope:"GLOBAL",isActive:true}});
  const headers=["SKU","Product name","Unit","Quantity on hand","Reserved quantity","Landed unit cost","Valuation currency","Valuation basis","Valuation source reference","Valuation valid until"];
  const values=[["CTRL-WASHER-M8",wording,"pcs","14","2","2","AED","ALL_IN_LANDED_EX_RECOVERABLE_TAX","ERP-STOCK-COST-1",new Date(Date.now()+86400000).toISOString().slice(0,10)]];
  const actual=await importInventory({rows:values,mapping:guessMapping(headers),userId:owner.id,defaultLocationCode:"QA",defaultLocationName:"Controlled warehouse",sourceDigest:createHash("sha256").update([headers,...values].map(r=>r.join(",")).join("\n")).digest("hex")});expect(actual.created).toBe(1);
  const intake=await ingestInboundMessage({channel:"EMAIL",externalMessageId:randomUUID(),from:buyer,to:sales,subject,body:"",nativeSalesOrigin:{provider:"GMAIL",address:sales,connectionId:mailbox.id},attachments:[{filename:"current-request.xlsx",buffer:bytes}]});
  const admitted=await processInboundMessage(intake.messageId);expect(admitted.outcome).toBe("neutral_case_created");const id=admitted.enquiryId;if(!id)throw Error("Native demand was not admitted.");
  const job=await runNextJob("attached-stock-recording",{organizationId:org,types:["EXTRACT_ENQUIRY"]});expect(job.outcome).toBe("completed");
  const state=await db.appSetting.findFirstOrThrow({where:{organizationId:org,key:"procurement.case.v2:"+id}});
  expect(calls,JSON.stringify({calls,state:JSON.parse(state.value)})).toHaveLength(steps.length);
  expect(JSON.parse(state.value)).toMatchObject({last:"WAITING"});expect(JSON.parse(state.value).held).not.toBe(true);
  const q=await db.customerQuotation.findFirstOrThrow({where:{organizationId:org,enquiryId:id},include:{items:true}});expect(q).toMatchObject({status:"AWAITING_APPROVAL",subtotal:28.8,total:28.8,internalCostTotal:24,internalCostComplete:true,sentAt:null});
  const a=await db.approval.findFirstOrThrow({where:{organizationId:org,entityId:q.id,type:"CUSTOMER_QUOTATION",status:"PENDING"}});expect(a.contentHash).toMatch(/^[a-f0-9]{64}$/);
  const verify=()=>db.$transaction(tx=>stockQuoteBlock(tx,org,id,q.id),{timeout:30000});expect(await verify()).toBeNull();
  const file=await db.attachment.findFirstOrThrow({where:{organizationId:org,enquiryId:id}}),row=await db.enquiryItem.findFirstOrThrow({where:{organizationId:org,enquiryId:id}});
  const wrong=await saveAttachmentForOrganization(Buffer.alloc(bytes.length),"same-length-corrupt.xlsx",org);
  await db.attachment.update({where:{id:file.id},data:{storagePath:wrong.storagePath}});expect(await verify()).not.toBeNull();
  await db.attachment.update({where:{id:file.id},data:{storagePath:file.storagePath}});expect(await verify()).toBeNull();
  await db.enquiryItem.update({where:{id:row.id},data:{quantity:null}});expect(await verify()).not.toBeNull();
  await db.enquiryItem.update({where:{id:row.id},data:{quantity:row.quantity}});expect(await verify()).toBeNull();
  await db.enquiryItem.update({where:{id:row.id},data:{inventoryCheckedAt:new Date(Date.now()-20*60000)}});expect(await verify()).not.toBeNull();
  await db.enquiryItem.update({where:{id:row.id},data:{inventoryCheckedAt:row.inventoryCheckedAt}});expect(await verify()).toBeNull();
  expect(getRecordedTransportMessages()).toHaveLength(0);
  const edited=revision?await exerciseNativeOwnerRevision(org,q.id,owner,a.id):null;
  const approvalId=edited?.a.id??a.id;expect(await verify()).toBeNull();
  const result=await approveAndSendApproval({approvalId,userId:owner.id,actorLabel:"Fixture owner"});expect(result,JSON.stringify(result)).toMatchObject({ok:true,messageStatus:"SENT"});
  expect(getRecordedTransportMessages()).toHaveLength(1);expect(getRecordedTransportMessages()[0]).toMatchObject({to:buyer,from:sales,mailboxRole:"SALES"});
  await approveAndSendApproval({approvalId,userId:owner.id,actorLabel:"Fixture owner"});expect(getRecordedTransportMessages()).toHaveLength(1);if(edited)expect(getRecordedTransportMessages()[0].text).toContain(edited.final.total.toFixed(2));
  expect(await db.purchaseOrder.count({where:{organizationId:org}})).toBe(0);
  console.log("ATTACHMENT_STOCK_PROOF_RECEIPT "+JSON.stringify({originalRows:1,stockTotal:24,quotedTotal:28.8,changedBytesHeld:true,blankQuantityHeld:true,staleStockHeld:true,ownerAuthorizedRecordedSends:1,purchaseOrders:0}));
 });}finally{vi.unstubAllGlobals();vi.unstubAllEnvs();await rawDb.$disconnect();}
},150000);