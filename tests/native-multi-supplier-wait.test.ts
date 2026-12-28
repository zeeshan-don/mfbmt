import {expect,it} from "vitest";
import {randomUUID} from "node:crypto";
import {db,rawDb} from "../src/lib/db";
import {runWithTenant} from "../src/lib/tenant";
import {caseWaitProofs,outstandingNativeSupplierRequests} from "../src/lib/procurement/caseWait";

it("waits separately for three actual supplier conversations; wrong thread, duplicate and late initial reply never answer another negotiation",async()=>{
 expect(process.env.ARGUS_TRANSPORT).toBe("recording");expect(new URL(process.env.DATABASE_URL!).hostname).toBe("127.0.0.1");expect(process.env.NODE_OPTIONS).toContain("integration-net-fence");
 const org=(await rawDb.organization.create({data:{name:"Local wait fixture",slug:"wait-fixture-"+randomUUID()}})).id;
 await runWithTenant({organizationId:org,source:"test"},async()=>{
  const enq=await db.enquiry.create({data:{publicRef:"CASE-FIXTURE",channel:"EMAIL",rawText:"Synthetic request",status:"SOURCING"}}),mail="proc@fixture.invalid",box=await db.mailboxConnection.create({data:{role:"PROCUREMENT",provider:"GMAIL",address:mail,status:"CONNECTED"}}),version="a".repeat(64),now=Date.now();
  const suppliers=await Promise.all(["a","b","c"].map(async(label,i)=>{
   const address=label+"@supplier.invalid",s=await db.supplier.create({data:{name:"Supplier "+label,email:address,status:"ACTIVE",identityStatus:"VERIFIED"}}),thread=await db.supplierThread.create({data:{enquiryId:enq.id,supplierId:s.id,supplierEmail:address,token:randomUUID(),correlationToken:randomUUID(),status:"AWAITING"}});
   const sentAt=new Date(now-120000+i*1000),providerMessageId="<initial-"+label+"@fixture.invalid>",providerThreadId="thread-"+label,operationKey="initial-"+label,ledger=await db.outboundMessage.create({data:{operationKey,kind:"SUPPLIER_RFQ",channel:"EMAIL",relatedType:"Enquiry",relatedId:enq.id,recipient:address,body:"Nonbinding quote request",status:"SENT",attempts:1,providerMessageId,providerThreadId,sentAt}}),request=await db.sourcingMessage.create({data:{enquiryId:enq.id,threadId:thread.id,kind:"RFQ_INITIAL",status:"SENT",recipient:address,senderAddress:mail,mailboxRole:"PROCUREMENT",operationKey,body:"Nonbinding quote request",outboundMessageId:ledger.id,providerMessageId,providerThreadId,sentAt}});
   return {s,thread,request};
  }));
  const [a,b,c]=suppliers;
  const pending=async()=>db.$transaction(tx=>outstandingNativeSupplierRequests(tx,org,enq.id));
  const dependencies=async()=>db.$transaction(tx=>caseWaitProofs(tx,org,enq.id,version,null));
  expect(new Set(await pending())).toEqual(new Set(suppliers.map(x=>x.request.id)));expect((await dependencies()).filter(x=>x.wakeOn==="SUPPLIER_REPLY_RECEIVED")).toHaveLength(3);
  // A supplier response deadline is a bounded, scheduler-visible wait, not
  // a fabricated refusal and never a commercial action. Late verified replies
  // remain eligible for the same thread even after the waiting exception.
  const deadlines=(await dependencies()).filter(x=>x.wakeOn==="SUPPLIER_REPLY_RECEIVED");expect(deadlines.map(x=>x.dueAt).sort()).toEqual(suppliers.map(x=>new Date(x.request.sentAt!.getTime()+72*3600000).toISOString()).sort());
  const explicit=new Date(now+5000);await db.enquiry.update({where:{id:enq.id},data:{responseDeadline:explicit}});expect((await dependencies()).filter(x=>x.wakeOn==="SUPPLIER_REPLY_RECEIVED").every(x=>x.dueAt===explicit.toISOString())).toBe(true);
  await db.enquiry.update({where:{id:enq.id},data:{responseDeadline:new Date(now-1000)}});const expired:string[]=[];
  expect(await db.$transaction(tx=>caseWaitProofs(tx,org,enq.id,version,null,[],expired))).toEqual([]);expect(new Set(expired)).toEqual(new Set(suppliers.map(x=>x.request.id)));expect(new Set(await pending())).toEqual(new Set(suppliers.map(x=>x.request.id)));
  await db.enquiry.update({where:{id:enq.id},data:{responseDeadline:null}});
  let counter=0;
  const reply=async(x:typeof a,when:Date,opts:{wrongThread?:string;parent?:string;duplicateOf?:string;providerThread?:string}={})=>{
   const r=opts.duplicateOf?await db.supplierEmailReply.findUniqueOrThrow({where:{id:opts.duplicateOf}}):await db.supplierEmailReply.create({data:{supplierId:x.s.id,externalMessageId:"fixture-reply-"+counter,provider:"GMAIL",providerThreadId:opts.providerThread??x.request.providerThreadId,inReplyTo:opts.parent??x.request.providerMessageId,fromAddress:x.request.recipient,mailboxRole:"PROCUREMENT",mailboxAddress:mail,receivedAt:when,matchingStatus:"MATCHED"}});
   await db.sourcingMessage.create({data:{enquiryId:enq.id,threadId:x.thread.id,kind:"PROCUREMENT_AGENT_REPLY",status:"RECEIVED",recipient:x.request.recipient,senderAddress:mail,mailboxRole:"PROCUREMENT",operationKey:"reply-"+counter++,receivedAt:when,body:"Synthetic response",decisionJson:JSON.stringify({threadId:opts.wrongThread??x.thread.id,requestId:x.request.id,replyId:r.id,provider:"GMAIL",nativeId:"native-"+r.id,connectionId:box.id,sourceVersion:version})}});return r.id;
  };
  const at=new Date(now-90000),aReply=await reply(a,at);expect(new Set(await pending())).toEqual(new Set([b.request.id,c.request.id]));
  await reply(a,at,{duplicateOf:aReply});await reply(b,new Date(now-89000),{wrongThread:a.thread.id});expect(new Set(await pending())).toEqual(new Set([b.request.id,c.request.id]));
  const negTime=new Date(now-80000),negOperation="negotiation-b",negParent="<neg-b@fixture.invalid>",negLedger=await db.outboundMessage.create({data:{operationKey:negOperation,kind:"SUPPLIER_RFQ",channel:"EMAIL",relatedType:"Enquiry",relatedId:enq.id,recipient:b.request.recipient,body:"Please improve quote",status:"SENT",attempts:1,providerMessageId:negParent,providerThreadId:b.request.providerThreadId,sentAt:negTime}}),negotiation=await db.sourcingMessage.create({data:{enquiryId:enq.id,threadId:b.thread.id,kind:"NEGOTIATION",status:"SENT",recipient:b.request.recipient,senderAddress:mail,mailboxRole:"PROCUREMENT",operationKey:negOperation,body:"Please improve quote",outboundMessageId:negLedger.id,providerMessageId:negParent,providerThreadId:b.request.providerThreadId,sentAt:negTime}});
  expect(new Set(await pending())).toEqual(new Set([negotiation.id,c.request.id]));
  await reply(b,new Date(now-70000),{parent:b.request.providerMessageId!});expect(new Set(await pending())).toEqual(new Set([negotiation.id,c.request.id]));
  await reply(c,new Date(now-65000));expect(await pending()).toEqual([negotiation.id]);expect((await dependencies()).filter(x=>x.wakeOn==="SUPPLIER_REPLY_RECEIVED")).toHaveLength(1);
  await reply(b,new Date(now-60000),{parent:negParent});expect(await pending()).toEqual([]);expect((await dependencies()).filter(x=>x.wakeOn==="SUPPLIER_REPLY_RECEIVED")).toHaveLength(0);
  expect(await db.outboundMessage.count()).toBe(4);expect(await db.approval.count()).toBe(0);expect(await db.supplierOffer.count()).toBe(0);
 });
},30000);
