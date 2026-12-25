import {Prisma} from "@prisma/client";
import {z} from "zod";
import {parseJson} from "../json";
import {requireTenantId} from "../tenant";
import {procurementUnit} from "../catalog/procurementUnits";
import {reservationIdempotencyKey} from "../inventory/reservations";

type Tx=Prisma.TransactionClient;
type Input={org:string;enquiryId:string;quoteId:string;itemId:string;productId:string;offerVersionId:string;quantity:number;fromStock:number;toSource:number;unit:string;supplierId:string};
const hex=/^[a-f0-9]{64}$/;
const allocations=z.array(z.object({locationId:z.string().min(1).max(180),quantity:z.number().finite().positive()}).strict()).min(1).max(80);
type Stock={locationId:string;quantityOnHand:number;quantityReserved:number};
/** A wholly read-only, exact quote-specific credit against CURRENT warehouse
 * reserved stock. Never count another quote/order, an expired/released hold,
 * an override, or a generic sourcing allocation reservation as available. */
export async function nativeOwnReservationCredit(tx:Tx,x:Input,stock:readonly Stock[],now=new Date()):Promise<Map<string,number>|null>{
 if(await requireTenantId()!==x.org||!x.quoteId||!x.offerVersionId||!Number.isFinite(x.fromStock)||!Number.isFinite(x.toSource)||x.fromStock<=0||x.toSource<=0||!new Prisma.Decimal(String(x.fromStock)).plus(String(x.toSource)).equals(String(x.quantity)))return null;
 const {org,enquiryId,quoteId,itemId}=x;
 const [q,marker]=await Promise.all([
  tx.customerQuotation.findFirst({where:{organizationId:org,enquiryId,id:quoteId,status:{in:["AWAITING_APPROVAL","APPROVED","SENT"]}},include:{items:{where:{enquiryItemId:itemId}}}}),
  tx.appSetting.findFirst({where:{organizationId:org,key:"procurement.partner.quote.v1:"+quoteId},select:{value:true}})
 ]);
 const anchor=parseJson<{org?:string;enquiryId?:string;quoteId?:string;planId?:string;planHash?:string;versions?:string[];mixed?:{proofDigest?:string;amountDigest?:string}}>(marker?.value??null,{});
 if(!q||q.items.length!==1||anchor.org!==org||anchor.enquiryId!==enquiryId||anchor.quoteId!==quoteId||!anchor.planId||!hex.test(anchor.planHash??"")||!Array.isArray(anchor.versions)||!anchor.versions.includes(x.offerVersionId)||!hex.test(anchor.mixed?.proofDigest??"")||!hex.test(anchor.mixed?.amountDigest??"")||!q.validityDate||q.validityDate<=now||!q.internalCostComplete)return null;
 if(await tx.customerQuotation.findFirst({where:{organizationId:org,enquiryId,version:{gt:q.version},status:{in:["AWAITING_APPROVAL","APPROVED","SENT"]}},select:{id:true}}))return null;
 const item=q.items[0];if(item.organizationId!==org||item.quantity!==x.quantity||item.stockQuantity!==x.fromStock||item.procureQuantity!==x.toSource||procurementUnit(item.unit)!==x.unit||item.costIncomplete||item.stockUnitCost===null||!Number.isFinite(item.stockUnitCost)||item.stockUnitCost<=0||!item.supplierOfferId)return null;
 const [plan,offer]=await Promise.all([
  tx.sourcingAllocationPlan.findFirst({where:{organizationId:org,enquiryId,id:anchor.planId,status:"RELEASED",inputHash:anchor.planHash},include:{lines:{where:{enquiryItemId:itemId}}}}),
  tx.supplierOffer.findFirst({where:{organizationId:org,enquiryItemId:itemId,id:item.supplierOfferId,supplierId:x.supplierId,sourcingOfferVersionId:x.offerVersionId,isEligible:true,verificationStatus:"VERIFIED"},select:{id:true}})
 ]);
 const allocated=plan?.lines[0];if(!offer||!plan||plan.lines.length!==1||!allocated||allocated.status!=="AWARDED"||allocated.offerVersionId!==x.offerVersionId||allocated.supplierId!==x.supplierId||allocated.requestedQty!==x.quantity||allocated.stockQty!==x.fromStock||allocated.purchaseQty!==x.toSource)return null;
 const idempotencyKey=reservationIdempotencyKey(quoteId,item.id),reservations=await tx.stockReservation.findMany({where:{organizationId:org,OR:[{quotationId:quoteId,quotationItemId:item.id},{idempotencyKey}]},take:3});
 // Before any owner approves the bound draft, a missing hold confers no credit.
 // After approval, missing/inconsistent reservation is never a fresh shortage
 // proof or permission to issue a commercial document.
 if(!reservations.length)return q.status==="AWAITING_APPROVAL"&&!q.sentAt?new Map():null;
 if(reservations.length!==1)return null;
 const r=reservations[0];if(r.quotationId!==quoteId||r.quotationItemId!==item.id||r.enquiryItemId!==itemId||r.productId!==x.productId||r.idempotencyKey!==idempotencyKey||r.releasedAt||r.releaseReason||r.overrideReason||r.quantity!==x.fromStock)return null;
 if(r.status==="ACTIVE"){
  if(r.expiresAt<=now)return null;
 }else if(r.status==="COMMITTED"){
  if(q.status!=="SENT"||!q.sentAt)return null;
  const review=await tx.customerAcceptanceReview.findFirst({where:{organizationId:org,quotationId:quoteId,quotationVersion:q.version,status:"CONVERTED",salesOrderId:{not:null}},select:{salesOrderId:true}});
  if(!review?.salesOrderId)return null;
  const order=await tx.salesOrder.findFirst({where:{organizationId:org,enquiryId,id:review.salesOrderId,quotationId:quoteId,quotationVersion:q.version,status:{not:"CANCELLED"}},include:{lines:{where:{enquiryItemId:itemId}}}});
  if(order?.lines.length!==1)return null;const l=order.lines[0];
  if(!l.quantity.equals(String(x.quantity))||!l.stockQuantity.equals(String(x.fromStock))||!l.procureQuantity.equals(String(x.toSource))||procurementUnit(l.unit)!==x.unit)return null;
 }else return null;
 const decoded=allocations.safeParse(parseJson(r.allocationsJson,null));if(!decoded.success||new Set(decoded.data.map(a=>a.locationId)).size!==decoded.data.length)return null;
 if(!decoded.data.reduce((sum,a)=>sum.plus(String(a.quantity)),new Prisma.Decimal(0)).equals(String(x.fromStock)))return null;
 const credit=new Map<string,number>();
 for(const a of decoded.data){const rows=stock.filter(s=>s.locationId===a.locationId);if(rows.length!==1||!Number.isFinite(rows[0].quantityReserved)||!Number.isFinite(rows[0].quantityOnHand)||rows[0].quantityReserved<a.quantity||rows[0].quantityOnHand<rows[0].quantityReserved)return null;credit.set(a.locationId,a.quantity);}
 return credit;
}
