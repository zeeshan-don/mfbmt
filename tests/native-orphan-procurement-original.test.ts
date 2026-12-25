import {expect,it,vi} from "vitest";
import {createHash,randomUUID} from "node:crypto";
import {db,rawDb} from "../src/lib/db";
import {runWithTenant} from "../src/lib/tenant";
import {saveMailboxConnection} from "../src/lib/email/mailboxes";
import {retainProvenUnlinkedSupplier} from "../src/lib/procurement/unlinkedSupplierReceipt";
import {readRetainedUnmatchedSupplierSource} from "../src/lib/procurement/retainedSupplierSourceView";
import {ingestSupplierReply} from "../src/lib/workflow/supplierReply";
import {syncEmailIntake} from "../src/lib/email/sync";
import * as extraction from "../src/lib/ai/supplierExtraction";

it.each([[false,false,false],[true,false,false],[true,true,false],[true,false,true]] as const)("keeps the complete unassigned procurement original with two disputed parents, zero commercial effects (Gmail poll %s; historic grouped locator %s; interrupted transfer %s)",async(poll,grouped,interrupted)=>{
 expect(process.env.ARGUS_TRANSPORT).toBe("recording");expect(new URL(process.env.DATABASE_URL!).hostname).toBe("127.0.0.1");expect(process.env.NODE_OPTIONS).toContain("integration-net-fence");
 const n=randomUUID(),o=(await rawDb.organization.create({data:{name:"Unresolved correspondence",slug:"unassigned-"+n}})).id;
 const proc="proc@fixture.test",sales="sales@fixture.test",from="sourcing@peer.test",parent="<old-"+n+"@fixture.test>",external="<new-"+n+"@peer.test>",thread="thread-"+n;
 const at=new Date(Date.now()-1000),plain="Please find our delivery acknowledgement and updated terms attached.",html="<p>"+plain+"</p>",bytes=Buffer.from("reference,delivery\nREV1,30 December\n"),subject="Re: formerly issued purchase order";
 let fail=interrupted;
 const intent=vi.spyOn(extraction,"detectSupplierIntent"),price=vi.spyOn(extraction,"extractSupplierQuotation"),unexpected:string[]=[];
 const wire=vi.spyOn(globalThis,"fetch").mockImplementation(async(q,init)=>{
 const u=new URL(typeof q==="string"?q:q instanceof URL?q.href:q.url),h=new Headers(init?.headers),isSales=h.get("Authorization")==="Bearer candidate-sales",isProc=h.get("Authorization")==="Bearer candidate-proc";
 if((isSales||isProc)&&u.hostname==="gmail.googleapis.com"){
 if(u.pathname.endsWith("/profile"))return Response.json({emailAddress:isSales?sales:proc,historyId:"700"});
 if(u.pathname.endsWith("/history"))return Response.json({historyId:"700",history:[]});
 if(u.pathname.endsWith("/messages"))return Response.json({messages:isProc?[{id:n}]:[]});
 if(isProc&&u.pathname.endsWith("/attachments/part-ref"))return fail?new Response("unavailable",{status:503}):Response.json({data:bytes.toString("base64url"),size:bytes.length});
 if(isProc&&u.pathname.endsWith("/"+n))return Response.json({id:n,threadId:thread,labelIds:["INBOX"],internalDate:String(at.getTime()),payload:{mimeType:"multipart/mixed",headers:[{name:"Subject",value:subject},{name:"To",value:proc},{name:"From",value:from},{name:"Message-ID",value:external},{name:"In-Reply-To",value:parent},{name:"References",value:parent}],parts:[{mimeType:"text/plain",body:{data:Buffer.from(plain).toString("base64url")}},{mimeType:"text/html",body:{data:Buffer.from(html).toString("base64url")}},{mimeType:"text/csv",filename:"source.csv",body:interrupted?{attachmentId:"part-ref",size:bytes.length}:{data:bytes.toString("base64url"),size:bytes.length}}]}});
 }unexpected.push(u.hostname+u.pathname);throw Error("No external calls");
 });
 try{await runWithTenant({organizationId:o,source:"test"},async()=>{
 for(const [role,address,token] of [["SALES",sales,"candidate-sales"],["PROCUREMENT",proc,"candidate-proc"]] as const)await saveMailboxConnection({role,provider:"GMAIL",address,status:"CONNECTED",config:{accountEmail:address,googleSubject:role,grantedScopes:["https://www.googleapis.com/auth/gmail.readonly"]},secrets:{ACCESS_TOKEN:token,EXPIRES_AT:String(Date.now()+600000)}});
 const box=await db.mailboxConnection.findFirstOrThrow({where:{role:"PROCUREMENT"}});
 const supplier=await db.supplier.create({data:{name:"Prior correspondent",email:from,status:"ACTIVE",identityStatus:"VERIFIED"}});
 for(let i=1;i<=2;i++){const e=await db.enquiry.create({data:{publicRef:"HIST-"+n+"-"+i,channel:"EMAIL",status:"SOURCING",rawText:"Prior case "+i}});await db.supplierQuote.create({data:{supplierId:supplier.id,enquiryId:e.id,token:randomUUID(),status:"SENT",expiresAt:new Date(Date.now()+60000),sentAt:new Date(at.getTime()-6000),sentTo:from,providerMessageId:parent,providerThreadId:thread}});}
 if(grouped){await db.sourcingPolicy.create({data:{organizationId:o,outreachEnabled:false,commercialWorkflow:"OWNER_APPROVAL"}});const older=await db.enquiry.findFirstOrThrow({where:{publicRef:"HIST-"+n+"-1"}});await db.supplierThread.create({data:{organizationId:o,enquiryId:older.id,supplierId:supplier.id,supplierEmail:from,token:randomUUID(),correlationToken:randomUUID().replaceAll("-",""),providerThreadId:thread,firstSentAt:new Date(at.getTime()-3000)}});}
 const actor=await db.user.create({data:{name:"Owner",role:"OWNER",email:n+"@owner.test",passwordHash:"fixture"}}),staff=await db.user.create({data:{name:"Employee",role:"STAFF",email:n+"@staff.test",passwordHash:"fixture"}});
 const input={provider:"GMAIL" as const,mailboxRole:"PROCUREMENT",mailboxAddress:proc,providerNativeReplyId:n,nativeConnectionId:box.id,providerThreadId:thread,inReplyTo:parent,references:parent,externalMessageId:external,internetMessageId:external,receivedAt:at,providerReceivedAt:at,from,subject,body:plain,bodyHtml:html,sourcePacketComplete:true,attachmentFetchIncomplete:false,attachments:[{filename:"source.csv",buffer:bytes}]};
 if(interrupted){const partial=await syncEmailIntake({trigger:"poll"});expect(partial.ok).toBe(false);expect(partial.failed).toBeGreaterThan(0);expect((await db.mailboxConnection.findUniqueOrThrow({where:{id:box.id}})).status).toBe("CONNECTED");expect(await db.supplierEmailReply.count()).toBe(0);fail=false;}
 if(poll)expect((await syncEmailIntake({trigger:"poll"})).ok).toBe(true);else expect(await retainProvenUnlinkedSupplier(input,false,true)).toMatchObject({handled:true,status:"NEEDS_REVIEW"});
 const row=await db.supplierEmailReply.findFirstOrThrow({where:{externalMessageId:external}});expect(row).toMatchObject({matchingStatus:"UNMATCHED",extractionStatus:"SOURCE_ONLY",supplierId:null,purchaseOrderId:null,supplierQuoteId:null});
 const raw=await db.message.findFirstOrThrow({where:{externalMessageId:external}});expect(raw.enquiryId).toBeNull();expect(JSON.parse(raw.rawMeta??"null").parkedProcurementReceipt.relatedEnquiryId).toBeNull();
 expect(await readRetainedUnmatchedSupplierSource(o,staff.id,row.id)).toBeNull();const shown=await readRetainedUnmatchedSupplierSource(o,actor.id,row.id);expect(shown).toMatchObject({body:plain,subject,attachmentIncomplete:false});expect(shown!.attachments).toHaveLength(2);
 expect(shown!.attachments).toEqual(expect.arrayContaining([expect.objectContaining({filename:"source.csv",sha256:createHash("sha256").update(bytes).digest("hex")})]));
 const retry=await (poll?ingestSupplierReply(input):retainProvenUnlinkedSupplier(input,true));expect(retry).toMatchObject({duplicate:true,replyId:row.id});
 const changed=await retainProvenUnlinkedSupplier({...input,bodyHtml:"<p>Replaced</p>"},true);expect(changed).toMatchObject({enqueueFailed:true});
 expect(await db.supplierOffer.count()+await db.supplierAcknowledgement.count()+await db.purchaseOrder.count()+await db.approval.count()+await db.outboundMessage.count()+await db.backgroundJob.count()).toBe(0);
 expect(await db.message.count()).toBe(1);expect(await db.supplierEmailReply.count()).toBe(1);expect(await db.supplierQuote.count({where:{status:"SENT"}})).toBe(2);expect(await db.attachment.count()).toBe(2);
 });expect(intent).not.toHaveBeenCalled();expect(price).not.toHaveBeenCalled();expect(unexpected).toEqual([]);}finally{intent.mockRestore();price.mockRestore();wire.mockRestore();}
},60000);
