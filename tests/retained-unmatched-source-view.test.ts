import {randomUUID,createHash} from "node:crypto";
import {expect,it,vi} from "vitest";
import {db,rawDb} from "../src/lib/db";
import {runWithTenant} from "../src/lib/tenant";
import {saveMailboxConnection} from "../src/lib/email/mailboxes";
import {ingestSupplierReply} from "../src/lib/workflow/supplierReply";
import {readRetainedUnmatchedSupplierSource} from "../src/lib/procurement/retainedSupplierSourceView";
const auth=vi.hoisted(()=>({actor:null as null|{id:string;organizationId:string;role:string}}));
vi.mock("@/lib/auth",()=>({getCurrentUser:async()=>auth.actor}));
import {GET} from "../src/app/api/files/[id]/route";
import * as storage from "../src/lib/storage";

it("owner correspondence view and existing download expose only the exact retained unmatched original; staff, foreign, revoked and private scopes deny",async()=>{
 expect(new URL(process.env.DATABASE_URL!).hostname).toBe("127.0.0.1");expect(process.env.ARGUS_TRANSPORT).toBe("recording");expect(process.env.NODE_OPTIONS).toContain("integration-net-fence");
 const org=(await rawDb.organization.create({data:{slug:"retained-view-"+randomUUID(),name:"Fixture company"}})).id,foreign=(await rawDb.organization.create({data:{slug:"foreign-view-"+randomUUID(),name:"Other company"}})).id;
 const fixture=Buffer.from("Description,Qty,Price\nM6 hex nuts,10,1.90"),fetch=vi.spyOn(globalThis,"fetch").mockImplementation(async()=>{throw Error("No provider traffic")});
 try{await runWithTenant({organizationId:org,source:"test"},async()=>{
  const owner=await db.user.create({data:{email:"owner@retained.test",name:"Fixture owner",role:"OWNER",passwordHash:"unused",isActive:true}}),staff=await db.user.create({data:{email:"staff@retained.test",name:"Fixture staff",role:"STAFF",passwordHash:"unused",isActive:true}});
  const proc="procurement@retained.test",sender="supplier@retained.test";
  await saveMailboxConnection({role:"PROCUREMENT",provider:"GMAIL",address:proc,status:"CONNECTED",config:{accountEmail:proc,googleSubject:"retained-mailbox",grantedScopes:["https://www.googleapis.com/auth/gmail.readonly"]},secrets:{ACCESS_TOKEN:"fixture",EXPIRES_AT:String(Date.now()+600000)}});
  const box=await db.mailboxConnection.findFirstOrThrow({where:{role:"PROCUREMENT"}});
  await db.supplier.create({data:{name:"Fixture supplier",email:sender,status:"ACTIVE",identityStatus:"VERIFIED"}});
  const at=new Date(Date.now()-1000),mid=`<${randomUUID()}@fixture.invalid>`;
  const packet={provider:"GMAIL" as const,externalMessageId:mid,internetMessageId:mid,providerThreadId:randomUUID(),nativeConnectionId:box.id,providerNativeReplyId:randomUUID(),mailboxRole:"PROCUREMENT",mailboxAddress:proc,from:sender,subject:"New vendor mail",body:"Our offer: M6 hex nuts 10 PCS, AED 1.90",receivedAt:at,providerReceivedAt:at,sourcePacketComplete:true,attachmentFetchIncomplete:false,attachments:[{filename:"offer.csv",buffer:fixture}]};
  const result=await ingestSupplierReply(packet);expect(result).toMatchObject({handled:true,status:"NEEDS_REVIEW"});
  const index=await db.supplierEmailReply.findUniqueOrThrow({where:{id:result.replyId!}});expect(index).toMatchObject({matchingStatus:"UNMATCHED",extractionStatus:"SOURCE_ONLY",supplierId:expect.any(String)});
  const outboundBefore=await db.outboundMessage.findMany();expect(outboundBefore.every(x=>x.kind==="NOTIFICATION")).toBe(true);
  const original=await readRetainedUnmatchedSupplierSource(org,owner.id,result.replyId!);expect(original).toMatchObject({body:packet.body,subject:packet.subject,attachments:[{filename:"offer.csv",sha256:createHash("sha256").update(fixture).digest("hex")}]});
  expect(JSON.stringify(original)).not.toContain("storagePath");expect(await readRetainedUnmatchedSupplierSource(org,staff.id,result.replyId!)).toBeNull();expect(await readRetainedUnmatchedSupplierSource(foreign,owner.id,result.replyId!)).toBeNull();
  const file=original!.attachments[0].id;
  const download=()=>GET(new Request("http://fixture.invalid/api/files/"+file),{params:Promise.resolve({id:file})});
  auth.actor={id:owner.id,organizationId:org,role:"OWNER"};const ok=await download();expect(ok.status).toBe(200);expect(Buffer.from(await ok.arrayBuffer())).toEqual(fixture);
  expect(await ingestSupplierReply(packet)).toMatchObject({status:"NEEDS_REVIEW",duplicate:true});expect((await readRetainedUnmatchedSupplierSource(org,owner.id,result.replyId!))?.id).toBe(original?.id);
  auth.actor={id:staff.id,organizationId:org,role:"STAFF"};expect((await download()).status).toBe(401);
  auth.actor={id:owner.id,organizationId:foreign,role:"OWNER"};expect((await download()).status).toBe(401);
  auth.actor={id:owner.id,organizationId:org,role:"OWNER"};await db.mailboxConnection.update({where:{id:box.id},data:{status:"DISCONNECTED"}});expect(await readRetainedUnmatchedSupplierSource(org,owner.id,result.replyId!)).toBeNull();expect((await download()).status).toBe(404);
  await db.mailboxConnection.update({where:{id:box.id},data:{status:"CONNECTED"}});await db.excludedContact.create({data:{identifier:sender,category:"PERSONAL"}});expect(await readRetainedUnmatchedSupplierSource(org,owner.id,result.replyId!)).toBeNull();expect((await download()).status).toBe(404);
  expect(await db.message.count()).toBe(1);expect(await db.enquiry.count()).toBe(0);expect(await db.sourcingOfferVersion.count()).toBe(0);expect(await db.approval.count()).toBe(0);expect(await db.outboundMessage.findMany()).toEqual(outboundBefore);
 });expect(fetch).not.toHaveBeenCalled();}finally{auth.actor=null;fetch.mockRestore();}
},30000);

