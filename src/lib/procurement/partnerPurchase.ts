import {Prisma} from "@prisma/client";
import {db} from "../db";
import {parseJson} from "../json";
import {partnerAuthorityState,verifiedPartnerOffer} from "./signedOfferAuthority";
import {lockCommercialEnquiry} from "../commercial/enquiryLock";
type Tx=Prisma.TransactionClient;
export const partnerPoKey=(id:string)=>"procurement.partner.po.v1:"+id;
export type PurchaseFact={offerId:string;versionId:string;itemId:string;proof:string;catalogue:string;sku:string;description:string;qty:number;unit:string;price:string;currency:string;destination:string;payment:string;tax:string;lead:number;expires:string;quote:string};
export async function purchaseFact(tx:Tx,org:string,enquiryId:string,offerId:string,supplierId:string):Promise<PurchaseFact|null>{
 const o=await tx.supplierOffer.findFirst({where:{id:offerId,organizationId:org,supplierId,isEligible:true,verificationStatus:"VERIFIED",sourcingOfferVersionId:{not:null}}});
 if(!o?.sourcingOfferVersionId)return null;
 const v=await tx.sourcingOfferVersion.findFirst({where:{id:o.sourcingOfferVersionId,organizationId:org,enquiryId,supplierId,enquiryItemId:o.enquiryItemId,status:"VALID",eligible:true}});
 if(!v?.sourceReplyId||!v.unitPrice||!v.currency||await partnerAuthorityState(tx,v)!=="VERIFIED")return null;
 const ref=parseJson<{partner?:{eventId:string}}>(v.evidenceJson,{}).partner;if(!ref)return null;
 const a=await verifiedPartnerOffer(tx,{org,enquiryId,threadId:v.threadId,itemId:v.enquiryItemId,replyId:v.sourceReplyId,eventId:ref.eventId,price:String(v.unitPrice),currency:v.currency});
 if(!a)return null;
 return {offerId,versionId:v.id,itemId:v.enquiryItemId,proof:a.proofDigest,catalogue:a.catalogueDigest,sku:a.offer.sellerSku,description:a.offer.canonicalDescription,qty:a.offer.quantity,unit:a.offer.unit,price:a.offer.unitPrice,currency:v.currency,destination:a.destination,payment:a.paymentTerms,tax:a.tax,lead:a.offer.leadDays,expires:a.validUntil.toISOString(),quote:a.quoteNumber};
}
export const supplierDelivery="Delivered to the stated destination, freight and duty included in the quoted unit prices. Lead times are calendar days from receipt of the approved purchase order.";
export const lineSpec=(v:PurchaseFact)=>"Seller SKU: "+v.sku+"; "+v.description+". Supplier quotation: "+v.quote+". Tax: "+(v.tax==="EXPLICITLY_ZERO"?"explicitly zero":"included in unit price")+". Lead: "+v.lead+" calendar days from receipt of our PO.";
type Anchor={org:string;enquiryId:string;purchaseId:string;salesOrderId:string;facts:PurchaseFact[]};
const hold="The supplier terms, accepted order, stock or exact offer changed. This purchase needs a fresh allocation and approval.";
export async function partnerPurchaseBlock(tx:Tx,org:string,enquiryId:string,id:string):Promise<string|null>{
 const marker=await tx.appSetting.findFirst({where:{organizationId:org,key:partnerPoKey(id)}});if(!marker)return null;
 const a=parseJson<Anchor|null>(marker.value,null);if(!a||a.org!==org||a.purchaseId!==id||a.enquiryId!==enquiryId||!a.facts.length)return hold;
 const po=await tx.purchaseOrder.findFirst({where:{id,organizationId:org,salesOrderId:a.salesOrderId},include:{lines:true,salesOrder:true,supplier:true}});
 if(!po||po.salesOrder.enquiryId!==enquiryId||po.lines.length!==a.facts.length||po.deliveryTerms!==supplierDelivery||po.deliveryLocation!==a.facts[0].destination||po.paymentTerms!==a.facts[0].payment||!await tx.customerAcceptanceReview.findFirst({where:{organizationId:org,salesOrderId:a.salesOrderId,quotationId:po.salesOrder.quotationId,status:"CONVERTED"}}))return hold;
 const plan=await tx.sourcingAllocationPlan.findFirst({where:{organizationId:org,enquiryId,status:"RELEASED"},orderBy:{version:"desc"},include:{lines:true}});if(!plan)return hold;
 for(const saved of a.facts){const live=await purchaseFact(tx,org,enquiryId,saved.offerId,po.supplierId),line=po.lines.find(l=>l.supplierOfferId===saved.offerId);if(!live||JSON.stringify(live)!==JSON.stringify(saved)||!line||line.specs!==lineSpec(live)||!line.quantity.equals(live.qty)||!line.unitPrice.equals(live.price)||!plan.lines.some(l=>l.enquiryItemId===saved.itemId&&l.status==="AWARDED"&&l.offerVersionId===live.versionId&&l.supplierId===po.supplierId&&l.purchaseQty===live.qty)||po.currency!==live.currency)return hold;}
 return null;
}
export async function invalidatePartnerPurchase(org:string,enquiryId:string,id:string,approvalId:string){
 if(!await db.appSetting.findFirst({where:{organizationId:org,key:partnerPoKey(id)},select:{key:true}}))return null;
 return db.$transaction(async tx=>{await lockCommercialEnquiry(tx,enquiryId);const po=await tx.purchaseOrder.findFirst({where:{id,organizationId:org,sentAt:null,status:{in:["AWAITING_APPROVAL","APPROVED"]}}});if(!po)return null;
  const reason=await partnerPurchaseBlock(tx,org,enquiryId,id);if(!reason)return null;
  const a=await tx.approval.updateMany({where:{organizationId:org,id:approvalId,entityId:id,type:"SUPPLIER_PO",invalidatedAt:null,status:{in:["PENDING","APPROVED"]}},data:{status:"CHANGES_REQUESTED",invalidatedAt:new Date(),invalidatedReason:reason}});
  if(a.count){await tx.purchaseOrder.updateMany({where:{organizationId:org,id,sentAt:null},data:{status:"CANCELLED"}});await tx.sourcingEvent.create({data:{organizationId:org,enquiryId,type:"purchase_order.reprice_required",payloadJson:JSON.stringify({purchaseOrderId:id,salesOrderId:po.salesOrderId,approvalId,reasonCode:"CURRENT_SUPPLIER_STOCK_OR_TERMS_CHANGED"})}});}
  return reason;},{timeout:30000});
}
