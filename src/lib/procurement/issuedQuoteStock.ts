import type {Prisma} from "@prisma/client";
import {procurementUnit} from "../catalog/procurementUnits";
import {parseJson} from "../json";
import {isStockStale} from "../inventory/matching";
import {reservationIdempotencyKey} from "../inventory/reservations";
type Tx=Prisma.TransactionClient;

/** A completed, approval-bound issue may retain its exact original stock
 * observation; a later read need not equal a new physical observation time.
 * Credit only its own extant holds against current physical inventory, never
 * another quotation's reservations or an expired/released hold. */
export async function issuedStockObservationRows(tx:Tx,org:string,enquiryId:string,quoteId:string|undefined,now:Date):Promise<Set<string>>{
 const no=new Set<string>();if(!quoteId)return no;
 const q=await tx.customerQuotation.findFirst({where:{id:quoteId,organizationId:org,enquiryId,status:"SENT"},include:{items:true}});
 if(!q?.sentAt||q.sentAt>now||!q.sentTo||!q.providerMessageId||!q.internalCostComplete||!q.validityDate||q.sentAt>=q.validityDate)return no;
 const [approval,sent,rows,holds]=await Promise.all([
  tx.approval.findFirst({where:{organizationId:org,enquiryId,entityId:q.id,type:"CUSTOMER_QUOTATION",status:"APPROVED",invalidatedAt:null,documentVersion:"v"+q.version,boundRecipient:q.sentTo,boundMailboxRole:"SALES",contentHash:{not:null},decidedAt:{lte:q.sentAt}},select:{id:true}}),
  tx.outboundMessage.findFirst({where:{organizationId:org,operationKey:"customer-quote:"+q.id+":v"+q.version,kind:"CUSTOMER_QUOTATION",status:"SENT",relatedType:"Enquiry",relatedId:enquiryId,recipient:q.sentTo,providerMessageId:q.providerMessageId,sentAt:q.sentAt},select:{id:true}}),
  tx.enquiryItem.findMany({where:{organizationId:org,enquiryId,retiredAt:null}}),
  tx.stockReservation.findMany({where:{organizationId:org,quotationId:q.id,status:{in:["ACTIVE","COMMITTED"]}}}),
 ]);
 if(!approval||!sent)return no;
 const stock=q.items.filter(l=>l.stockQuantity>0);
 if(!stock.length||holds.length!==stock.length)return no;
 if(holds.some(h=>h.status==="COMMITTED")){
  const order=await tx.salesOrder.findFirst({where:{organizationId:org,enquiryId,quotationId:q.id,status:{not:"CANCELLED"}},select:{id:true}});
  if(!order||!await tx.customerAcceptanceReview.findFirst({where:{organizationId:org,quotationId:q.id,salesOrderId:order.id,status:"CONVERTED"},select:{id:true}}))return no;
 }
 const byLocation=new Map<string,number>(),ids=new Set<string>();
 for(const l of stock){
  const r=rows.find(i=>i.id===l.enquiryItemId),h=holds.find(h=>h.quotationItemId===l.id);
  if(!r||!h||ids.has(r.id)||!r.matchedProductId||r.stockIsStale||r.stockMatchStatus!=="EXACT"||!r.inventoryCheckedAt||r.inventoryCheckedAt>now||(r.inventoryCheckedAt<=q.sentAt?q.sentAt.valueOf()-r.inventoryCheckedAt.valueOf()>900000:now.valueOf()-r.inventoryCheckedAt.valueOf()>900000)||r.quantity!==l.quantity||r.quantityFromStock!==l.stockQuantity||r.inventoryStatus!==(l.procureQuantity?"PARTIAL":"AVAILABLE")||
     !procurementUnit(r.unit)||procurementUnit(r.unit)!==procurementUnit(l.unit)||h.enquiryItemId!==r.id||h.productId!==r.matchedProductId||h.quantity!==l.stockQuantity||h.overrideReason||h.idempotencyKey!==reservationIdempotencyKey(q.id,l.id)||h.status==="ACTIVE"&&h.expiresAt<=now)return no;
  const a=parseJson<{locationId:string;quantity:number}[]>(h.allocationsJson,[]);
  if(!a.length||new Set(a.map(x=>x.locationId)).size!==a.length||a.some(x=>!x.locationId||!Number.isFinite(x.quantity)||x.quantity<=0)||Math.abs(a.reduce((sum,x)=>sum+x.quantity,0)-h.quantity)>1e-9)return no;
  for(const x of a){const k=JSON.stringify([h.productId,x.locationId]);byLocation.set(k,(byLocation.get(k)??0)+x.quantity);}
  ids.add(r.id);
 }
 const physical=await tx.inventoryStock.findMany({where:{organizationId:org,productId:{in:[...new Set(holds.map(h=>h.productId))]}},select:{productId:true,locationId:true,quantityOnHand:true,quantityReserved:true,lastUpdatedAt:true,product:{select:{organizationId:true,unit:true,isDemo:true}}}});
 for(const [k,qty] of byLocation){const [productId,locationId]=JSON.parse(k),found=physical.filter(s=>s.productId===productId&&s.locationId===locationId);
  if(found.length!==1)return no;const s=found[0],r=rows.find(r=>r.matchedProductId===productId&&ids.has(r.id));
  if(!r||s.product.organizationId!==org||s.product.isDemo||procurementUnit(s.product.unit)!==procurementUnit(r.unit)||s.lastUpdatedAt>now||isStockStale(s.lastUpdatedAt,now)||!Number.isFinite(s.quantityOnHand)||!Number.isFinite(s.quantityReserved)||s.quantityReserved<qty||s.quantityOnHand<s.quantityReserved)return no;
 }
 return ids;
}

export function issuedBuyerReceiptInValidity(q:{sentAt:Date|null;validityDate:Date|null},receivedAt:Date,now=new Date()){
 return !!q.sentAt&&!!q.validityDate&&q.sentAt<receivedAt&&receivedAt<=now&&receivedAt<=q.validityDate;
}
