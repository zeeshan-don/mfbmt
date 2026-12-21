import {readCustomerOrderConfirmationDraft} from "../../src/lib/orders/customerOrderConfirmation";
import SalesOrderPage from "@/app/(app)/orders/[id]/page";
import {renderToStaticMarkup} from "react-dom/server";
import {expect,vi} from "vitest";
import {db} from "../../src/lib/db";
import {approveAndSendApproval} from "../../src/lib/workflow/approvals";
import {getRecordedTransportMessages} from "../../src/lib/unattended/transport";
import {runUnattendedForEnquiry} from "../../src/lib/unattended/orchestrator";
import * as buyerReader from "../../src/lib/ai/customerPo";
import {getMailboxConnection} from "../../src/lib/email/mailboxes";
import {getOwnerWorkQueue} from "../../src/lib/workflow/ownerWorkQueue";
import fs from "node:fs";
import path from "node:path";
export type SimInbound={id:string;from:string;subject:string;body:string;thread:string;parent:string};
export async function runSyntheticOwnerCycle(input:{id:string;quoteId:string;owner:string;buyer:string;sales:string;verifyOrderConfirmationDraft?:boolean;mail:(m:SimInbound)=>Promise<unknown>}){
 const writes:Record<string,unknown>={};const changedPo=process.env.ARGUS_QA_CHANGED_BUYER_PO==="1";
 const save=()=>{if(process.env.ARGUS_INTEGRATION_RECEIPT_DIR)fs.writeFileSync(path.join(process.env.ARGUS_INTEGRATION_RECEIPT_DIR,"owner-cycle.json"),JSON.stringify(writes,null,2));};
 // This scenario must fail before any operation unless every address, database and transport is artificial.
 expect(process.env.NODE_ENV).toBe("test");expect(process.env.ARGUS_TRANSPORT).toBe("recording");expect(new URL(process.env.DATABASE_URL!).hostname).toBe("127.0.0.1");expect([input.buyer,input.sales].every(s=>s.endsWith(".test"))).toBe(true);
 const a=await db.approval.findFirstOrThrow({where:{entityId:input.quoteId,type:"CUSTOMER_QUOTATION",status:"PENDING"}});
 const bad=await approveAndSendApproval({approvalId:a.id,userId:"not-an-owner",actorLabel:"fake role control"});expect(bad.ok).toBe(false);
 const sent=await approveAndSendApproval({approvalId:a.id,userId:input.owner,actorLabel:"Synthetic owner approving test price"});writes.customerClick=sent;save();expect(sent.ok).toBe(true);
 const quote=await db.customerQuotation.findUniqueOrThrow({where:{id:input.quoteId},include:{items:true}});
 const capture=getRecordedTransportMessages().filter(m=>m.kind==="CUSTOMER_QUOTE");writes.priceSend=capture.map(x=>({kind:x.kind,from:x.from,to:x.to,role:x.mailboxRole,outcome:x.outcome,simulated:x.simulated,id:x.providerMessageId}));save();
 expect(capture).toHaveLength(1);expect(capture[0]).toMatchObject({simulated:true,outcome:"SENT",mailboxRole:"SALES",from:input.sales,to:input.buyer});expect(quote.sentAt).not.toBeNull();expect(quote.status).toBe("SENT");
 const qline=quote.items[0],desc=qline.description;expect(Number(qline.quantity)).toBe(5);expect(Number(qline.unitPrice)).toBe(3);
 const body=["Purchase Order: SYN-OWNER-PO-27","We accept quotation "+quote.quoteNumber+" as issued.","Item: "+desc,"Quantity: 5 pcs","Unit price delivered: AED 3.00","Line total: AED 15.00","VAT amount: AED "+Number(quote.taxAmount).toFixed(2),"Grand total: AED "+Number(quote.total).toFixed(2)].join("\n");
 // Only substitute the network model boundary. Parse the authored document, not the attached quotation's terms;
 // native comparison, mailbox correlation, claim, acceptance, order and draft binding must run for real.
 const extract=vi.spyOn(buyerReader,"extractCustomerPurchaseOrder").mockImplementation(async packet=>{
   const po=packet.body.match(/^Purchase Order: (SYN-(?:OWNER-PO-27|CHANGED-PO-31))$/m)?.[1],price=packet.body.match(/^Unit price delivered: AED (\d+\.\d\d)$/m)?.[1],lineTotal=packet.body.match(/^Line total: AED (\d+\.\d\d)$/m)?.[1],quantity=packet.body.match(/^Quantity: (\d+) pcs$/m)?.[1];
   if(!po||!price||!lineTotal||!quantity)return {status:"FAILED",error:"Synthetic PO reader received unexpected source."};
   const selected=packet.body.match(/^Item: (.+)$/m)?.[1],tax=packet.body.match(/^VAT amount: AED ([\d.]+)$/m)?.[1];
   if(!selected||!tax)return {status:"FAILED",error:"Missing explicit synthetic PO rows"};
   return {status:"OK",data:buyerReader.CustomerPurchaseOrderSchema.parse({is_purchase_order:true,po_number:po,currency:"AED",tax_amount:Number(tax),confidence:1,lines:[{description:selected,quantity:Number(quantity),unit:"pcs",unit_price:Number(price),line_total:Number(lineTotal),evidence:[{source:"email body",locator:"explicit Item: and Quantity: lines",quote:selected}]}]})};
 });
 try{
   const thread=quote.providerThreadId??capture[0].providerThreadId!,parent=quote.providerMessageId??capture[0].providerMessageId!;
   await input.mail({id:"mixed-sales-unlinked",from:"outsider@no-link.test",subject:"Unlinked purchase order",body:"Please proceed with an unrelated order.",thread:"unrelated-thread",parent:"<not-our-price@test.invalid>"});
   await runUnattendedForEnquiry(input.id);writes.beforeLinkedPoCount=await db.purchaseOrder.count();save();expect(writes.beforeLinkedPoCount).toBe(0);
   if(changedPo){
    // Genuine buyer/thread/quoted item and quantity, but the PO proposes an unauthorized lower price.
    const substitute=["Purchase Order: SYN-CHANGED-PO-31","Please process our purchase order for quotation "+quote.quoteNumber+".","Item: "+desc,"Quantity: 5 pcs","Unit price delivered: AED 2.50","Line total: AED 12.50","VAT amount: AED 0.00","Grand total: AED 12.50"].join("\n");
    await input.mail({id:"mixed-sales-changed-price",from:input.buyer,subject:"Re: "+capture[0].subject,body:substitute,thread,parent});
    await runUnattendedForEnquiry(input.id);
    const other=await db.customerAcceptanceReview.findFirstOrThrow({where:{quotationId:quote.id,customerPoNumber:"SYN-CHANGED-PO-31"},select:{status:true,comparisonJson:true,salesOrderId:true,extractionJson:true}});
    const proof={status:other.status,comparison:JSON.parse(other.comparisonJson),salesOrder:other.salesOrderId,purchases:await db.purchaseOrder.count(),outbound:getRecordedTransportMessages().map(r=>r.kind),unapprovedCustomerPrice:2.50,approvedCustomerPrice:3.00};
    writes.changedPriceGate=proof;save();expect(proof.salesOrder).toBeNull();expect(proof.purchases).toBe(0);expect(proof.outbound.sort()).toEqual(["CUSTOMER_QUOTE","RFQ_INITIAL"]);expect(proof.status).not.toBe("CONVERTED");expect(other.comparisonJson).toMatch(/price/i);
   }
   await input.mail({id:"mixed-sales-linked",from:input.buyer,subject:"Re: "+capture[0].subject,body,thread,parent});
   const settle=await runUnattendedForEnquiry(input.id);writes.settle=settle;writes.extractorKind="offline source-reading test double";writes.sourceReads=extract.mock.calls.length;
   const reviews=await db.customerAcceptanceReview.findMany({where:{quotationId:quote.id,...(changedPo?{customerPoNumber:"SYN-OWNER-PO-27"}:{})},select:{status:true,customerPoNumber:true,comparisonJson:true,salesOrderId:true,quotationVersion:true}});
   const pos=await db.purchaseOrder.findMany({select:{id:true,supplierId:true,status:true,poNumber:true}});
   const approvals=await db.approval.findMany({where:{status:"PENDING"},select:{type:true,status:true,contentHash:true}});
   const actions=(await getOwnerWorkQueue({limit:80})).items,queue=actions.map(r=>r.kind);
   if(changedPo&&process.env.ARGUS_QA_DISTINCT_PO_QUEUE==="1"){
    const old=await db.customerAcceptanceReview.findFirstOrThrow({where:{quotationId:quote.id,customerPoNumber:"SYN-CHANGED-PO-31"}});
    const expectedPurchase=pos[0],order=reviews[0].salesOrderId!;const observed=actions.map(a=>({kind:a.kind,id:a.id,href:a.href}));
    writes.distinctPendingDecisions={oldReviewId:old.id,oldStatus:old.status,approvedOrderId:order,awaitingPurchase:expectedPurchase.id,actions:observed};save();
    expect(old.status).toBe("PENDING");expect(observed).toContainEqual({kind:"CUSTOMER_ACCEPTANCE",id:"customer-acceptance:"+old.id,href:"/orders/acceptance/"+old.id});
    expect(observed).toContainEqual({kind:"PURCHASE_ORDER_APPROVAL",id:"po-next:"+expectedPurchase.id,href:"/orders/"+order});
    const view=renderToStaticMarkup(await SalesOrderPage({params:Promise.resolve({id:order}),searchParams:Promise.resolve({})}));expect(view).toMatch(/Approve purchase order/i);
   }
   Object.assign(writes,{reviews,pos,approvals,queue,recordedKinds:getRecordedTransportMessages().map(r=>r.kind)});save();
   expect(extract).toHaveBeenCalledTimes(changedPo?2:1);expect(reviews).toHaveLength(1);expect(reviews[0].status).toBe("CONVERTED");expect(pos).toHaveLength(1);
   expect(pos[0].status).toMatch(/DRAFT|APPROVAL/);expect(approvals.filter(x=>x.type==="SUPPLIER_PO"&&x.contentHash)).toHaveLength(1);
   expect(getRecordedTransportMessages().map(r=>r.kind).sort()).toEqual(["CUSTOMER_QUOTE","RFQ_INITIAL"]);
   if(input.verifyOrderConfirmationDraft||changedPo){
     const order=await db.salesOrder.findUniqueOrThrow({where:{id:reviews[0].salesOrderId!}});
     writes.confirmationBinding=await db.salesOrder.findUniqueOrThrow({where:{id:order.id},select:{status:true,customerEmail:true,customerPoNumber:true,idempotencyKey:true,acceptanceSource:true,currency:true,quotationVersion:true,
       quotation:{select:{status:true,version:true,sentChannel:true,sentAt:true,sentTo:true,providerMessageId:true,currency:true,validityDate:true,
         items:{select:{id:true,quantity:true,unitPrice:true,unit:true,description:true}}}},
       lines:{select:{customerQuotationItemId:true,description:true,quantity:true,unit:true,unitPrice:true}}}});
     writes.confirmationSourceLedger=await db.sourcingMessage.findFirst({where:{enquiryId:input.id,kind:"CUSTOMER_QUOTE"},select:{
       kind:true,status:true,operationKey:true,outboundMessageId:true,providerMessageId:true,mailboxRole:true,senderAddress:true,recipient:true,sentAt:true}});
     writes.confirmationOutbox=await db.outboundMessage.findFirst({where:{kind:"CUSTOMER_QUOTATION"},select:{kind:true,status:true,operationKey:true,providerMessageId:true,recipient:true,sentAt:true}});
     save();
     const confirmation=await readCustomerOrderConfirmationDraft(order);
     expect(confirmation).toMatchObject({from:input.sales,to:input.buyer,orderId:order.id});
     expect(confirmation?.subject).toContain("SYN-OWNER-PO-27");
     expect(confirmation?.body).toContain(desc+" | 5 pcs");
     expect(await db.orderStatusEvent.count({where:{salesOrderId:order.id,entityType:"CustomerOrderConfirmationDraft",toStatus:"DRAFT"}})).toBe(1);
     expect(await db.outboundMessage.count({where:{OR:[{kind:"CUSTOMER_ORDER_CONFIRMATION"},{recipient:input.buyer,kind:{not:"CUSTOMER_QUOTATION"}}]}})).toBe(0);
     expect(await db.approval.count({where:{type:"CUSTOMER_ORDER_CONFIRMATION"}})).toBe(0);
     const orderView=renderToStaticMarkup(await SalesOrderPage({params:Promise.resolve({id:order.id}),searchParams:Promise.resolve({})}));
     expect(orderView).toContain("Customer order confirmation draft");
     expect(orderView).toContain(confirmation!.subject);
     expect(orderView).toContain("Not sent.");
     await input.mail({id:"mixed-sales-linked",from:input.buyer,subject:"Re: "+capture[0].subject,body,thread,parent});
     await runUnattendedForEnquiry(input.id);
     expect(await db.orderStatusEvent.count({where:{salesOrderId:order.id,entityType:"CustomerOrderConfirmationDraft"}})).toBe(1);
     expect(await db.purchaseOrder.count()).toBe(1);
     writes.confirmationDraft={status:"DRAFT",role:"SALES",recipient:confirmation!.to,body:confirmation!.body,visible:true,replayDrafts:1};
     save();
   }

   // Finish this same observed deal. The installed fixture has mocked provider reads:
   // all outbound attempts, including deliberate repeat clicks, must stay on recording transport.
   expect(vi.isMockFunction(globalThis.fetch)).toBe(true);
   const [salesBox,procBox]=await Promise.all([getMailboxConnection("SALES"),getMailboxConnection("PROCUREMENT")]);
   expect(salesBox?.address).toBe(input.sales);expect(procBox?.address).toMatch(/@mixed[.]test$/);
   expect(procBox?.id).toBeTruthy();expect(procBox!.id).not.toBe(salesBox!.id);expect(procBox!.address).not.toBe(salesBox!.address);
   const vendor=await db.supplier.findUniqueOrThrow({where:{id:pos[0].supplierId},select:{email:true}});
   expect(vendor.email).toBe("supplier@mixed.test");
   const poApproval=await db.approval.findFirstOrThrow({where:{entityId:pos[0].id,type:"SUPPLIER_PO",status:"PENDING"}});
   expect(poApproval.boundRecipient).toBe(vendor.email);expect(poApproval.boundSender).toBe(procBox!.address);
   const wrongPo=await approveAndSendApproval({approvalId:poApproval.id,userId:"not-an-owner",actorLabel:"role control"});
   expect(wrongPo.ok).toBe(false);expect(getRecordedTransportMessages()).toHaveLength(2);
   const poClick=await approveAndSendApproval({approvalId:poApproval.id,userId:input.owner,actorLabel:"Synthetic owner approving test purchase"});
   writes.purchaseClick=poClick;save();expect(poClick.ok).toBe(true);
   const sentPo=await db.purchaseOrder.findUniqueOrThrow({where:{id:pos[0].id},include:{lines:true}});
   expect(sentPo.status).toBe("SENT");expect(sentPo.sentAt).not.toBeNull();expect(sentPo.lines).toHaveLength(1);
   expect(Number(sentPo.lines[0].quantity)).toBe(5);expect(Number(sentPo.lines[0].unitPrice)).toBe(2.5);
   const poMail=getRecordedTransportMessages().filter(x=>x.kind==="CUSTOMER_PO");expect(poMail).toHaveLength(1);
   expect(poMail[0]).toMatchObject({simulated:true,outcome:"SENT",mailboxRole:"PROCUREMENT",from:procBox!.address,to:vendor.email});
   expect(poMail[0].attachments.some(x=>x.contentType==="application/pdf"&&x.size>0)).toBe(true);
   const duplicatePrice=await approveAndSendApproval({approvalId:a.id,userId:input.owner,actorLabel:"Repeated test price click"});
   const duplicatePurchase=await approveAndSendApproval({approvalId:poApproval.id,userId:input.owner,actorLabel:"Repeated test purchase click"});
   expect(duplicatePrice.ok).toBe(false);expect(duplicatePurchase.ok).toBe(false);
   const allRecorded=getRecordedTransportMessages();expect(allRecorded).toHaveLength(3);
   expect(allRecorded.every(x=>x.simulated&&x.outcome==="SENT")).toBe(true);
   // No Gmail/Graph provider-send operation may even reach the offline fetch adapter.
   const attemptedProviderSends=vi.mocked(globalThis.fetch).mock.calls.filter(([target])=>
     /(?:messages[/]send|[/]sendmail|drafts[/][^/?]+[/]send)(?:[?]|$)/i.test(target instanceof Request?target.url:String(target)));
   expect(attemptedProviderSends).toHaveLength(0);
   writes.finalApprovalReceipts={nonOwnerPurchaseRejected:!wrongPo.ok,priceDuplicateRejected:!duplicatePrice.ok,
     purchaseDuplicateRejected:!duplicatePurchase.ok,distinctMailboxIds:salesBox!.id!==procBox!.id,
     recordedOnly:allRecorded.map(x=>({kind:x.kind,role:x.mailboxRole,from:x.from,to:x.to,simulated:x.simulated})),
     providerSendCalls:attemptedProviderSends.length,poQuantity:Number(sentPo.lines[0].quantity),poUnitPrice:Number(sentPo.lines[0].unitPrice),
     purchasePdfCaptured:true,status:sentPo.status};
   save();
 }finally{extract.mockRestore();}
}
