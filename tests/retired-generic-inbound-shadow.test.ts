import {randomUUID,createHash} from "node:crypto";
import {expect,it,vi} from "vitest";
import {db,rawDb} from "../src/lib/db";
import {runWithTenant} from "../src/lib/tenant";
import {preserveUnmatchedSupplierOutcome,retainParkedProcurementMail} from "../src/lib/procurement/retiredInbound";
import {correlateSupplierReply,ingestSupplierReply} from "../src/lib/workflow/supplierReply";
import {correlateCustomerReply} from "../src/lib/orders/customerAcceptance";
import {isActiveV2Case} from "../src/lib/procurement/activeCaseOwnership";
import {processInboundMessage} from "../src/lib/workflow/enquiry";
import {saveMailboxConnection} from "../src/lib/email/mailboxes";

const synthetic={provider:"GMAIL" as const,mailboxRole:"SALES",mailboxAddress:"sales@shadow-fixture.test",from:"supplier@shadow-fixture.test",externalMessageId:"<shadow-1@fixture.test>",subject:"Price offer",body:"M6 hex nuts 10 PCS, AED 1.90"};
const original=Buffer.from("Description,Qty,Unit,Price\nM6 hex nuts,10,PCS,1.90");
// Shadow contract tests deliberately call no live routing. Existing local
// matching only identifies candidates; retaining source does not grant actions.
it("shadow: distinguish exact/ambiguous historic references and unreferenced vendor/buyer messages without writing commercial effects",async()=>{
 expect(new URL(process.env.DATABASE_URL!).hostname).toBe("127.0.0.1");expect(process.env.ARGUS_TRANSPORT).toBe("recording");expect(process.env.NODE_OPTIONS).toContain("integration-net-fence");
 const org=(await rawDb.organization.create({data:{slug:"shadow-association-"+randomUUID(),name:"Synthetic read-only correlation"}})).id;
 const fetch=vi.spyOn(globalThis,"fetch").mockImplementation(async()=>{throw Error("No network permitted")});
 try{await runWithTenant({organizationId:org,source:"test"},async()=>{
  const enq=await db.enquiry.create({data:{publicRef:"ENQ-LEGACY-SHADOW",classification:"RFQ",channel:"EMAIL",status:"QUOTED",rawText:"Old request"}});
  const supplier=await db.supplier.create({data:{name:"Fixture supplier",email:synthetic.from,status:"ACTIVE",identityStatus:"VERIFIED"}});
  const candidate={quoteId:"historical-quote",supplierId:supplier.id,supplierEmail:synthetic.from,sentTo:synthetic.from,status:"SENT",correlationToken:"AABBCCDDEE",subject:"RFQ",publicRef:enq.publicRef,sentAt:Date.now()-30000,providerThreadId:"old-thread",providerMessageId:"<old-a@fixture.test>"};
  const associated=correlateSupplierReply({fromAddress:synthetic.from,subject:"Re: RFQ",inReplyTo:candidate.providerMessageId},[candidate]);expect(associated.status).toBe("MATCHED");expect(await isActiveV2Case(db,org,enq.id)).toBe(false);
  expect(correlateSupplierReply({fromAddress:synthetic.from,providerThreadId:"old-thread"},[candidate,{...candidate,quoteId:"other-quote",providerMessageId:"<other@fixture.test>"}]).status).toBe("NEEDS_REVIEW");
  expect(correlateSupplierReply({fromAddress:synthetic.from,subject:synthetic.subject,bodyText:synthetic.body},[candidate]).status).toBe("NEEDS_REVIEW");
  expect(correlateSupplierReply({fromAddress:"new-buyer@fixture.test",bodyText:"Please quote M6 hex nuts - 10 PCS"},[candidate]).status).toBe("UNMATCHED");
  const buyer="buyer@shadow-fixture.test",q={quotationId:"old-customer-quote",quoteNumber:"QT-OLD-01",version:1,customerEmail:buyer,sentTo:buyer,status:"SENT",correlationToken:"QAAABBBCCC",providerThreadId:"buyer-thread",providerMessageId:"<buyer-old@fixture.test>",sentAt:Date.now()-30000};
  expect(correlateCustomerReply({fromAddress:buyer,inReplyTo:q.providerMessageId,bodyText:"We accept quotation QT-OLD-01 v1 in full as issued."},[q])).toMatchObject({status:"MATCHED",quotationId:q.quotationId});
  expect(correlateCustomerReply({fromAddress:buyer,providerThreadId:q.providerThreadId,bodyText:"We accept"},[q,{...q,quotationId:"second-quote",providerMessageId:"<second@fixture.test>"}]).status).toBe("NEEDS_REVIEW");
  const retained=await retainParkedProcurementMail({...synthetic,attachments:[{filename:"offer.csv",buffer:original}]},enq.id,"Unreferenced supplier email retained with no commercial action.");
  const m=await db.message.findUniqueOrThrow({where:{id:retained.messageId},include:{attachments:true}});expect(m.processingStatus).toBe("NEEDS_REVIEW");expect(m.body).toBe(synthetic.body);expect(m.attachments.map(a=>a.sha256)).toEqual([createHash("sha256").update(original).digest("hex")]);expect(m.enquiryId).toBeNull();
  expect((await retainParkedProcurementMail({...synthetic,attachments:[{filename:"offer.csv",buffer:original}]},enq.id)).duplicate).toBe(true);
  expect((await processInboundMessage(m.id)).outcome).toBe("historical_procurement_reply_parked");
  expect(await db.enquiry.count()).toBe(1);expect(await db.backgroundJob.count()).toBe(0);expect(await db.supplierEmailReply.count()).toBe(0);expect(await db.sourcingOfferVersion.count()).toBe(0);expect(await db.customerAcceptanceReview.count()).toBe(0);expect(await db.outboundMessage.count()).toBe(0);
 });expect(fetch).not.toHaveBeenCalled();}finally{fetch.mockRestore();}
},30000);

