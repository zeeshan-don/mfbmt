import {expect,it} from "vitest";
import {parseOrdinaryQuantity,ordinaryQuantityMatches,ordinaryFullQuantityCompatible} from "../src/lib/procurement/ordinaryQuantity";
import {parseOrdinaryQuote} from "../src/lib/procurement/ordinaryMail";
import {sellerQuote} from "../src/lib/procurement/firmEvidenceWire";
import {solveDeliveredBasket} from "../src/lib/unattended/solver";
import {cols,terms} from "./fixtures/ordinaryProcurementMail";

it("ordinary authored exact dimensional amounts are supported without relaxing signed V1 or accepting precision/quantity ambiguity",()=>{
 const context={org:"fixture",sender:"quotes@seller.test",recipient:"proc@buyer.test",domain:"seller.test",subject:"Re: RFQ [ARGUS-RFQ:fixture-token]",internetId:"<test@sender.test>",rfqRef:"CASE-QA-01",threadRef:"fixture-token",at:new Date()};
 const quote=(qty:string,unit:string,available="30",moq="0.125",pack="0.125")=>terms()+"\n"+[cols,["1","Fixture pipe 316L","SELLER-1","Fixture pipe 316L",qty,unit,available,moq,pack,"12.00","AED","3","None"]].map(r=>r.join(" | ")).join("\n");
 const valid=parseOrdinaryQuote({...context,body:quote("12.375","MTR")},undefined,"a".repeat(64));
 expect(valid?.lines[0]).toMatchObject({quantity:12.375,available:30,moq:.125,pack:.125});expect(sellerQuote.safeParse(valid).success).toBe(false);
 const description="Fixture pipe | 316L | end size DN25",tsv=terms()+"\n"+[cols,["1",description,"SELLER-1",description,"12.375","MTR","30","0.125","0.125","12.00","AED","3","None"]].map(r=>r.join("\t")).join("\n");
 expect(parseOrdinaryQuote({...context,body:tsv},undefined,"a".repeat(64))?.lines[0]?.wording).toBe(description);
 for(const body of [quote("12.37501","MTR"),quote("12.375","PCS"),quote("12,375","MTR"),quote("1.2375e1","MTR"),quote("12.375","MTR","30","0.125","0.12501")])expect(parseOrdinaryQuote({...context,body},undefined,"a".repeat(64))).toBeNull();
 expect(ordinaryQuantityMatches("12.3750",12.375,"MTR")).toBe(true);expect(ordinaryQuantityMatches("12.375",12.375000000000002,"MTR")).toBe(false);
 expect(parseOrdinaryQuantity("0.0001","KG")).toBe(.0001);expect(parseOrdinaryQuantity("0.0001","BOX")).toBeNull();
 expect(ordinaryFullQuantityCompatible(12.375,30,.125,.125,"m")).toBe(true);expect(ordinaryFullQuantityCompatible(12.375,30,.125,.2,"m")).toBe(false);
});

it("native full-demand allocation does not round dimensional quantity, fabricate surplus, or accept an unverified quote",()=>{
 const now=new Date(),line={enquiryItemId:"line",lineNo:1,quantity:12.375,stockCovered:0,currency:"AED",exactNativeUnit:"m"};
 const offer={id:"offer",enquiryItemId:"line",supplierId:"supplier",supplierName:"Fixture",unitPriceMinor:1200,currency:"AED",moq:.125,packSize:.125,quantityAvailable:30,leadTimeDays:2,priceBasis:"DELIVERED",eligible:true,exactNativeAuthority:true};
 const run=(l=line,o=offer)=>solveDeliveredBasket({lines:[l],offers:[o],policy:{currency:"AED",allowSplitFulfilment:false,allowSurplusPurchases:true},now});
 const result=run();expect(result.feasible).toBe(true);expect(result.lines[0]).toMatchObject({purchaseQty:12.375,surplusQty:0,lineTotalMinor:14850});
 for(const o of [{...offer,packSize:.2},{...offer,moq:12.5},{...offer,quantityAvailable:12.3749},{...offer,exactNativeAuthority:false}])expect(run(line,o).feasible).toBe(false);
 expect(run({...line,quantity:12.37501}).feasible).toBe(false);expect(run({...line,stockCovered:.125}).feasible).toBe(false);
 const old=run({...line,quantity:12,exactNativeUnit:undefined as unknown as string},{...offer,packSize:1,moq:1,exactNativeAuthority:false});expect(old.lines[0]).toMatchObject({purchaseQty:12,surplusQty:0,lineTotalMinor:14400});
});
