import {saveWorkspaceAutomationConfig} from "../src/lib/automation/workspaceControls";
import {randomUUID} from "node:crypto";
import ExcelJS from "exceljs";
import {expect,it,vi} from "vitest";
import {db,rawDb} from "../src/lib/db";
import {runWithTenant} from "../src/lib/tenant";
import {saveMailboxConnection} from "../src/lib/email/mailboxes";
import {deriveIntakePolicy} from "../src/lib/procurement/defaultIntakePolicy";
import {ingestInboundMessage,processInboundMessage} from "../src/lib/workflow/enquiry";
import {runNextJob} from "../src/lib/workflow/process";
import {captureResponsesReply} from "../src/lib/procurement/responsesReply";
import {partnerAuthorityState} from "../src/lib/procurement/signedOfferAuthority";
import {getRecordedTransportMessages,resetRecordedTransportMessages} from "../src/lib/unattended/transport";
import {saveAttachmentForOrganization} from "../src/lib/storage";
import {cols,terms,fixtureMime} from "./fixtures/ordinaryProcurementMail";
import {nativeReadingPreview,provisionNativeReading} from "../src/lib/procurement/existingTenantIntakePolicy";
import {nativeCommercialPreview,provisionNativeCommercialConsent} from "../src/lib/procurement/nativeCommercialConsent";
import {approveAndSendApproval} from "../src/lib/workflow/approvals";
import {ingestCustomerAcceptanceReply} from "../src/lib/orders/customerAcceptance";
import {boundedBuyerWorkbook} from "../src/lib/procurement/buyerWorkbookCells";

