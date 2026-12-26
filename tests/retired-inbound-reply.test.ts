import {fixtureMime} from "./fixtures/ordinaryProcurementMail";
import {createHash,randomUUID} from "node:crypto";
import {expect,it,vi} from "vitest";
import {db,rawDb} from "../src/lib/db";
import {runWithTenant} from "../src/lib/tenant";
import {isActiveV2Case} from "../src/lib/procurement/activeCaseOwnership";
import {ingestUnattendedSupplierReply} from "../src/lib/unattended/replies";
import {ingestSupplierReply} from "../src/lib/workflow/supplierReply";
import {ingestInboundMessage,processInboundMessage} from "../src/lib/workflow/enquiry";
import {caseRequestSource} from "../src/lib/procurement/responsesAgent";
import {runAgentFirstCase} from "../src/lib/procurement/caseRuntime";
import {deriveIntakePolicy} from "../src/lib/procurement/defaultIntakePolicy";
import {captureBuyerEvent} from "../src/lib/procurement/buyerEvent";
import {retainParkedProcurementMail} from "../src/lib/procurement/retiredInbound";
import {RETIRED_PROCUREMENT_REASON} from "../src/lib/procurement/retiredWorkflow";
import {saveMailboxConnection} from "../src/lib/email/mailboxes";

