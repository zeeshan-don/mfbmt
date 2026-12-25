import {Prisma} from "@prisma/client";
import {expect,it,vi} from "vitest";
import {nativeOwnReservationCredit} from "../src/lib/procurement/nativeOwnReservationCredit";

vi.mock("../src/lib/tenant",()=>({requireTenantId:async()=>"org"}));
vi.mock("../src/lib/db",()=>({db:{}}));
const now=new Date("2026-01-01T12:00:00Z"),later=new Date(now.valueOf()+3600000),hash="a".repeat(64);
function fixture(){
 const x={org:"org",enquiryId:"enquiry",quoteId:"quote",itemId:"item",productId:"product",offerVersionId:"offer-version",quantity:12,fromStock:4,toSource:8,unit:"pcs",supplierId:"supplier"};
 const item={id:"quote-line",organizationId:x.org,quantity:12,stockQuantity:4,procureQuantity:8,unit:"pcs",costIncomplete:false,stockUnitCost:2,supplierOfferId:"offer"};
 const q={id:x.quoteId,items:[item],version:1,status:"APPROVED",sentAt:null as Date|null,validityDate:later,internalCostComplete:true};
 const a={org:x.org,enquiryId:x.enquiryId,quoteId:x.quoteId,planId:"plan",planHash:hash,versions:[x.offerVersionId],mixed:{proofDigest:hash,amountDigest:hash}};
 const allocated={status:"AWARDED",offerVersionId:x.offerVersionId,supplierId:x.supplierId,requestedQty:12,stockQty:4,purchaseQty:8};
 const reservation={quotationId:x.quoteId,quotationItemId:item.id,enquiryItemId:x.itemId,productId:x.productId,idempotencyKey:"quotation:quote:quote-line",releasedAt:null as Date|null,releaseReason:null as string|null,overrideReason:null as string|null,quantity:4,status:"ACTIVE",expiresAt:later,allocationsJson:JSON.stringify([{locationId:"a",quantity:1},{locationId:"b",quantity:3}])};
 const stocks=[{locationId:"a",quantityOnHand:5,quantityReserved:5},{locationId:"b",quantityOnHand:10,quantityReserved:8}],order={lines:[{quantity:new Prisma.Decimal(12),stockQuantity:new Prisma.Decimal(4),procureQuantity:new Prisma.Decimal(8),unit:"pcs"}]};
 const tx={
  customerQuotation:{findFirst:vi.fn(async({where}:{where:{id?:string}})=>where.id===x.quoteId?q:null)},appSetting:{findFirst:vi.fn(async()=>({value:JSON.stringify(a)}))},sourcingAllocationPlan:{findFirst:vi.fn(async()=>({lines:[allocated]}))},supplierOffer:{findFirst:vi.fn(async()=>({id:"offer"}))},stockReservation:{findMany:vi.fn(async()=>[reservation])},customerAcceptanceReview:{findFirst:vi.fn(async()=>({salesOrderId:"accepted-order"}))},salesOrder:{findFirst:vi.fn(async()=>order)}
 };
 return {x,q,item,a,allocated,reservation,stocks,order,tx,run:()=>nativeOwnReservationCredit(tx as unknown as Prisma.TransactionClient,x,stocks,now)};
}
it("only credits exactly the active current quotation's own partial stock allocation by location",async()=>{
 const f=fixture();expect(await f.run()).toEqual(new Map([["a",1],["b",3]]));
 expect(f.tx.stockReservation.findMany).toHaveBeenCalledWith(expect.objectContaining({where:expect.objectContaining({organizationId:"org",OR:[{quotationId:"quote",quotationItemId:"quote-line"},{idempotencyKey:"quotation:quote:quote-line"}]})}));
 f.reservation.status="COMMITTED";f.q.status="SENT";f.q.sentAt=now;expect(await f.run()).toEqual(new Map([["a",1],["b",3]]));
 f.tx.customerAcceptanceReview.findFirst.mockResolvedValue(null as never);expect(await f.run()).toBeNull();
});
it("a draft before owner approval has no reservation credit; after approval a missing hold is unsafe",async()=>{
 const f=fixture();f.tx.stockReservation.findMany.mockResolvedValue([]);f.q.status="AWAITING_APPROVAL";expect(await f.run()).toEqual(new Map());f.q.status="APPROVED";expect(await f.run()).toBeNull();
});
it.each([
 ["foreign quote",(f:ReturnType<typeof fixture>)=>{f.reservation.quotationId="other"}],
 ["wrong inventory product",(f:ReturnType<typeof fixture>)=>{f.reservation.productId="other"}],
 ["wrong source row",(f:ReturnType<typeof fixture>)=>{f.reservation.enquiryItemId="other"}],
 ["wrong quote line",(f:ReturnType<typeof fixture>)=>{f.reservation.quotationItemId="other"}],
 ["over-credit",(f:ReturnType<typeof fixture>)=>{f.reservation.quantity=5}],
 ["expired hold",(f:ReturnType<typeof fixture>)=>{f.reservation.expiresAt=now}],
 ["released hold",(f:ReturnType<typeof fixture>)=>{f.reservation.status="RELEASED"}],
 ["duplicate hold",(f:ReturnType<typeof fixture>)=>{f.tx.stockReservation.findMany.mockResolvedValue([f.reservation,{...f.reservation}])}],
 ["stock override",(f:ReturnType<typeof fixture>)=>{f.reservation.overrideReason="manual"}],
 ["mismatched split",(f:ReturnType<typeof fixture>)=>{f.item.stockQuantity=3}],
 ["wrong offer in frozen plan",(f:ReturnType<typeof fixture>)=>{f.allocated.offerVersionId="other"}],
 ["wrong location",(f:ReturnType<typeof fixture>)=>{f.reservation.allocationsJson=JSON.stringify([{locationId:"unknown",quantity:4}])}],
 ["duplicate location",(f:ReturnType<typeof fixture>)=>{f.reservation.allocationsJson=JSON.stringify([{locationId:"a",quantity:2},{locationId:"a",quantity:2}])}],
 ["inconsistent location reserve",(f:ReturnType<typeof fixture>)=>{f.stocks[1].quantityReserved=2}],
 ["inconsistent physical inventory",(f:ReturnType<typeof fixture>)=>{f.stocks[1].quantityOnHand=1}],
 ["missing anchor",(f:ReturnType<typeof fixture>)=>{f.a.versions=[]}],
 ] as const)("holds %s without credit",async(_name,change)=>{const f=fixture();change(f);expect(await f.run()).toBeNull();});