it("preserves an actual UNMATCHED reply once without changing its existing outcome or side effects",async()=>{
 expect(new URL(process.env.DATABASE_URL!).hostname).toBe("127.0.0.1");expect(process.env.ARGUS_TRANSPORT).toBe("recording");expect(process.env.NODE_OPTIONS).toContain("integration-net-fence");
 const org=(await rawDb.organization.create({data:{slug:"unmatched-retention-"+randomUUID(),name:"Synthetic unmatched retention"}})).id;
 const fetch=vi.spyOn(globalThis,"fetch").mockImplementation(async()=>{throw Error("No network permitted")});
 try{await runWithTenant({organizationId:org,source:"test"},async()=>{
  await db.supplier.create({data:{name:"Fixture supplier",email:synthetic.from,status:"ACTIVE",identityStatus:"VERIFIED"}});
  const address="procurement@shadow-fixture.test",nativeId=randomUUID(),internet="<"+nativeId+"@shadow-fixture.test>",at=new Date(Date.now()-1500);
  const box=await saveMailboxConnection({role:"PROCUREMENT",provider:"GMAIL",address,status:"CONNECTED",config:{accountEmail:address,googleSubject:nativeId,grantedScopes:["https://www.googleapis.com/auth/gmail.readonly"]},secrets:{ACCESS_TOKEN:"fixture",EXPIRES_AT:String(Date.now()+3600000)}});
  const packet={...synthetic,subject:"Current supplier price list",body:"Our indicative supplier quotation is attached.",mailboxRole:"PROCUREMENT",mailboxAddress:address,nativeConnectionId:box.id,providerNativeReplyId:nativeId,providerThreadId:"thread-"+nativeId,externalMessageId:internet,internetMessageId:internet,receivedAt:at,providerReceivedAt:at,attachmentFetchIncomplete:false,sourcePacketComplete:true,attachments:[{filename:"offer.csv",buffer:original}]};
  const decision=await ingestSupplierReply(packet);expect(decision).toMatchObject({handled:true,status:"NEEDS_REVIEW"});
  const snapshot=async()=>({replies:await db.supplierEmailReply.findMany(),jobs:await db.backgroundJob.findMany(),offers:await db.sourcingOfferVersion.findMany(),pos:await db.purchaseOrder.findMany(),quotes:await db.customerQuotation.findMany(),enquiries:await db.enquiry.findMany(),outbound:await db.outboundMessage.findMany(),approvals:await db.approval.findMany(),messages:await db.sourcingMessage.findMany(),notifications:await db.notification.findMany()});
  const direct=await db.message.findFirstOrThrow({where:{externalMessageId:packet.externalMessageId}});
  const before=await snapshot();expect(before.replies).toHaveLength(1);
  expect(before.replies[0]).toMatchObject({matchingStatus:"UNMATCHED",extractionStatus:"SOURCE_ONLY",supplierQuoteId:null,purchaseOrderId:null});
  for(const k of ["jobs","offers","pos","quotes","enquiries","outbound","approvals","messages","notifications"] as const)expect(before[k]).toHaveLength(0);
  expect(await ingestSupplierReply(packet)).toMatchObject({handled:true,status:"NEEDS_REVIEW",duplicate:true});
  const held=await db.message.findUniqueOrThrow({where:{id:direct.id},include:{attachments:true}});expect(held.body).toBe(packet.body);expect(held.processingStatus).toBe("NEEDS_REVIEW");expect(held.attachments.map(a=>a.sha256)).toEqual([createHash("sha256").update(original).digest("hex")]);
  expect(await preserveUnmatchedSupplierOutcome({...packet,externalMessageId:randomUUID()},{handled:true,status:"MATCHED"})).toBeNull();
  expect(await db.message.count()).toBe(1);expect(await snapshot()).toEqual(before);
 });expect(fetch).not.toHaveBeenCalled();}finally{fetch.mockRestore();}
},30000);

