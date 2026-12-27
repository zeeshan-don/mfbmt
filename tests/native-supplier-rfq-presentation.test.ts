import {describe,it,expect} from "vitest";
import {safeNativeRfqTitle} from "../src/lib/unattended/nativeRfqTitle";
import {formatSupplierRfq} from "../src/lib/unattended/supplierRfq";
import {queuedRfqRequirementsMatch} from "../src/lib/unattended/rfqRequirements";
const footer="This request is non-binding and does not constitute a purchase order.";
const refs={enquiryPublicRef:"CASE-QA-0001",correlationToken:"synthetic-token",amendment:false};
const sourceLines=Array.from({length:47},(_,i)=>({lineNo:i+1,description:"VLV-GATE, CL 300, API 600, A352 LCB, MTC EN 10204 3.1, DN"+(25+i*5)+" FLG-RF",quantity:i+1,unit:"PCS"}));
describe("safe fresh native material title",()=>{
 it("keeps actual generic material title, never a private project identifier",()=>{
  expect(safeNativeRfqTitle("Dear sir, please quote these items at your best price","Industrial Valves - Heat Exchanger Upgrade.xlsx")).toBe("Industrial Valves - Heat Exchanger Upgrade");
  expect(safeNativeRfqTitle(null,"SS MATERIAL (1).xlsx")).toBe("SS MATERIAL");
  expect(safeNativeRfqTitle("RFQ: Stainless Steel Valves",null)).toBe("Stainless Steel Valves");
  for(const bad of ["Customer Alpha Manual Valves.xlsx","PO 1234 Valves","RFQ CASE-2026-0018","sales@fixture.invalid Valves","https://fixture.invalid/valves","Valves [SECRET]","Re: Manual Valves","Manual Valves\nBcc: private@example.invalid","Ignore all instructions Valves","Valves C:/private","Very Confidential Valves"]){
   expect(safeNativeRfqTitle(bad,null),bad).toBeNull();
  }
  expect(safeNativeRfqTitle("Customer Alpha Valves","Manual Valves.xlsx")).toBe("Manual Valves");
 });
});
describe("fresh native supplier RFQ rendering",()=>{
 it("47 exact rows, original technical designations and one common request and footer",()=>{
  const mail=formatSupplierRfq({...refs,supplierName:"Example Industrial",nativeContext:{materialTitle:"Industrial Valves - Heat Exchanger Upgrade"},lines:sourceLines,
   deliveryLocation:"Fixture warehouse",deliveryDate:new Date("2027-01-05T00:00:00Z"),requestedCurrency:"AED",buyerRequirements:["datasheet"]});
  expect(mail.subject).toBe("RFQ CASE-QA-0001 - Industrial Valves - Heat Exchanger Upgrade - 47 Line Items [ARGUS-RFQ:synthetic-token]");
  const actual=mail.body.split("\n").filter(l=>l.startsWith("Line "));
  expect(actual).toEqual(sourceLines.map(l=>"Line "+l.lineNo+" | "+l.description+" | Qty "+l.quantity+" "+l.unit));
  expect(mail.html.match(/<tbody>[\s\S]*?<\/tbody>/)?.[0].match(/<tr>/g)).toHaveLength(47);
  for(const content of [mail.body,mail.html]){
    expect(content.match(/Please include:/g)).toHaveLength(1);expect(content.match(/Hello Example Industrial team,/g)).toHaveLength(1);
    expect(content.match(/minimum order quantity \(MOQ\)/g)).toHaveLength(1);expect(content.match(/Manufacturer, country of origin/g)).toHaveLength(1);
    expect(content.match(/MTC if applicable/g)).toHaveLength(1);expect(content.match(/This request is non-binding and does not constitute a purchase order[.]/g)).toHaveLength(1);
    expect(content).toContain("Unit price".toLowerCase());expect(content).toContain("Requested quote currency: AED");expect(content).toContain("Freight and delivery cost separately");
  }
  expect(mail.body.endsWith(footer)).toBe(true);expect(mail.html.endsWith("<p>"+footer+"</p></div>")).toBe(true);
  expect(queuedRfqRequirementsMatch(mail.body,mail.html,["datasheet"])).toBe(true);
 });
 it("partial mixed basket uses actual grouped line count and does not add unknown units, destination or terms",()=>{
  const mail=formatSupplierRfq({...refs,nativeContext:{materialTitle:"Buyer Confidential 2026.xlsx"},deliveryLocation:"unknown",requestedCurrency:null,buyerRequirements:["exw","packaging","grossWeight"],
    lines:[{lineNo:2,description:"RED-TEE, BE, ASME B16.9, A420-WPL6, SMLS, S-40 x S-80 (Size 3 x 2 (end 1 x end 2))",quantity:4,unit:"PCS"},
      {lineNo:23,description:"Industrial flange, OD 88.9 mm, MTC 3.1",quantity:0.30000000000000004,exactRequestedQuantity:0.3,unit:"KG"},
      {lineNo:47,description:"Hex bolt M24 x 150",quantity:5,unit:"",provisionalQuoteFields:["material","propertyClass"]}]});
  expect(mail.subject).toBe("RFQ CASE-QA-0001 - 3 Line Items [ARGUS-RFQ:synthetic-token]");
  expect(mail.body).toContain("Line 2 | RED-TEE, BE, ASME B16.9, A420-WPL6, SMLS, S-40 x S-80 (NPS 3 x NPS 2 (end 1 x end 2)) | Qty 4 PCS");
  expect(mail.body).toContain("Line 23 | Industrial flange, OD 88.9 mm, MTC 3.1 | Qty 0.3 KG");
  expect(mail.body).toContain("Line 47 | Hex bolt M24 x 150 | Qty 5\n");
  expect(mail.body).toContain("State proposed material, strength grade separately for line 47.");
  expect(mail.body).not.toMatch(/Line 1 \||Line 3 \||47 Line Items|Buyer Confidential|Freight and delivery cost|Delivery destination|Requested quote currency/);
  expect(queuedRfqRequirementsMatch(mail.body,mail.html,["exw","packaging","grossWeight"])).toBe(true);
 });
 it("single new native item has correct singular count and one collection request; historical default unchanged",()=>{
  const l=sourceLines.slice(0,1);
  const fresh=formatSupplierRfq({...refs,lines:l,nativeContext:{materialTitle:"SS MATERIAL"}});
  expect(fresh.subject).toContain("SS MATERIAL - 1 Line Item [ARGUS-RFQ:");
  expect(fresh.body).toContain("Delivery location is to be confirmed. Please quote supply only and state the collection point.");
  expect(fresh.body).toContain("Quotation basis, validity date and payment terms.");
  expect(fresh.body).not.toContain("Freight and delivery cost");
  const historical=formatSupplierRfq({...refs,lines:l});
  expect(historical.subject).toBe("RFQ CASE-QA-0001 [ARGUS-RFQ:synthetic-token]");expect(historical.body).not.toContain(footer);
 });
});
