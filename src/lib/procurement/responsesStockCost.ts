import {createHash} from "node:crypto";
import {Prisma} from "@prisma/client";
import {z} from "zod";
import {resolvePricingRule,priceForMargin,belowMarginFloor} from "../pricing/rules";
import {currentStockValuation} from "../inventory/valuation";
import {currentInventoryCoverage} from "../inventory/currentCoverage";
import {parseJson} from "../json";
import {requireTenantId} from "../tenant";
import {readEffectiveNativePolicyJson} from "./nativeCommercialConsent";
import {sourceExactCommercialQuantity} from "./sourceFirstCoverage";
type Tx=Prisma.TransactionClient;
// Unlike stock lookup (per-call chunks), the deterministic costing operation
// reconciles every active row in one immutable plan. Align its bound with the
// native case frame (80), retaining full-set/version and live-stock checks.
const batch=z.object({lineIds:z.array(z.string().min(1).max(180)).min(1).max(80)}).strict();
const hash=(v:unknown)=>createHash("sha256").update(JSON.stringify(v)).digest("hex");
export async function calculateCoveredStockPlan(tx:Tx,org:string,enquiryId:string,src:{sourceId:string;sourceVersion:string;allowCommercialData:boolean},input:unknown,persist=true){
 const no=(code:string,missing:string[]=[])=>({ok:false,code,data:{costTotal:null,missing},recordIds:[] as string[],evidenceRefs:[] as string[],retryable:false});
 const p=batch.safeParse(input);if(!src.allowCommercialData||!p.success||await requireTenantId()!==org||new Set(p.data.lineIds).size!==p.data.lineIds.length)return no("COST_SCOPE_REQUIRED");
 const [effective,commercial]=await Promise.all([readEffectiveNativePolicyJson(tx,org),tx.sourcingPolicy.findFirst({where:{organizationId:org},select:{pausedAt:true,commercialWorkflow:true}})]);
 const authority=parseJson<{enabled?:boolean;processor?:string;allowCommercialData?:boolean}>(effective,{});
 if(authority.enabled!==true||authority.processor!=="OPENAI_RESPONSES"||authority.allowCommercialData!==true||!commercial||commercial.pausedAt||commercial.commercialWorkflow!=="OWNER_APPROVAL")return no("COST_SCOPE_REQUIRED");
 const enq=await tx.enquiry.findFirst({where:{id:enquiryId,organizationId:org,archivedAt:null},select:{currency:true,customer:{select:{tier:true}},organization:{select:{defaultCurrency:true,taxEnabled:true,taxRatePct:true,minMarginPct:true}}}});if(!enq)return no("COST_SCOPE_REQUIRED");
 const currency=(enq.currency||enq.organization.defaultCurrency||"").toUpperCase();if(!Intl.supportedValuesOf("currency").includes(currency))return no("COST_CURRENCY_UNVERIFIED");
 const inputs=await tx.enquiryItem.findMany({where:{organizationId:org,enquiryId,retiredAt:null},orderBy:{lineNo:"asc"}});
 if(!inputs.length||inputs.length!==p.data.lineIds.length||inputs.some(x=>!p.data.lineIds.includes(x.id)||!x.sourceKey?.startsWith("responses:"+src.sourceId+":")||parseJson<{sourceVersion?:string}>(x.extractedJson,{}).sourceVersion!==src.sourceVersion))return no("ACTIVE_LINES_CHANGED");
 const rules=await tx.pricingRule.findMany({where:{organizationId:org,isActive:true}});
 const rows=await currentInventoryCoverage(inputs,tx),now=new Date(),lines=[],missing=[],refs:string[]=[];let total=new Prisma.Decimal(0),sale=new Prisma.Decimal(0),pricesReady=true;
 for(const r of rows){
  if(!r.unit||r.quantity==null||r.quantity<=0||!sourceExactCommercialQuantity(r)||r.inventoryStatus!=="AVAILABLE"||r.stockMatchStatus!=="EXACT"||r.stockIsStale||r.quantityFromStock!==r.quantity||!r.matchedProductId||!r.inventoryCheckedAt||r.inventoryCheckedAt>now||now.valueOf()-r.inventoryCheckedAt.valueOf()>15*60*1000){missing.push(r.id);continue;}
  const price=await currentStockValuation(tx,org,r.matchedProductId,r.unit,currency,now);
  if(!price){missing.push(r.id);continue;}
  const lineCost=new Prisma.Decimal(price.unitCost).mul(String(r.quantity)).toDecimalPlaces(2,Prisma.Decimal.ROUND_HALF_UP);total=total.plus(lineCost);
  const rule=resolvePricingRule(rules,r.category,enq.customer?.tier??"STANDARD"),u=new Prisma.Decimal(price.unitCost);let sell:Prisma.Decimal|null=null;
  if(rule&&Number.isFinite(rule.value)&&rule.value>=0){
   const v=new Prisma.Decimal(String(rule.value));
   if(rule.type==="PERCENT_MARKUP")sell=u.mul(v.div(100).plus(1)).toDecimalPlaces(2,Prisma.Decimal.ROUND_HALF_UP);
   else if(rule.type==="FIXED_MARKUP")sell=u.plus(v).toDecimalPlaces(2,Prisma.Decimal.ROUND_HALF_UP);
   else if(rule.type==="TARGET_MARGIN"){const value=priceForMargin(u.toNumber(),Math.max(rule.value,enq.organization.minMarginPct));if(value!=null)sell=new Prisma.Decimal(String(value));}
  }
  if(sell&&(sell.lte(0)||belowMarginFloor(u.toNumber(),sell.toNumber(),enq.organization.minMarginPct)))sell=null;
  const saleRow=sell?.mul(String(r.quantity)).toDecimalPlaces(2,Prisma.Decimal.ROUND_HALF_UP)??null;if(saleRow)sale=sale.plus(saleRow);else pricesReady=false;
  lines.push({id:r.id,ruleId:rule?.id??null,ruleVersion:rules.find(a=>a.id===rule?.id)?.updatedAt.toISOString()??null,unitSellingPrice:sell?.toFixed(2)??null,sellingLine:saleRow?.toFixed(2)??null,productId:r.matchedProductId,line:r.lineNo,quantity:r.quantity,unit:r.unit,unitCost:price.unitCost,total:lineCost.toFixed(2),expires:price.validUntil,valuationIds:price.recordIds});refs.push(...price.recordIds);
 }
 if(missing.length)return no("STOCK_VALUATION_INCOMPLETE",missing);
 const taxRate=enq.organization.taxEnabled?enq.organization.taxRatePct:0;const tax=pricesReady&&Number.isFinite(taxRate)&&taxRate>=0&&taxRate<=100?sale.mul(String(taxRate)).div(100).toDecimalPlaces(2,Prisma.Decimal.ROUND_HALF_UP):null;
 const snapshot={version:1,sourceVersion:src.sourceVersion,currency,costTotal:total.toFixed(2),purchaseQuantity:0,pricingState:tax?"PRICED":"VERIFIED_COST_ONLY",sellingSubtotal:tax?sale.toFixed(2):null,tax:tax?.toFixed(2)??null,taxRate:enq.organization.taxEnabled?taxRate:0,sellingTotal:tax?sale.plus(tax).toFixed(2):null,lines},digest=hash(snapshot);
 const key="procurement.stock.cost.v1:"+enquiryId,value=JSON.stringify({...snapshot,digest});
 if(!persist)return {ok:true,code:"VERIFIED_STOCK_COST_PLAN",data:{...snapshot,digest},recordIds:[key],evidenceRefs:[src.sourceId,...refs],retryable:false};
 const receipt=await tx.appSetting.upsert({where:{organizationId_key:{organizationId:org,key}},create:{organizationId:org,key,value},update:{value},select:{key:true}});
 return {ok:true,code:"VERIFIED_STOCK_COST_PLAN",data:{...snapshot,digest},recordIds:[receipt.key],evidenceRefs:[src.sourceId,...refs],retryable:false};
}
