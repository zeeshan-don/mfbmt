import { describe, expect, it } from "vitest";
import { allocateLandedMinor, priceFasterBasket, type CostBasket, type CostRow } from "../src/lib/unattended/basketCost";
const rows:CostRow[]=[
  {enquiryItemId:"a",supplierId:"one",lineTotalMinor:100,option:"STANDARD"},
  {enquiryItemId:"b",supplierId:"one",lineTotalMinor:100,option:"STANDARD"},
  {enquiryItemId:"c",supplierId:"two",lineTotalMinor:300,option:"EXPRESS"},
  {enquiryItemId:"d",supplierId:"two",lineTotalMinor:200,option:"STANDARD"},
];
const baskets:CostBasket[]=[
  {supplierId:"one",subtotalMinor:200,freightMinor:1,expressSurchargeMinor:0,discountMinor:0,totalMinor:201},
  {supplierId:"two",subtotalMinor:500,freightMinor:5,expressSurchargeMinor:45,discountMinor:10,totalMinor:540},
];
const lines=rows.map(r=>({enquiryItemId:r.enquiryItemId,quantity:1,stockQuantity:0,procureQuantity:1}));
const rule={id:"rule",scope:"GLOBAL",category:null,type:"PERCENT_MARKUP",value:20,priority:0,isActive:true};
const kwargs=()=>({lineCosts:allocateLandedMinor(rows,baskets)!,items:lines,category:new Map(rows.map(r=>[r.enquiryItemId,"A"])),totalMinor:741,rules:[rule],tier:"STANDARD",minimumMargin:0,taxPct:5});
describe("landed charges stay inside their actual supplier basket",()=>{
 it("preserves totals to the cent regardless of enumeration order, with a single express charge, discount, shared freight and odd residual",()=>{
   for(const list of [rows,[...rows].reverse()]){
     const costs=allocateLandedMinor(list,baskets)!;
     expect(Object.fromEntries(costs)).toEqual({a:101,b:100,c:342,d:198});
     expect([...costs.values()].reduce((a,b)=>a+b)).toBe(741);
   }
 });
 it.each(["inconsistent-total","missing-freight","no-discount-evidence","unlisted-supplier","duplicate-line","no-express-line","invalid-number"])("fails closed without a reconciliation: %s", key=>{
   const a=rows.map(x=>({...x})),b=baskets.map(x=>({...x}));
   if(key==="inconsistent-total")b[1].totalMinor++;
   if(key==="missing-freight")delete b[0].freightMinor;
   if(key==="no-discount-evidence")delete b[1].discountMinor;
   if(key==="unlisted-supplier")a[1].supplierId="other";
   if(key==="duplicate-line")a[2].enquiryItemId="a";
   if(key==="no-express-line")a[2].option="STANDARD";
   if(key==="invalid-number")a[2].lineTotalMinor=Infinity;
   expect(allocateLandedMinor(a,b)).toBeNull();
 });
 it("prices the actual alternative by stable line ID and configured rule, not standard weights or row order",()=>{
   const p=kwargs(),q=priceFasterBasket({...p,items:[...lines].reverse()});
   expect(q).toEqual({subtotal:8.89,taxAmount:.44,total:9.33,fasterCostTotal:7.41});
   const category=new Map(p.category);category.set("d","Tools");
   const rules=[...p.rules,{...rule,id:"specific",scope:"CATEGORY",category:"Tools",type:"TARGET_MARGIN",value:50}];
   // d: cost 1.98 -> 3.96 instead of 2.38 (gross margin, not markup).
   expect(priceFasterBasket({...p,items:[...lines].reverse(),category,rules})?.subtotal).toBe(10.47);
 });
 it("never fills a missing field by position or uses unknown stock/currency cost as free",()=>{
   const p=kwargs();
   expect(priceFasterBasket({...p,items:[...lines.slice(0,3),{...lines[3],enquiryItemId:"unknown"}]})).toBeNull();
   expect(priceFasterBasket({...p,items:[...lines.slice(0,3),lines[0]]})).toBeNull();
   expect(priceFasterBasket({...p,items:[{...lines[0],stockQuantity:1},...lines.slice(1)]})).toBeNull();
   expect(priceFasterBasket({...p,totalMinor:740})).toBeNull();
 });
 it("does not lose five units of expedited charge when the faster supplier has a different unit cost",()=>{
   const costs=allocateLandedMinor([{enquiryItemId:"i",supplierId:"two",lineTotalMinor:2000,option:"EXPRESS"}],
      [{supplierId:"two",subtotalMinor:2000,freightMinor:0,discountMinor:0,expressSurchargeMinor:1000,totalMinor:3000}])!;
   const result=priceFasterBasket({...kwargs(),lineCosts:costs,items:[{enquiryItemId:"i",stockQuantity:0,quantity:1,procureQuantity:1}],category:new Map([["i","A"]]),totalMinor:3000,rules:[{...rule,value:0}],taxPct:0});
   expect(result).toEqual({subtotal:30,total:30,taxAmount:0,fasterCostTotal:30});
 });
 it("enforces the quoted margin floor when the expedited rule is markup",()=>{
   const p=kwargs(), q=priceFasterBasket({...p,minimumMargin:50});
   expect(q?.subtotal).toBe(14.82);
 });
});

