import {describe,it,expect} from "vitest";
import {singleStockRow} from "../src/lib/intake/singleStockRow";
import {decisiveCurrentIntent,currentMessageScope} from "../src/lib/ai/currentMessageIntent";
import {verifyBodySchedule} from "../src/lib/intake/bodyScheduleProof";
const input=["Dear team,","","Could you please confirm stock availability of the following item and kindly share your best offer.","","Precision socket tool kit, 2–15 mm","001234567","006789123456","SET","7","","Best regards,","Buying team"].join("\n");
describe("stock and offer, headerless single row",()=>{
 it("retains source cells and does not silently authorize source identifiers",()=>{
  const r=verifyBodySchedule(input);expect(r.kind).toBe("verified");if(r.kind!=="verified")throw Error();
  expect(r.table.rows[0].cells).toEqual(["Precision socket tool kit, 2–15 mm","001234567 / 006789123456","SET","7"]);expect(r.spans).toEqual([{from:5,to:9}]);expect(r.unresolvedContext).toBeTruthy();
  expect(decisiveCurrentIntent({hasAttachments:false},currentMessageScope(input,"","EMAIL"))?.classification).toBe("RFQ");
 });
 for(const [name,b] of Object.entries({withoutPrice:input.replace(" and kindly share your best offer",""),withoutUnit:input.replace("SET\n",""),extra:input.replace("\n\nBest","\n11\n\nBest"),blank:input.replace("SET\n7","SET\n\n7"),continued:input+"\nPlease also order a spare",implicitReview:input+"\nFrom: supplier",negative:input.replace("confirm stock","not confirm stock"),badReference:input.replace("001234567","12"),signedInput:input.replace("SET\n7","SET\n-7")})){
 it("rejects "+name,()=>expect(singleStockRow(b)).toBeNull());}
});describe("current delivery paperwork",()=>{
 const classify=(text:string)=>decisiveCurrentIntent({hasAttachments:true},currentMessageScope(text,"RE: parts", "EMAIL"))?.classification;
 it("does not reopen an old quotation to get a signed delivery note as a PDF",()=>expect(classify("Please share the signed delivery note as a PDF attachment.\nThanks\nFrom: vendor\nSent: yesterday\nSubject: enquiry\nPlease quote 20 motors.")).toBe("FOLLOW_UP"));
 it("preserves uncertain mixed request even after a signoff",()=>expect(classify("Please send delivery notes as a PDF file.\nThanks\nAlso quote replacement gaskets.")).not.toBe("FOLLOW_UP"));
 it("does not confuse freight pricing with delivery paperwork",()=>expect(classify("Please provide both delivery rates in PDF attachment.")).not.toBe("FOLLOW_UP"));
});