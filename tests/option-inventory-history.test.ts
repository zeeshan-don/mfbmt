import { it,expect } from "vitest";
import { db } from "../src/lib/db";
import { runWithTenant } from "../src/lib/tenant";
import { confirmedFulfilment,findOptionHistory,rankOptionLeads } from "../src/lib/unattended/optionHistory";
import { resolveOptionInventory } from "../src/lib/unattended/optionInventory";
import { optionStockBasis,optionCapabilityMatches } from "../src/lib/unattended/optionSourcingBasis";
import type { RequestedOptions } from "../src/lib/workflow/sourceBackedOptions";

const org="org_mfbmt",buyerAddress="buyer@basis.example",d="Stainless left-hand stud 16 x 70",now=new Date();
const brief:RequestedOptions={kind:"NONBINDING_SUPPLIER_OPTIONS",description:d,quantity:30,unit:"NOS",lineId:"line",lineNo:1,
 missing:["finish"],supplierQuestion:"Please quote available finishes",sourceMessageId:"source",sourceKey:"key",sourceBodyHash:"0".repeat(64)};
const noCredit={inventoryStatus:"CLARIFY",quantityFromStock:0,quantityToSource:30,matchedProductId:null,stockMatchStatus:null,checkedAt:now,stale:false};
it("provides evidence-only nonbinding quantities across unknown, physical zero, reserved partial and full; no permission to reserve or purchase",async()=>{
 await runWithTenant({organizationId:org,source:"test"},async()=>{
  const product=await db.product.create({data:{organizationId:org,name:d,sku:"ST-OPTIONS",category:"Fasteners",unit:"pcs"}});
  const loc=await db.inventoryLocation.create({data:{organizationId:org,code:"BR1",name:"Primary warehouse"}});
  const stamp=new Date(now.getTime()-1000),term={buyerAddress,description:d,orderUnit:"pcs",productId:product.id,sku:product.sku,validUntil:new Date(now.getTime()+86400000).toISOString()};
  const lookup=async(b:unknown[]=[],lines=[brief])=>resolveOptionInventory(db,{organizationId:org,brief,buyerAddress,briefs:lines,
   policy:{organizationId:org,escalationJson:JSON.stringify({optionInventoryBindings:b})},now,stored:noCredit});
  const out=(s:typeof noCredit|Awaited<ReturnType<typeof lookup>>)=>optionStockBasis(s,30,now);
  expect(out(await lookup())).toEqual({basis:"MARKET_RESEARCH_NO_STOCK_CLAIM",quantity:30});
  expect(optionStockBasis({...noCredit,inventoryStatus:"NONE"},30,now)?.basis).toBe("MARKET_RESEARCH_NO_STOCK_CLAIM");
  expect(out(await lookup([term]))).toEqual({basis:"MARKET_RESEARCH_NO_STOCK_CLAIM",quantity:30});
  const stock=await db.inventoryStock.create({data:{organizationId:org,productId:product.id,locationId:loc.id,quantityOnHand:0,quantityReserved:0,lastUpdatedAt:stamp}});
  expect(out(await lookup([term]))).toEqual({basis:"ZERO_VERIFIED_COVERAGE",quantity:30});
  await db.inventoryStock.update({where:{id:stock.id},data:{quantityOnHand:30,quantityReserved:7,lastUpdatedAt:stamp}});
  expect(out(await lookup([term]))).toEqual({basis:"VERIFIED_PARTIAL_SHORTAGE",quantity:7});
  for(const altered of [[],[term,term],[{...term,buyerAddress:"different@basis.example"}],[{...term,orderUnit:"set"}],[{...term,validUntil:stamp.toISOString()}],[{...term,sku:"wrong"}]])
    expect(out(await lookup(altered))).toEqual({basis:"MARKET_RESEARCH_NO_STOCK_CLAIM",quantity:30});
  expect(out(await lookup([term],[brief,{...brief,lineId:"second"}]))?.basis).toBe("MARKET_RESEARCH_NO_STOCK_CLAIM");
  await db.inventoryStock.update({where:{id:stock.id},data:{quantityReserved:0}});
  expect((await lookup([term])).inventoryStatus).toEqual("AVAILABLE");expect(out(await lookup([term]))).toBeNull();
  await db.inventoryStock.update({where:{id:stock.id},data:{lastUpdatedAt:new Date(now.getTime()-100*86400000)}});
  expect(out(await lookup([term]))?.basis).toEqual("MARKET_RESEARCH_NO_STOCK_CLAIM");
  await db.organization.update({where:{id:org},data:{inventoryMode:"SOURCING_FIRST"}});
  await db.inventoryStock.update({where:{id:stock.id},data:{lastUpdatedAt:stamp}});
  expect(out(await lookup([term]))?.basis).toBe("MARKET_RESEARCH_NO_STOCK_CLAIM");
  expect(await db.stockReservation.count()).toBe(0);expect(await db.purchaseOrder.count()).toBe(0);
 });
});
it("requires this same SKU line's accepted receipts, not order-wide status or an unrelated shipment",()=>{
 const receipt={quantityAccepted:3,quantityRejected:0,condition:"OK",discrepancyType:null,goodsReceipt:{supplierId:"v",purchaseOrderId:"order",receivedAt:now}};
 expect(confirmedFulfilment(6,"order","v",[receipt,receipt],now)).toEqual(now);
 for(const records of [[],[receipt],[{...receipt,quantityAccepted:6,quantityRejected:1}],[{...receipt,quantityAccepted:6,discrepancyType:"DAMAGED"}],
  [{...receipt,quantityAccepted:6,goodsReceipt:{...receipt.goodsReceipt,supplierId:"other"}}],[{...receipt,quantityAccepted:6,goodsReceipt:{...receipt.goodsReceipt,purchaseOrderId:"other"}}],
  [{...receipt,quantityAccepted:6,goodsReceipt:{...receipt.goodsReceipt,receivedAt:new Date(now.valueOf()+1000)}}]])
  expect(confirmedFulfilment(6,"order","v",records,now)).toBeNull();
});
it("ranks current proof then fulfilled history/quotation/catalogue evidence; keeps ten labels maximum and no invented suppliers, prices or promises",async()=>{
 await runWithTenant({organizationId:org,source:"test"},async()=>{
  const make=async(name:string,email:string)=>db.supplier.create({data:{name,organizationId:org,email,status:"ACTIVE",identityStatus:"VERIFIED"}});
  const prior=await make("Earlier seller","sales@earlier.example"),excluded=await make("Suppressed","sales@excluded.example");
  const saved=await Promise.all([prior,excluded].map(v=>db.supplierProduct.create({data:{organizationId:org,supplierId:v.id,title:d,lastSeenAt:new Date(now.getTime()-10000),unitPrice:1000,currency:"USD"}})));
  const history=await findOptionHistory(db,{organizationId:org,enquiryId:"no-live-enquiry",excluded:new Set(["excluded.example"]),now},d,buyerAddress);
  const leads=rankOptionLeads(history.values());
  // No price, currency or incidental fields at any level. Compare typed data,
  // not substrings that may occur in opaque database identifiers.
  expect(leads).toEqual([{supplierId:prior.id,name:prior.name,hasCurrentFirstPartyProof:false,signals:[{
    kind:"WORKSPACE_CATALOGUE",recordId:saved[0].id,observedAt:saved[0].lastSeenAt.toISOString(),
  }]}]);
  const population=Array.from({length:14},(_,n)=>({...leads[0],supplierId:String(n),hasCurrentFirstPartyProof:n===13}));
  expect(rankOptionLeads(population)).toHaveLength(10);expect(rankOptionLeads(population)[0].supplierId).toBe("13");
  expect(optionCapabilityMatches("MS NUT&BOLT 16X70","MS nut and bolt 16 × 70")).toBe(true);
  expect(optionCapabilityMatches("MS NUT&BOLT 16X70","MS nut and bolt 16 × 75")).toBe(false);
  expect(optionCapabilityMatches("M16 hex bolt","M16\nhex bolt")).toBe(false);
  expect(optionCapabilityMatches("M16 hex bolt","We do not sell M16 hex bolt")).toBe(false);
 });
});