it("retains retired supplier originals but admits only verified V2 supplier reply receipts",async()=>{
 expect(new URL(process.env.DATABASE_URL!).hostname).toBe("127.0.0.1");expect(process.env.ARGUS_TRANSPORT).toBe("recording");expect(process.env.NODE_OPTIONS).toContain("integration-net-fence");
 const org=(await rawDb.organization.create({data:{slug:"retired-reply-"+randomUUID(),name:"Synthetic reply ownership"}})).id;
 const fetch=vi.spyOn(globalThis,"fetch").mockImplementation(async()=>{throw Error("No provider calls permitted");});
 vi.stubEnv("ARGUS_RESPONSES_API_KEY","");vi.stubEnv("ARGUS_RESPONSES_ENABLED","1");vi.stubEnv("ARGUS_AGENT_FIRST_ENABLED","1");
 try{await runWithTenant({organizationId:org,source:"test"},async()=>{
  const sales="sales@retired-fixture.test",proc="procurement@retired-fixture.test",supplierAddress="supplier@retired-fixture.test";
  for(const [role,address] of [["SALES",sales],["PROCUREMENT",proc]] as const)await saveMailboxConnection({role,provider:"GMAIL",address,status:"CONNECTED",config:{accountEmail:address,googleSubject:role,grantedScopes:["https://www.googleapis.com/auth/gmail.readonly"]},secrets:{ACCESS_TOKEN:"fixture",EXPIRES_AT:String(Date.now()+600000)}});
  const sb=await db.mailboxConnection.findFirstOrThrow({where:{role:"SALES"}}),pb=await db.mailboxConnection.findFirstOrThrow({where:{role:"PROCUREMENT"}});
  await db.sourcingPolicy.create({data:{organizationId:org,commercialWorkflow:"OWNER_APPROVAL",outreachEnabled:false}});
  const policy=deriveIntakePolicy({sales,procurement:proc,whatsapp:null,caseCalls:24,monthlyAed:20,research:false,outreach:false})!;
  await db.appSetting.create({data:{key:"procurement.agent.v1",value:JSON.stringify({...policy,allowCommercialData:true})}});
  const supplier=await db.supplier.create({data:{name:"Fixture supplier",email:supplierAddress,status:"ACTIVE",identityStatus:"VERIFIED"}});
  const historical=await db.enquiry.create({data:{publicRef:"ENQ-OLD-"+randomUUID(),channel:"EMAIL",rawText:"Original historical case",classification:"RFQ",status:"SOURCING"}});
  const oldVersion="a".repeat(64);
  await db.appSetting.create({data:{key:"procurement.agent.run.v1:"+historical.id,value:JSON.stringify({version:1,engine:"RESPONSES",sourceVersion:oldVersion,phase:"READING",calls:0,read:false,lastCode:null})}});
  async function issued(enquiryId:string){
   const key=randomUUID(),parent="<"+key+"@fixture.test>",sentAt=new Date(Date.now()-60000),token=randomUUID().replaceAll("-","");
   const thread=await db.supplierThread.create({data:{enquiryId,supplierId:supplier.id,supplierEmail:supplierAddress,token:key,correlationToken:token,providerThreadId:key,providerMessageId:parent,firstSentAt:sentAt,status:"AWAITING"}});
   const outbound=await db.outboundMessage.create({data:{operationKey:key,kind:"SUPPLIER_RFQ",channel:"EMAIL",recipient:supplierAddress,body:"Fixture RFQ",status:"SENT",providerMessageId:parent,providerThreadId:key,sentAt}});
   await db.sourcingMessage.create({data:{enquiryId,threadId:thread.id,kind:"RFQ_INITIAL",status:"SENT",operationKey:key,body:"Fixture RFQ",recipient:supplierAddress,outboundMessageId:outbound.id,providerMessageId:parent,providerThreadId:key,sentAt,mailboxRole:"PROCUREMENT",senderAddress:proc}});
   const at=new Date(Date.now()-2000),externalMessageId="<"+randomUUID()+"@fixture.test>";
   return {provider:"GMAIL" as const,externalMessageId,internetMessageId:externalMessageId,sourcePacketComplete:true,attachmentFetchIncomplete:false,providerNativeReplyId:randomUUID(),nativeConnectionId:pb.id,mailboxRole:"PROCUREMENT",mailboxAddress:proc,providerThreadId:key,inReplyTo:parent,from:supplierAddress,subject:"Re: [ARGUS-RFQ:"+token+"]",body:"M6 hex nuts 10 PCS AED 1.90",receivedAt:at,providerReceivedAt:at};
  }
  expect(await isActiveV2Case(db,org,historical.id)).toBe(false);
  const file=Buffer.from("Description,Qty,Unit,Price\nM6 hex nuts,10,PCS,1.90"),incoming={...await issued(historical.id),attachments:[{filename:"quote.csv",buffer:file}]};
  const unavailable=await ingestUnattendedSupplierReply({...incoming,internetMessageId:null});expect(unavailable).toMatchObject({handled:true,enqueueFailed:true});expect(unavailable?.enquiryId).toBeUndefined();expect(await db.message.count({where:{externalMessageId:incoming.externalMessageId}})).toBe(0);
  const old=await ingestUnattendedSupplierReply(incoming);expect(old).toMatchObject({handled:true,status:"NEEDS_REVIEW",enquiryId:historical.id,reason:RETIRED_PROCUREMENT_REASON});
  const preserved=await db.message.findFirstOrThrow({where:{externalMessageId:incoming.externalMessageId},include:{attachments:true}});
  expect(preserved.body).toBe(incoming.body);expect(preserved.enquiryId).toBeNull();expect(preserved.processingStatus).toBe("NEEDS_REVIEW");expect(preserved.attachments.map(a=>a.sha256)).toEqual([createHash("sha256").update(file).digest("hex")]);
  expect(JSON.parse(preserved.rawMeta??"{}").parkedProcurementReceipt.relatedEnquiryId).toBe(historical.id);
  expect((await processInboundMessage(preserved.id)).outcome).toBe("historical_procurement_reply_parked");
  expect((await ingestUnattendedSupplierReply(incoming))?.duplicate).toBe(true);
  // Top-level supplier routing may not enqueue the retired sourcing job.
  expect((await ingestSupplierReply(incoming)).handled).toBe(true);
  expect(await db.backgroundJob.count()).toBe(0);expect(await db.sourcingOfferVersion.count()).toBe(0);expect(await db.supplierEmailReply.count({where:{extractionStatus:{not:"SOURCE_ONLY"}}})).toBe(0);expect(await db.supplierEmailReply.count({where:{extractionStatus:"SOURCE_ONLY",supplierQuoteId:null,purchaseOrderId:null}})).toBe(1);
  const fresh=await ingestInboundMessage({channel:"EMAIL",externalMessageId:randomUUID(),from:"buyer@retired-fixture.test",to:sales,subject:"Please quote",body:"Please quote M6 hex nuts - 10 PCS",nativeSalesOrigin:{connectionId:sb.id,address:sales,provider:"GMAIL"}});
  const admitted=await processInboundMessage(fresh.messageId);expect(admitted.outcome).toBe("neutral_case_created");const active=admitted.enquiryId!;
  expect(await isActiveV2Case(db,org,active)).toBe(false);
  const job=await db.backgroundJob.findFirstOrThrow({where:{type:"EXTRACT_ENQUIRY",idempotencyKey:"neutral-case:"+fresh.messageId}});
  await db.backgroundJob.update({where:{id:job.id},data:{status:"PROCESSING",attempts:1,lockedBy:"fixture",leaseExpiresAt:new Date(Date.now()+60000)}});
  const j={enquiryId:active,jobId:job.id,workerId:"fixture",attempt:1};
  expect((await caseRequestSource(db,org,j)).data?.sourceId).toBe(fresh.messageId);
  await runAgentFirstCase(j,"EXTRACT_ENQUIRY");expect(await isActiveV2Case(db,org,active)).toBe(true);expect(await isActiveV2Case(db,"wrong-tenant",active)).toBe(false);
  const native=await issued(active);const n=await ingestUnattendedSupplierReply(native);expect(n).toMatchObject({handled:true,status:"MATCHED",enquiryId:active});
  expect(await db.sourcingMessage.count({where:{enquiryId:active,kind:"PROCUREMENT_AGENT_REPLY"}})).toBe(1);
  expect(await db.backgroundJob.count({where:{type:"PROCUREMENT_AGENT_REPLY"}})).toBe(1);
  expect(await db.message.count({where:{externalMessageId:native.externalMessageId}})).toBe(0);
  const cfg=await db.sourcingPolicy.findFirstOrThrow(),retryId="<"+randomUUID()+"@fixture.test>",retry={...native,externalMessageId:retryId,internetMessageId:retryId,providerNativeReplyId:randomUUID()};
  // Existing ACTIVE tenants without a policy get ordinary default provisioning.
  // Reproduce genuinely unavailable policy in a synthetic suspended company,
  // which cannot be automatically provisioned or resumed by an inbound reply.
  const company=await db.organization.findUniqueOrThrow({where:{id:org},select:{status:true}});expect(company.status).toBe("ACTIVE");
  await db.organization.update({where:{id:org},data:{status:"SUSPENDED"}});
  await db.sourcingPolicy.delete({where:{id:cfg.id}});
  await expect(ingestSupplierReply(retry)).rejects.toThrow("NATIVE_REPLY_POLICY_UNAVAILABLE");
  const retained=await db.message.findFirstOrThrow({where:{externalMessageId:retry.externalMessageId}});
  expect(retained.body).toBe(retry.body);expect(retained.skipReason).toContain("retained for retry");
  expect(await db.supplierEmailReply.count({where:{externalMessageId:retry.externalMessageId}})).toBe(0);
  expect(await db.supplierOffer.count()+await db.purchaseOrder.count()).toBe(0);
  const priorCount=await db.sourcingMessage.count({where:{enquiryId:active,kind:"PROCUREMENT_AGENT_REPLY"}});
  expect(await db.sourcingPolicy.count()).toBe(0);
  await db.sourcingPolicy.create({data:cfg});
  await db.organization.update({where:{id:org},data:{status:company.status}});
  expect(await ingestSupplierReply(retry)).toMatchObject({handled:true,status:"MATCHED",enquiryId:active});
  expect(await ingestSupplierReply(retry)).toMatchObject({handled:true,status:"MATCHED",duplicate:true});
  expect(await db.sourcingMessage.count({where:{enquiryId:active,kind:"PROCUREMENT_AGENT_REPLY"}})).toBe(priorCount+1);
  // Exact pre-issued quotation fixtures represent existing records, not newly generated approvals.
  const buyer="buyer@retired-fixture.test";
  async function issuedQuote(enquiryId:string,version=1){
   const ref="QT-"+randomUUID(),key=randomUUID(),parent="<"+key+"@fixture.test>",sentAt=new Date(Date.now()-60000),at=new Date(Date.now()-2000);
   const quote=await db.customerQuotation.create({data:{enquiryId,quoteNumber:ref,version,customerName:"Synthetic buyer",customerEmail:buyer,sentTo:buyer,status:"SENT",sentAt,sentChannel:"EMAIL",providerMessageId:parent,providerThreadId:key,currency:"AED",subtotal:19,total:19,taxAmount:0}});
   const id="<"+randomUUID()+"@retired-fixture.test>",subject="Re: "+ref,body="We accept quotation "+ref+" v"+version+" in full as issued.";const raw=await fixtureMime(buyer,sales,subject,id,body,undefined,parent);
   const input={provider:"GMAIL" as const,externalMessageId:id,internetMessageId:id,loadOriginalMime:async()=>raw,from:buyer,subject,body,providerThreadId:key,inReplyTo:parent,mailboxRole:"SALES",mailboxAddress:sales,receivedAt:at,providerReceivedAt:at,sourcePacketComplete:true};
   const review=await db.customerAcceptanceReview.create({data:{quotationId:quote.id,quotationVersion:version,externalMessageId:input.externalMessageId,fromAddress:buyer,bodySummary:input.body,provider:"GMAIL",mailboxRole:"SALES",mailboxAddress:sales,receivedAt:at}});
   return {quote,input,review};
  }
  const oldBuyer=await issuedQuote(historical.id);
  expect(await captureBuyerEvent(oldBuyer.review.id,historical.id,oldBuyer.quote.id,oldBuyer.input,0,false)).toBe(false);
  const oldBuyerSource=await retainParkedProcurementMail(oldBuyer.input,historical.id);
  expect((await db.message.findUniqueOrThrow({where:{id:oldBuyerSource.messageId}})).body).toBe(oldBuyer.input.body);
  expect(await db.customerAcceptanceReview.findUnique({where:{id:oldBuyer.review.id}})).toEqual(oldBuyer.review);
  expect(await db.customerQuotation.findUnique({where:{id:oldBuyer.quote.id}})).toEqual(oldBuyer.quote);
  const activeBuyer=await issuedQuote(active);
  expect(await captureBuyerEvent(activeBuyer.review.id,active,activeBuyer.quote.id,activeBuyer.input,0,false)).toBe(true);
  expect(await captureBuyerEvent(activeBuyer.review.id,active,activeBuyer.quote.id,activeBuyer.input,0,false)).toBe(true);
  expect(await db.sourcingMessage.count({where:{enquiryId:active,kind:"PROCUREMENT_AGENT_BUYER"}})).toBe(1);
  expect(await db.backgroundJob.count({where:{type:"PROCUREMENT_AGENT_BUYER"}})).toBe(1);
  const pausedBuyer=await issuedQuote(active,2),pausedRead=vi.fn(pausedBuyer.input.loadOriginalMime);const activePolicy=await db.sourcingPolicy.findFirstOrThrow();await db.sourcingPolicy.update({where:{id:activePolicy.id},data:{pausedAt:new Date()}});
  expect(await captureBuyerEvent(pausedBuyer.review.id,active,pausedBuyer.quote.id,{...pausedBuyer.input,loadOriginalMime:pausedRead},0,false)).toBe(false);expect(pausedRead).not.toHaveBeenCalled();
  expect(await db.customerAcceptanceReview.findUniqueOrThrow({where:{id:pausedBuyer.review.id}})).toMatchObject({status:"WAITING_FOR_COMPLETE_BUYER_ACCEPTANCE",reviewNote:expect.stringContaining("paused")});
  expect(await db.backgroundJob.count({where:{type:"PROCUREMENT_AGENT_BUYER"}})).toBe(1);expect(await db.sourcingMessage.count({where:{enquiryId:active,kind:"PROCUREMENT_AGENT_BUYER"}})).toBe(1);
  expect(await db.sourcingOfferVersion.count()).toBe(0);expect(await db.salesOrder.count()).toBe(0);expect(await db.purchaseOrder.count()).toBe(0);
 });expect(fetch).not.toHaveBeenCalled();}finally{vi.unstubAllEnvs();fetch.mockRestore();vi.restoreAllMocks();}
},60000);
