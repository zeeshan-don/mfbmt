import assert from "node:assert/strict";
import {Prisma} from "@prisma/client";
export type DemandLine={id:string;lineNo:number;description:string;unit:string;quantity:number;fromStock:number;toSource:number};
export type QualifiedChoice={lineId:string;supplierId:string;recipient:string;qualified:boolean;identityVerified:boolean};
export type InitialRfq={id:string;recipient:string;supplierId:string;providerMessageId:string|null;providerThreadId:string|null;status:string;reviewPassed:boolean;permissionVerified:boolean;lines:{lineId:string;description:string;unit:string;quantity:number}[]};
/** Outcome oracle only. It never changes model choices, permission, source evidence or state. */
export function validateInitialRfqOutcome(demand:DemandLine[],qualified:QualifiedChoice[],rfqs:InitialRfq[]){
 assert.ok(demand.length);assert.equal(new Set(demand.map(l=>l.id)).size,demand.length,"duplicate demand rows");
 const requested=new Map(demand.map(l=>{assert.equal(l.fromStock+l.toSource,l.quantity);return [l.id,l]}));
 const seen=new Set<string>(),groups=new Set<string>(),deliveries=new Set<string>(),byLine=new Map<string,Set<string>>();
 for(const r of rfqs){assert.equal(r.status,"SENT");assert.ok(r.providerMessageId&&r.providerThreadId&&r.reviewPassed&&r.permissionVerified,"unreviewed, unauthorized or unconfirmed RFQ");assert.ok(r.lines.length);assert.ok(!groups.has(r.recipient)&&!deliveries.has(r.providerMessageId),"duplicate grouping/receipt");groups.add(r.recipient);deliveries.add(r.providerMessageId);
  for(const line of r.lines){const l=requested.get(line.lineId);assert.ok(l&&l.toSource>0,"no positive source-bound shortage");assert.equal(line.quantity,l.toSource,"residual quantity changed");assert.equal(line.description,l.description,"specification changed");assert.equal(line.unit.toLowerCase(),l.unit.toLowerCase(),"unit changed");assert.ok(qualified.some(q=>q.lineId===l.id&&q.supplierId===r.supplierId&&q.recipient.toLowerCase()===r.recipient.toLowerCase()&&q.qualified&&q.identityVerified),"supplier evidence or identity mismatch");const pair=JSON.stringify([line.lineId,r.supplierId]);assert.ok(!seen.has(pair),"duplicate line/supplier");seen.add(pair);const b=byLine.get(l.id)??new Set<string>();b.add(r.supplierId);byLine.set(l.id,b);}
 }
 for(const l of demand){if(l.toSource>0)assert.ok(byLine.has(l.id),"uncovered verified shortage");else assert.ok(!byLine.has(l.id),"stock-covered line sourced");}
 const lines=demand.filter(l=>l.toSource>0).map(l=>({lineId:l.id,lineNo:l.lineNo,selectedCount:byLine.get(l.id)?.size??0,qualifiedCount:new Set(qualified.filter(q=>q.lineId===l.id&&q.qualified&&q.identityVerified).map(q=>q.supplierId)).size}));
 return {coveredShortages:lines.length,groups:rfqs.length,lines,competition:lines.some(l=>l.selectedCount>1)?"OVERLAP_AVAILABLE_FOR_COMPARISON":"NOT_EXERCISED"};
}
type QuotedCost={lineId:string;quantity:number;stockQuantity:number;procureQuantity:number;stockUnitCost:number|null;procureUnitCost:number|null;unitPrice:number|null;lineTotal:number|null;offerId:string|null};
const money=(v:Prisma.Decimal)=>v.toDecimalPlaces(2,Prisma.Decimal.ROUND_HALF_UP);
/** Validate arithmetic against independently sourced valuation and exact accepted offers, not a predetermined winner. */
export function validateCommercialOutcome(demand:DemandLine[],quote:QuotedCost[],stockValues:Map<string,number>,offers:{id:string;lineId:string;unitCost:number;eligible:boolean}[],markupPct:number){
 assert.equal(quote.length,demand.length);assert.equal(new Set(quote.map(q=>q.lineId)).size,quote.length);
 let internal=new Prisma.Decimal(0),selling=new Prisma.Decimal(0);
 for(const line of demand){const q=quote.find(x=>x.lineId===line.id);assert.ok(q);assert.equal(q.quantity,line.quantity);assert.equal(q.stockQuantity,line.fromStock);assert.equal(q.procureQuantity,line.toSource);
  const stock=line.fromStock>0?stockValues.get(line.id):0;assert.ok(stock!==undefined&&Number.isFinite(stock));if(line.fromStock>0)assert.equal(q.stockUnitCost,stock);
  const offer=line.toSource>0?offers.find(x=>x.eligible&&x.lineId===line.id&&x.id===q.offerId):undefined;if(line.toSource>0){assert.ok(offer,"missing current eligible offer");assert.equal(q.procureUnitCost,offer.unitCost);}
  const cost=new Prisma.Decimal(stock).mul(line.fromStock).plus(new Prisma.Decimal(offer?.unitCost??0).mul(line.toSource));internal=internal.plus(cost);
  const unit=money(cost.div(line.quantity).mul(new Prisma.Decimal(1).plus(new Prisma.Decimal(markupPct).div(100))));assert.ok(q.unitPrice!==null&&money(new Prisma.Decimal(q.unitPrice)).eq(unit),"unit price not derived from verified cost and pricing rule");const total=money(unit.mul(line.quantity));assert.ok(q.lineTotal!==null&&money(new Prisma.Decimal(q.lineTotal)).eq(total),"line total mismatch");selling=selling.plus(total);
 }
 return {internal:money(internal).toNumber(),selling:money(selling).toNumber()};
}
