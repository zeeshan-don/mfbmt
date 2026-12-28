import {describe,it,expect,vi} from "vitest";
import type {Prisma} from "@prisma/client";
import {issuedStockObservationRows,issuedBuyerReceiptInValidity} from "../src/lib/procurement/issuedQuoteStock";
import {reservationIdempotencyKey} from "../src/lib/inventory/reservations";
const sentAt=new Date("2026-12-28T00:00:00Z"), checked=new Date("2026-12-27T23:59:00Z"), valid=new Date("2026-12-30T00:00:00Z");
function fixture(now:Date){
 const line={id:"ql",enquiryItemId:"l",quantity:30,stockQuantity:30,procureQuantity:0,unit:"PCS"};
 const q={id:"q",status:"SENT",sentAt,validityDate:valid,sentTo:"buyer@test.invalid",version:1,internalCostComplete:true,providerMessageId:"provider",items:[line]};
 const r={id:"l",quantity:30,quantityFromStock:30,inventoryStatus:"AVAILABLE",stockMatchStatus:"EXACT",stockIsStale:false,inventoryCheckedAt:checked,matchedProductId:"p",unit:"PCS"};
 const h={quotationItemId:"ql",enquiryItemId:"l",productId:"p",quantity:30,status:"ACTIVE",expiresAt:new Date("2027-01-02T00:00:00Z"),allocationsJson:JSON.stringify([{locationId:"loc",quantity:30}]),idempotencyKey:reservationIdempotencyKey("q","ql"),overrideReason:null};
 const stock={productId:"p",locationId:"loc",quantityOnHand:35,quantityReserved:30,lastUpdatedAt:checked,product:{organizationId:"o",unit:"PCS",isDemo:false}};
 const approval=vi.fn().mockResolvedValue({id:"a"}),outbound=vi.fn().mockResolvedValue({id:"m"}),holds=vi.fn().mockResolvedValue([h]);
 const tx={customerQuotation:{findFirst:vi.fn().mockImplementation(()=>q.status==="SENT"?q:null)},approval:{findFirst:approval},outboundMessage:{findFirst:outbound},enquiryItem:{findMany:vi.fn().mockResolvedValue([r])},stockReservation:{findMany:holds},inventoryStock:{findMany:vi.fn().mockResolvedValue([stock])},salesOrder:{findFirst:vi.fn().mockResolvedValue(null)},customerAcceptanceReview:{findFirst:vi.fn().mockResolvedValue(null)}} as unknown as Prisma.TransactionClient;
 return {q,r,h,stock,approval,outbound,holds,run:()=>issuedStockObservationRows(tx,"o","e","q",now)};
}
describe("issued observation continuity, no mutable reissue",()=>{
 it.each(["2026-12-28T00:01:00Z","2026-12-28T00:17:00Z","2026-12-29T00:00:00Z"])("revalidates exact active held stock at %s",async date=>{
  const f=fixture(new Date(date));expect([...await f.run()]).toEqual(["l"]);expect([...await f.run()]).toEqual(["l"]);expect(f.approval.mock.calls[0][0].where).toMatchObject({organizationId:"o",status:"APPROVED",invalidatedAt:null,documentVersion:"v1"});expect(f.outbound.mock.calls[0][0].where).toMatchObject({operationKey:"customer-quote:q:v1",providerMessageId:"provider",sentAt});
 });
 it("denies stale-at-issue / changed split / changed source product",async()=>{
  const f=fixture(new Date("2026-12-29T00:00:00Z"));f.r.inventoryCheckedAt=new Date("2026-12-27T23:30:00Z");expect((await f.run()).size).toBe(0);f.r.inventoryCheckedAt=checked;f.r.quantityFromStock=29;expect((await f.run()).size).toBe(0);f.r.quantityFromStock=30;f.r.matchedProductId="other";expect((await f.run()).size).toBe(0);
 });
 it("denies foreign / reduced / expired hold, reduced physical stock, revocation",async()=>{
  const f=fixture(new Date("2026-12-29T00:00:00Z"));f.h.idempotencyKey="foreign";expect((await f.run()).size).toBe(0);f.h.idempotencyKey=reservationIdempotencyKey("q","ql");f.h.quantity=29;expect((await f.run()).size).toBe(0);f.h.quantity=30;f.h.expiresAt=sentAt;expect((await f.run()).size).toBe(0);f.h.expiresAt=valid;f.stock.quantityOnHand=29;expect((await f.run()).size).toBe(0);f.stock.quantityOnHand=35;f.stock.quantityReserved=29;expect((await f.run()).size).toBe(0);f.stock.quantityReserved=30;f.approval.mockResolvedValue(null);expect((await f.run()).size).toBe(0);f.approval.mockResolvedValue({id:"a"});f.outbound.mockResolvedValue(null);expect((await f.run()).size).toBe(0);
 });
 it("does not confuse processing day with original valid buyer receipt",()=>{
  const now=new Date("2026-12-31T00:00:00Z");expect(issuedBuyerReceiptInValidity({sentAt,validityDate:valid},new Date("2026-12-29T23:59:00Z"),now)).toBe(true);expect(issuedBuyerReceiptInValidity({sentAt,validityDate:valid},new Date("2026-12-30T00:01:00Z"),now)).toBe(false);expect(issuedBuyerReceiptInValidity({sentAt,validityDate:valid},checked,now)).toBe(false);expect(issuedBuyerReceiptInValidity({sentAt,validityDate:valid},new Date("2026-12-29T23:59:00Z"),sentAt)).toBe(false);
 });
});
