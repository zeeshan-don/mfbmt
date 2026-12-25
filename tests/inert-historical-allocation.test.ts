import {Prisma} from "@prisma/client";
import {describe,expect,it} from "vitest";
import {inertHistoricalAllocation} from "../src/lib/procurement/inertHistoricalAllocation";

const fixture=()=>{
 const org="fixture-tenant",enq="fixture-enquiry",clock=new Date("2025-02-03T04:05:06.000Z"),items=[
  {id:"fixture-line-1",lineNo:1,quantity:3,unit:null},
  {id:"fixture-line-2",lineNo:2,quantity:8,unit:"set"},
 ];
 const lines=items.map((x,i)=>({enquiryItemId:x.id,lineNo:x.lineNo,requestedQty:x.quantity,unit:x.unit??"pcs",
  stockQty:0,purchaseQty:0,supplierId:null,supplierName:null,offerVersionId:null,unitPrice:null,lineTotal:null,leadTimeDays:null,
  deliveryDate:clock,option:"STANDARD",status:"UNRESOLVED",reason:"No comparable offer",id:"row-"+i,organizationId:org,planId:"allocation",createdAt:clock}));
 const payloadLines=lines.map(({id:_id,organizationId:_org,planId:_plan,createdAt:_date,...l})=>l);
 const coverage={totalLines:2,awardedLines:0,stockCoveredLines:0,unresolvedLines:2,coveredLines:0,complete:false,hardCap:20,unprocessedLines:[],
  uncovered:lines.map(l=>({enquiryItemId:l.enquiryItemId,lineNo:l.lineNo,status:l.status,reason:l.reason})),purchaseQtyTotal:0,stockQtyTotal:0,surplusQtyTotal:0,
  faster:{deadline:null,total:null,feasible:false},standardSolverStatus:"INFEASIBLE",firstComparableFeasible:false};
 const solver={standard:{status:"INFEASIBLE",total:null,nodes:0,tieBreak:"",uncoveredLines:lines.map(l=>({enquiryItemId:l.enquiryItemId,reason:l.reason})),lines:[],supplierTotals:[]},
  faster:null,firstComparable:{status:"INFEASIBLE",total:null,nodes:0,tieBreak:""},fxRates:{AED:1},expressPrices:{},standardFreightPrices:{},futureDeadline:null,
  clock:clock.toISOString(),overrides:{},droppedOverrides:[]};
 const p:Prisma.SourcingAllocationPlanGetPayload<{include:{lines:true}}>={id:"allocation",organizationId:org,enquiryId:enq,version:1,status:"CANDIDATE",
  policyVersion:1,currency:"AED",requiredDate:null,standardTotal:null,fasterDeadline:null,fasterTotal:null,firstComparableTotal:null,baselineTotal:null,
  quotedReduction:new Prisma.Decimal(0),realizedSavings:new Prisma.Decimal(0),coverageJson:JSON.stringify(coverage),exclusionsJson:"[]",overridesJson:"{}",
  linesJson:JSON.stringify(payloadLines),suppliersJson:"[]",solverJson:JSON.stringify(solver),inputHash:"fixture-hash",supersedesId:null,
  invalidatedAt:null,invalidatedReason:null,releasedAt:null,createdAt:clock,lines};
 return {org,enq,items,p,coverage,solver,payloadLines};
};
describe("strict noncommercial historical allocation proof",()=>{
 it("recognizes only the exact two source-bound unresolved lines, not their unit placeholders as source evidence",()=>{
  const {org,enq,items,p}=fixture();expect(inertHistoricalAllocation(p,org,enq,items)).toBe(true);expect(items[0].unit).toBeNull();
 });
 it.each(["released", "replaced", "priced", "stock", "purchases", "alternate_supplier", "offer", "solver_timeout", "unresolved_count",
  "corrupt_json", "extra_json_field", "duplicate_json_row", "changed_quantity", "changed_unit", "unknown_row", "earlier_version", "override",
  "baseline", "invalidated", "different_tenant", "new_rate", "price_in_solver", "unexpected_delivery"])("rejects %s evidence",kind=>{
  const {org,enq,items,p,coverage,solver,payloadLines}=fixture();
  switch(kind){
   case "released":p.status="RELEASED";p.releasedAt=new Date();break;
   case "replaced":p.supersedesId="different";break;
   case "priced":p.lines[0].unitPrice=new Prisma.Decimal(1);break;
   case "stock":p.lines[0].stockQty=1;break;
   case "purchases":p.lines[0].purchaseQty=1;break;
   case "alternate_supplier":p.lines[0].supplierName="possible supplier";break;
   case "offer":p.lines[0].offerVersionId="other";break;
   case "solver_timeout":p.solverJson=JSON.stringify({...solver,standard:{...solver.standard,status:"TIMEOUT"}});break;
   case "unresolved_count":p.coverageJson=JSON.stringify({...coverage,unresolvedLines:1});break;
   case "corrupt_json":p.linesJson="{";break;
   case "extra_json_field":p.linesJson=JSON.stringify([{...payloadLines[0],undisclosed:true},payloadLines[1]]);break;
   case "duplicate_json_row":p.linesJson=JSON.stringify([payloadLines[0],payloadLines[0]]);break;
   case "changed_quantity":p.lines[0].requestedQty=10;break;
   case "changed_unit":p.lines[0].unit="kg";break;
   case "unknown_row":p.lines[0].enquiryItemId="unknown-item";break;
   case "earlier_version":p.version=2;break;
   case "override":p.overridesJson='{"fixture-line-1":"offer-id"}';break;
   case "baseline":p.baselineTotal=new Prisma.Decimal(0);break;
   case "invalidated":p.invalidatedAt=new Date();break;
   case "different_tenant":p.lines[0].organizationId="foreign";break;
   case "new_rate":p.solverJson=JSON.stringify({...solver,fxRates:{AED:1,USD:3.67}});break;
   case "price_in_solver":p.solverJson=JSON.stringify({...solver,standard:{...solver.standard,total:1}});break;
   case "unexpected_delivery":p.lines[0].deliveryDate=new Date();break;
  }
  expect(inertHistoricalAllocation(p,org,enq,items)).toBe(false);
 });
});
