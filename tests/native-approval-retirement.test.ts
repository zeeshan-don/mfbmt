import {expect,it,vi} from "vitest";
import {randomUUID} from "node:crypto";
import {db,rawDb} from "../src/lib/db";
import {runWithTenant} from "../src/lib/tenant";
import {approveAndSendApproval,decideApproval} from "../src/lib/workflow/approvals";
import {sendPurchaseOrderById,sendQuotationById} from "../src/lib/commercial/sendFlow";
import {assertCommercialSendAllowed} from "../src/lib/commercial/approvalBinding";
import {RETIRED_PROCUREMENT_REASON} from "../src/lib/procurement/retiredWorkflow";

it("preserves historical pending and approved procurement decisions, without allowing a legacy send or creating any effect",async()=>{
 expect(new URL(process.env.DATABASE_URL!).hostname).toBe("127.0.0.1");expect(process.env.ARGUS_TRANSPORT).toBe("recording");expect(process.env.NODE_OPTIONS).toContain("integration-net-fence");
 const org=(await rawDb.organization.create({data:{name:"Historical retirement recording fixture",slug:"historical-"+randomUUID()}})).id;
 const blocked=vi.fn(async()=>{throw Error("No external call is authorized")});vi.stubGlobal("fetch",blocked);
 try{await runWithTenant({organizationId:org,source:"test"},async()=>{
  const actor=await db.user.create({data:{name:"Historical owner",email:randomUUID()+"@fixture.invalid",role:"OWNER",isActive:true,passwordHash:"fixture"}});
  // A legacy standing policy and even exact-looking old document hash are not current native authorizations.
  await db.sourcingPolicy.create({data:{organizationId:org,commercialWorkflow:"LEGACY_STANDING",outreachEnabled:true}});
  const enquiry=await db.enquiry.create({data:{publicRef:"ENQ-HIST",channel:"MANUAL",rawText:"Historic request",classification:"RFQ",status:"READY"}});
  const supplier=await db.supplier.create({data:{name:"Historic supplier",status:"ACTIVE",email:"supplier@fixture.invalid"}});
  for(const status of ["PENDING","APPROVED"] as const){
   const version=status==="PENDING"?1:2;
   const quote=await db.customerQuotation.create({data:{enquiryId:enquiry.id,quoteNumber:"HIST-"+status,version,customerName:"Historic buyer",customerEmail:"buyer@fixture.invalid",currency:"AED",status:status==="PENDING"?"AWAITING_APPROVAL":"APPROVED"}});
   const order=await db.salesOrder.create({data:{enquiryId:enquiry.id,quotationId:quote.id,quotationVersion:version,orderNumber:"SO-"+status,idempotencyKey:"old-so-"+status,customerName:"Historic buyer",currency:"AED"}});
   const po=await db.purchaseOrder.create({data:{salesOrderId:order.id,supplierId:supplier.id,poNumber:"PO-"+status,idempotencyKey:"old-po-"+status,currency:"AED",status:status==="PENDING"?"AWAITING_APPROVAL":"APPROVED"}});
   for(const [type,entityType,entityId,recipient,role] of [["CUSTOMER_QUOTATION","CustomerQuotation",quote.id,"buyer@fixture.invalid","SALES"],["SUPPLIER_PO","PurchaseOrder",po.id,"supplier@fixture.invalid","PROCUREMENT"]] as const){
    const a=await db.approval.create({data:{type,entityType,entityId,enquiryId:enquiry.id,status,decidedById:status==="APPROVED"?actor.id:null,contentHash:"a".repeat(64),boundRecipient:recipient,boundSender:"sender@fixture.invalid",boundMailboxRole:role,documentVersion:type==="CUSTOMER_QUOTATION"?"v"+version:"v1",expiresAt:new Date(Date.now()+86400000)}});
    const before=await db.approval.findUniqueOrThrow({where:{id:a.id}});
    if(status==="PENDING"){
     expect(await decideApproval({approvalId:a.id,decision:"APPROVED",userId:actor.id,actorLabel:actor.name})).toMatchObject({ok:false,error:RETIRED_PROCUREMENT_REASON});
     expect(await decideApproval({approvalId:a.id,decision:"REJECTED",userId:actor.id,actorLabel:actor.name})).toMatchObject({ok:false,error:RETIRED_PROCUREMENT_REASON});
    }
    expect(await approveAndSendApproval({approvalId:a.id,userId:actor.id,actorLabel:actor.name})).toMatchObject({ok:false,error:RETIRED_PROCUREMENT_REASON});
    expect(await assertCommercialSendAllowed({organizationId:org,type,entityId,currentHash:a.contentHash!,currentRecipient:recipient,currentSender:a.boundSender,currentMailboxRole:role})).toMatchObject({ok:false,reason:RETIRED_PROCUREMENT_REASON});
    expect(await db.approval.findUniqueOrThrow({where:{id:a.id}})).toEqual(before);
   }
   expect(await sendQuotationById(quote.id)).toMatchObject({ok:false,reason:RETIRED_PROCUREMENT_REASON});
   expect(await sendPurchaseOrderById(po.id)).toMatchObject({ok:false,reason:RETIRED_PROCUREMENT_REASON});
   expect(await db.customerQuotation.findUniqueOrThrow({where:{id:quote.id}})).toEqual(quote);
   expect(await db.purchaseOrder.findUniqueOrThrow({where:{id:po.id}})).toEqual(po);
  }
  const legacySourcing=await db.approval.create({data:{type:"SOURCING",entityType:"EnquiryItem",entityId:"historical-sourcing-approval",enquiryId:enquiry.id}});
  expect(await decideApproval({approvalId:legacySourcing.id,decision:"APPROVED",userId:actor.id,actorLabel:actor.name})).toMatchObject({ok:false,error:RETIRED_PROCUREMENT_REASON});
  expect(await db.approval.findUniqueOrThrow({where:{id:legacySourcing.id}})).toEqual(legacySourcing);
  expect(await db.outboundMessage.count()).toBe(0);expect(await db.sourcingMessage.count()).toBe(0);expect(blocked).not.toHaveBeenCalled();
 });}finally{vi.unstubAllGlobals();await rawDb.$disconnect();}
},90000);