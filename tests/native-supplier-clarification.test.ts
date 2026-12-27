import {randomUUID,createHash} from "node:crypto";
import ExcelJS from "exceljs";
import sharp from "sharp";
import {readAttachment} from "../src/lib/storage";
import {readSupplierReplySourceInspection} from "../src/lib/procurement/supplierReplySourceInspection";
import {saveWorkspaceAutomationConfig} from "../src/lib/automation/workspaceControls";
import {expect,it,vi} from "vitest";
import {db,rawDb} from "../src/lib/db";
import {runWithTenant} from "../src/lib/tenant";
import {saveMailboxConnection} from "../src/lib/email/mailboxes";
import {deriveIntakePolicy} from "../src/lib/procurement/defaultIntakePolicy";
import {ingestInboundMessage,processInboundMessage} from "../src/lib/workflow/enquiry";
import {runNextJob} from "../src/lib/workflow/process";
import {captureResponsesReply} from "../src/lib/procurement/responsesReply";
import {nativeSupplierClarificationCandidate} from "../src/lib/procurement/nativeSupplierClarification";
import {getRecordedTransportMessages,resetRecordedTransportMessages} from "../src/lib/unattended/transport";
import {dispatchPendingForEnquiry} from "../src/lib/unattended/planning";

async function runClarification(governor:boolean,unsupportedImage=false){
 expect(new URL(process.env.DATABASE_URL!).hostname).toBe("127.0.0.1");expect(process.env.ARGUS_TRANSPORT).toBe("recording");expect(process.env.NODE_OPTIONS).toContain("integration-net-fence");
 const org=(await rawDb.organization.create({data:{name:"Clarification fixture",slug:"native-ask-"+randomUUID(),defaultCurrency:"AED",minMarginPct:0,taxEnabled:false}})).id;
 const sales="sales@buyer-fixture.test",buyer="buyer@customer-fixture.test",proc="proc@buyer-fixture.test",seller="quotes@supplier-fixture.test",description="M8 flat washer DIN 125 A zinc-plated steel",subject="Please quote attached workbook";
 const book=new ExcelJS.Workbook();book.addWorksheet("Demand").addRows([["Line","Product description","Quantity","Unit"],[1,description,12,"PCS"]]);const bytes=Buffer.from(await book.xlsx.writeBuffer());
 const steps=["read_request","inspect_original_attachment","record_case_disposition","save_extracted_demand","get_inventory_coverage","research_supplier_candidates","inspect_supplier_shortlist","choose_supplier_shortlist","prepare_and_queue_rfq"],calls:string[]=[],govCalls:string[]=[];let phase="request",eventId="",supplierTurns=0;
 for(const [k,v] of Object.entries({ARGUS_AGENT_FIRST_ENABLED:"1",ARGUS_RESPONSES_ENABLED:"1",ARGUS_RESPONSES_MODEL:"gpt-6.2-sol",ARGUS_RESPONSES_API_KEY:"fixture-only",ARGUS_RESPONSES_INPUT_USD_PER_M:"2",ARGUS_RESPONSES_OUTPUT_USD_PER_M:"10",ARGUS_RESPONSES_MAX_TURNS:"16",ARGUS_RESPONSES_MAX_CALLS:"24",ARGUS_CASE_GOVERNOR_KEY:"fixture-only",ARGUS_CASE_GOVERNOR_INPUT_USD_PER_M:"8",ARGUS_CASE_GOVERNOR_OUTPUT_USD_PER_M:"40",ARGUS_RESPONSES_PUBLIC_SEARCH:"0",WEB_SEARCH_PROVIDER:"none"}))vi.stubEnv(k,v);
 vi.stubGlobal("fetch",async(input:RequestInfo|URL,init?:RequestInit)=>{
  const url=new URL(typeof input==="string"||input instanceof URL?input.toString():input.url);if(url.href!=="https://api.openai.com/v1/responses"||init?.method!=="POST")throw Error("Only recording model adapter is permitted");
  const q=JSON.parse(String(init.body));const model=q.model;
  const out=(name:string,args:unknown)=>Response.json({id:"fixture-"+randomUUID(),model,status:"completed",output:[{type:"function_call",name,arguments:JSON.stringify(args),call_id:randomUUID()}],usage:{input_tokens:1,output_tokens:1}});
  if(model==="gpt-6.3-astra"){
   expect(governor).toBe(true);const ctx=JSON.parse(q.input.find((v:{role?:string;content?:string})=>v.role==="user"&&v.content?.startsWith('{"task"')).content),c=ctx.corrections[0];
   expect(c.code).toBe("RECHECK_OFFER_TERMS");
   expect(ctx.evidenceIndex.map((x:{field:string})=>x.field)).toEqual(expect.arrayContaining(["OFFER_REQUIRED_LINE_COUNT","OFFER_SOURCE_STATUS","OFFER_SOURCE_DIGEST"]));
   if(q.tools.some((t:{name:string})=>t.name==="direct_corrective_action")){govCalls.push("direct_corrective_action");return out("direct_corrective_action",{actionId:c.id,snapshotVersion:ctx.snapshotVersion,evidenceIds:c.observationIds});}
   govCalls.push("inspect_evidence");return out("inspect_evidence",{entity:ctx.evidenceIndex[0].entity});
  }
  expect(model).toBe("gpt-6.2-sol");
  const f=JSON.parse(q.input.filter((v:{role?:string;content?:string})=>v.role==="user"&&v.content?.startsWith('{"task"')).at(-1).content),e=phase==="request"?f.events.find((x:{lane:string})=>x.lane==="request"):f.events.find((x:{id:string})=>x.id===eventId),a=f.facts.originalInspections?.[0];
  const raw=q.input.filter((v:{type?:string})=>v.type==="function_call_output").at(-1)?.output,prev=typeof raw==="string"?JSON.parse(raw):null;
  const n=phase==="request"?steps[calls.filter(x=>x.startsWith("request_")).length]:(unsupportedImage?["read_supplier_source_observations","ask_supplier_clarification"][supplierTurns++]:supplierTurns++===0?"ask_supplier_clarification":null),name=n?(phase==="request"?"request_":"supplier_")+n:"wait_for_case_event";
  expect(q.tools.some((t:{name:string})=>t.name===name),JSON.stringify({name,tools:q.tools.map((t:{name:string})=>t.name),facts:f.facts})).toBe(true);
  const wait=f.waitDependencies?.find((d:{wakeOn:string})=>d.wakeOn==="SUPPLIER_REPLY_RECEIVED"),args:Record<string,unknown>=n?{caseEventId:e.id,caseSourceVersion:e.version}:wait?{dependencyId:wait.dependencyId,wakeOn:wait.wakeOn}:{dependencyId:"HOLD",wakeOn:"SAFETY_REVIEW"};
  if(n==="inspect_original_attachment")Object.assign(args,{attachmentId:a.id,sha256:a.sha256});
  if(n==="record_case_disposition")Object.assign(args,{disposition:"DEMAND",sourceQuote:subject});
  if(n==="save_extracted_demand")Object.assign(args,{sourceId:a.id,worksheetRows:[2]});
  if(n==="get_inventory_coverage"||n==="research_supplier_candidates")Object.assign(args,{lineIds:f.facts.stockRows.map((r:{lineId:string})=>r.lineId)});
  if(n==="choose_supplier_shortlist")Object.assign(args,{evidenceVersion:prev.data.evidenceVersion,lines:prev.data.lines.map((l:{lineId:string;candidates:Array<{candidateId:string;evidence:Array<{evidenceId:string}>}>})=>({lineId:l.lineId,choices:l.candidates.map(c=>({candidateId:c.candidateId,evidenceId:c.evidence[0].evidenceId,reasonCodes:["PRODUCT_MATCH"]}))}))});
  if(n==="prepare_and_queue_rfq")Object.assign(args,{planDigest:prev.data.planDigest});
  if(n==="ask_supplier_clarification"){if(unsupportedImage)expect(prev).toMatchObject({ok:true,code:"SUPPLIER_SOURCE_OBSERVATIONS_READ",data:{commercialUse:false,complete:false}});const entry=f.facts.supplierOfferProgress.find((r:{eventId:string;reason?:string})=>r.eventId===eventId&&r.reason);expect(entry.reason).toBe("SOURCE_PACKET_INCOMPLETE");expect(Object.keys(args)).toEqual(["caseEventId","caseSourceVersion"]);}
  calls.push(name);return out(name,args);
 });
 resetRecordedTransportMessages();
 try{await runWithTenant({organizationId:org,source:"test"},async()=>{
  const owner=await db.user.create({data:{name:"Fixture owner",email:randomUUID()+"@fixture.test",role:"OWNER",isActive:true,passwordHash:"fixture"}});
  await db.contact.create({data:{email:buyer,kind:"CUSTOMER",name:"Fixture buyer"}});
  let salesId="",procId="";for(const [role,address] of [["SALES",sales],["PROCUREMENT",proc]] as const){const box=await saveMailboxConnection({role,provider:"GMAIL",address,status:"CONNECTED",config:{accountEmail:address,googleSubject:"fixture-"+role,sendingEnabled:true,grantedScopes:["https://www.googleapis.com/auth/gmail.readonly","https://www.googleapis.com/auth/gmail.send"]},secrets:{ACCESS_TOKEN:"fixture-only",REFRESH_TOKEN:"fixture-only",EXPIRES_AT:String(Date.now()+3600000)}});if(role==="SALES")salesId=box.id;else procId=box.id;}
  const supplier=await db.supplier.create({data:{name:"Fixture verified supplier",email:seller,domain:"supplier-fixture.test",status:"ACTIVE",identityStatus:"VERIFIED",lastVerifiedAt:new Date(Date.now()-1000)}});
  const loc=await db.inventoryLocation.create({data:{name:"Fixture warehouse",code:"QA"}}),product=await db.product.create({data:{name:description,sku:"QA-1",category:"fasteners",unit:"pcs"}});
  await db.inventoryStock.create({data:{productId:product.id,locationId:loc.id,quantityOnHand:0,quantityReserved:0,lastUpdatedAt:new Date(Date.now()-1000)}});
  await db.supplierProduct.create({data:{supplierId:supplier.id,productId:product.id,title:description,sku:"SELLER-1",lastSeenAt:new Date(Date.now()-1000),sourceUrl:"https://supplier-fixture.test/catalogue/1"}});
  await db.appSetting.create({data:{key:"procurement.agent.v1",value:JSON.stringify({...deriveIntakePolicy({sales,procurement:proc,whatsapp:null,caseCalls:48,monthlyAed:30,research:false,outreach:true})!,agentFirst:{enabled:true,maxCalls:48,maxUsd:5,governor},...(unsupportedImage?{allowProcurementDocuments:true}:{}),negotiationWindow:{startHour:0,endHour:24,minIntervalMinutes:1,maximumAgeHours:48}})}});
  await db.sourcingPolicy.create({data:{organizationId:org,commercialWorkflow:"OWNER_APPROVAL",outreachEnabled:true,followUpEnabled:true,negotiationEnabled:true,maxNegotiationRounds:2,sourcingMode:"LEGACY_ENQUIRY",maxItemsPerEnquiry:50,escalationJson:JSON.stringify({allowFreshSearch:false})}});
  expect((await saveWorkspaceAutomationConfig({sourcing:"auto",mail:"auto",negotiation:"auto"},{id:owner.id,label:"Fixture owner",role:"OWNER"},org)).config).toMatchObject({mail:"auto",negotiation:"auto"});
  const incoming=await ingestInboundMessage({channel:"EMAIL",externalMessageId:randomUUID(),from:buyer,to:sales,subject,body:"",nativeSalesOrigin:{provider:"GMAIL",address:sales,connectionId:salesId},attachments:[{filename:"current-request.xlsx",buffer:bytes}]});
  const admitted=await processInboundMessage(incoming.messageId);expect(admitted.outcome).toBe("neutral_case_created");const id=admitted.enquiryId!;
  expect((await runNextJob("clarification-rfq",{organizationId:org,types:["EXTRACT_ENQUIRY"]})).outcome).toBe("completed");
  const rfq=await db.sourcingMessage.findFirstOrThrow({where:{enquiryId:id,kind:"RFQ_INITIAL"}}),thread=await db.supplierThread.findUniqueOrThrow({where:{id:rfq.threadId!}});expect(rfq.status).toBe("SENT");expect(getRecordedTransportMessages()).toHaveLength(1);
  // An actual image-only synthetic price grid, not a missing attachment or an
  // invented OCR result. Its authenticated current RFQ receipt is retained.
  const png=unsupportedImage?await sharp(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="640" height="140"><rect width="640" height="140" fill="white"/><g font-size="17"><text x="12" y="30">Current quotation | Quantity | Unit price</text><text x="12" y="65">M8 flat washer DIN 125 A | 12 PCS | AED 12.50</text></g></svg>')).png().toBuffer():null;
  const at=new Date(),mid="<incomplete-"+randomUUID()+"@supplier-fixture.test>",body=unsupportedImage?"Please find our current quotation attached.":"Thank you. Please find attached; the quote file has not transferred completely. Please clarify if details are missing.";
  const input={provider:"GMAIL" as const,externalMessageId:mid,providerNativeReplyId:"native-"+randomUUID(),nativeConnectionId:procId,from:seller,mailboxRole:"PROCUREMENT" as const,mailboxAddress:proc,subject:"Re: "+rfq.subject,internetMessageId:mid,body,receivedAt:at,providerReceivedAt:at,providerThreadId:rfq.providerThreadId!,inReplyTo:rfq.providerMessageId!,attachmentFetchIncomplete:!unsupportedImage,...(png?{sourcePacketComplete:true,attachments:[{filename:"quotation.png",buffer:png}]}:{})};
  const captured=await captureResponsesReply(thread,input,"PROVIDER_THREAD");expect(captured.status).toBe("MATCHED");const evt=await db.sourcingMessage.findFirstOrThrow({where:{enquiryId:id,threadId:thread.id,kind:"PROCUREMENT_AGENT_REPLY"}});eventId=evt.id;const d=JSON.parse(evt.decisionJson);expect(d.complete).toBe(false);
  if(png){
   expect(d).not.toHaveProperty("ordinary");expect(d).not.toHaveProperty("doc");expect(d).not.toHaveProperty("proofDigest");
   const original=await db.attachment.findFirstOrThrow({where:{organizationId:org,supplierReplyId:d.replyId}}),sha=createHash("sha256").update(png).digest("hex");
   expect(original).toMatchObject({filename:"quotation.png",sha256:sha,sizeBytes:png.length});expect(await readAttachment(original.storagePath)).toEqual(png);
   const view=await readSupplierReplySourceInspection(org,owner.id,d.replyId);expect(view).toMatchObject({complete:false,pricingEligible:false,files:[{attachmentId:original.id,sha256:sha,status:"UNREADABLE"}]});expect(view?.observations.filter(o=>o.source==="DOCUMENT")).toEqual([]);
   expect(await captureResponsesReply(thread,input,"PROVIDER_THREAD")).toMatchObject({status:"MATCHED",duplicate:true});
   expect(await db.attachment.count({where:{organizationId:org,supplierReplyId:d.replyId}})).toBe(1);expect(await db.sourcingMessage.count({where:{organizationId:org,enquiryId:id,kind:"PROCUREMENT_AGENT_REPLY"}})).toBe(1);
  }
  const preview=()=>db.$transaction(tx=>nativeSupplierClarificationCandidate(tx,org,id,eventId));expect(await preview()).toMatchObject({eventId,sourceVersion:d.sourceVersion,reason:"SOURCE_PACKET_INCOMPLETE",supplierLineNos:[1]});
  await db.sourcingMessage.update({where:{id:evt.id},data:{body:"changed original"}});expect(await preview()).toBeNull();await db.sourcingMessage.update({where:{id:evt.id},data:{body:evt.body}});
  await db.sourcingPolicy.update({where:{organizationId:org},data:{pausedAt:new Date()}});expect(await preview()).toBeNull();await db.sourcingPolicy.update({where:{organizationId:org},data:{pausedAt:null}});
  if(governor){
   // Reproduce only a previously known invalid source-validation checkpoint,
   // not an uncertain provider decision or commercial effect. Actual matched
   // event above still supplies the independent corrective scope.
   const key="procurement.case.v2:"+id,row=await db.appSetting.findFirstOrThrow({where:{key}}),m=JSON.parse(row.value);
   m.last="GOVERNOR_INSUFFICIENT_EVIDENCE";m.history.push({event:eventId,version:d.sourceVersion,action:"record_supplier_offers",ok:false,code:"EXACT_ROWS_UNRESOLVED",refs:[]});
   await db.appSetting.update({where:{organizationId_key:{organizationId:org,key}},data:{value:JSON.stringify(m)}});
  }
  phase="reply";expect((await runNextJob("clarification-reply",{organizationId:org,types:["PROCUREMENT_AGENT_REPLY"]})).outcome).toBe("completed");
  expect(calls.filter(c=>c==="supplier_ask_supplier_clarification")).toHaveLength(1);if(unsupportedImage)expect(calls.filter(c=>c==="supplier_read_supplier_source_observations")).toHaveLength(1);expect(govCalls).toEqual(governor?["inspect_evidence","direct_corrective_action"]:[]);
  const clarification=await db.sourcingMessage.findFirstOrThrow({where:{organizationId:org,enquiryId:id,kind:"NEGOTIATION"}});expect(clarification).toMatchObject({status:"SENT",recipient:seller,senderAddress:proc,round:1,threadId:thread.id});expect(JSON.parse(clarification.decisionJson)).toMatchObject({agentEventId:eventId,nativeClarification:{eventId,sourceVersion:d.sourceVersion,initialId:rfq.id},targetPriceStated:false,providerSimulated:true});
  expect(clarification.body).toContain("unit price and currency");expect(clarification.body).toContain("not an order or acceptance");expect(clarification.body).not.toContain(buyer);expect(getRecordedTransportMessages()).toHaveLength(2);
  expect(await preview()).toBeNull();await dispatchPendingForEnquiry(id,{exactNegotiationMessageIds:[clarification.id]});expect(getRecordedTransportMessages()).toHaveLength(2);
  expect(await db.sourcingOfferVersion.count({where:{enquiryId:id}})).toBe(0);expect(await db.customerQuotation.count({where:{enquiryId:id}})).toBe(0);expect(await db.approval.count({where:{enquiryId:id}})).toBe(0);expect(await db.purchaseOrder.count()).toBe(0);expect(await db.salesOrder.count()).toBe(0);expect(await db.supplierOffer.count()).toBe(0);
 });}finally{vi.restoreAllMocks();vi.unstubAllGlobals();vi.unstubAllEnvs();await rawDb.$disconnect();}
}
it.each([false,true])("asks one fixed nonbinding clarification for an exact incomplete reply (known validation checkpoint=%s)",async governor=>runClarification(governor),240000);
it("retains the exact matched unreadable supplier PNG and asks one bounded nonbinding same-thread clarification without commercial authority",async()=>runClarification(false,true),240000);
