import {createHash} from "node:crypto";
import {Prisma} from "@prisma/client";
import {purchaseOrderContentHash} from "../commercial/approvalBinding";
import {correlationReference} from "../orders/tokens";
import {procurementUnit} from "../catalog/procurementUnits";
import {lineTotals} from "../orders/money";
import {db} from "../db";
import {parseJson} from "../json";
import {verifiedPartnerOfferVersion} from "./signedOfferAuthority";
import {withOrdinaryWorkbookRead} from "./ordinaryWorkbookSource";
import {lockCommercialEnquiry} from "../commercial/enquiryLock";
import {parseFastenerSpec,parseFastenerSpecJson} from "../fasteners/spec";
import {evaluateFastenerReadiness,specFieldValue,type SpecFieldKey} from "../fasteners/requirements";

/** An unresolved technical declaration is evidence, not permission to buy.
 * Only apply to an existing typed fastener record, and only at purchase.
 * The canonical wording here has already been independently bound to the buyer
 * and authenticated supplier offer; descriptions from a search or model are
 * never passed by the real caller. Never change the stored original to resolve it. */
export function confirmedPurchaseFastener(raw:string|null,canonical:string):boolean{
 if(!raw)return true;
 const stored=parseFastenerSpecJson(raw);if(!stored)return false;
 if(!stored.type)return true; // no known fastener family; no speculative requirements
 const ready=evaluateFastenerReadiness(stored),exact=parseFastenerSpec({description:canonical});
 if(exact.type&&exact.type!==stored.type)return false;
 for(const key of ["material","propertyClass","diameter","lengthMm","standard","threadSeries","finish"] as const satisfies readonly SpecFieldKey[]){
  const known=specFieldValue(stored,key),cited=specFieldValue(exact,key);
  if(known&&cited&&known.toLowerCase()!==cited.toLowerCase())return false;
 }
 if(!ready.purchaseBlocked)return true;
 if(exact.type!==stored.type)return false;
 return [...ready.quoteMissing,...ready.purchaseMissing].every(field=>specFieldValue(exact,field.key)!=null);
}
type Tx=Prisma.TransactionClient;
export const partnerPoKey=(id:string)=>"procurement.partner.po.v1:"+id;
export type SupplierShipmentCharge={kind:"SUPPLIER_PAYABLE_SHIPMENT";amount:string;currency:string;quoteScope:string;proofDigest:string;supplierId:string;supplierAddress:string};
export type PurchaseFact={offerId:string;versionId:string;itemId:string;proof:string;catalogue:string;sku:string|null;description:string;qty:number;unit:string;price:string;currency:string;destination:string;payment:string;tax:string;lead:number;expires:string;quote:string;deliveryBasis?:"EXW_SUPPLIER_FREIGHT";shipmentCharge?:SupplierShipmentCharge};
type VerifiedPurchaseReviewSource={offer:NonNullable<Awaited<ReturnType<typeof verifiedPartnerOfferVersion>>>;sourceReplyId:string;versionId:string};
type PurchaseReviewCollector=(fact:PurchaseFact,source:VerifiedPurchaseReviewSource)=>void;
export async function purchaseFact(tx:Tx,org:string,enquiryId:string,offerId:string,supplierId:string,quoteId?:string,collect?:PurchaseReviewCollector):Promise<PurchaseFact|null>{
 const o=await tx.supplierOffer.findFirst({where:{id:offerId,organizationId:org,supplierId,isEligible:true,verificationStatus:"VERIFIED",sourcingOfferVersionId:{not:null}}});
 if(!o?.sourcingOfferVersionId)return null;
 const v=await tx.sourcingOfferVersion.findFirst({where:{id:o.sourcingOfferVersionId,organizationId:org,enquiryId,supplierId,enquiryItemId:o.enquiryItemId,status:"VALID",eligible:true}});
 if(!v?.sourceReplyId||!v.unitPrice||!v.currency)return null;
 const a=await verifiedPartnerOfferVersion(tx,v,quoteId);
 if(!a)return null;
 const technical=await tx.enquiryItem.findFirst({where:{id:v.enquiryItemId,organizationId:org,enquiryId,retiredAt:null},select:{fastenerSpecJson:true}});
 if(!technical||!confirmedPurchaseFastener(technical.fastenerSpecJson,a.offer.canonicalDescription))return null;
 const fact:PurchaseFact={offerId,versionId:v.id,itemId:v.enquiryItemId,proof:a.proofDigest,catalogue:a.catalogueDigest,sku:a.offer.sellerSku,description:a.offer.canonicalDescription,qty:a.offer.quantity,unit:a.offer.unit,price:a.offer.unitPrice,currency:v.currency,destination:a.destination,payment:a.paymentTerms,tax:a.tax,lead:a.offer.leadDays,expires:a.validUntil.toISOString(),quote:a.quoteNumber,...("shipmentCharge" in a&&a.shipmentCharge?{deliveryBasis:"EXW_SUPPLIER_FREIGHT" as const,shipmentCharge:a.shipmentCharge as SupplierShipmentCharge}:{})};
 collect?.(fact,{offer:a,sourceReplyId:v.sourceReplyId,versionId:v.id});return fact;
}
export const supplierDelivery="Delivered to the stated destination, freight and duty included in the quoted unit prices. Lead times are calendar days from receipt of the approved purchase order.";
/** A quoted shipment charge belongs to one current supplier quote scope and may
 * be used once only, for that scope's authorized quoted quantities. No carrier
 * charges or mixed quote scopes are silently combined into the supplier PO. */
