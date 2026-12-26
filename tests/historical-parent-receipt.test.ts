import {expect,it,vi} from "vitest";
import {randomUUID} from "node:crypto";
import {db,rawDb} from "../src/lib/db";
import {runWithTenant} from "../src/lib/tenant";
import {saveMailboxConnection} from "../src/lib/email/mailboxes";
import {readHistoricalParent} from "../src/lib/procurement/historicalParentReceipt";

it("only reads one exact issued historical quotation in its verified mailbox; no business record is rewritten",async()=>{
 expect(new URL(process.env.DATABASE_URL!).hostname).toBe("127.0.0.1");expect(process.env.ARGUS_TRANSPORT).toBe("recording");expect(process.env.NODE_OPTIONS).toContain("integration-net-fence");
 const org=(await rawDb.organization.create({data:{name:"Historical parent fixture",slug:"parent-"+randomUUID()}})).id,foreign=(await rawDb.organization.create({data:{name:"Other fixture",slug:"parent-other-"+randomUUID()}})).id;
 const network=vi.spyOn(globalThis,"fetch").mockImplementation(async()=>{throw Error("Network unavailable in this fixture");});
 try{await runWithTenant({organizationId:org,source:"test"},async()=>{
  const enq=await db.enquiry.create({data:{channel:"EMAIL",status:"QUOTED",publicRef:"HISTORICAL-TEST",rawText:"Synthetic prior demand"}});
  const at=new Date(Date.now()-2000),sent=new Date(at.getTime()-10000),other="other@fixture.test";
  for(const role of ["SALES","PROCUREMENT"] as const){
   const address=role.toLowerCase()+"@fixture.test",from=role==="SALES"?"buyer@fixture.test":"seller@fixture.test",prefix=randomUUID(),parent="<old-"+prefix+"@fixture.test>",thread=prefix;
   await saveMailboxConnection({role,provider:"GMAIL",address,status:"CONNECTED",config:{accountEmail:address,googleSubject:prefix,grantedScopes:["https://www.googleapis.com/auth/gmail.readonly"]},secrets:{ACCESS_TOKEN:"fixture",EXPIRES_AT:String(Date.now()+3600000)}});
   const box=await db.mailboxConnection.findFirstOrThrow({where:{role}}),common={enquiryId:enq.id,sentAt:sent,providerMessageId:parent,providerThreadId:thread,sentTo:from,status:"SENT"};
   const cq={...common,customerEmail:from,customerName:"Fixture buyer",quoteNumber:"QT-"+prefix,version:1,currency:"AED",sentChannel:"EMAIL",subtotal:19,taxAmount:0,total:19};
   let quoteId:string;
   if(role==="SALES"){quoteId=(await db.customerQuotation.create({data:cq})).id;}
   else {const supplier=await db.supplier.create({data:{name:"Fixture supplier",email:from}});quoteId=(await db.supplierQuote.create({data:{...common,token:randomUUID(),supplierId:supplier.id,expiresAt:new Date(Date.now()+86400000)}})).id;}
   const i={provider:"GMAIL",mailboxRole:role,mailboxAddress:address,from,nativeConnectionId:box.id,providerNativeReplyId:"resource-"+prefix,externalMessageId:"<reply-"+prefix+"@fixture.test>",internetMessageId:"<reply-"+prefix+"@fixture.test>",providerThreadId:thread,inReplyTo:parent,receivedAt:at,providerReceivedAt:at};
   const snapshot=async()=>JSON.stringify(await Promise.all([db.customerQuotation.findMany(),db.supplierQuote.findMany(),db.message.findMany(),db.customerAcceptanceReview.findMany(),db.supplierEmailReply.findMany(),db.supplierOffer.findMany(),db.approval.findMany(),db.purchaseOrder.findMany(),db.outboundMessage.findMany(),db.backgroundJob.findMany()]));
   const before=await snapshot();
   expect(await readHistoricalParent(i)).toMatchObject({side:role==="SALES"?"BUYER":"SUPPLIER",enquiryId:enq.id,quoteId,version:role==="SALES"?1:null,connectionId:box.id,parent,thread});
   for(const patch of [{inReplyTo:"unknown"},{providerThreadId:"unknown"},{from:other},{nativeConnectionId:"missing"},{providerNativeReplyId:undefined},{providerAuthFailed:true},{providerReceivedAt:new Date(sent.getTime()-1)},{receivedAt:new Date(at.getTime()+1234)}])expect(await readHistoricalParent({...i,...patch})).toBeNull();
   expect(await runWithTenant({organizationId:foreign,source:"test"},()=>readHistoricalParent(i))).toBeNull();
   expect(await snapshot()).toBe(before);
   const owner=await db.user.create({data:{email:randomUUID()+"@owner.test",name:"Owner",role:"OWNER",passwordHash:"fixture"}});
   const staff=await db.user.create({data:{email:randomUUID()+"@staff.test",name:"Staff",role:"STAFF",passwordHash:"fixture"}});
   const {preserveExactHistoricalText,historicalTextForOwner}=await import("../src/lib/procurement/historicalTextCorrespondence");
   const msg={...i,provider:"GMAIL" as const,subject:"Reply to previously issued quotation",body:role==="SALES"?"We accept quotation QT-TEST v1 in full as issued.":"Firm price: AED 1.90/PCS, tax not included.",attachmentFetchIncomplete:false,sourcePacketComplete:true};
   const retained=await preserveExactHistoricalText(msg);expect(retained).toMatchObject({duplicate:false,parent:{enquiryId:enq.id,quoteId}});
   expect((await preserveExactHistoricalText(msg))?.messageId).toBe(retained!.messageId);
   expect(await preserveExactHistoricalText({...msg,body:msg.body+" CHANGED"})).toBeNull();
   expect(await preserveExactHistoricalText({...msg,attachments:[{filename:"extra.txt",buffer:Buffer.from("new")}] })).toBeNull();
   expect((await historicalTextForOwner(org,owner.id,enq.id)).find(m=>m.id===retained!.messageId)?.body).toBe(msg.body);
   expect(await historicalTextForOwner(org,staff.id,enq.id)).toEqual([]);
   await db.mailboxConnection.update({where:{id:box.id},data:{status:"DISCONNECTED"}});
   expect((await historicalTextForOwner(org,owner.id,enq.id)).some(m=>m.id===retained!.messageId)).toBe(false);
   await db.mailboxConnection.update({where:{id:box.id},data:{status:"CONNECTED"}});
   const {ingestSupplierReply}=await import("../src/lib/workflow/supplierReply");
   const mid="<dispatch-"+prefix+"@fixture.test>",liveInput={...msg,externalMessageId:mid,internetMessageId:mid,providerNativeReplyId:prefix+"-second",body:role==="SALES"?"We accept quotation "+cq.quoteNumber+" v1 in full as issued.":"Firm price: AED 2.10 per PCS."};
   expect(await ingestSupplierReply(liveInput)).toMatchObject({handled:true,status:"NEEDS_REVIEW",duplicate:false});
   expect(await ingestSupplierReply(liveInput)).toMatchObject({handled:true,status:"NEEDS_REVIEW",duplicate:true});
   expect((await historicalTextForOwner(org,owner.id,enq.id)).filter(m=>m.body===liveInput.body)).toHaveLength(1);
   if(role==="SALES"){
    const discountId="<discount-"+prefix+"@fixture.test>",discount={...liveInput,externalMessageId:discountId,internetMessageId:discountId,providerNativeReplyId:prefix+"-discount",body:"Can you offer a better price on quotation "+cq.quoteNumber+" v1?"};
    const {routeExactHistoricalQuotationText}=await import("../src/lib/procurement/historicalTextCorrespondence");
    expect(await routeExactHistoricalQuotationText({...discount,body:discount.body+" We also need a new item."})).toBeNull();
    expect(await routeExactHistoricalQuotationText({...discount,body:discount.body.replace(" v1?"," v2?")})).toBeNull();
    expect(await ingestSupplierReply(discount)).toMatchObject({handled:true,status:"NEEDS_REVIEW",duplicate:false});
    expect(await ingestSupplierReply(discount)).toMatchObject({handled:true,status:"NEEDS_REVIEW",duplicate:true});
    expect((await historicalTextForOwner(org,owner.id,enq.id)).filter(m=>m.body===discount.body)).toHaveLength(1);
    expect(await db.customerQuotation.count()).toBe(1);
   }
   if(role==="PROCUREMENT"){expect(await ingestSupplierReply({...liveInput,body:liveInput.body+" revised"})).toMatchObject({handled:true,enqueueFailed:true});expect((await historicalTextForOwner(org,owner.id,enq.id)).some(m=>m.body===liveInput.body+" revised")).toBe(false);}
   expect(await db.supplierOffer.count()+await db.customerAcceptanceReview.count()+await db.backgroundJob.count()+await db.outboundMessage.count()+await db.purchaseOrder.count()+await db.supplierEmailReply.count()).toBe(0);
   // A supported subsequent ownership handoff must not erase the retained
   // original from the owner page or replay it as an active commercial event.
   const version="a".repeat(64),v1="procurement.agent.run.v1:"+enq.id,v2="procurement.case.v2:"+enq.id;
   await db.appSetting.createMany({data:[{key:v1,value:JSON.stringify({version:1,engine:"RESPONSES",sourceVersion:version,phase:"READING",calls:0,read:false,lastCode:null})},{key:v2,value:JSON.stringify({version,revision:1,calls:0,charge:0,history:[],last:"READING"})}]});
   expect(await readHistoricalParent(liveInput)).toBeNull();
   expect((await historicalTextForOwner(org,owner.id,enq.id)).filter(m=>m.body===liveInput.body)).toHaveLength(1);
   expect(await ingestSupplierReply(liveInput)).toMatchObject({handled:true,status:"NEEDS_REVIEW",duplicate:true});
   expect(await db.backgroundJob.count()+await db.supplierOffer.count()+await db.purchaseOrder.count()+await db.customerAcceptanceReview.count()).toBe(0);
   await db.appSetting.deleteMany({where:{key:{in:[v1,v2]}}});
   if(role==="SALES"){await db.customerQuotation.create({data:{...cq,quoteNumber:"DUP-"+prefix,version:2}});expect(await readHistoricalParent(i)).toBeNull();}
  }
 });expect(network).not.toHaveBeenCalled();}finally{network.mockRestore();}
},30000);

