import {createHash,randomUUID} from "node:crypto";
import {expect,it,vi} from "vitest";
import {db,rawDb} from "../src/lib/db";
import {runWithTenant} from "../src/lib/tenant";
import {confirmedParkedPublicSupplierReceipt,preserveUnsupportedManualRequest,preserveUnsupportedPublicSupplierForm} from "../src/lib/procurement/retiredManualEvidence";
import {readParkedManualSources} from "../src/lib/procurement/retainedManualSourceView";
import {processInboundMessage} from "../src/lib/workflow/enquiry";
import {RETIRED_PROCUREMENT_REASON} from "../src/lib/procurement/retiredWorkflow";

it("shadow manual and public-token submissions retain bounded data once, tenant-isolated, with no commercial effect or token-secret copy",async()=>{
 expect(new URL(process.env.DATABASE_URL!).hostname).toBe("127.0.0.1");expect(process.env.ARGUS_TRANSPORT).toBe("recording");expect(process.env.NODE_OPTIONS).toContain("integration-net-fence");
 const fetch=vi.spyOn(globalThis,"fetch").mockImplementation(async()=>{throw Error("No network permitted")});
 const orgs=await Promise.all(["a","b"].map(tag=>rawDb.organization.create({data:{slug:"manual-shadow-"+tag+randomUUID(),name:"Shadow tenant"}})));
 const tenant=<T>(id:string,f:()=>Promise<T>)=>runWithTenant({organizationId:id,source:"test"},f);
 try{
  const [a,b]=await Promise.all(orgs.map(o=>tenant(o.id,async()=>{
   const actor=await db.user.create({data:{email:randomUUID()+"@fixture.test",name:"Fixture owner",role:"OWNER",passwordHash:"unused",isActive:true}});
   const supplier=await db.supplier.create({data:{name:"Fixture supplier",email:randomUUID()+"@fixture.test",status:"ACTIVE",identityStatus:"VERIFIED"}});
   const old=await db.supplierQuote.create({data:{supplierId:supplier.id,token:randomUUID(),status:"SENT",sentAt:new Date(Date.now()-60000),expiresAt:new Date(Date.now()+60000)}});
   return {actor,old,org:o.id};
  })));
  const file=Buffer.from("Description,Qty,Unit\nM6 hex nuts,10,PCS"),submission={text:"Please quote 10 PCS M6 hex nuts",from:"buyer@manual-fixture.test",fromName:"Fixture buyer",attachments:[{filename:"request.csv",buffer:file}]};
  const m=await tenant(a.org,()=>preserveUnsupportedManualRequest(a.actor.id,submission));expect(m).toMatchObject({ok:true,parked:true,reason:RETIRED_PROCUREMENT_REASON});if(!m.ok)throw Error("Manual source not retained");
  const replay=await tenant(a.org,()=>preserveUnsupportedManualRequest(a.actor.id,submission));expect(replay).toMatchObject({ok:true,receipt:{duplicate:true,messageId:m.receipt.messageId}});
  expect(await tenant(b.org,()=>preserveUnsupportedManualRequest(a.actor.id,submission))).toMatchObject({ok:false});
  const form=(token:string)=>{const x=new FormData();x.set("token",token);x.set("unitPrice","1.90");x.set("currency","AED");x.set("notes","Lead time: 3 days");return x;};
  expect(await preserveUnsupportedPublicSupplierForm(form("bad-secret"))).toMatchObject({ok:false});
  const p=await preserveUnsupportedPublicSupplierForm(form(a.old.token));expect(p).toMatchObject({ok:true,parked:true,reason:RETIRED_PROCUREMENT_REASON});if(!p.ok)throw Error("Form source not retained");
  expect(await preserveUnsupportedPublicSupplierForm(form(a.old.token))).toMatchObject({ok:true,receipt:{duplicate:true,messageId:p.receipt.messageId}});
  expect(await confirmedParkedPublicSupplierReceipt(a.old.token,p.receipt.messageId)).toBe(true);expect(await confirmedParkedPublicSupplierReceipt(b.old.token,p.receipt.messageId)).toBe(false);expect(await confirmedParkedPublicSupplierReceipt(a.old.token,m.receipt.messageId)).toBe(false);
  const poisoned=form(a.old.token);poisoned.set("notes",a.old.token);expect(await preserveUnsupportedPublicSupplierForm(poisoned)).toMatchObject({ok:false});
  await tenant(a.org,async()=>{
   const manual=await db.message.findUniqueOrThrow({where:{id:m.receipt.messageId},include:{attachments:true}}),stored=await db.message.findUniqueOrThrow({where:{id:p.receipt.messageId}});
   expect(manual.body).toBe(submission.text);expect(manual.attachments.map(f=>f.sha256)).toEqual([createHash("sha256").update(file).digest("hex")]);expect(manual.processingStatus).toBe("NEEDS_REVIEW");
   expect(JSON.parse(stored.body??"{}")).toEqual({unitPrice:"1.90",currency:"AED",notes:"Lead time: 3 days"});expect(stored.processingStatus).toBe("NEEDS_REVIEW");expect(stored.fromAddress).not.toContain(a.old.token);
   expect(JSON.stringify(stored)).not.toContain(a.old.token);expect(JSON.parse(stored.rawMeta??"{}").parkedManualSource).toMatchObject({kind:"UNVERIFIED_PUBLIC_SUPPLIER_FORM",quoteId:a.old.id,actorId:null});
   expect((await processInboundMessage(manual.id)).outcome).toBe("manual_source_parked");expect((await processInboundMessage(stored.id)).outcome).toBe("manual_source_parked");
   expect(await db.supplierQuote.findUnique({where:{id:a.old.id}})).toEqual(a.old);
   const view=await readParkedManualSources(a.org,a.actor.id);expect(view.map(r=>r.id).sort()).toEqual([manual.id,stored.id].sort());
   expect((await readParkedManualSources(a.org,a.actor.id,manual.id))[0]).toMatchObject({body:submission.text,attachments:[{filename:"request.csv",sha256:createHash("sha256").update(file).digest("hex")}]});
   expect(await readParkedManualSources(b.org,a.actor.id)).toEqual([]);
   const staff=await db.user.create({data:{email:randomUUID()+"@fixture.test",name:"Staff",role:"STAFF",passwordHash:"unused",isActive:true}});
   expect(await readParkedManualSources(a.org,staff.id)).toEqual([]);
   expect(await db.message.count()).toBe(2);expect(await db.backgroundJob.count()).toBe(0);expect(await db.enquiry.count()).toBe(0);expect(await db.sourcingOfferVersion.count()).toBe(0);expect(await db.supplierOffer.count()).toBe(0);expect(await db.approval.count()).toBe(0);expect(await db.purchaseOrder.count()).toBe(0);expect(await db.outboundMessage.count()).toBe(0);
  });await tenant(b.org,async()=>{expect(await db.message.count()).toBe(0);expect(await db.supplierQuote.findUnique({where:{id:b.old.id}})).toEqual(b.old)});
 expect(fetch).not.toHaveBeenCalled();}finally{fetch.mockRestore();}
},30000);