it("interrupted native source storage recovers only on exact authorized duplicate retaining previously stored verified bytes",async()=>{
 expect(new URL(process.env.DATABASE_URL!).hostname).toBe("127.0.0.1");expect(process.env.ARGUS_TRANSPORT).toBe("recording");expect(process.env.NODE_OPTIONS).toContain("integration-net-fence");
 const org=(await rawDb.organization.create({data:{slug:"retained-failure-"+randomUUID(),name:"Fixture company"}})).id;
 const file=Buffer.from("Description,Qty,Price\nM6 hex nuts,10,1.90"),firstFile=Buffer.from("Description,Qty,Price\nM8 washer,20,2.00"),save=storage.saveAttachmentForOrganization;
 let writes=0;const fault=vi.spyOn(storage,"saveAttachmentForOrganization").mockImplementation(async(...args)=>{writes++;if(writes===2)throw Error("Injected supplemental storage failure");return save(...args);});
 const fetch=vi.spyOn(globalThis,"fetch").mockImplementation(async()=>{throw Error("No provider traffic")});
 try{await runWithTenant({organizationId:org,source:"test"},async()=>{
  const vendor="vendor@failed-retention.test",proc="procurement@failed-retention.test";
  await db.supplier.create({data:{name:"Fixture vendor",email:vendor,status:"ACTIVE",identityStatus:"VERIFIED"}});
  await saveMailboxConnection({role:"PROCUREMENT",provider:"GMAIL",address:proc,status:"CONNECTED",config:{accountEmail:proc,googleSubject:"failure-mailbox",grantedScopes:["https://www.googleapis.com/auth/gmail.readonly"]},secrets:{ACCESS_TOKEN:"fixture",EXPIRES_AT:String(Date.now()+600000)}});
  const box=await db.mailboxConnection.findFirstOrThrow({where:{role:"PROCUREMENT"}}),owner=await db.user.create({data:{email:"owner@failed-retention.test",name:"Fixture owner",role:"OWNER",passwordHash:"unused",isActive:true}});
  const at=new Date(Date.now()-1000);
  const mid=`<${randomUUID()}@fixture.invalid>`;
  const packet={provider:"GMAIL" as const,externalMessageId:mid,internetMessageId:mid,providerThreadId:randomUUID(),nativeConnectionId:box.id,providerNativeReplyId:randomUUID(),mailboxRole:"PROCUREMENT",mailboxAddress:proc,from:vendor,subject:"New offer",body:"Our offer: M6 hex nuts 10 PCS AED 1.90",receivedAt:at,providerReceivedAt:at,sourcePacketComplete:true,attachmentFetchIncomplete:false,attachments:[{filename:"saved-copy.csv",buffer:firstFile},{filename:"failed-copy.csv",buffer:file}]};
  const first=await ingestSupplierReply(packet);expect(first).toMatchObject({handled:true,status:"NEEDS_REVIEW",enqueueFailed:true,originalTransferRetry:true});expect(writes).toBe(2);
  const held=await db.message.findFirstOrThrow({where:{externalMessageId:mid},include:{attachments:true}});expect(held).toMatchObject({body:packet.body,processingStatus:"NEEDS_REVIEW",enquiryId:null});expect(JSON.parse(held.rawMeta!).attachmentFetchIncomplete).toBe(true);expect(held.attachments).toHaveLength(1);
  expect(await db.supplierEmailReply.count()).toBe(0);const old=held.attachments[0];expect(old.sha256).toBe(createHash("sha256").update(firstFile).digest("hex"));expect(await storage.readAttachment(old.storagePath)).toEqual(firstFile);
  auth.actor={id:owner.id,organizationId:org,role:"OWNER"};const get=(id:string)=>GET(new Request("http://fixture.invalid/api/files/"+id),{params:Promise.resolve({id})});expect((await get(old.id)).status).toBe(404);
  const failure={handled:true,status:"NEEDS_REVIEW",enqueueFailed:true,originalTransferRetry:true};
  expect(await ingestSupplierReply({...packet,body:"Changed offer"})).toMatchObject(failure);expect(writes).toBe(2);
  expect(await ingestSupplierReply({...packet,attachments:[{filename:"saved-copy.csv",buffer:firstFile},{filename:"failed-copy.csv",buffer:Buffer.from("changed bytes")}]})).toMatchObject(failure);expect(writes).toBe(2);
  expect(await ingestSupplierReply({...packet,attachments:[{filename:"saved-copy.csv",buffer:Buffer.from("changed first bytes")},{filename:"failed-copy.csv",buffer:file}]})).toMatchObject(failure);expect(writes).toBe(2);
  expect(await db.message.findUniqueOrThrow({where:{id:held.id},include:{attachments:true}})).toEqual(held);
  await db.mailboxConnection.update({where:{id:box.id},data:{status:"DISCONNECTED"}});
  expect(await ingestSupplierReply(packet)).toMatchObject(failure);expect(writes).toBe(2);
  await db.mailboxConnection.update({where:{id:box.id},data:{status:"CONNECTED"}});
  const completed=await ingestSupplierReply(packet);expect(completed).toMatchObject({handled:true,duplicate:true,status:"NEEDS_REVIEW"});expect(completed.enqueueFailed).not.toBe(true);expect(writes).toBe(3);
  const repaired=await readRetainedUnmatchedSupplierSource(org,owner.id,completed.replyId!);expect(repaired).toMatchObject({id:held.id,body:packet.body,attachmentIncomplete:false});expect(repaired!.attachments).toHaveLength(2);expect(repaired!.attachments.find(a=>a.filename==="saved-copy.csv")).toMatchObject({id:old.id,sha256:old.sha256});
  const newFile=repaired!.attachments.find(a=>a.filename==="failed-copy.csv")!;expect(newFile.sha256).toBe(createHash("sha256").update(file).digest("hex"));const download=await get(newFile.id);expect(download.status).toBe(200);expect(Buffer.from(await download.arrayBuffer())).toEqual(file);const oldDownload=await get(old.id);expect(oldDownload.status).toBe(200);expect(Buffer.from(await oldDownload.arrayBuffer())).toEqual(firstFile);expect(await db.attachment.findUniqueOrThrow({where:{id:old.id}})).toEqual(old);
  expect(await ingestSupplierReply(packet)).toMatchObject({duplicate:true,status:"NEEDS_REVIEW"});expect(writes).toBe(3);expect(await db.supplierEmailReply.count()).toBe(1);
  expect(await db.message.count()).toBe(1);expect(await db.enquiry.count()).toBe(0);expect(await db.sourcingOfferVersion.count()).toBe(0);expect(await db.approval.count()).toBe(0);
 });expect(fetch).not.toHaveBeenCalled();}finally{auth.actor=null;fault.mockRestore();fetch.mockRestore();}
},30000);