export function supplierShipmentCharge(facts:PurchaseFact[]):SupplierShipmentCharge|null{
 const charged=facts.filter(f=>f.shipmentCharge||f.deliveryBasis);if(!charged.length)return null;
 const c=charged[0].shipmentCharge;if(!c||charged.length!==facts.length||charged.some(f=>f.deliveryBasis!=="EXW_SUPPLIER_FREIGHT"||JSON.stringify(f.shipmentCharge)!==JSON.stringify(c)||f.currency!==c.currency||f.tax!=="EXPLICITLY_ZERO")||c.kind!=="SUPPLIER_PAYABLE_SHIPMENT"||c.currency!=="AED"||!/^(?:0|[1-9]\d{0,8})(?:\.\d{1,2})?$/.test(c.amount)||new Prisma.Decimal(c.amount).lte(0)||!c.supplierId||!/^\S+@\S+\.\S+$/.test(c.supplierAddress)||!/^[a-f0-9]{64}$/.test(c.quoteScope)||!/^[a-f0-9]{64}$/.test(c.proofDigest))throw Error("SUPPLIER_SHIPMENT_SCOPE_NOT_VERIFIED");
 return c;
}
export const supplierShipmentDelivery="EXW goods prices; one separately quoted shipment arranged and invoiced by the supplier to the stated destination. Duty included and tax explicitly zero. Lead times are calendar days from receipt of the approved purchase order.";
export const supplierDeliveryFor=(charge:SupplierShipmentCharge|null)=>charge?supplierShipmentDelivery:supplierDelivery;
const same=(a:unknown,b:unknown)=>JSON.stringify(a)===JSON.stringify(b);
const digest=(v:unknown)=>createHash("sha256").update(JSON.stringify(v)).digest("hex");
type ChargedOrder={id:string;organizationId:string;version:number;poNumber:string;supplierId:string;salesOrderId:string;currency:string;subtotal:Prisma.Decimal;taxAmount:Prisma.Decimal;total:Prisma.Decimal;deliveryTerms:string|null;deliveryLocation:string|null;paymentTerms:string|null;expectedDeliveryDate:Date|null;supplierNotes:string|null;lines:{lineNo:number;description:string;specs:string|null;supplierOfferId:string|null;quantity:Prisma.Decimal;unit:string;unitPrice:Prisma.Decimal;taxRatePct:Prisma.Decimal;taxAmount:Prisma.Decimal;lineTotal:Prisma.Decimal}[]};
export function chargedPurchaseSnapshot(po:ChargedOrder,facts:PurchaseFact[],charge:SupplierShipmentCharge){return {kind:"NATIVE_SUPPLIER_SHIPMENT_V1",organizationId:po.organizationId,purchaseOrderId:po.id,version:po.version,poNumber:po.poNumber,supplierId:po.supplierId,recipient:charge.supplierAddress.toLowerCase(),salesOrderId:po.salesOrderId,currency:po.currency,goodsSubtotal:po.subtotal.toFixed(4),shipmentCharge:charge,taxAmount:po.taxAmount.toFixed(4),total:po.total.toFixed(4),fx:{from:"AED",to:"AED",rate:"1",basis:"SAME_CURRENCY"},deliveryTerms:po.deliveryTerms,deliveryLocation:po.deliveryLocation,paymentTerms:po.paymentTerms,expectedDeliveryDate:po.expectedDeliveryDate?.toISOString()??null,supplierNotes:po.supplierNotes,lines:po.lines.map(l=>({lineNo:l.lineNo,description:l.description,specs:l.specs,offerId:l.supplierOfferId,quantity:l.quantity.toFixed(4),unit:l.unit,unitPrice:l.unitPrice.toFixed(4),taxRatePct:l.taxRatePct.toFixed(4),taxAmount:l.taxAmount.toFixed(4),lineTotal:l.lineTotal.toFixed(4)})).sort((a,b)=>a.lineNo-b.lineNo),facts};}
/** Exact immutable version snapshot is the additional approval authority for a
 * charged order; old delivered orders retain their existing document hashes. */
