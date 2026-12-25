import {expect,it,vi} from "vitest";
import {randomUUID,createHash} from "node:crypto";
import {db,rawDb} from "../src/lib/db";
import {runWithTenant} from "../src/lib/tenant";
import {saveMailboxConnection} from "../src/lib/email/mailboxes";
import {syncEmailIntake} from "../src/lib/email/sync";
import {ingestSupplierReply} from "../src/lib/workflow/supplierReply";
import {historicalSupplierAttachmentsForOwner} from "../src/lib/procurement/unlinkedSupplierReceipt";
import * as extraction from "../src/lib/ai/supplierExtraction";
const auth=vi.hoisted(()=>({actor:null as null|{id:string;organizationId:string;role:string}}));vi.mock("@/lib/auth",()=>({getCurrentUser:async()=>auth.actor}));
import {GET} from "../src/app/api/files/[id]/route";
it.each([false,true])("retains a Gmail attached historical reply on its original enquiry, owner-only and zero effects (rich source %s)",async rich=>{
 expect(new URL(process.env.DATABASE_URL!).hostname).toBe("127.0.0.1");expect(process.env.ARGUS_TRANSPORT).toBe("recording");expect(process.env.NODE_OPTIONS).toContain("integration-net-fence");
 const nonce=randomUUID(),org=(await rawDb.organization.create({data:{name:"Historical files fixture",slug:"historical-files-"+nonce}})).id,other=(await rawDb.organization.create({data:{name:"Another tenant",slug:"historical-files-other-"+nonce}})).id;
 const sales="sales@hist.test",proc="proc@hist.test",from="supplier@vendor.test",sent=new Date(Date.now()-60000),at=new Date(Date.now()-2000),mid="<"+nonce+"@vendor.test>",parent="<original-"+nonce+"@hist.test>",thread=nonce+"-thread",subject="Re: supplier quotation request",body="Please find our revised quotation and supporting sheet attached.",bytes=Buffer.from("Item,Price,Lead time\nSteel washer,AED 3,3 days\n");
 const html="<html><body><p>"+body+"</p><blockquote>Original supplier mail</blockquote></body></html>";
 const ai=vi.spyOn(extraction,"extractSupplierQuotation"),intent=vi.spyOn(extraction,"detectSupplierIntent"),unexpected:string[]=[];
 const wire=vi.spyOn(globalThis,"fetch").mockImplementation(async(input,init)=>{
  const u=new URL(typeof input==="string"?input:input instanceof URL?input.href:input.url),h=new Headers(init?.headers),isSales=h.get("Authorization")==="Bearer hist-sales",ok=isSales||h.get("Authorization")==="Bearer hist-proc";
  if(u.hostname==="gmail.googleapis.com"&&ok){
   if(u.pathname.endsWith("/profile"))return Response.json({emailAddress:isSales?sales:proc,historyId:"101"});
   if(u.pathname.endsWith("/history"))return Response.json({historyId:"101",history:[]});
   if(u.pathname.endsWith("/messages"))return Response.json({messages:isSales?[]:[{id:nonce}]});
   if(!isSales&&u.pathname.endsWith("/"+nonce))return Response.json({id:nonce,threadId:thread,labelIds:["INBOX"],internalDate:String(at.valueOf()),payload:{mimeType:"multipart/mixed",headers:[{name:"From",value:from},{name:"To",value:proc},{name:"Subject",value:subject},{name:"Message-ID",value:mid},{name:"In-Reply-To",value:parent},{name:"References",value:parent}],parts:[{mimeType:"text/plain",body:{data:Buffer.from(body).toString("base64url")}},...(rich?[{mimeType:"text/html",body:{data:Buffer.from(html).toString("base64url")}}]:[]),{mimeType:"text/csv",filename:"supplier-terms.csv",body:{data:bytes.toString("base64url"),size:bytes.length}}]}});
  }unexpected.push(u.hostname+u.pathname);throw Error("No network in fixture");
 });
 try{await runWithTenant({organizationId:org,source:"test"},async()=>{
  for(const [role,address,token] of [["SALES",sales,"hist-sales"],["PROCUREMENT",proc,"hist-proc"]] as const)await saveMailboxConnection({role,provider:"GMAIL",address,status:"CONNECTED",config:{accountEmail:address,googleSubject:role,grantedScopes:["https://www.googleapis.com/auth/gmail.readonly"]},secrets:{ACCESS_TOKEN:token,EXPIRES_AT:String(Date.now()+3600000)}});
  const box=await db.mailboxConnection.findFirstOrThrow({where:{role:"PROCUREMENT"}});
  await db.sourcingPolicy.create({data:{organizationId:org,outreachEnabled:false,commercialWorkflow:"OWNER_APPROVAL"}});
  const v=await db.supplier.create({data:{name:"Historical supplier",email:from,status:"ACTIVE",identityStatus:"VERIFIED"}});
  const enq=await db.enquiry.create({data:{publicRef:"ENQ-HIST-"+nonce,channel:"EMAIL",status:"SOURCING",rawText:"Historical original request"}}),unrelated=await db.enquiry.create({data:{publicRef:"ENQ-OTHER-"+nonce,channel:"EMAIL",status:"SOURCING",rawText:"Different request"}});
  const quoted={supplierId:v.id,enquiryId:enq.id,token:randomUUID(),expiresAt:new Date(Date.now()+60000),status:"SENT",sentAt:sent,sentTo:from,providerMessageId:parent,providerThreadId:thread};
  const rfq=await db.supplierQuote.create({data:quoted});
  const owner=await db.user.create({data:{email:nonce+"@owner.test",role:"OWNER",passwordHash:"fixture",name:"Owner"}}),staff=await db.user.create({data:{email:nonce+"@staff.test",role:"STAFF",passwordHash:"fixture",name:"Staff"}});
  const poll=await syncEmailIntake({trigger:"poll"});expect(poll.ok).toBe(true);
  const source=await historicalSupplierAttachmentsForOwner(org,owner.id,enq.id);expect(source).toHaveLength(1);
  expect(source[0]).toMatchObject({body,subject});expect(source[0].attachments).toHaveLength(rich?2:1);
  expect(source[0].attachments).toEqual(expect.arrayContaining([expect.objectContaining({filename:"supplier-terms.csv",sha256:createHash("sha256").update(bytes).digest("hex")})]));
  expect(await historicalSupplierAttachmentsForOwner(org,owner.id,unrelated.id)).toEqual([]);expect(await historicalSupplierAttachmentsForOwner(org,staff.id,enq.id)).toEqual([]);
  expect(await runWithTenant({organizationId:other,source:"test"},()=>historicalSupplierAttachmentsForOwner(other,owner.id,enq.id))).toEqual([]);
  const file=source[0].attachments.find(x=>x.filename==="supplier-terms.csv")!.id,download=(id=file)=>GET(new Request("https://fixture.invalid/api/files/"+id),{params:Promise.resolve({id})});
  auth.actor={id:owner.id,role:"OWNER",organizationId:org};const res=await download();expect(res.status).toBe(200);expect(Buffer.from(await res.arrayBuffer())).toEqual(bytes);
  if(rich){const original=source[0].attachments.find(x=>x.filename.startsWith("argus-original-rich-body-"));expect(original).toBeTruthy();const r=await download(original!.id);expect(r.status).toBe(200);expect(r.headers.get("content-disposition")).toContain("attachment");expect(r.headers.get("content-type")).not.toContain("html");const j=JSON.parse(await r.text());expect(Buffer.from(j.data,j.encoding).toString("utf8")).toBe(html);}
  auth.actor={id:staff.id,role:"STAFF",organizationId:org};expect((await download()).status).toBe(401);
  auth.actor={id:owner.id,role:"OWNER",organizationId:other};expect((await download()).status).toBe(401);
  auth.actor={id:owner.id,role:"OWNER",organizationId:org};
  const raw={provider:"GMAIL" as const,mailboxRole:"PROCUREMENT",nativeConnectionId:box.id,mailboxAddress:proc,providerNativeReplyId:nonce,providerThreadId:thread,externalMessageId:mid,internetMessageId:mid,inReplyTo:parent,references:parent,receivedAt:at,providerReceivedAt:at,from,subject,body,bodyHtml:rich?html:null,sourcePacketComplete:true,attachmentFetchIncomplete:false,attachments:[{filename:"supplier-terms.csv",buffer:bytes}]};
  expect(await ingestSupplierReply(raw)).toMatchObject({handled:true,status:"NEEDS_REVIEW",duplicate:true});
  expect(await ingestSupplierReply({...raw,attachments:[{filename:"supplier-terms.csv",buffer:Buffer.from("different")}] })).toMatchObject({enqueueFailed:true});
  await db.supplierQuote.update({where:{id:rfq.id},data:{providerMessageId:"<changed@fixture.test>"}});
  expect(await historicalSupplierAttachmentsForOwner(org,owner.id,enq.id)).toEqual([]);expect((await download()).status).toBe(404);
  await db.supplierQuote.update({where:{id:rfq.id},data:{providerMessageId:parent}});
  const ver="a".repeat(64);
  await db.appSetting.createMany({data:[{key:"procurement.agent.run.v1:"+enq.id,value:JSON.stringify({version:1,engine:"RESPONSES",sourceVersion:ver,phase:"READING",calls:0,read:false,lastCode:null})},{key:"procurement.case.v2:"+enq.id,value:JSON.stringify({version:ver,revision:1,calls:0,charge:0,history:[],last:"READING"})}]});
  expect(await ingestSupplierReply(raw)).toMatchObject({handled:true,status:"NEEDS_REVIEW",duplicate:true});expect((await historicalSupplierAttachmentsForOwner(org,owner.id,enq.id))).toHaveLength(1);
  await db.mailboxConnection.update({where:{id:box.id},data:{status:"DISCONNECTED"}});expect((await download()).status).toBe(404);
  expect(await db.supplierEmailReply.count()).toBe(1);expect(await db.message.count()).toBe(1);expect(await db.attachment.count()).toBe(rich?2:1);
  expect(await db.supplierOffer.count()+await db.supplierAcknowledgement.count()+await db.purchaseOrder.count()+await db.approval.count()+await db.outboundMessage.count()+await db.backgroundJob.count()).toBe(0);
 });expect(ai).not.toHaveBeenCalled();expect(intent).not.toHaveBeenCalled();expect(unexpected).toEqual([]);}finally{auth.actor=null;ai.mockRestore();intent.mockRestore();wire.mockRestore();}
},60000);
