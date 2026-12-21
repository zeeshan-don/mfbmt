import { recommendSellingPrice } from "../pricing/recommendation";
import { resolvePricingRule, type PricingRuleLike } from "../pricing/rules";

export type CostRow = {enquiryItemId:string;supplierId:string;lineTotalMinor:number;option:string};
export type CostBasket = {supplierId:string;subtotalMinor?:number;freightMinor?:number;discountMinor?:number;expressSurchargeMinor?:number;totalMinor:number};
const n=(v:unknown):v is number => typeof v==="number" && Number.isSafeInteger(v) && v>=0;
const validId=(v:unknown):v is string=> typeof v==="string" && !!v.trim();
const round=(v:number)=>Math.round((v+Number.EPSILON)*100)/100;

// Largest remainder, tied by immutable item ID. Integer line costs always add up to the supplier's actual basket.
function share(amount:number,weights:CostRow[],base:number){
  const denom=BigInt(base),parts=weights.map(row=>{
    const num=BigInt(amount)*BigInt(row.lineTotalMinor);
    return {id:row.enquiryItemId,q:Number(num/denom),r:num%denom};
  }).sort((a,b)=>a.r===b.r?(a.id<b.id?-1:1):(a.r>b.r?-1:1));
  const left=amount-parts.reduce((s,x)=>s+x.q,0);
  return new Map(parts.map((line,i)=>[line.id,line.q+(i<left?1:0)]));
}
export function allocateLandedMinor(rows:readonly CostRow[],baskets:readonly CostBasket[]):Map<string,number>|null{
  if(!Array.isArray(rows)||!rows.length||!Array.isArray(baskets)||!baskets.length)return null;
  if(rows.some(r=>!r||!validId(r.enquiryItemId)||!validId(r.supplierId)||!n(r.lineTotalMinor)||r.lineTotalMinor===0||!["STANDARD","EXPRESS"].includes(r.option)))return null;
  if(baskets.some(b=>!b||!validId(b.supplierId)))return null;
  if(new Set(rows.map(x=>x.enquiryItemId)).size!==rows.length||new Set(baskets.map(x=>x.supplierId)).size!==baskets.length)return null;
  const out=new Map<string,number>();
  for(const b of baskets){
    const bucket=rows.filter(x=>x.supplierId===b.supplierId), expRows=bucket.filter(x=>x.option==="EXPRESS");
    const subtotal=bucket.reduce((s,r)=>s+r.lineTotalMinor,0);
    if(!bucket.length || !n(subtotal) || b.subtotalMinor!==subtotal || !n(b.freightMinor) ||
       !n(b.expressSurchargeMinor) || !n(b.discountMinor) || !n(b.totalMinor) ||
       (b.expressSurchargeMinor>0&&!expRows.length) || b.discountMinor>subtotal+b.freightMinor+b.expressSurchargeMinor ||
       b.totalMinor!==subtotal+b.freightMinor+b.expressSurchargeMinor-b.discountMinor)return null;
    const freight=share(b.freightMinor,bucket,subtotal), discount=share(b.discountMinor,bucket,subtotal);
    const express=b.expressSurchargeMinor?share(b.expressSurchargeMinor,expRows,expRows.reduce((s,r)=>s+r.lineTotalMinor,0)):new Map<string,number>();
    for(const row of bucket){
      const v=row.lineTotalMinor+freight.get(row.enquiryItemId)!+(express.get(row.enquiryItemId)??0)-discount.get(row.enquiryItemId)!;
      if(!n(v))return null;
      out.set(row.enquiryItemId,v);
    }
  }
  return out.size===rows.length?out:null;
}

export type FasterQuoteRow={enquiryItemId:string|null;quantity:number;stockQuantity:number;procureQuantity:number};
export function priceFasterBasket(input:{
  lineCosts:Map<string,number>;items:readonly FasterQuoteRow[];category:Map<string,string|null>;
  totalMinor:number;rules:PricingRuleLike[];tier:string;minimumMargin:number;taxPct:number;
}){
  if(!n(input.totalMinor)||input.lineCosts.size!==input.items.length||!input.items.length||
      !Number.isFinite(input.taxPct)||input.taxPct<0||input.taxPct>100||
      new Set(input.items.map(x=>x.enquiryItemId)).size!==input.items.length)return null;
  let sale=0,cost=0;
  for(const item of input.items){
    const key=item.enquiryItemId,qty=item.quantity;
    if(!key||!input.category.has(key)||!Number.isFinite(qty)||qty<=0||item.stockQuantity!==0||item.procureQuantity!==qty)return null;
    const amount=input.lineCosts.get(key);if(!n(amount)||amount<=0)return null;
    const rule=resolvePricingRule(input.rules,input.category.get(key),input.tier);
    if(!rule||!["TARGET_MARGIN","PERCENT_MARKUP","FIXED_MARKUP"].includes(rule.type)||!Number.isFinite(rule.value)||rule.value<0)return null;
    const price=recommendSellingPrice({unitCost:amount/(100*qty),minMarginPct:input.minimumMargin,
      targetMarginPct:rule.type==="TARGET_MARGIN"?rule.value:undefined,
      targetMarkupPct:rule.type==="PERCENT_MARKUP"?rule.value:undefined,
      fixedMarkupAmount:rule.type==="FIXED_MARKUP"?rule.value:undefined}).recommended?.price;
    if(price==null||!Number.isFinite(price)||price<=0)return null;
    sale+=Math.round(round(price*qty)*100);cost+=amount;
  }
  if(cost!==input.totalMinor||!n(cost)||!n(sale))return null;
  const subtotal=sale/100,taxAmount=round(subtotal*input.taxPct/100);
  return {subtotal,taxAmount,total:round(subtotal+taxAmount),fasterCostTotal:cost/100};
}
