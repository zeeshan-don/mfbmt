import {issuedStockObservationRows} from "./issuedQuoteStock";
import {createHash} from "node:crypto";
import {Prisma,type SourcingAllocationLine} from "@prisma/client";
import {procurementUnit} from "../catalog/procurementUnits";
import {currentInventoryCoverage} from "../inventory/currentCoverage";
import {currentStockValuation} from "../inventory/valuation";
import {availableQuantity,isStockStale} from "../inventory/matching";
import {reservationIdempotencyKey} from "../inventory/reservations";
import {belowMarginFloor,priceForMargin,resolvePricingRule,type PricingRuleLike} from "../pricing/rules";
import {parseJson} from "../json";
import {readEffectiveNativePolicy} from "./nativeCommercialConsent";
import {requiresStandaloneWorkbookStockProof,verifiedAttachmentOnlyStockSource} from "./attachmentStockSource";
import {sourceExactCommercialQuantity} from "./sourceFirstCoverage";
import {ordinaryQuantityValue} from "./ordinaryQuantity";
import {z} from "zod";

type Tx=Prisma.TransactionClient;
type AllocationLine=Pick<SourcingAllocationLine,"enquiryItemId"|"lineNo"|"requestedQty"|"unit"|"stockQty"|"purchaseQty"|"status"|"offerVersionId"|"supplierId">;
type ExactQuote={id:string;status:string;items:readonly {id:string;enquiryItemId:string|null;stockQuantity:number;procureQuantity:number;quantity:number;unit:string}[]};
const D=Prisma.Decimal;
const clause=z.string().min(3).max(280).regex(/^[^\x00-\x1f<>@]+$/);
const stockTerms=z.object({paymentTerms:clause,deliveryTerms:clause,collectionLocation:clause,readyInDays:z.number().int().min(0).max(31),validDays:z.number().int().min(1).max(90)}).strict();
type CustomerTerms={payment:string;delivery:string;location:string};
const hash=(x:unknown)=>createHash("sha256").update(JSON.stringify(x)).digest("hex");
const sameQty=(a:number,b:number)=>Number.isFinite(a)&&Number.isFinite(b)&&new D(String(a)).equals(String(b));
export const exactMixedAllocation=(lines:readonly AllocationLine[])=>lines.length>0&&lines.some(l=>l.stockQty>0)&&lines.some(l=>l.status==="AWARDED")&&new Set(lines.map(l=>l.enquiryItemId)).size===lines.length&&lines.every(l=>ordinaryQuantityValue(l.requestedQty,l.unit)&&(l.stockQty===0||ordinaryQuantityValue(l.stockQty,l.unit))&&(l.purchaseQty===0||ordinaryQuantityValue(l.purchaseQty,l.unit))&&!!procurementUnit(l.unit)&&(l.status==="STOCK"?sameQty(l.stockQty,l.requestedQty)&&l.purchaseQty===0&&!l.offerVersionId&&!l.supplierId:l.status==="AWARDED"&&!!l.offerVersionId&&!!l.supplierId&&l.purchaseQty>0&&new D(String(l.stockQty)).plus(String(l.purchaseQty)).equals(String(l.requestedQty))));

