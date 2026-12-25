import type {Prisma} from "@prisma/client";

type Plan=Prisma.SourcingAllocationPlanGetPayload<{include:{lines:true}}>;
type SourceRow={id:string;lineNo:number;quantity:number|null;unit:string|null};
type Json=Record<string,unknown>;
const object=(v:unknown):v is Json=>!!v&&typeof v==="object"&&!Array.isArray(v);
const keys=(v:unknown,names:string[]):v is Json=>object(v)&&Object.keys(v).length===names.length&&names.every(k=>Object.hasOwn(v,k));
const emptyList=(v:unknown)=>Array.isArray(v)&&v.length===0;
const emptyObject=(v:unknown)=>object(v)&&Object.keys(v).length===0;
const safeDate=(v:unknown):v is string=>typeof v==="string"&&Number.isFinite(Date.parse(v))&&new Date(v).toISOString()===v;
const nonnegativeInt=(v:unknown)=>typeof v==="number"&&Number.isSafeInteger(v)&&v>=0;
const text=(v:unknown)=>typeof v==="string"&&v.length<=8192;
const lineFields=["enquiryItemId","lineNo","requestedQty","unit","stockQty","purchaseQty","supplierId","supplierName","offerVersionId","unitPrice","lineTotal","leadTimeDays","deliveryDate","option","status","reason"];
const sameRows=(v:unknown,rows:Json[],fields:string[])=>{
 if(!Array.isArray(v)||v.length!==rows.length)return false;
 const byId=new Map(rows.map(r=>[r.enquiryItemId,r]));
 return new Set(v.map(r=>object(r)?r.enquiryItemId:null)).size===rows.length&&v.every(r=>keys(r,fields)&&byId.has(r.enquiryItemId)&&fields.every(k=>r[k]===byId.get(r.enquiryItemId)![k]));
};
const parse=(s:string):unknown=>JSON.parse(s);

/** Recognizes only the old solver's exact, never-released, all-unresolved result.
 * Its synthetic unit/date display placeholders are not new demand or stock evidence.
 * Any alternate/ambiguous solver result or unexplained payload remains a blocker. */
export function inertHistoricalAllocation(p:Plan,org:string,enquiry:string,items:SourceRow[]):boolean{
 try{
  if(p.organizationId!==org||p.enquiryId!==enquiry||p.status!=="CANDIDATE"||p.version!==1||p.supersedesId!==null||
   p.invalidatedAt!==null||p.invalidatedReason!==null||p.releasedAt!==null||p.currency!=="AED"||p.fasterDeadline!==null||
   p.standardTotal!==null||p.fasterTotal!==null||p.firstComparableTotal!==null||p.baselineTotal!==null||
   !p.quotedReduction.isZero()||!p.realizedSavings.isZero()||!p.inputHash||!items.length||p.lines.length!==items.length)return false;
  if(!emptyList(parse(p.suppliersJson))||!emptyList(parse(p.exclusionsJson))||!emptyObject(parse(p.overridesJson)))return false;
  const s=parse(p.solverJson);
  if(!keys(s,["standard","faster","firstComparable","fxRates","expressPrices","standardFreightPrices","futureDeadline","clock","overrides","droppedOverrides"])||
   !safeDate(s.clock)||s.faster!==null||s.futureDeadline!==null||!keys(s.fxRates,["AED"])||s.fxRates.AED!==1||
   !emptyObject(s.expressPrices)||!emptyObject(s.standardFreightPrices)||!emptyObject(s.overrides)||!emptyList(s.droppedOverrides))return false;
  const earliestDisplay=p.requiredDate?.toISOString()??s.clock;
  const byId=new Map(items.map(x=>[x.id,x]));
  if(byId.size!==items.length||new Set(p.lines.map(l=>l.enquiryItemId)).size!==items.length)return false;
  const lines:Json[]=[];
  for(const l of p.lines){
   const item=byId.get(l.enquiryItemId);
   if(!item||l.organizationId!==org||l.planId!==p.id||l.lineNo!==item.lineNo||item.quantity===null||!Number.isFinite(item.quantity)||item.quantity<=0||
    l.requestedQty!==item.quantity||l.unit!==(item.unit??"pcs")||l.stockQty!==0||l.purchaseQty!==0||l.supplierId!==null||l.supplierName!==null||
    l.offerVersionId!==null||l.unitPrice!==null||l.lineTotal!==null||l.leadTimeDays!==null||l.deliveryDate?.toISOString()!==earliestDisplay||
    l.option!=="STANDARD"||l.status!=="UNRESOLVED"||!text(l.reason))return false;
   lines.push({enquiryItemId:l.enquiryItemId,lineNo:l.lineNo,requestedQty:l.requestedQty,unit:l.unit,stockQty:l.stockQty,purchaseQty:l.purchaseQty,
    supplierId:l.supplierId,supplierName:l.supplierName,offerVersionId:l.offerVersionId,unitPrice:l.unitPrice,lineTotal:l.lineTotal,leadTimeDays:l.leadTimeDays,
    deliveryDate:l.deliveryDate?.toISOString(),option:l.option,status:l.status,reason:l.reason});
  }
  if(!sameRows(parse(p.linesJson),lines,lineFields))return false;
  const c=parse(p.coverageJson);
  if(!keys(c,["totalLines","awardedLines","stockCoveredLines","unresolvedLines","coveredLines","complete","hardCap","unprocessedLines","uncovered",
   "purchaseQtyTotal","stockQtyTotal","surplusQtyTotal","faster","standardSolverStatus","firstComparableFeasible"])||
   c.totalLines!==items.length||c.unresolvedLines!==items.length||c.awardedLines!==0||c.stockCoveredLines!==0||c.coveredLines!==0||c.complete!==false||
   !nonnegativeInt(c.hardCap)||Number(c.hardCap)<items.length||!emptyList(c.unprocessedLines)||c.purchaseQtyTotal!==0||c.stockQtyTotal!==0||c.surplusQtyTotal!==0||
   c.standardSolverStatus!=="INFEASIBLE"||c.firstComparableFeasible!==false||!keys(c.faster,["deadline","total","feasible"])||
   c.faster.deadline!==null||c.faster.total!==null||c.faster.feasible!==false||!sameRows(c.uncovered,lines,["enquiryItemId","lineNo","status","reason"]))return false;
  const standard=s.standard,first=s.firstComparable;
  if(!keys(standard,["status","total","nodes","tieBreak","uncoveredLines","lines","supplierTotals"])||standard.status!=="INFEASIBLE"||standard.total!==null||
   !nonnegativeInt(standard.nodes)||!text(standard.tieBreak)||!emptyList(standard.lines)||!emptyList(standard.supplierTotals)||
   !keys(first,["status","total","nodes","tieBreak"])||first.status!=="INFEASIBLE"||first.total!==null||!nonnegativeInt(first.nodes)||!text(first.tieBreak))return false;
  // The solver's reasons may be different from the durable row's chosen wording.
  // They are inert text, but every uncovered entry must still reference one exact row.
  const u=standard.uncoveredLines;
  return Array.isArray(u)&&u.length===items.length&&new Set(u.map(r=>object(r)?r.enquiryItemId:null)).size===items.length&&
   u.every(r=>keys(r,["enquiryItemId","reason"])&&typeof r.enquiryItemId==="string"&&byId.has(r.enquiryItemId)&&text(r.reason));
 }catch{return false;}
}
