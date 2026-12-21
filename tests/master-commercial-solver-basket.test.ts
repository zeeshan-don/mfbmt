import {describe,expect,it} from "vitest";
import {solveDeliveredBasket,verifyByEnumeration,type SolverLine,type SolverOffer,type SolverPolicy} from "../src/lib/unattended/solver";
const now=new Date("2026-12-14T09:00:00Z");
const deadline=new Date("2026-12-16T23:59:59Z");
const expiry=new Date("2026-12-31T23:59:59Z");
const line=(id:string,lineNo:number,quantity=1,stockCovered=0):SolverLine=>({enquiryItemId:id,lineNo,quantity,stockCovered,currency:"AED"});
const offer=(id:string,lineId:string,supplierId:string,unitPriceMinor:number,extra:Partial<SolverOffer>={}):SolverOffer=>({
 id,enquiryItemId:lineId,supplierId,supplierName:supplierId,unitPriceMinor,currency:"AED",priceBasis:"DELIVERED",quantityAvailable:100,leadTimeDays:2,
 validityDate:expiry,eligible:true,matchStatus:"EXACT",...extra});
const policy=(extra:Partial<SolverPolicy>={}):SolverPolicy=>({currency:"AED",requiredDate:deadline,allowSplitFulfilment:true,allowSurplusPurchases:false,...extra});

describe("a basket lower bound counts only guaranteed commercial charges",()=>{
 it("does not prune the cheapest timely same-shipment basket after finding a dearer standard one",()=>{
   // Every express line is 60 + 100 at first sight. Two items in the one
   // supplier's shipment cost 60 + 60 + 100, not 2 * (60 + 100).
   const a={leadTimeDays:4,expressLeadTimeDays:1,expressSurchargeMinor:10000};
   const input={lines:[line("l1",1),line("l2",2)],offers:[
     offer("A1","l1","Express vendor",6000,a),offer("A2","l2","Express vendor",6000,a),
     offer("B1","l1","Standard vendor",14000),offer("B2","l2","Standard vendor",14000)],policy:policy(),now};
   expect(verifyByEnumeration(input)).toMatchObject({totalMinor:22000,assignments:4,optimalityProven:true});
   const r=solveDeliveredBasket(input);
   expect(r).toMatchObject({status:"OPTIMAL",feasible:true,totalMinor:22000});
   expect(r.lines.map(x=>[x.offerId,x.option,x.leadTimeDays])).toEqual([["A1","EXPRESS",1],["A2","EXPRESS",1]]);
   expect(r.supplierTotals.map(x=>[x.lineCount,x.subtotalMinor,x.expressSurchargeMinor,x.totalMinor])).toEqual([[2,12000,10000,22000]]);
 });
 it("keeps an equal delivered-cost exact express basket available for the earlier-delivery tie break",()=>{
   const a={leadTimeDays:4,expressLeadTimeDays:1,expressSurchargeMinor:10000};
   const input={lines:[line("l1",1),line("l2",2)],offers:[
     offer("A1","l1","Express vendor",5000,a),offer("A2","l2","Express vendor",5000,a),
     offer("B1","l1","Standard vendor",10000),offer("B2","l2","Standard vendor",10000)],policy:policy(),now};
   const r=solveDeliveredBasket(input);
   expect(r).toMatchObject({status:"OPTIMAL",feasible:true,totalMinor:20000});
   expect(r.lines.map(x=>[x.offerId,x.leadTimeDays])).toEqual([["A1",1],["A2",1]]);
 });
 it("chooses genuinely cheaper split purchases and bypasses deviations, inadequate stock, invalid dates and undocumented currency",()=>{
   const a=[offer("approved-A1","l1","A",455),offer("approved-A2","l2","A",420),offer("approved-B2","l2","B",180)];
   const b=[offer("wrong-material","l1","X",5,{matchStatus:"POSSIBLE"}),offer("late","l1","Y",12,{leadTimeDays:6}),
     offer("short","l1","Z",15,{quantityAvailable:9}),offer("missing-FX","l1","FX",20,{currency:"USD"}),
     offer("old","l1","OLD",20,{validityDate:new Date("2026-12-13T10:00:00Z")})];
   const lines=[line("l1",1,12,2),line("l2",2,10)];
   const settled=solveDeliveredBasket({lines,offers:[...b,...a],now,policy:policy()});
   expect(settled.lines.map(x=>[x.offerId,x.purchaseQty])).toEqual([["approved-A1",10],["approved-B2",10]]);
   expect(settled.totalMinor).toBe(6350);
   const single=solveDeliveredBasket({lines,offers:[...b,...a],now,policy:policy({allowSplitFulfilment:false})});
   expect(single.lines.map(x=>x.offerId)).toEqual(["approved-A1","approved-A2"]);expect(single.totalMinor).toBe(8750);
   expect(verifyByEnumeration({lines,offers:[...b,...a],now,policy:policy()}).totalMinor).toBe(6350);
 });
 it("uses both MOQ and pack multiple before deciding supply and commercial exposure",()=>{
   const lines=[line("l1",1,10)];
   const incompatible=offer("short-by-pack","l1","supplier",100,{packSize:6,moq:13,quantityAvailable:17});
   const exact=offer("available-pack","l1","supplier",100,{packSize:6,moq:13,quantityAvailable:18});
   const p=policy({allowSurplusPurchases:true});
   expect(solveDeliveredBasket({lines,offers:[incompatible],now,policy:p})).toMatchObject({status:"INFEASIBLE",totalMinor:null});
   expect(solveDeliveredBasket({lines,offers:[exact],now,policy:p})).toMatchObject({feasible:true,totalMinor:1800,lines:[{purchaseQty:18,surplusQty:8}]});
   expect(solveDeliveredBasket({lines,offers:[exact],now,policy:policy()})).toMatchObject({status:"INFEASIBLE"});
 });
});