// Direct unbound payloads cannot reserve a trusted provider ID. The previous test and
// native-orphan-procurement-original exercise real provider-shaped retention instead.
it("does not treat unbound Sales objects, named suppliers or copied option tokens as a verified delivery",async()=>{
 expect(new URL(process.env.DATABASE_URL!).hostname).toBe("127.0.0.1");expect(process.env.ARGUS_TRANSPORT).toBe("recording");expect(process.env.NODE_OPTIONS).toContain("integration-net-fence");
 const org=(await rawDb.organization.create({data:{slug:"actual-generic-"+randomUUID(),name:"Synthetic generic mail routing"}})).id;
 const fetch=vi.spyOn(globalThis,"fetch").mockImplementation(async()=>{throw Error("No network permitted")});
 try{await runWithTenant({organizationId:org,source:"test"},async()=>{
  await db.supplier.create({data:{name:"Fixture supplier",email:synthetic.from,status:"ACTIVE",identityStatus:"VERIFIED"}});
  const unknown={...synthetic,externalMessageId:randomUUID(),subject:"New RFQ",from:"new-buyer@retired-fixture.test",body:"Please quote M8 bolts 10 PCS"};
  expect((await ingestSupplierReply(unknown)).handled).toBe(false);
  const vendor={...synthetic,externalMessageId:"<verified-later-"+randomUUID()+"@shadow-fixture.test>",attachments:[{filename:"offer.csv",buffer:original}]};
  expect(await ingestSupplierReply(vendor)).toMatchObject({handled:false});
  expect(await db.message.count({where:{externalMessageId:vendor.externalMessageId}})).toBe(0);
  const options={...unknown,externalMessageId:randomUUID(),subject:"Re: [ARGUS-OPTIONS:0123456789abcdef0123456789abcdef]"};
  expect(await ingestSupplierReply(options)).toMatchObject({handled:false});
  expect(await db.message.count({where:{externalMessageId:options.externalMessageId}})).toBe(0);
  // Only the actual provider-shaped receipt may reserve the same previously
  // rejected identifier. Wrong resource/tenant/RFC identity changes cannot.
  const address=synthetic.mailboxAddress,native=randomUUID(),at=new Date(Date.now()-1000);
  const salesBox=await saveMailboxConnection({role:"SALES",provider:"GMAIL",address,status:"CONNECTED",config:{accountEmail:address,googleSubject:"sales-"+native,grantedScopes:["https://www.googleapis.com/auth/gmail.readonly"]},secrets:{ACCESS_TOKEN:"fixture",EXPIRES_AT:String(Date.now()+3600000)}});
  const packet={...vendor,nativeConnectionId:salesBox.id,providerNativeReplyId:native,providerThreadId:"thread-"+native,internetMessageId:vendor.externalMessageId,receivedAt:at,providerReceivedAt:at,sourcePacketComplete:true,attachmentFetchIncomplete:false};
  for(const invalid of [{...packet,nativeConnectionId:"not-a-tenant-mailbox"},{...packet,providerAuthFailed:true},{...packet,internetMessageId:"<different@fixture.test>"},{...packet,sourcePacketComplete:false}]){
   expect(await ingestSupplierReply(invalid)).toMatchObject({handled:false});expect(await db.message.count({where:{externalMessageId:vendor.externalMessageId}})).toBe(0);
  }
  expect(await ingestSupplierReply(packet)).toMatchObject({handled:true,status:"NEEDS_REVIEW"});
  const held=await db.message.findFirstOrThrow({where:{organizationId:org,externalMessageId:vendor.externalMessageId},include:{attachments:true}});
  expect(held).toMatchObject({body:vendor.body,enquiryId:null,processingStatus:"NEEDS_REVIEW"});expect(held.attachments.map(a=>a.sha256)).toEqual([createHash("sha256").update(original).digest("hex")]);
  expect(JSON.parse(held.rawMeta??"{}").parkedProcurementReceipt).toMatchObject({connectionId:salesBox.id,nativeId:native,packetComplete:true,relatedEnquiryId:null});
  expect(await ingestSupplierReply(packet)).toMatchObject({handled:true,status:"NEEDS_REVIEW",duplicate:true});expect(await db.message.count({where:{externalMessageId:vendor.externalMessageId}})).toBe(1);
  expect(await db.supplierEmailReply.count()).toBe(0);expect(await db.sourcingOfferVersion.count()).toBe(0);expect(await db.approval.count()).toBe(0);
  expect(await db.backgroundJob.count()).toBe(0);expect(await db.outboundMessage.count()).toBe(0);
 });expect(fetch).not.toHaveBeenCalled();}finally{fetch.mockRestore();}
},30000);
