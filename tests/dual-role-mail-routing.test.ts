import {randomUUID} from "node:crypto";
import {expect,it,vi} from "vitest";
import {rawDb,db} from "../src/lib/db";
import {runWithTenant} from "../src/lib/tenant";
import {ingestSupplierReply} from "../src/lib/workflow/supplierReply";
import {saveMailboxConnection} from "../src/lib/email/mailboxes";
const h=()=>randomUUID().replaceAll("-","");
it("lets one exact dual-role customer reach Sales intake while preserving supplier evidence and ambiguous identity holds",async()=>{
 const u=new URL(process.env.DATABASE_URL??"invalid://none");if(u.hostname!=="127.0.0.1"||!/^\/argus_vt_[0-9a-f]{12}_test_/.test(u.pathname)||process.env.ARGUS_TRANSPORT!=="recording"||!process.env.NODE_OPTIONS?.includes("integration-net-fence.cjs"))throw Error("Fenced disposable DB required");
 const fetch=vi.spyOn(globalThis,"fetch").mockImplementation(async()=>{throw Error("No network permitted")});
 const [a,b]=await Promise.all([rawDb.organization.create({data:{slug:"dual-"+h(),name:"Dual fixture"}}),rawDb.organization.create({data:{slug:"other-"+h(),name:"Other fixture"}})]);
 const from="dual@example.test",only="supplier@example.test",other="other@example.test";
 const base={provider:"GMAIL" as const,from,subject:"New quotation request",body:"Please quote 12 PCS washer",mailboxAddress:"sales@example.test",mailboxRole:"SALES"};
 let salesId="",procId="";
 const connectFixture=async()=>{for(const [role,address] of [["SALES","sales@example.test"],["PROCUREMENT","proc@example.test"]] as const){const box=await saveMailboxConnection({role,provider:"GMAIL",address,status:"CONNECTED",config:{accountEmail:address,googleSubject:role+"-"+h(),grantedScopes:["https://www.googleapis.com/auth/gmail.readonly"]},secrets:{ACCESS_TOKEN:"fixture",EXPIRES_AT:String(Date.now()+3600000)}});if(role==="SALES")salesId=box.id;else procId=box.id;}};
 const input=(changes:Partial<typeof base>&{providerThreadId?:string;inReplyTo?:string;externalMessageId?:string}={})=>{
  const external=changes.externalMessageId??"<"+h()+"@fixture.test>",at=new Date();return {...base,externalMessageId:external,internetMessageId:external,nativeConnectionId:changes.mailboxRole==="PROCUREMENT"?procId:salesId,providerNativeReplyId:h(),providerThreadId:"thread-"+h(),receivedAt:at,providerReceivedAt:at,sourcePacketComplete:true,attachmentFetchIncomplete:false,...changes};
 };
 try{
  await runWithTenant({organizationId:a.id,source:"test"},async()=>{
   const customer=await db.contact.create({data:{email:from,kind:"CUSTOMER"}});
   const supplier=await db.supplier.create({data:{email:from,name:"Dual fixture supplier",identityStatus:"VERIFIED",status:"ACTIVE"}});
   const sole=await db.supplier.create({data:{email:only,name:"Supplier only",identityStatus:"VERIFIED",status:"ACTIVE"}});
   expect(await ingestSupplierReply(input())).toMatchObject({handled:false}); // no authenticated mailbox, no identifier reserved
   expect(await db.message.count()).toBe(0);await connectFixture();
   await db.sourcingPolicy.create({data:{organizationId:a.id,commercialWorkflow:"OWNER_APPROVAL",outreachEnabled:false,pausedAt:new Date(),sourcingMode:"LEGACY_ENQUIRY"}});
   const fresh=input();expect(await ingestSupplierReply(fresh)).toMatchObject({handled:false});expect(await ingestSupplierReply(fresh)).toMatchObject({handled:false});
   expect(await db.supplierEmailReply.count()).toBe(0);
   expect(await ingestSupplierReply(input({from:only}))).toMatchObject({handled:true,status:"NEEDS_REVIEW"});
   expect(await ingestSupplierReply(input({subject:"Re: [ARGUS-RFQ:"+h()+"]"}))).toMatchObject({handled:true,status:"NEEDS_REVIEW"});
   const bad=await db.contact.create({data:{email:from,kind:"UNKNOWN"}});
   expect(await ingestSupplierReply(input())).toMatchObject({handled:true,status:"NEEDS_REVIEW"});
   await db.contact.delete({where:{id:bad.id}});
   const enq=await db.enquiry.create({data:{publicRef:"ENQ-"+h(),channel:"EMAIL",rawText:"Prior supplier RFQ",status:"SOURCING",contactId:customer.id}});
   const item=await db.enquiryItem.create({data:{enquiryId:enq.id,lineNo:1,description:"washer",quantity:12,unit:"PCS",quantityToSource:12}});
   const token=h(),native="rfq-"+h();
   const thread=await db.supplierThread.create({data:{enquiryId:enq.id,supplierId:supplier.id,supplierEmail:from,status:"AWAITING",token:h(),correlationToken:token,firstSentAt:new Date(Date.now()-1000),providerThreadId:native,providerMessageId:"msg-"+h(),lines:{create:{organizationId:a.id,enquiryItemId:item.id,lineNo:1,requestedQty:12,unit:"PCS"}}}});
   await db.sourcingMessage.create({data:{enquiryId:enq.id,threadId:thread.id,kind:"RFQ_INITIAL",status:"SENT",operationKey:h(),recipient:from,mailboxRole:"PROCUREMENT",senderAddress:"proc@example.test",sentAt:new Date(Date.now()-1000),providerMessageId:thread.providerMessageId,providerThreadId:native}});
   const quoted=input({subject:"Re: [ARGUS-RFQ:"+token+"]",providerThreadId:native,body:"1. washer | 12 PCS | AED 2 each"});
   expect(await ingestSupplierReply(quoted)).toMatchObject({handled:true}); // real correlated supplier thread remains supplier path
   expect(await ingestSupplierReply(input({subject:quoted.subject,providerThreadId:native,body:quoted.body,from:only}))).toMatchObject({handled:true,status:"NEEDS_REVIEW"});
   expect(await ingestSupplierReply(input({from,mailboxRole:"PROCUREMENT",mailboxAddress:"proc@example.test"}))).toMatchObject({handled:true});
   expect(await db.supplier.count({where:{id:sole.id,email:only}})).toBe(1);
   expect(await db.outboundMessage.count()).toBe(0);expect(await db.approval.count()).toBe(0);
  });
  await runWithTenant({organizationId:b.id,source:"test"},async()=>{
   await connectFixture();
   await db.contact.create({data:{email:other,kind:"CUSTOMER"}});
   await db.supplier.create({data:{email:from,name:"Other tenant supplier",identityStatus:"VERIFIED",status:"ACTIVE"}});
   await db.sourcingPolicy.create({data:{organizationId:b.id,commercialWorkflow:"OWNER_APPROVAL",outreachEnabled:false,pausedAt:new Date(),sourcingMode:"LEGACY_ENQUIRY"}});
   expect(await ingestSupplierReply(input())).toMatchObject({handled:true,status:"NEEDS_REVIEW"}); // buyer record in A can't authorize B
   expect(await db.outboundMessage.count()).toBe(0);
  });
  expect(fetch).not.toHaveBeenCalled();
 }finally{fetch.mockRestore();await rawDb.organization.deleteMany({where:{id:{in:[a.id,b.id]}}})}
},60000);
