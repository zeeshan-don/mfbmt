import {describe, expect, it} from "vitest";
import {customerAcceptanceDealKey, createEnquiryDealKeyResolver, selectPrimaryOwnerActions, type OwnerWorkItem} from "../src/lib/workflow/ownerWorkQueue";

const order={id:"order-current",enquiryId:"e",quotationId:"quote",quotationVersion:2,customerPoNumber:"BUY-002",customerEmail:"owner@buyer.test",customerId:"buyer"};
const acceptance={id:"review",quotationId:order.quotationId,quotationVersion:order.quotationVersion,customerPoNumber:"BUY-001",
  bodySummary:"Purchase Order: BUY-001",salesOrderId:null as string|null,fromAddress:"owner@buyer.test",customerId:"buyer"};
const row=(i:Pick<OwnerWorkItem,"id"|"dealKey"|"priority">):OwnerWorkItem=>({kind:i.id,title:i.id,detail:i.id,action:"Open",href:"/orders",
  createdAt:new Date(0),...i});

describe("owner next actions keep independently actionable POs separate",()=>{
 it("shows the old conflict urgently and the current purchasing decision immediately below it",()=>{
   const purchase=row({id:"purchase-approval",dealKey:"order:"+order.id,priority:"high"});
   const conflict=row({id:"customer-conflict",dealKey:customerAcceptanceDealKey(acceptance,[order]),priority:"urgent"});
   const staleOperational=row({id:"source-products",dealKey:createEnquiryDealKeyResolver([order])("e"),priority:"normal"});
   expect(selectPrimaryOwnerActions([purchase,staleOperational,conflict]).map(i=>i.id)).toEqual(["customer-conflict","purchase-approval"]);
 });
 it("keeps a uniquely evidenced same-PO exception in the correct order's action group",()=>{
   const same={...acceptance,customerPoNumber:" BUY-002 ",bodySummary:"Purchase Order: BUY-002",fromAddress:" OWNER@BUYER.TEST "};
   const noPO=customerAcceptanceDealKey({...same,customerPoNumber:null,salesOrderId:order.id},[order]);
   expect(customerAcceptanceDealKey(same,[order])).toBe("order:order-current");
   expect(noPO).toBe("order:order-current");
 });
 it.each(["other-quotation","other-revision","other-buyer","other-sender","unknown-reference","case-distinct-ref","missing-sender","duplicate-order","contradictory-link","no-active-order","not-written","history-only","conflicting-authored"])("does not guess the same decision: %s", key=>{
   const same={...acceptance,customerPoNumber:"BUY-002" as string|null,bodySummary:"PO Number: BUY-002",fromAddress:acceptance.fromAddress as string|null};
   const orders=[order];
   if(key==="other-quotation")same.quotationId="different-quote";
   if(key==="other-revision")same.quotationVersion=1;
   if(key==="other-buyer")same.customerId="other";
   if(key==="other-sender")same.fromAddress="other@buyer.test";
   if(key==="unknown-reference")same.customerPoNumber=null;
   if(key==="case-distinct-ref")same.customerPoNumber="buy-002";
   if(key==="missing-sender")same.fromAddress=null;
   if(key==="duplicate-order")orders.push({...order,id:"other-order"});
   if(key==="contradictory-link"){same.salesOrderId=order.id;same.customerPoNumber="BUY-001";}
   if(key==="no-active-order")orders.pop();
   if(key==="not-written")same.bodySummary="Please find new PO attached.";
   if(key==="history-only")same.bodySummary="Please see revised PO.\n-----Original Message-----\nPurchase Order: BUY-002";
   if(key==="conflicting-authored")same.bodySummary="Purchase Order: BUY-002\nPurchase Order: BUY-001";
   expect(customerAcceptanceDealKey(same,orders)).toBe("customer-acceptance:review");
 });
});