// Same pricing semantics as existing automatic stock/supplier rules, but exact
// Decimal blended cost (not market/model guesses or a free stock assumption).
export function exactBlendedPrice(stockCost:string,purchaseCost:string,quantity:number,rule:PricingRuleLike|null,minMarginPct:number){
 if(!rule||!Number.isFinite(rule.value)||rule.value<0||!Number.isFinite(minMarginPct)||minMarginPct<0||minMarginPct>=100||!Number.isFinite(quantity)||quantity<=0)return null;
 const shares=new D(stockCost).plus(purchaseCost);if(shares.lte(0)||new D(stockCost).lte(0)||new D(purchaseCost).lte(0))return null;
 const cost=shares.div(String(quantity)),floor=cost.mul(100).div(new D(100).minus(String(minMarginPct))).toDecimalPlaces(2,D.ROUND_CEIL),v=new D(String(rule.value));
 let sell:Prisma.Decimal;if(rule.type==="PERCENT_MARKUP")sell=cost.mul(v.div(100).plus(1)).toDecimalPlaces(2,D.ROUND_HALF_UP);else if(rule.type==="FIXED_MARKUP")sell=cost.plus(v).toDecimalPlaces(2,D.ROUND_HALF_UP);else if(rule.type==="TARGET_MARGIN"&&rule.value>0&&rule.value<100)sell=cost.mul(100).div(new D(100).minus(String(Math.max(rule.value,minMarginPct)))).toDecimalPlaces(2,D.ROUND_CEIL);else return null;
 if(sell.lt(floor))sell=floor;
 // The existing quotation unit-cost field is a Float display value. The actual
 // commercial cost remains the exact separately summed stock/purchase amounts;
 // a repeating blended unit value is intentionally displayed at four decimals.
 return sell.gt(0)&&sell.mul(100).lte(Number.MAX_SAFE_INTEGER)&&sell.mul(new D(100).minus(String(minMarginPct))).gte(cost.mul(100))?{unitCost:cost.toDecimalPlaces(4,D.ROUND_HALF_UP).toNumber(),unitSellingPrice:sell.toFixed(2)}:null;
}

/** Establishes actual stock coverage without reserving a draft. On approval or
 * send, ONLY the exact current quote's valid active/committed holds can restore
 * stock availability. Shared product rows are checked cumulatively. No other
 * quotation or historical plan reservation may be credited. */