export async function currentPurchaseShipment(tx:Tx,org:string,po:ChargedOrder):Promise<{ok:true;charge:SupplierShipmentCharge|null;authorityDigest?:string;authoritySnapshot?:ReturnType<typeof chargedPurchaseSnapshot>}|{ok:false;error:string}>{
 const marker=await tx.appSetting.findFirst({where:{organizationId:org,key:partnerPoKey(po.id)}}),a=parseJson<Anchor|null>(marker?.value??null,null),prior=await tx.purchaseOrderVersion.findFirst({where:{organizationId:org,purchaseOrderId:po.id,source:"NATIVE_SHIPMENT_AUTHORITY"},select:{id:true,version:true,snapshotJson:true}});if(!marker)return prior?{ok:false,error:"Purchase shipment authority is missing."}:{ok:true,charge:null};if(!a||a.org!==org||a.purchaseId!==po.id||a.salesOrderId!==po.salesOrderId||!Array.isArray(a.facts))return {ok:false,error:"Purchase source authority is invalid."};
 let c:SupplierShipmentCharge|null;try{c=supplierShipmentCharge(a.facts);}catch{return {ok:false,error:"Supplier shipment scope changed."};}if(!c)return prior?{ok:false,error:"Purchase shipment authority changed."}:{ok:true,charge:null};
 if(po.supplierId!==c.supplierId||po.currency!==c.currency||po.deliveryTerms!==supplierDeliveryFor(c)||!po.taxAmount.equals(0)||po.lines.some(l=>!l.taxAmount.equals(0)||!l.taxRatePct.equals(0))||!po.subtotal.equals(po.lines.reduce((n,l)=>n.plus(l.lineTotal),new Prisma.Decimal(0)))||!po.total.equals(po.subtotal.plus(c.amount)))return {ok:false,error:"Supplier shipment totals or terms changed."};
 const snapshot=chargedPurchaseSnapshot(po,a.facts,c),version=await tx.purchaseOrderVersion.findFirst({where:{organizationId:org,purchaseOrderId:po.id,version:po.version,source:"NATIVE_SHIPMENT_AUTHORITY"}});
 if(!version||!same(parseJson(version.snapshotJson,null),snapshot))return {ok:false,error:"Exact purchase shipment version is missing or changed."};
 return {ok:true,charge:c,authorityDigest:digest(snapshot),authoritySnapshot:snapshot};
}
export const lineSpec=(v:PurchaseFact) =>(v.sku?"Seller SKU: "+v.sku+"; ":"")+v.description+". Supplier quotation: "+v.quote+". Tax: "+(v.tax==="EXPLICITLY_ZERO"?"explicitly zero":"included in unit price")+". Lead: "+v.lead+" calendar days from receipt of our PO.";
type Anchor={org:string;enquiryId:string;purchaseId:string;salesOrderId:string;facts:PurchaseFact[]};
const hold="The supplier terms, accepted order, stock or exact offer changed. This purchase needs a fresh allocation and approval.";
export async function partnerPurchaseBlock(tx:Tx,org:string,enquiryId:string,id:string):Promise<string|null>{
 return withOrdinaryWorkbookRead(tx,c=>partnerPurchaseBlockInner(c,org,enquiryId,id));
}
async function partnerPurchaseBlockInner(tx:Tx,org:string,enquiryId:string,id:string,collect?:PurchaseReviewCollector):Promise<string|null>{
 const marker=await tx.appSetting.findFirst({where:{organizationId:org,key:partnerPoKey(id)}});if(!marker)return null;
 const a=parseJson<Anchor|null>(marker.value,null);if(!a||a.org!==org||a.purchaseId!==id||a.enquiryId!==enquiryId||!a.facts.length)return hold;
 const po=await tx.purchaseOrder.findFirst({where:{id,organizationId:org,salesOrderId:a.salesOrderId},include:{lines:true,salesOrder:true,supplier:true}});
 if(!po||po.salesOrder.enquiryId!==enquiryId||po.lines.length!==a.facts.length||po.deliveryTerms!==supplierDeliveryFor((()=>{try{return supplierShipmentCharge(a.facts)}catch{return null}})())||po.deliveryLocation!==a.facts[0].destination||po.paymentTerms!==a.facts[0].payment||!await tx.customerAcceptanceReview.findFirst({where:{organizationId:org,salesOrderId:a.salesOrderId,quotationId:po.salesOrder.quotationId,status:"CONVERTED"}}))return hold;
 const charged=await currentPurchaseShipment(tx,org,po);if(!charged.ok||charged.charge&&po.supplier.email?.trim().toLowerCase()!==charged.charge.supplierAddress.toLowerCase())return hold;
 if(charged.charge){const policy=await tx.sourcingPolicy.findFirst({where:{organizationId:org}}),current=await tx.purchaseOrder.findMany({where:{organizationId:org,status:{notIn:["CANCELLED","REJECTED"]}},select:{supplierId:true,total:true,currency:true}});if(!policy||policy.pausedAt||policy.commercialWorkflow!=="OWNER_APPROVAL"||policy.maxOrderValueAed!=null&&po.total.gt(policy.maxOrderValueAed)||policy.maxEnquiryExposureAed!=null&&(current.some(p=>p.currency!=="AED")||current.reduce((n,p)=>n.plus(p.total),new Prisma.Decimal(0)).gt(policy.maxEnquiryExposureAed))||current.filter(p=>p.supplierId===po.supplierId).length>policy.maxOrdersPerSupplier)return hold;}
 const plan=await tx.sourcingAllocationPlan.findFirst({where:{organizationId:org,enquiryId,status:"RELEASED"},orderBy:{version:"desc"},include:{lines:true}});if(!plan)return hold;
 for(const saved of a.facts){const live=await purchaseFact(tx,org,enquiryId,saved.offerId,po.supplierId,po.salesOrder.quotationId,collect),line=po.lines.find(l=>l.supplierOfferId===saved.offerId);if(!live||JSON.stringify(live)!==JSON.stringify(saved)||!line||line.specs!==lineSpec(live)||!line.quantity.equals(live.qty)||!line.unitPrice.equals(live.price)||!plan.lines.some(l=>l.enquiryItemId===saved.itemId&&l.status==="AWARDED"&&l.offerVersionId===live.versionId&&l.supplierId===po.supplierId&&l.purchaseQty===live.qty)||po.currency!==live.currency)return hold;}
 return null;
}
/** Provide Astra only the exact approved PO and independently reverified
 * winning offer evidence. The native signed/ordinary quote contract permits
 * explicit zero or tax included in price; a separate nonzero/missing tax has
 * no authority here and must not be invented. No buyer identity, retail
 * price, competing supplier data or raw extraneous email is disclosed. */
