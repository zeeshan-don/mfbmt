import {syncEmailIntake} from "../src/lib/email/sync";
import {ingestCustomerAcceptanceReply} from "../src/lib/orders/customerAcceptance";
import {ingestCustomerCounterofferReply,processCustomerCounterofferReview} from "../src/lib/orders/customerCounteroffer";
import {randomUUID} from "node:crypto";
import {it,expect,vi} from "vitest";
import {db,rawDb} from "../src/lib/db";
import {runWithTenant} from "../src/lib/tenant";
import {saveMailboxConnection} from "../src/lib/email/mailboxes";
import {retainHistoricalBuyerOriginal,readParkedBuyerSources} from "../src/lib/procurement/historicalBuyerOriginal";

it("retains an exact inactive issued buyer parent and ambiguity without commercial effects",async()=>{
 expect(new URL(process.env.DATABASE_URL!).hostname).toBe("127.0.0.1");expect(process.env.ARGUS_TRANSPORT).toBe("recording");expect(process.env.NODE_OPTIONS).toContain("integration-net-fence");
 const org=(await rawDb.organization.create({data:{slug:"buyer-original-"+randomUUID(),name:"Synthetic buyer original"}})).id;
 const fetch=vi.spyOn(globalThis,"fetch").mockRejectedValue(new Error("No provider calls permitted"));
 try{await runWithTenant({organizationId:org,source:"test"},async()=>{
  const sales="sales@buyer-fixture.test",buyer="buyer@buyer-fixture.test";
  await saveMailboxConnection({role:"SALES",provider:"GMAIL",address:sales,status:"CONNECTED",config:{accountEmail:sales,googleSubject:"SALES",grantedScopes:["https://www.googleapis.com/auth/gmail.readonly"]},secrets:{ACCESS_TOKEN:"fixture",EXPIRES_AT:String(Date.now()+600000)}});
  const box=await db.mailboxConnection.findFirstOrThrow({where:{role:"SALES"}}),owner=await db.user.create({data:{organizationId:org,email:"owner@buyer-fixture.test",name:"Owner",role:"OWNER",passwordHash:"fixture"}});
  const enq=await db.enquiry.create({data:{publicRef:"OLD-"+randomUUID(),channel:"EMAIL",rawText:"Original historical request",classification:"RFQ",status:"SOURCING"}});
  const parent="<"+randomUUID()+"@buyer-fixture.test>",thread=randomUUID(),at=new Date(Date.now()-2000),quote=await db.customerQuotation.create({data:{enquiryId:enq.id,quoteNumber:"QT-"+randomUUID(),version:1,customerName:"Synthetic buyer",customerEmail:buyer,sentTo:buyer,status:"SENT",sentAt:new Date(Date.now()-60000),sentChannel:"EMAIL",providerMessageId:parent,providerThreadId:thread,currency:"AED",subtotal:19,total:19,taxAmount:0}});
  const ext="<"+randomUUID()+"@buyer-fixture.test>",i={provider:"GMAIL" as const,providerNativeReplyId:randomUUID(),nativeConnectionId:box.id,mailboxRole:"SALES",mailboxAddress:sales,externalMessageId:ext,internetMessageId:ext,providerThreadId:thread,inReplyTo:parent,from:buyer,subject:"Re: "+quote.quoteNumber,body:"Please revise by 5%.",bodyHtml:"<p>Please revise by <b>5%</b>.</p>",attachments:[{filename:"delivery.csv",buffer:Buffer.from("Date,Qty\n2026-12-31,10")}],receivedAt:at,providerReceivedAt:at,sourcePacketComplete:true};
  expect(await ingestCustomerCounterofferReply(i)).toMatchObject({handled:false});
  const routed=await ingestCustomerAcceptanceReply(i);expect(routed).toMatchObject({handled:true,reviewId:null,quotationId:quote.id,duplicate:false});if(!routed.handled||!routed.sourceMessageId)throw Error("No durable source receipt");
  const result={messageId:routed.sourceMessageId};
  expect(await processCustomerCounterofferReview({externalMessageId:i.externalMessageId})).toMatchObject({ok:true,duplicate:true});
  const repeats=await Promise.all([ingestCustomerAcceptanceReply(i),ingestCustomerAcceptanceReply(i)]);for(const r of repeats)expect(r).toMatchObject({sourceMessageId:result.messageId,duplicate:true});
  expect(await ingestCustomerAcceptanceReply({...i,externalMessageId:"new-"+randomUUID(),providerThreadId:null,inReplyTo:null,subject:"Please quote M8 bolts",body:"Please quote 10 PCS M8 bolts",bodyHtml:null,attachments:[]})).toMatchObject({handled:false});
  await expect(retainHistoricalBuyerOriginal({...i,body:"changed"})).rejects.toThrow("RECEIPT_CHANGED");
  await expect(retainHistoricalBuyerOriginal({...i,sourcePacketComplete:false})).rejects.toThrow("HISTORICAL_BUYER_SOURCE_RETRY");
  const ambiguousExt="<"+randomUUID()+"@buyer-fixture.test>";const ambiguous=await retainHistoricalBuyerOriginal({...i,externalMessageId:ambiguousExt,internetMessageId:ambiguousExt,inReplyTo:"<unproven@buyer-fixture.test>"});expect(ambiguous.quotationId).toBeNull();
  const view=await readParkedBuyerSources(org,owner.id,result.messageId);expect(view).toHaveLength(1);expect(view[0]).toMatchObject({body:i.body,quoteId:quote.id});expect(view[0].attachments).toHaveLength(2);
  expect(await readParkedBuyerSources(org,"invalid",result.messageId)).toEqual([]);
  expect(await db.customerQuotation.findUnique({where:{id:quote.id}})).toEqual(quote);
  expect(await db.message.count()).toBe(2);expect(await db.customerAcceptanceReview.count()).toBe(0);expect(await db.backgroundJob.count()).toBe(0);expect(await db.approval.count()).toBe(0);expect(await db.salesOrder.count()).toBe(0);expect(await db.purchaseOrder.count()).toBe(0);expect(await db.outboundMessage.count()).toBe(0);
  // Exercise the actual Gmail adapter, including verified provider-native IDs,
  // a failed original fetch that holds the poll cursor, then exact source retry.
  const nativeId=randomUUID(),mailExt="<"+nativeId+"@buyer-fixture.test>",f=i.attachments[0];let fetchFailure=true;
  fetch.mockImplementation(async(url)=>{
   const u=new URL(String(url));if(u.hostname!=="gmail.googleapis.com")throw Error("Nonfixture provider blocked");
   if(u.pathname.endsWith("/profile"))return Response.json({emailAddress:sales,historyId:"42"});
   if(u.pathname.endsWith("/messages"))return Response.json({messages:[{id:nativeId}]});
   if(u.pathname.endsWith("/history"))return Response.json({history:[{id:"43",messagesAdded:[{message:{id:nativeId}}]}],historyId:"43"});
   if(u.pathname.endsWith("/attachments/official"))return fetchFailure?new Response("",{status:503}):Response.json({size:f.buffer.length,data:f.buffer.toString("base64url")});
   if(u.pathname.endsWith("/"+nativeId))return Response.json({id:nativeId,threadId:thread,internalDate:String(at.valueOf()),labelIds:["INBOX"],payload:{mimeType:"multipart/mixed",headers:[{name:"From",value:buyer},{name:"To",value:sales},{name:"Subject",value:i.subject},{name:"Message-ID",value:mailExt},{name:"In-Reply-To",value:parent}],parts:[{mimeType:"text/plain",body:{data:Buffer.from(i.body).toString("base64url")}},{mimeType:"text/html",body:{data:Buffer.from(i.bodyHtml).toString("base64url")}},{mimeType:"text/csv",filename:f.filename,body:{attachmentId:"official",size:f.buffer.length}}]}});
   throw Error("Unexpected fixture boundary "+u.pathname);
  });
  const failed=await syncEmailIntake({trigger:"poll"});expect(failed.failed,JSON.stringify(failed)).toBeGreaterThan(0);expect(await db.message.count({where:{externalMessageId:mailExt}})).toBe(0);
  fetchFailure=false;const synced=await syncEmailIntake({trigger:"poll"});expect(synced,synced.detail).toMatchObject({ok:true,processed:1});const actual=await db.message.findFirstOrThrow({where:{externalMessageId:mailExt}});expect(await readParkedBuyerSources(org,owner.id,actual.id)).toHaveLength(1);
  await syncEmailIntake({trigger:"poll"});expect(await db.message.count({where:{externalMessageId:mailExt}})).toBe(1);expect(await db.backgroundJob.count()).toBe(0);expect(await db.customerAcceptanceReview.count()).toBe(0);expect(await db.approval.count()).toBe(0);expect(await db.outboundMessage.count()).toBe(0);
  await db.mailboxConnection.update({where:{id:box.id},data:{status:"DISCONNECTED"}});expect(await readParkedBuyerSources(org,owner.id,result.messageId)).toEqual([]);
 });expect(fetch.mock.calls.every(([u])=>new URL(String(u)).hostname==="gmail.googleapis.com")).toBe(true);}finally{fetch.mockRestore();}
},60000);