export async function mixedStockValuation(tx:Tx,org:string,enquiryId:string,currency:string,lines:readonly AllocationLine[],customerTerms:CustomerTerms,quote?:ExactQuote){
 if(!exactMixedAllocation(lines))return null;
 const policy=await readEffectiveNativePolicy(tx,org),terms=stockTerms.safeParse(policy?.stockQuotationTerms);
 const configured=policy?.customerQuoteTerms as Partial<CustomerTerms>|undefined;
 if(policy?.allowCommercialData!==true||!terms.success||!configured||configured.payment!==customerTerms.payment||configured.delivery!==customerTerms.delivery||configured.location!==customerTerms.location||terms.data.paymentTerms!==customerTerms.payment||terms.data.deliveryTerms!==customerTerms.delivery||terms.data.collectionLocation!==customerTerms.location)return null;
 const src=(await (await import("./responsesAgent")).caseRequestSource(tx,org,{enquiryId,jobId:"",workerId:"",attempt:0})).data;
 if(!src||src.triage!=="DEMAND"||src.readOnlyHeldReplay||!src.allowCommercialData)return null;
 const [enq,source,inputs,rules]=await Promise.all([
  tx.enquiry.findFirst({where:{id:enquiryId,organizationId:org,archivedAt:null},select:{currency:true,customer:{select:{tier:true}},organization:{select:{defaultCurrency:true,minMarginPct:true}}}}),
  tx.message.findFirst({where:{organizationId:org,enquiryId,id:src.sourceId,direction:"INBOUND",channel:"EMAIL"},select:{body:true,subject:true,attachments:{select:{mimeType:true}}}}),
  tx.enquiryItem.findMany({where:{organizationId:org,enquiryId,retiredAt:null},orderBy:[{lineNo:"asc"},{id:"asc"}]}),
  tx.pricingRule.findMany({where:{organizationId:org,isActive:true}}),
 ]);
 if(!enq||!source||source.body===null||(enq.currency||enq.organization.defaultCurrency).toUpperCase()!==currency||inputs.length!==lines.length||inputs.some(r=>!sourceExactCommercialQuantity(r)||!lines.some(l=>l.enquiryItemId===r.id&&sameQty(l.requestedQty,r.quantity??NaN)&&procurementUnit(l.unit)===procurementUnit(r.unit??""))||!r.sourceKey?.startsWith("responses:"+src.sourceId+":")||parseJson<{engine?:string;sourceVersion?:string}>(r.extractedJson,{}).engine!=="RESPONSES"||parseJson<{sourceVersion?:string}>(r.extractedJson,{}).sourceVersion!==src.sourceVersion))return null;
 if(requiresStandaloneWorkbookStockProof(source.body,source.subject,source.attachments)&&!await verifiedAttachmentOnlyStockSource(tx,org,enquiryId,src.sourceId,src.sourceVersion))return null;
 const rows=await currentInventoryCoverage(inputs,tx),now=new Date(),stockLines=lines.filter(l=>l.stockQty>0);
 const issued=quote?.status==="SENT"?await issuedStockObservationRows(tx,org,enquiryId,quote.id,now):new Set<string>();
 const stocks=stockLines.map(l=>({l,r:rows.find(r=>r.id===l.enquiryItemId)!}));
 if(stocks.some(({l,r})=>!r||!r.matchedProductId||!r.unit||r.inventoryStatus!==(l.purchaseQty===0?"AVAILABLE":"PARTIAL")||r.stockMatchStatus!=="EXACT"||r.stockIsStale||!sameQty(r.quantityFromStock,l.stockQty)||!r.inventoryCheckedAt||r.inventoryCheckedAt>now||now.valueOf()-r.inventoryCheckedAt.valueOf()>15*60*1000&&!issued.has(r.id)))return null;
 const productIds=[...new Set(stocks.map(x=>x.r.matchedProductId!))],itemIds=stocks.map(x=>x.r.id);
 const [physical,holds]=await Promise.all([
  tx.inventoryStock.findMany({where:{organizationId:org,productId:{in:productIds}},orderBy:{id:"asc"},select:{id:true,productId:true,locationId:true,quantityOnHand:true,quantityReserved:true,lastUpdatedAt:true,product:{select:{organizationId:true,unit:true,isDemo:true}}}}),
  tx.stockReservation.findMany({where:{organizationId:org,OR:[{enquiryItemId:{in:itemIds}},...(quote?[{quotationId:quote.id}]:[])],status:{in:["ACTIVE","COMMITTED"]}},orderBy:{id:"asc"}}),
 ]);
 if(physical.some(s=>s.product.organizationId!==org||s.product.isDemo||s.lastUpdatedAt>now||isStockStale(s.lastUpdatedAt,now)||!Number.isFinite(s.quantityOnHand)||!Number.isFinite(s.quantityReserved)||s.quantityOnHand<0||s.quantityReserved<0||s.quantityReserved>s.quantityOnHand))return null;
 const requireHold=quote?.status==="APPROVED"||quote?.status==="SENT";
 if(!requireHold&&holds.length||requireHold&&holds.length!==stocks.length)return null;
 if(holds.some(h=>h.status==="COMMITTED")){
  if(quote?.status!=="SENT")return null;const order=await tx.salesOrder.findFirst({where:{organizationId:org,enquiryId,quotationId:quote.id,status:{not:"CANCELLED"}},select:{id:true}});if(!order||!await tx.customerAcceptanceReview.findFirst({where:{organizationId:org,quotationId:quote.id,salesOrderId:order.id,status:"CONVERTED"},select:{id:true}}))return null;
 }
 const byLocation=new Map<string,Prisma.Decimal>();
 for(const h of holds){
  const stock=stocks.find(x=>x.r.id===h.enquiryItemId),q=quote?.items.find(x=>x.id===h.quotationItemId);
  if(!stock||!q||h.quotationId!==quote!.id||q.enquiryItemId!==stock.r.id||q.quantity!==stock.l.requestedQty||q.stockQuantity!==stock.l.stockQty||q.procureQuantity!==stock.l.purchaseQty||procurementUnit(q.unit)!==procurementUnit(stock.l.unit)||h.productId!==stock.r.matchedProductId||!sameQty(h.quantity,stock.l.stockQty)||h.overrideReason||h.idempotencyKey!==reservationIdempotencyKey(quote!.id,q.id)||h.status==="ACTIVE"&&h.expiresAt<=now||holds.filter(x=>x.enquiryItemId===stock.r.id).length!==1)return null;
  const allocations=parseJson<Array<{locationId:string;quantity:number}>>(h.allocationsJson,[]);
  if(!allocations.length||new Set(allocations.map(a=>a.locationId)).size!==allocations.length||allocations.some(a=>!Number.isFinite(a.quantity)||a.quantity<=0||!physical.some(s=>s.productId===h.productId&&s.locationId===a.locationId))||!allocations.reduce((sum,a)=>sum.plus(String(a.quantity)),new D(0)).equals(String(h.quantity)))return null;
  for(const a of allocations){const k=h.productId+":"+a.locationId;byLocation.set(k,(byLocation.get(k)??new D(0)).plus(String(a.quantity)));}
 }
 for(const id of productIds){const demand=stocks.filter(s=>s.r.matchedProductId===id),ledger=physical.filter(s=>s.productId===id);if(!ledger.length||demand.some(({r})=>ledger.some(s=>procurementUnit(s.product.unit)!==procurementUnit(r.unit??""))))return null;
  let capacity=new D(0);for(const s of ledger){const own=byLocation.get(id+":"+s.locationId)??new D(0);if(own.gt(String(s.quantityReserved)))return null;capacity=capacity.plus(String(availableQuantity(s.quantityOnHand,s.quantityReserved))).plus(own);}
  if(capacity.lt(demand.reduce((n,{l})=>n.plus(String(l.stockQty)),new D(0))))return null;
 }
 const proof=[];let total=new D(0);
 for(const {l,r} of stocks){
  const valuation=await currentStockValuation(tx,org,r.matchedProductId!,r.unit!,currency,now);if(!valuation)return null;
  const rule=resolvePricingRule(rules,r.category,enq.customer?.tier??"STANDARD"),cost=new D(valuation.unitCost);let sell:Prisma.Decimal|null=null;
  if(rule&&Number.isFinite(rule.value)&&rule.value>=0){const v=new D(String(rule.value));if(rule.type==="PERCENT_MARKUP")sell=cost.mul(v.div(100).plus(1)).toDecimalPlaces(2,D.ROUND_HALF_UP);else if(rule.type==="FIXED_MARKUP")sell=cost.plus(v).toDecimalPlaces(2,D.ROUND_HALF_UP);else if(rule.type==="TARGET_MARGIN"){const amount=priceForMargin(cost.toNumber(),Math.max(rule.value,enq.organization.minMarginPct));if(amount!=null)sell=new D(String(amount));}}
  if(!sell||sell.lte(0)||l.purchaseQty===0&&belowMarginFloor(cost.toNumber(),sell.toNumber(),enq.organization.minMarginPct))return null;
  const rowCost=cost.mul(String(l.stockQty)).toDecimalPlaces(2,D.ROUND_HALF_UP);total=total.plus(rowCost);
  const record=rules.find(x=>x.id===rule?.id);if(!record)return null;
  proof.push({id:r.id,productId:r.matchedProductId!,quantity:l.stockQty,requestedQty:l.requestedQty,purchaseQty:l.purchaseQty,unit:l.unit,unitCost:valuation.unitCost,unitSellingPrice:sell.toFixed(2),cost:rowCost.toFixed(2),expires:valuation.validUntil,valuationIds:valuation.recordIds,ruleId:record.id,ruleVersion:record.updatedAt.toISOString()});
 }
 const snapshot={version:1,sourceId:src.sourceId,sourceVersion:src.sourceVersion,currency,terms:terms.data,stockCostTotal:total.toFixed(2),lines:proof.sort((a,b)=>a.id.localeCompare(b.id))};
 return {...snapshot,digest:hash(snapshot)};
}
