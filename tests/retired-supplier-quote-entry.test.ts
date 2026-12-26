import { randomUUID } from "node:crypto";
import { expect,it,vi } from "vitest";
import { db,rawDb } from "../src/lib/db";
import { runWithTenant } from "../src/lib/tenant";
import { sendSupplierQuoteRequest,sendSupplierReminder } from "../src/lib/workflow/supplierQuotes";
import { runNextJob } from "../src/lib/workflow/process";
import { RETIRED_PROCUREMENT_REASON } from "../src/lib/procurement/retiredWorkflow";

it("parks direct historical RFQ, reminder and after-offer triggers without policy-dependent delegation or mutation",async()=>{
 expect(new URL(process.env.DATABASE_URL!).hostname).toBe("127.0.0.1");
 expect(process.env.NODE_OPTIONS).toContain("integration-net-fence");expect(process.env.ARGUS_TRANSPORT).toBe("recording");
 const fetch=vi.fn(()=>{throw Error("No egress allowed")});vi.stubGlobal("fetch",fetch);
 const tenant="org_mfbmt",other=(await rawDb.organization.create({data:{slug:"retired-other-"+randomUUID(),name:"Other fixture"}})).id;
 let id="";
 try{await runWithTenant({organizationId:tenant,source:"test"},async()=>{
  const supplier=await db.supplier.create({data:{name:"Historical vendor",email:"historic@fixture.invalid",identityStatus:"VERIFIED"}});
  const q=await db.supplierQuote.create({data:{supplierId:supplier.id,token:randomUUID(),status:"SENT",sentAt:new Date(Date.now()-172800000),sentTo:supplier.email,expiresAt:new Date(Date.now()+86400000)}});id=q.id;
  const a=await db.approval.create({data:{type:"SUPPLIER_QUOTE_SEND",entityType:"SupplierQuote",entityId:q.id,status:"APPROVED"}});
  const b=await db.approval.create({data:{type:"SUPPLIER_REMINDER",entityType:"SupplierQuote",entityId:q.id,status:"APPROVED"}});
  const effectCounts=async()=>Promise.all([db.supplierQuote.count(),db.approval.count(),db.supplierThread.count(),db.outboundMessage.count(),db.sourcingMessage.count(),db.backgroundJob.count(),db.aiUsage.count()]);
  const oldJob=await db.backgroundJob.create({data:{organizationId:tenant,type:"REVIEW_PROCUREMENT",payloadJson:JSON.stringify({quoteId:q.id,offerId:"historical-fixture-offer"}),idempotencyKey:"retired-after-offer:"+q.id,runAfter:new Date(Date.now()-1000)}});
  expect(await runNextJob("retired-after-offer",{organizationId:tenant,types:["REVIEW_PROCUREMENT"]})).toMatchObject({jobId:oldJob.id,outcome:"parked"});
  expect(await db.backgroundJob.findUniqueOrThrow({where:{id:oldJob.id}})).toMatchObject({status:"PARKED",progress:RETIRED_PROCUREMENT_REASON});
  const before=await effectCounts();
  // No policy and then explicit former legacy policy: neither opens the old engine.
  for(const mode of [false,true,true]){
   if(mode) await db.sourcingPolicy.upsert({where:{organizationId:tenant},create:{organizationId:tenant,outreachEnabled:true,commercialWorkflow:"OWNER_APPROVAL",sourcingMode:"LEGACY_ENQUIRY"},update:{outreachEnabled:true}});
   expect(await sendSupplierQuoteRequest(q.id)).toEqual({ok:false,disposition:"POLICY_BLOCKED",detail:RETIRED_PROCUREMENT_REASON});
   expect(await sendSupplierReminder(q.id)).toEqual({ok:false,detail:RETIRED_PROCUREMENT_REASON});
   expect(await runNextJob("retired-after-offer-replay",{organizationId:tenant,types:["REVIEW_PROCUREMENT"]})).toMatchObject({ran:false});
   expect(await effectCounts()).toEqual(before);
   expect(await db.supplierQuote.findUniqueOrThrow({where:{id:q.id}})).toEqual(q);
   expect(await db.approval.findUniqueOrThrow({where:{id:a.id}})).toEqual(a);
   expect(await db.approval.findUniqueOrThrow({where:{id:b.id}})).toEqual(b);
  }
  const receipts=await db.appSetting.findMany({where:{key:{startsWith:"procurement.retired-supplier-quote.v1:"}}});
  expect(receipts).toHaveLength(2);expect(receipts.every(x=>JSON.parse(x.value).ref===q.id)).toBe(true);
 });
 await runWithTenant({organizationId:other,source:"test"},async()=>{
  expect(await sendSupplierQuoteRequest(id)).toMatchObject({ok:false,disposition:"POLICY_BLOCKED"});
  expect(await sendSupplierReminder(id)).toMatchObject({ok:false});expect(await runNextJob("retired-after-offer-foreign",{organizationId:other,types:["REVIEW_PROCUREMENT"]})).toMatchObject({ran:false});
  expect(await db.appSetting.count({where:{key:{startsWith:"procurement.retired-supplier-quote.v1:"}}})).toBe(0);
  expect(await db.outboundMessage.count()).toBe(0);
 });
 expect(fetch).not.toHaveBeenCalled();
 }finally{vi.unstubAllGlobals();}
},60000);
