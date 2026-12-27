import {describe,it,expect} from "vitest";
import {canonicalCommercialCurrency,commercialDecimal,commercialQuantityDecimal,commercialPriceDecimal,commercialCalendarDate,ordinaryQuoteColumn} from "../src/lib/procurement/commercialLiterals";
import {wholeIssuedQuoteAcceptance} from "../src/lib/procurement/buyerAcceptanceIntent";
import {buyerPurchaseDeclarations} from "../src/lib/procurement/buyerPurchaseDeclarations";
import {buyerPurchaseCover} from "../src/lib/procurement/buyerPurchaseDocument";
import {proseSupplierOffer} from "../src/lib/procurement/proseSupplierOffer";
import {parseOrdinaryQuote,ordinaryDataRowStarts} from "../src/lib/procurement/ordinaryMail";
describe("native commercial source literal variations (no inferred commitment)",()=>{
 it("normalizes only explicit equivalent amounts and unambiguous currency/date",()=>{
  expect(commercialDecimal("50,000")).toBe("50000");
  expect(commercialQuantityDecimal("50,000","SET")).toBe("50000");
  expect(commercialQuantityDecimal("12,375","MTR")).toBeNull();
  expect(commercialPriceDecimal("12,375")).toBeNull();
  expect(commercialPriceDecimal("12,375.00")).toBe("12375.00");
  expect(commercialDecimal("0.4500")).toBe("0.4500");
  expect(commercialDecimal("50,00")).toBeNull();
  expect(commercialDecimal("50.000,50")).toBeNull();
  expect(canonicalCommercialCurrency("DHS")).toBe("AED");
  expect(canonicalCommercialCurrency("UAE dirhams")).toBe("AED");
  expect(canonicalCommercialCurrency("dirham")).toBeNull();
  expect(commercialCalendarDate("31 December 2027")).toBe("2027-12-31");
  expect(commercialCalendarDate("31/12/2027")).toBe("2027-12-31");
  expect(commercialCalendarDate("03/04/2027")).toBeNull();
  expect(commercialCalendarDate("31 February 2027")).toBeNull();
  expect(ordinaryQuoteColumn("Unit rate")).toBe("unit price");
 });
 it("allows complete different supplier columns and explicit included tax without inventing a SKU",()=>{
  const at=new Date(),until=new Date(at.valueOf()+20*86400000).toISOString().slice(0,10);
  const header="Item No | Product Description | Quoted Quantity | UOM | Available Quantity | Minimum Order Quantity | Units per Pack | Unit Rate | Currency Code | Lead Time (calendar days) | Technical Deviations";
  const row="1 | M12 x 50 SS316 bolts | 50,000 | pieces | 60,000 | 1 | 1 | 0.45 | DHS | 5 days | none";
  const terms=["Quote No: Q1","Rev: 1","Destination: Dubai warehouse","Terms of payment: NET 30","Valid through: "+until,"Shipping: included in the unit price","Customs duty: included in the unit price","VAT: included in the unit price","Lead time basis: calendar days from receipt of purchase order"];
  const body=["Dear Sir,",...terms,header,row].join("\n"),c={org:"tenant",sender:"seller@example.com",rfqRef:"CASE-1",threadRef:"token",at,body};
  const claim=parseOrdinaryQuote(c,undefined,"a".repeat(64));
  expect(claim?.tax).toBe("INCLUDED_IN_UNIT_PRICE");expect(claim?.lines[0]).toMatchObject({sellerSku:null,canonicalDescription:"M12 x 50 SS316 bolts",quantity:50000,unit:"pieces",currency:"AED",unitPrice:"0.45"});
  expect(ordinaryDataRowStarts(body)).toEqual([12]);
  expect(parseOrdinaryQuote({...c,body:body+"\nThanks"},undefined,"a".repeat(64))?.lines).toHaveLength(1);
  expect(parseOrdinaryQuote({...c,body:body.replace("none","")},undefined,"a".repeat(64))).toBeNull();
  expect(parseOrdinaryQuote({...c,body:body+"\nOnly if ordered today"},undefined,"a".repeat(64))).toBeNull();
  expect(parseOrdinaryQuote({...c,body:body.replace("VAT: included in the unit price","VAT: 5% extra")},undefined,"a".repeat(64))).toBeNull();
 });
 it("captures a single-product prose source only if its exact product and quantity/rate are present",()=>{
  const body="Dear Sir,\nM12 x 50 SS316 bolts available.\n50,000 pieces at AED 0.45 each.\nDelivery within five days.\nPrices excluding VAT.";
  const line={description:"M12 x 50 SS316 bolts",quantity:50000,unit:"PCS"};
  expect(proseSupplierOffer(body,line,3)).toMatchObject({sourceLine:3,descriptionSourceLine:2,quantityText:"50000",priceText:"0.45",currency:"AED"});
  expect(proseSupplierOffer(body,{...line,description:"M12 x 50 SS304 bolts"},3)).toBeNull();
  expect(proseSupplierOffer(body,{...line,quantity:10000},3)).toBeNull();
  expect(proseSupplierOffer(body+"\n50,000 pieces at AED 0.46 each.",line,3)).toBeNull();
 });
 it("requires exact issued quote or complete direct-parent acceptance with no extra terms",()=>{
  for(const speech of ["Confirmed. Please proceed.","Confirmed, please proceed.","Approved. Arrange delivery.","Approved; kindly arrange delivery.","Approved.","We accept your quotation.","We accept your quotation. Please arrange delivery.","Please arrange delivery.","Kindly proceed with the order."]){
   expect(wholeIssuedQuoteAcceptance(speech,"QT-2026-0001",1,true)).toBe(true);
   expect(wholeIssuedQuoteAcceptance(speech,"QT-2026-0001",1,false)).toBe(false);
  }
  expect(wholeIssuedQuoteAcceptance("We accept quotation QT-2026-0001 v1 in full as issued.","QT-2026-0001",1,false)).toBe(true);
  for(const message of ["Approved subject to 10% discount.","Approved. Deliver tomorrow.","Confirmed, please proceed if stock available.","Approved; arrange delivery by tomorrow.","Confirmed, please proceed with 5 pieces only.","Approved, arrange delivery free of charge.","Approved, pending payment confirmation.","Not approved.","Please proceed with 5 pieces only.","We accept quotation QT-2026-0001 v2 in full as issued.","Please find our purchase order attached."])expect(wholeIssuedQuoteAcceptance(message,"QT-2026-0001",1,true)).toBe(false);
  expect(buyerPurchaseCover("Please find our purchase order attached.")).toBe(true);
  expect(buyerPurchaseCover("Please find our purchase order attached, but deliver tomorrow.")).toBe(false);
 });
 it("canonicalizes complete explicit PO declarations, not unknown conditions",()=>{
  expect(buyerPurchaseDeclarations("PO No: PO-1\nCurrency: DHS\nProduct description: M12 SS316\nOrdered quantity: 50,000 pieces\nUnit rate: AED 0.4500\nVAT amount: AED 5.00")).toEqual(["PO Number: PO-1","Currency: AED","Item: M12 SS316","Quantity: 50000 pcs","Unit price: AED 0.45","Tax: AED 5"]);
  expect(buyerPurchaseDeclarations("PO No: PO-1\nExtra condition: deliver tomorrow")).toBeNull();
  expect(buyerPurchaseDeclarations("Quantity: 50,000")).toBeNull();
 });
});
