import {expect,it,vi} from "vitest";
import {randomUUID,createHash} from "node:crypto";
import {db,rawDb} from "../src/lib/db";
import {runWithTenant} from "../src/lib/tenant";
import {saveMailboxConnection} from "../src/lib/email/mailboxes";
import {syncEmailIntake} from "../src/lib/email/sync";
import {ingestSupplierReply} from "../src/lib/workflow/supplierReply";
import {readRetainedUnmatchedSupplierSource} from "../src/lib/procurement/retainedSupplierSourceView";
import {retainProvenUnlinkedSupplier} from "../src/lib/procurement/unlinkedSupplierReceipt";
import * as extraction from "../src/lib/ai/supplierExtraction";
import * as storage from "../src/lib/storage";

it("real Gmail procurement ingress retains an unrelated verified supplier price-list attachment without old extraction, offer, PO acknowledgement or notification",async()=>{
 expect(new URL(process.env.DATABASE_URL!).hostname).toBe("127.0.0.1");expect(process.env.ARGUS_TRANSPORT).toBe("recording");expect(process.env.NODE_OPTIONS).toContain("integration-net-fence");
 const org=(await rawDb.organization.create({data:{name:"Unlinked supplier fixture",slug:"unlinked-"+randomUUID()}})).id;
 const sales="sales@unused.test",proc="proc@receipt.test",from="seller@vendor.test",now=Date.now()-2500;
 const id="source-"+randomUUID(),thread="thread-"+id,header="<"+id+"@vendor.test>",subject="Our price list",body="Our quotation: current indicative supplier prices are attached.",csv=Buffer.from("Product,Unit price\nSteel bracket,AED 1.90\n");
 const net:string[]=[];
 const ai=vi.spyOn(extraction,"extractSupplierQuotation"),intent=vi.spyOn(extraction,"detectSupplierIntent");
 const wire=vi.spyOn(globalThis,"fetch").mockImplementation(async(input,init)=>{
  const u=new URL(typeof input==="string"?input:input instanceof URL?input.href:input.url),token=new Headers(init?.headers).get("Authorization"),isSales=token==="Bearer flag-sales",allowed=isSales||token==="Bearer flag-proc";
  if(u.hostname==="gmail.googleapis.com"&&allowed){
   if(u.pathname.endsWith("/profile"))return Response.json({emailAddress:isSales?sales:proc,historyId:"100"});
   if(u.pathname.endsWith("/history"))return Response.json({historyId:"100",history:[]});
   if(u.pathname.endsWith("/messages"))return Response.json({messages:isSales?[]:[{id}]});
   if(!isSales&&u.pathname.endsWith("/"+id))return Response.json({id,threadId:thread,labelIds:["INBOX"],internalDate:String(now),payload:{mimeType:"multipart/mixed",headers:[{name:"From",value:from},{name:"To",value:proc},{name:"Subject",value:subject},{name:"Message-ID",value:header}],parts:[{mimeType:"text/plain",body:{data:Buffer.from(body).toString("base64url")}},{mimeType:"text/csv",filename:"prices.csv",body:{data:csv.toString("base64url"),size:csv.length}}]}});
  } net.push(u.hostname+u.pathname);throw Error("No external provider");
 });
 try{await runWithTenant({organizationId:org,source:"test"},async()=>{
  for(const [role,address,token] of [["SALES",sales,"flag-sales"],["PROCUREMENT",proc,"flag-proc"]] as const)await saveMailboxConnection({role,provider:"GMAIL",address,status:"CONNECTED",config:{accountEmail:address,googleSubject:role,grantedScopes:["https://www.googleapis.com/auth/gmail.readonly"]},secrets:{ACCESS_TOKEN:token,EXPIRES_AT:String(Date.now()+3600000)}});
  const box=await db.mailboxConnection.findFirstOrThrow({where:{role:"PROCUREMENT"}});
  await db.sourcingPolicy.create({data:{organizationId:org,outreachEnabled:false,commercialWorkflow:"OWNER_APPROVAL"}});
  const vendor=await db.supplier.create({data:{name:"Fixture vendor",email:from,status:"ACTIVE",identityStatus:"VERIFIED"}});
  const owner=await db.user.create({data:{email:randomUUID()+"@owner.test",passwordHash:"fixture",name:"Owner",role:"OWNER"}});
  const raw={provider:"GMAIL" as const,mailboxRole:"PROCUREMENT",mailboxAddress:proc,nativeConnectionId:box.id,providerNativeReplyId:id,providerThreadId:thread,externalMessageId:header,internetMessageId:header,from,subject,body,receivedAt:new Date(now),providerReceivedAt:new Date(now),attachmentFetchIncomplete:false,attachments:[{filename:"prices.csv",buffer:csv}]};
  expect(await retainProvenUnlinkedSupplier({...raw,from:"other@example.test"})).toBeNull();
  expect(await retainProvenUnlinkedSupplier({...raw,inReplyTo:"<historic@example.test>"})).toBeNull();
  const result=await syncEmailIntake({trigger:"poll"});expect(result.ok).toBe(true);
  const receipt=await db.supplierEmailReply.findFirstOrThrow({where:{organizationId:org,externalMessageId:header}});
  expect(receipt).toMatchObject({supplierQuoteId:null,purchaseOrderId:null,matchingStatus:"UNMATCHED",extractionStatus:"SOURCE_ONLY"});
  const source=await readRetainedUnmatchedSupplierSource(org,owner.id,receipt.id);expect(source).toMatchObject({subject,body,attachments:[{filename:"prices.csv",sha256:createHash("sha256").update(csv).digest("hex")}]});
  const entry=await db.attachment.findUniqueOrThrow({where:{id:source!.attachments[0].id}});expect(await storage.readAttachment(entry.storagePath)).toEqual(csv);
  expect(await ingestSupplierReply(raw)).toMatchObject({status:"NEEDS_REVIEW",duplicate:true,replyId:receipt.id});
  expect(await ingestSupplierReply({...raw,body:body+" DIFFERENT"})).toMatchObject({enqueueFailed:true});expect(await db.message.count()).toBe(1);
  const secondId="<supplement-"+id+"@vendor.test>",second={...raw,externalMessageId:secondId,internetMessageId:secondId,providerNativeReplyId:id+"-supplement"};
  const fail=vi.spyOn(storage,"saveAttachmentForOrganization").mockRejectedValueOnce(Error("Injected storage interruption"));
  try{expect(await ingestSupplierReply(second)).toMatchObject({enqueueFailed:true});}finally{fail.mockRestore();}
  const repaired=await ingestSupplierReply(second);expect(repaired).toMatchObject({handled:true,duplicate:true,status:"NEEDS_REVIEW"});expect(repaired.enqueueFailed).not.toBe(true);
  expect((await readRetainedUnmatchedSupplierSource(org,owner.id,repaired.replyId!))?.attachments).toHaveLength(1);
  await db.supplierQuote.create({data:{supplierId:vendor.id,token:randomUUID(),expiresAt:new Date(Date.now()+60000),status:"SENT",sentAt:new Date(now-18000),sentTo:from,providerThreadId:"old-thread",providerMessageId:"<other@vendor.test>"}});
  const newId="<new-"+id+"@vendor.test>";expect(await retainProvenUnlinkedSupplier({...raw,externalMessageId:newId,internetMessageId:newId,providerNativeReplyId:"new-"+id})).toBeNull();
  expect(await ingestSupplierReply(raw)).toMatchObject({duplicate:true,replyId:receipt.id});
  expect(await db.message.count()).toBe(2);expect(await db.supplierEmailReply.count()).toBe(2);
  expect(await db.supplierOffer.count()+await db.supplierAcknowledgement.count()+await db.purchaseOrder.count()+await db.approval.count()+await db.outboundMessage.count()+await db.backgroundJob.count()).toBe(0);
 });expect(ai).not.toHaveBeenCalled();expect(intent).not.toHaveBeenCalled();expect(net).toEqual([]);}finally{ai.mockRestore();intent.mockRestore();wire.mockRestore();}
},60000);