it.each([[1,false,false,false],[47,false,false,false],[1,true,false,false],[1,true,true,false],[1,true,false,true]] as const)("native default binds %i workbook rows (source-first=%s, fractional=%s, qualifier=%s) to one frozen ordinary RFQ and rechecks exact evidence on a DKIM-authenticated reply",async (count,sourceFirst,fractional,qualifier)=>{
 expect(new URL(process.env.DATABASE_URL!).hostname).toBe("127.0.0.1");expect(process.env.ARGUS_TRANSPORT).toBe("recording");expect(process.env.NODE_OPTIONS).toContain("integration-net-fence");
 const org=(await rawDb.organization.create({data:{name:"Workbook sourcing fixture",slug:"native-workbook-firm-"+randomUUID(),defaultCurrency:"AED",minMarginPct:0,taxEnabled:false,inventoryMode:sourceFirst?"SOURCING_FIRST":"STOCK_FIRST",address:"Controlled warehouse"}})).id;
 const sales="sales@buyer-fixture.test",buyer="buyer@customer-fixture.test",proc="proc@buyer-fixture.test",seller="quotes@supplier-fixture.test";
 const baseDescriptions=Array.from({length:count},(_,i)=>qualifier?"Gate valve API 600 Class 150 ASTM A351 CF8M flanged":fractional?"Seamless pipe ASTM A312 TP316L DN25 SCH 40S":`M${i+8} flat washer DIN 125 A zinc-plated steel`),qty=fractional?12.375:12,unit=fractional?"MTR":"PCS",subject="Please quote attached workbook",batches=Math.ceil(count/20);
 const book=new ExcelJS.Workbook(),sheet=book.addWorksheet("Demand");sheet.addRows([["Line","Product description","Quantity","Unit",...(qualifier?["End1Size (mm)"]:[])],...baseDescriptions.map((description,i)=>[i+1,description,qty,unit,...(qualifier?[25]:[])])]);const bytes=Buffer.from(await book.xlsx.writeBuffer());
 const original=qualifier?await boundedBuyerWorkbook(bytes):null;if(qualifier){expect(original).toHaveLength(1);expect(original![0].technical?.size).toBe("25 mm");}
 const descriptions=qualifier?original!.map(r=>r.cells[1]):baseDescriptions;
 const steps=["read_request","inspect_original_attachment","record_case_disposition",...Array(batches).fill("save_extracted_demand"),...Array(batches).fill("get_inventory_coverage"),...Array(batches).fill("research_supplier_candidates"),"inspect_supplier_shortlist","choose_supplier_shortlist","prepare_and_queue_rfq"],calls:string[]=[];let phase="request",eventId="",replyStep=0,buyerStep=0;
 let readEvidence:{verifiedRows:{lineNo:number;sourceLine:number;description:string;quantity:number;unit:string;price:string;currency:string}[];lines:{id:string;lineNo:number}[]}|null=null;
 vi.stubEnv("ARGUS_AGENT_FIRST_ENABLED",undefined);
 for(const [k,v] of Object.entries({ARGUS_RESPONSES_ENABLED:"1",ARGUS_RESPONSES_MODEL:"gpt-6.2-sol",ARGUS_RESPONSES_API_KEY:"fixture-only",ARGUS_RESPONSES_INPUT_USD_PER_M:"2",ARGUS_RESPONSES_OUTPUT_USD_PER_M:"10",ARGUS_RESPONSES_MAX_TURNS:"16",ARGUS_RESPONSES_MAX_CALLS:"24",ARGUS_RESPONSES_PUBLIC_SEARCH:"0",WEB_SEARCH_PROVIDER:"none",ARGUS_COMMERCIAL_EVIDENCE_PUBLIC_KEYS:"[]"}))vi.stubEnv(k,v);
 vi.stubGlobal("fetch",async(input:RequestInfo|URL,init?:RequestInit)=>{
  const url=new URL(typeof input==="string"||input instanceof URL?input.toString():input.url);if(url.href!=="https://api.openai.com/v1/responses"||init?.method!=="POST")throw Error("Only the recorded model adapter is permitted.");
  const q=JSON.parse(String(init.body));expect(q.model).toBe("gpt-6.2-sol");
  const f=JSON.parse(q.input.filter((v:{role?:string;content?:string})=>v.role==="user"&&v.content?.startsWith('{"task"')).at(-1).content),e=phase==="request"?f.events[0]:f.events.find((x:{id:string})=>x.id===eventId),att=f.facts.originalInspections?.[0];
  const raw=q.input.filter((v:{type?:string})=>v.type==="function_call_output").at(-1)?.output,prev=typeof raw==="string"?JSON.parse(raw):null;
 const next=phase==="request"?steps[calls.length]:phase==="reply"?["read_supplier_reply",...Array(batches).fill(count>20?"record_verified_supplier_offers":"record_supplier_offers"),"calculate_commercial_plan",...(fractional?["prepare_customer_quotation"]:[])][replyStep++]:["read_customer_acceptance","record_issued_quote_acceptance","prepare_purchase_approval"][buyerStep++];
  const name=next?(phase==="request"?"request_":phase==="reply"?"supplier_":"buyer_")+next:"wait_for_case_event";
  expect(q.tools.some((t:{name:string})=>t.name===name),JSON.stringify({phase,name,tools:q.tools.map((x:{name:string})=>x.name),facts:f.facts})).toBe(true);
  const ownerWait=!next&&fractional?f.waitDependencies?.find((d:{wakeOn:string})=>d.wakeOn==="OWNER_DECISION_RECORDED"):null;
  const args:Record<string,unknown>=next?{caseEventId:e.id,caseSourceVersion:e.version}:ownerWait?{dependencyId:ownerWait.dependencyId,wakeOn:ownerWait.wakeOn}:{dependencyId:"HOLD",wakeOn:"SAFETY_REVIEW"};
  if(next==="inspect_original_attachment")Object.assign(args,{attachmentId:att.id,sha256:att.sha256});
  if(next==="record_case_disposition")Object.assign(args,{disposition:"DEMAND",sourceQuote:subject});
  const batch=steps.slice(0,calls.length).filter(s=>s===next).length;
  if(next==="save_extracted_demand")Object.assign(args,{sourceId:att.id,worksheetRows:descriptions.slice(batch*20,(batch+1)*20).map((_,i)=>batch*20+i+2)});
  if(next==="get_inventory_coverage"||next==="research_supplier_candidates")Object.assign(args,{lineIds:f.facts.stockRows.slice(batch*20,(batch+1)*20).map((r:{lineId:string})=>r.lineId)});
  if(next==="choose_supplier_shortlist")Object.assign(args,{evidenceVersion:prev.data.evidenceVersion,...(count>20?{lineChoices:prev.data.lines.map((l:{candidates:Array<{candidateOrdinal:number;evidence:Array<{evidenceOrdinal:number;reasonCodes:string[]}>}>})=>l.candidates.map(c=>`${c.candidateOrdinal}/${c.evidence[0].evidenceOrdinal}/${c.evidence[0].reasonCodes.indexOf("PRODUCT_MATCH")+1}`).join(";")||"-")}:{lines:prev.data.lines.map((l:{lineId:string;candidates:Array<{candidateId:string;evidence:Array<{evidenceId:string}>}>})=>({lineId:l.lineId,choices:l.candidates.map(c=>({candidateId:c.candidateId,evidenceId:c.evidence[0].evidenceId,reasonCodes:["PRODUCT_MATCH"]}))}))})});
  if(next==="prepare_and_queue_rfq")Object.assign(args,{planDigest:prev.data.planDigest});
  if(next==="record_supplier_offers"||next==="record_verified_supplier_offers"){
   if(!readEvidence){expect(prev.data.verifiedRows).toHaveLength(count);readEvidence=prev.data;}
   const progress=f.facts.supplierOfferProgress?.find((p:{eventId:string})=>p.eventId===eventId),pending=new Set<number>(progress?.pending.map((p:{sourceLine:number})=>p.sourceLine)??readEvidence!.verifiedRows.map(r=>r.sourceLine));
   const selected=readEvidence!.verifiedRows.filter(r=>pending.has(r.sourceLine)).slice(0,20);expect(selected.length).toBeGreaterThan(0);
   Object.assign(args,{sourceVersion:e.version,...(next==="record_verified_supplier_offers"?{sourceLines:selected.map(r=>r.sourceLine)}:{rows:selected.map(r=>({lineId:readEvidence!.lines.find(l=>l.lineNo===r.lineNo)!.id,description:r.description,quantityText:String(r.quantity),unitText:r.unit,priceText:r.price,currency:r.currency,sourceLine:r.sourceLine}))})});
  }
  if(next==="calculate_commercial_plan"){
   const rows=await db.sourcingOfferVersion.findMany({where:{organizationId:org,status:"VALID",eligible:true},select:{id:true}});expect(rows).toHaveLength(count);Object.assign(args,{offerIds:rows.map(r=>r.id)});
  }
  if(next==="prepare_customer_quotation"){expect(prev.code).toBe("COST_CANDIDATE_REQUIRES_RELEASE");expect(prev.data.standardTotal).toBe(24.75);Object.assign(args,{planId:prev.recordIds[0],inputHash:prev.data.inputHash});}
  if(next==="record_issued_quote_acceptance")Object.assign(args,{sourceVersion:prev.data.sourceVersion,quoteNumber:prev.data.quote.number,quoteVersion:prev.data.quote.version});
  if(next==="prepare_purchase_approval"){expect(prev.code).toBe("EXACT_BUYER_ACCEPTANCE_RECORDED");Object.assign(args,{reviewId:prev.recordIds[0]});}
  calls.push(name);return Response.json({id:"fixture-"+calls.length,model:q.model,status:"completed",output:[{type:"function_call",name,arguments:JSON.stringify(args),call_id:"call-"+calls.length}],usage:{input_tokens:1,output_tokens:1}});
 });
 resetRecordedTransportMessages();
 try{await runWithTenant({organizationId:org,source:"test"},async()=>{
  const owner=await db.user.create({data:{name:"Fixture owner",email:randomUUID()+"@fixture.test",role:"OWNER",isActive:true,passwordHash:"fixture"}});
  await db.contact.create({data:{email:buyer,kind:"CUSTOMER",name:"Fixture buyer"}});
  let salesId="",procId="";for(const [role,address] of [["SALES",sales],["PROCUREMENT",proc]] as const){const box=await saveMailboxConnection({role,provider:"GMAIL",address,status:"CONNECTED",config:{accountEmail:address,googleSubject:"fixture-"+role,sendingEnabled:true,grantedScopes:["https://www.googleapis.com/auth/gmail.readonly","https://www.googleapis.com/auth/gmail.send"]},secrets:{ACCESS_TOKEN:"fixture-only",REFRESH_TOKEN:"fixture-only",EXPIRES_AT:String(Date.now()+3600000)}});if(role==="SALES")salesId=box.id;else procId=box.id;}
  const supplier=await db.supplier.create({data:{name:"Fixture verified supplier",email:seller,domain:"supplier-fixture.test",status:"ACTIVE",identityStatus:"VERIFIED",lastVerifiedAt:new Date(Date.now()-1000)}});
  const location=sourceFirst?null:await db.inventoryLocation.create({data:{name:"Fixture warehouse",code:"QA"}});
  for(const [i,description] of descriptions.entries()){
   const product=sourceFirst?null:await db.product.create({data:{name:description,sku:"QA-"+i,category:"fasteners",unit:"pcs"}});
   if(product&&location)await db.inventoryStock.create({data:{productId:product.id,locationId:location.id,quantityOnHand:0,quantityReserved:0,lastUpdatedAt:new Date(Date.now()-1000)}});
   await db.supplierProduct.create({data:{supplierId:supplier.id,productId:product?.id??null,title:description,sku:sourceFirst?null:"SELLER-"+i,lastSeenAt:new Date(Date.now()-1000),sourceUrl:"https://supplier-fixture.test/catalogue/"+i}});
  }
  const policy={...deriveIntakePolicy({sales,procurement:proc,whatsapp:null,caseCalls:48,monthlyAed:30,research:false,outreach:true})!,agentFirst:{enabled:true,maxCalls:48,maxUsd:5},allowCommercialData:true,allowFirmCommercialEvidence:true,receivingLocation:"Controlled warehouse",permittedSupplierPaymentTerms:["Net 30 days"],customerQuoteTerms:{payment:"Net 30 days",delivery:"Delivered to agreed address",location:"Controlled warehouse",extraDays:1,validHours:12},ordinaryOfferContacts:[{supplierId:supplier.id,address:seller,domain:"supplier-fixture.test",from:new Date(Date.now()-3600000).toISOString(),until:new Date(Date.now()+86400000).toISOString()}]};
  if(!sourceFirst)await db.appSetting.create({data:{key:"procurement.agent.v1",value:JSON.stringify(policy)}});
  await db.pricingRule.create({data:{type:"PERCENT_MARKUP",value:20,scope:"GLOBAL",isActive:true}});
  await db.sourcingPolicy.create({data:{organizationId:org,commercialWorkflow:"OWNER_APPROVAL",outreachEnabled:true,sourcingMode:"LEGACY_ENQUIRY",maxItemsPerEnquiry:50,escalationJson:JSON.stringify({allowFreshSearch:false})}});
  expect((await saveWorkspaceAutomationConfig({sourcing:"auto",mail:"auto",negotiation:"off"},{id:owner.id,label:"Fixture owner",role:"OWNER"},org)).config.mail).toBe("auto");
  if(sourceFirst){
   const actor={id:owner.id,organizationId:org,role:"OWNER"},reading=await nativeReadingPreview(actor);expect(reading?.status).toBe("AUTHORIZE");expect(await provisionNativeReading(actor,reading!.stamp,true)).toBe("READY");
   const preview=await nativeCommercialPreview(actor);expect(preview?.status).toBe("AUTHORIZE");const form=new FormData();for(const [k,v] of Object.entries({commercialScope:preview!.stamp,authorizeCommercial:"yes",receivingLocation:"Controlled warehouse",supplierPayments:"Net 30 days",customerPayment:"Net 30 days",customerDelivery:"Delivered to agreed address",customerLocation:"Controlled warehouse",customerExtraDays:"1",customerValidityDays:"7",stockEnabled:"no",negotiationTiming:"no"}))form.set(k,v);
   expect(await provisionNativeCommercialConsent(actor,form)).toBe("READY");
  }
  const incoming=await ingestInboundMessage({channel:"EMAIL",externalMessageId:randomUUID(),from:buyer,to:sales,subject,body:"",nativeSalesOrigin:{provider:"GMAIL",address:sales,connectionId:salesId},attachments:[{filename:"current-request.xlsx",buffer:bytes}]});
  const admitted=await processInboundMessage(incoming.messageId);expect(admitted.outcome).toBe("neutral_case_created");const id=admitted.enquiryId!;
  await runNextJob("fixture-workbook-rfq",{organizationId:org,types:["EXTRACT_ENQUIRY"]});
  for(let i=0;i<3&&calls.length<steps.length;i++){
   const next=await db.backgroundJob.findFirst({where:{organizationId:org,status:"QUEUED",type:"EXTRACT_ENQUIRY",idempotencyKey:{startsWith:"case-continuation:"+id+":"}}});if(!next)break;
   await db.backgroundJob.update({where:{id:next.id},data:{runAfter:new Date(Date.now()-1000)}});
   await runNextJob("fixture-workbook-rfq-restarted-"+i,{organizationId:org,types:["EXTRACT_ENQUIRY"]});
  }
  const state=await db.appSetting.findFirstOrThrow({where:{key:"procurement.case.v2:"+id}});
  expect(calls.slice(0,steps.length),state.value).toEqual(steps.map(s=>"request_"+s));
  const rfq=await db.sourcingMessage.findFirstOrThrow({where:{enquiryId:id,kind:"RFQ_INITIAL"}}),thread=await db.supplierThread.findUniqueOrThrow({where:{id:rfq.threadId!}}),lines=await db.enquiryItem.findMany({where:{enquiryId:id},orderBy:{lineNo:"asc"}}),line=lines[0];
  const issueStockProof=(l:typeof lines[number])=>{const cov=JSON.parse(l.matchedStockJson!).coverage;expect(cov.basis).toBe(sourceFirst?"SOURCING_FIRST_POLICY":"PHYSICAL_MATCH");expect(Number.isFinite(Date.parse(cov.checkedAt))).toBe(true);if(sourceFirst){expect(cov.sourceDemandDigest).toMatch(/^[a-f0-9]{64}$/);return {v:1,basis:"SOURCING_FIRST_POLICY",checkedAt:new Date(cov.checkedAt).toISOString(),sourceDemandDigest:cov.sourceDemandDigest};}expect(cov.productId).toBe(l.matchedProductId);expect(cov.fromStock).toBe(l.quantityFromStock);expect(cov.toSource).toBe(l.quantityToSource);return {v:1,basis:"PHYSICAL_MATCH",checkedAt:new Date(cov.checkedAt).toISOString(),productId:cov.productId,fromStock:cov.fromStock,toSource:cov.toSource,status:cov.status};};
  const bound=JSON.parse(rfq.decisionJson!);expect(bound.ordinaryBuyerBindings).toEqual(lines.map((l,i)=>({lineId:l.id,boundAt:expect.any(String),sourceVersion:expect.stringMatching(/^[a-f0-9]{64}$/),sellerSku:sourceFirst?null:"SELLER-"+i,issueStockProof:issueStockProof(l),digest:expect.stringMatching(sourceFirst?/^ordinary-case-seller-v1:[a-f0-9]{64}$/:/^ordinary-workbook-v1:[a-f0-9]{64}$/),...(sourceFirst?{caseSeller:expect.objectContaining({kind:"VERIFIED_CASE_SELLER_V1",domain:"supplier-fixture.test",supplierId:supplier.id})}:{})})));expect(getRecordedTransportMessages()).toHaveLength(1);
  const quotedDescriptions=qualifier?bound.rfqLineSnapshot.map((r:{description:string})=>r.description):descriptions;if(qualifier)expect(quotedDescriptions).toEqual([descriptions[0]+" (Size 25 mm)"]);
  phase="reply";const replySubject="Re: "+rfq.subject,mid="<offer@supplier-fixture.test>",body=terms()+"\n"+[cols,...quotedDescriptions.map((d:string,i:number)=>[String(i+1),d,"SELLER-"+i,d,String(qty),unit,"80",fractional?"0.125":"1",fractional?"0.125":"1","2.00","AED","3","None"])].map(r=>r.join(qualifier?"\t":" | ")).join("\n");
  const mime=await fixtureMime(seller,proc,replySubject,mid,body),at=new Date();
  const result=await captureResponsesReply(thread,{provider:"GMAIL",externalMessageId:mid,providerNativeReplyId:"native-workbook-reply",nativeConnectionId:procId,from:seller,mailboxRole:"PROCUREMENT",mailboxAddress:proc,subject:replySubject,internetMessageId:mid,body,receivedAt:at,providerReceivedAt:at,providerThreadId:rfq.providerThreadId!,inReplyTo:rfq.providerMessageId!,loadOriginalMime:async()=>mime},"PROVIDER_THREAD");expect(result.status).toBe("MATCHED");
  const event=await db.sourcingMessage.findFirstOrThrow({where:{enquiryId:id,threadId:thread.id,kind:"PROCUREMENT_AGENT_REPLY"}});eventId=event.id;expect(JSON.parse(event.decisionJson!)).toMatchObject({ordinary:true,complete:true});
  await runNextJob("fixture-workbook-reply",{organizationId:org,types:["PROCUREMENT_AGENT_REPLY"]});
  const offers=await db.sourcingOfferVersion.findMany({where:{enquiryId:id,threadId:thread.id},orderBy:{enquiryItemId:"asc"}});expect(offers).toHaveLength(count);expect(offers.every(o=>o.eligible&&o.status==="VALID"),JSON.stringify(offers)).toBe(true);const offer=offers.find(o=>o.enquiryItemId===line.id)!;expect(await partnerAuthorityState(db,offer)).toBe("VERIFIED");
  if(sourceFirst){expect(await db.product.count()).toBe(0);expect(await db.inventoryStock.count()).toBe(0);expect(line.matchedProductId).toBeNull();expect(JSON.parse(line.matchedStockJson!).coverage).toMatchObject({status:"UNKNOWN",basis:"SOURCING_FIRST_POLICY",fromStock:null,toSource:null});expect(JSON.parse(offer.evidenceJson).partner.productId).toBeNull();}
  if(!fractional){const file=await db.attachment.findFirstOrThrow({where:{organizationId:org,enquiryId:id,messageId:incoming.messageId}}),wrong=await saveAttachmentForOrganization(Buffer.alloc(bytes.length),"same-length-corrupt.xlsx",org);
  await db.attachment.update({where:{id:file.id},data:{storagePath:wrong.storagePath}});expect(await partnerAuthorityState(db,offer)).toBe("BLOCKED");
  await db.attachment.update({where:{id:file.id},data:{storagePath:file.storagePath}});expect(await partnerAuthorityState(db,offer)).toBe("VERIFIED");
  await db.enquiryItem.update({where:{id:line.id},data:{rawText:"changed source text"}});expect(await partnerAuthorityState(db,offer)).toBe("BLOCKED");
  await db.enquiryItem.update({where:{id:line.id},data:{rawText:line.rawText}});expect(await partnerAuthorityState(db,offer)).toBe("VERIFIED");
  await db.enquiryItem.update({where:{id:line.id},data:{quantity:qty+1}});expect(await partnerAuthorityState(db,offer)).toBe("BLOCKED");
  await db.enquiryItem.update({where:{id:line.id},data:{quantity:qty}});expect(await partnerAuthorityState(db,offer)).toBe("VERIFIED");
  }
  if(fractional){
   const q=await db.customerQuotation.findFirstOrThrow({where:{enquiryId:id},include:{items:true}});expect(q).toMatchObject({status:"AWAITING_APPROVAL",subtotal:29.7,total:29.7,internalCostComplete:true,internalCostTotal:24.75,sentAt:null});expect(q.items).toHaveLength(1);expect(q.items[0]).toMatchObject({quantity:12.375,procureQuantity:12.375,stockQuantity:0,unitPrice:2.4});
   const a=await db.approval.findFirstOrThrow({where:{organizationId:org,entityId:q.id,type:"CUSTOMER_QUOTATION",status:"PENDING"}});expect(await db.purchaseOrder.count()).toBe(0);expect(getRecordedTransportMessages()).toHaveLength(1);
   const sent=await approveAndSendApproval({approvalId:a.id,userId:owner.id,actorLabel:"Fixture owner"});expect(sent,JSON.stringify(sent)).toMatchObject({ok:true,messageStatus:"SENT"});expect(getRecordedTransportMessages()).toHaveLength(2);
   const issued=await db.customerQuotation.findUniqueOrThrow({where:{id:q.id}});expect(issued.providerMessageId).toBeTruthy();const buyerBody=`We accept quotation ${issued.quoteNumber} v${issued.version} in full as issued.`,buyerSubject="Re: "+getRecordedTransportMessages()[1].subject,buyerMid="<accept@customer-fixture.test>",buyerMime=await fixtureMime(buyer,sales,buyerSubject,buyerMid,buyerBody);const buyerAt=new Date();
   const input={provider:"GMAIL" as const,externalMessageId:buyerMid,providerNativeReplyId:"native-workbook-accept",nativeConnectionId:salesId,providerThreadId:issued.providerThreadId,internetMessageId:buyerMid,from:buyer,subject:buyerSubject,body:buyerBody,receivedAt:buyerAt,providerReceivedAt:buyerAt,mailboxRole:"SALES",mailboxAddress:sales,sourcePacketComplete:true,loadOriginalMime:async()=>buyerMime};
   const accepted=await ingestCustomerAcceptanceReply(input);expect(accepted.handled).toBe(true);expect(await db.purchaseOrder.count()).toBe(0);
   const b=await db.sourcingMessage.findFirst({where:{organizationId:org,enquiryId:id,kind:"PROCUREMENT_AGENT_BUYER"}});expect(b,JSON.stringify({accepted,reviews:await db.customerAcceptanceReview.findMany({where:{quotationId:q.id}}),issued})).not.toBeNull();eventId=b!.id;phase="buyer";await runNextJob("fixture-fractional-buyer",{organizationId:org,types:["PROCUREMENT_AGENT_BUYER"]});
   const po=await db.purchaseOrder.findFirstOrThrow({where:{organizationId:org},include:{lines:true}});expect(po.lines).toHaveLength(1);expect(po.lines[0].quantity.toFixed(4)).toBe("12.3750");expect(po.lines[0].unitPrice.toFixed(4)).toBe("2.0000");expect(po.total.toFixed(4)).toBe("24.7500");expect(po.sentAt).toBeNull();
   const pending=await db.approval.findFirstOrThrow({where:{organizationId:org,entityId:po.id,type:"SUPPLIER_PO",status:"PENDING"}});expect(pending.boundRecipient).toBe(seller);expect(getRecordedTransportMessages()).toHaveLength(2);
   const poSent=await approveAndSendApproval({approvalId:pending.id,userId:owner.id,actorLabel:"Fixture owner"});expect(poSent,JSON.stringify(poSent)).toMatchObject({ok:true,messageStatus:"SENT"});expect(getRecordedTransportMessages()).toHaveLength(3);const issuedPo=await db.purchaseOrder.findFirstOrThrow({where:{id:po.id,status:"SENT"}}),receipt=JSON.parse(issuedPo.sentDocumentJson??"null"),msg=await db.sourcingMessage.findFirstOrThrow({where:{operationKey:"supplier-po:"+po.id,status:"SENT"}}),ledger=await db.outboundMessage.findFirstOrThrow({where:{id:msg.outboundMessageId!,status:"SENT"}});expect(receipt).toMatchObject({kind:"NATIVE_PURCHASE_ISSUED_V1",reviewDigest:null,reviewMode:"RECORDED_TRANSPORT_ONLY",approvalId:pending.id,providerMessageId:issuedPo.providerMessageId,providerThreadId:issuedPo.providerThreadId});expect(ledger.providerMessageId).toBe(issuedPo.providerMessageId);expect(msg.providerMessageId).toBe(issuedPo.providerMessageId);expect(ledger.sentAt).toEqual(issuedPo.sentAt);expect(msg.sentAt).toEqual(issuedPo.sentAt);
   await approveAndSendApproval({approvalId:pending.id,userId:owner.id,actorLabel:"Fixture owner"});await ingestCustomerAcceptanceReply(input);expect(getRecordedTransportMessages()).toHaveLength(3);expect(await db.purchaseOrder.count()).toBe(1);expect(await db.salesOrder.count()).toBe(1);
   console.log("NATIVE_FRACTIONAL_COMMERCIAL_RECEIPT "+JSON.stringify({quantity:"12.3750",stockShare:0,goodsCost:"24.7500",customerTotal:"29.70",ownerApprovals:2,recordedMessages:3}));
  }else{expect(await db.customerQuotation.count()).toBe(0);expect(await db.purchaseOrder.count()).toBe(0);expect(await db.approval.count()).toBe(0);expect(getRecordedTransportMessages()).toHaveLength(1);}
 });}finally{vi.restoreAllMocks();vi.unstubAllGlobals();vi.unstubAllEnvs();await rawDb.$disconnect();}
},360000);