export async function currentPurchaseGovernorEvidence(tx:Tx,input:{org:string;enquiryId:string;purchaseId:string;recipient:string;sender:string;approvalId:string;contentHash:string;attachmentHash:string}):Promise<Record<string,unknown>|null>{
 return withOrdinaryWorkbookRead(tx,async c=>{
  const {org,enquiryId,purchaseId,recipient,sender,approvalId,contentHash,attachmentHash}=input;
  const normalize=(v:string|null|undefined)=>v?.trim().toLowerCase()??"";
  if(!/^[0-9a-f]{64}$/.test(contentHash)||!/^[0-9a-f]{64}$/.test(attachmentHash)||!normalize(recipient)||!normalize(sender))return null;
  const po=await c.purchaseOrder.findFirst({where:{organizationId:org,id:purchaseId,status:"APPROVED",sentAt:null,salesOrder:{organizationId:org,enquiryId,status:{not:"CANCELLED"}}},include:{lines:{orderBy:{lineNo:"asc"}},supplier:true,salesOrder:{include:{lines:true}}}});
  if(!po||po.supplier.organizationId!==org||normalize(po.supplier.email)!==normalize(recipient)||!po.correlationToken||!po.lines.length||new Set(po.lines.map(l=>l.supplierOfferId)).size!==po.lines.length)return null;
  const approval=await c.approval.findFirst({where:{organizationId:org,id:approvalId,enquiryId,entityId:po.id,entityType:"PurchaseOrder",type:"SUPPLIER_PO",status:"APPROVED",documentVersion:"v"+po.version,invalidatedAt:null,contentHash,boundRecipient:{equals:recipient,mode:"insensitive"},boundSender:{equals:sender,mode:"insensitive"},boundMailboxRole:"PROCUREMENT"},select:{id:true,contentHash:true}});
  if(!approval||await(await import("./nativeApprovalGate")).nativeApprovalBlock(c,{organizationId:org,type:"SUPPLIER_PO",entityId:po.id,approvalId,stage:"SEND"}))return null;
  const review=await c.customerAcceptanceReview.findFirst({where:{organizationId:org,salesOrderId:po.salesOrderId,quotationId:po.salesOrder.quotationId,quotationVersion:po.salesOrder.quotationVersion,status:"CONVERTED"},select:{id:true,quotationId:true,quotationVersion:true}});
  if(!review)return null;
  const facts=new Map<string,{fact:PurchaseFact;source:VerifiedPurchaseReviewSource}>();
  if(await partnerPurchaseBlockInner(c,org,enquiryId,po.id,(fact,source)=>facts.set(fact.offerId,{fact,source})))return null;
  if(facts.size!==po.lines.length)return null;
  const shipment=await currentPurchaseShipment(c,org,po);if(!shipment.ok)return null;
  if(purchaseOrderContentHash({po,recipient,sender,mailboxRole:"PROCUREMENT",attachmentHash,shipmentAuthorityDigest:shipment.authorityDigest})!==contentHash)return null;
  const supplierQuotes:Record<string,unknown>[]=[],quotes=new Map<string,number>(),lines:Record<string,unknown>[]=[];
  for(const l of po.lines){
   const got=l.supplierOfferId?facts.get(l.supplierOfferId):undefined,accepted=po.salesOrder.lines.find(a=>a.id===l.salesOrderLineId);
   if(!got||!accepted||accepted.organizationId!==org||accepted.supplierOfferId!==l.supplierOfferId||accepted.enquiryItemId!==got.fact.itemId||!accepted.procureQuantity.equals(l.quantity)||accepted.description!==l.description||!procurementUnit(l.unit)||procurementUnit(accepted.unit)!==procurementUnit(l.unit)||procurementUnit(got.fact.unit)!==procurementUnit(l.unit))return null;
   const {fact,source}=got,v=source.offer;
   if(normalize(v.supplierAddress)!==normalize(recipient)||v.supplierId!==po.supplierId||v.validUntil<=new Date()||l.specs!==lineSpec(fact)||l.leadTimeDays!==fact.lead||!["EXPLICITLY_ZERO","INCLUDED_IN_UNIT_PRICE"].includes(v.tax)||!l.taxRatePct.equals(0)||!l.taxAmount.equals(0)||!lineTotals({quantity:l.quantity,unitPrice:l.unitPrice}).lineTotal.equals(l.lineTotal))return null;
   let sourceQuoteId=quotes.get(source.sourceReplyId);
   const quoteFacts={quotationNumber:v.quoteNumber,revision:v.revision,sourceReplyId:source.sourceReplyId,sourceId:v.sourceId,proofDigest:v.proofDigest,validUntil:v.validUntil.toISOString(),leadBasis:v.leadBasis,payment:v.paymentTerms,destination:v.destination,taxTreatment:v.tax,freight:v.shipmentCharge?"SEPARATE_PER_SHIPMENT":"INCLUDED_IN_UNIT_PRICE",duty:"INCLUDED_IN_UNIT_PRICE",priceBasis:v.deliveryBasis,...(v.shipmentCharge?{shipmentCharge:v.shipmentCharge}:{}),separateDiscount:null};
   if(sourceQuoteId===undefined){sourceQuoteId=supplierQuotes.length+1;quotes.set(source.sourceReplyId,sourceQuoteId);supplierQuotes.push({id:sourceQuoteId,...quoteFacts});}
   else if(!same(supplierQuotes[sourceQuoteId-1],{id:sourceQuoteId,...quoteFacts}))return null;
   lines.push({lineNo:l.lineNo,description:l.description,specs:l.specs,quantity:l.quantity.toString(),unit:l.unit,unitPrice:l.unitPrice.toString(),lineTotal:l.lineTotal.toString(),taxRatePct:l.taxRatePct.toString(),taxAmount:l.taxAmount.toString(),sellerSku:fact.sku,leadTimeDays:fact.lead,sourceQuoteId,offerVersionId:source.versionId,canonicalSpecification:fact.description,catalogueDigest:fact.catalogue});
  }
  if(!po.taxAmount.equals(0)||!po.subtotal.equals(po.lines.reduce((n,l)=>n.plus(l.lineTotal),new Prisma.Decimal(0)))||!po.total.equals(po.subtotal.plus(shipment.charge?.amount??0)))return null;
  return {documentNumber:po.poNumber,documentVersion:po.version,salesOrderReference:po.salesOrder.orderNumber,purchaseOrderReference:correlationReference("PO",po.correlationToken),recipient:normalize(recipient),supplierName:po.supplier.name,currency:po.currency,goodsSubtotal:po.subtotal.toString(),taxAmount:po.taxAmount.toString(),total:po.total.toString(),...(shipment.charge?{supplierShipmentCharge:shipment.charge,shipmentAuthorityDigest:shipment.authorityDigest}:{}),terms:{payment:po.paymentTerms,delivery:po.deliveryTerms,location:po.deliveryLocation,expectedDeliveryDate:po.expectedDeliveryDate?.toISOString()??null,supplierNotes:po.supplierNotes},approval:{id:approval.id,contentHash},buyerAcceptance:review,supplierQuotes,lines};
 });
}
export async function invalidatePartnerPurchase(org:string,enquiryId:string,id:string,approvalId:string){
 if(!await db.appSetting.findFirst({where:{organizationId:org,key:partnerPoKey(id)},select:{key:true}}))return null;
 return db.$transaction(async tx=>{await lockCommercialEnquiry(tx,enquiryId);const po=await tx.purchaseOrder.findFirst({where:{id,organizationId:org,sentAt:null,status:{in:["AWAITING_APPROVAL","APPROVED"]}}});if(!po)return null;
  const reason=await partnerPurchaseBlock(tx,org,enquiryId,id);if(!reason)return null;
  const a=await tx.approval.updateMany({where:{organizationId:org,id:approvalId,entityId:id,type:"SUPPLIER_PO",invalidatedAt:null,status:{in:["PENDING","APPROVED"]}},data:{status:"CHANGES_REQUESTED",invalidatedAt:new Date(),invalidatedReason:reason}});
  if(a.count){await tx.purchaseOrder.updateMany({where:{organizationId:org,id,sentAt:null},data:{status:"CANCELLED"}});await tx.sourcingEvent.create({data:{organizationId:org,enquiryId,type:"purchase_order.reprice_required",payloadJson:JSON.stringify({purchaseOrderId:id,salesOrderId:po.salesOrderId,approvalId,reasonCode:"CURRENT_SUPPLIER_STOCK_OR_TERMS_CHANGED"})}});}
  return reason;},{timeout:30000});
}
