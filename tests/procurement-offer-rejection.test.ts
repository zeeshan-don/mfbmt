import {describe,it,expect} from "vitest";
import {explainRow,schemaFeedback} from "../src/lib/procurement/offerRejection";
const line={id:"id-2",lineNo:2,description:"Synthetic washer",quantity:7,unit:"pcs"};
const p={lineId:line.id,sourceLine:3,description:line.description,quantityText:"7",unitText:"NOS",priceText:"2.20",currency:"AED"};
const source={kind:"TEXT" as const,raw:"2. Synthetic washer | 7 NOS | AED 2.20 each"};
describe("source rejection diagnostics",()=>{
 it.each([
  ["wrong literal price",{priceText:"2.2"},["SOURCE_PRICE"]],
  ["wrong currency",{currency:"USD"},["SOURCE_CURRENCY"]],
  ["wrong description",{description:"Other part"},["RFQ_DESCRIPTION","SOURCE_DESCRIPTION"]],
  ["wrong RFQ quantity",{quantityText:"8"},["RFQ_QUANTITY","SOURCE_QUANTITY"]],
  ["wrong literal unit",{unitText:"pcs"},["SOURCE_UNIT"]],
  ["unverified unit",{unitText:"kg"},["RFQ_UNIT","SOURCE_UNIT"]],
  ["invalid price",{priceText:"-2"},["PRICE_FORMAT","SOURCE_PRICE"]],
 ] as const)("%s",(_name,patch,codes)=>expect(explainRow({...p,...patch},1,line,source)).toEqual({row:1,lineNo:2,sourceLine:3,codes}));
 it("physical row mismatch and unsupported layout do not imply missing price",()=>{expect(explainRow(p,1,line,{kind:"TEXT",raw:"3. Another part | 7 NOS | AED 2.20 each"}).codes).toEqual(["SOURCE_LINE"]);expect(explainRow(p,1,line,{kind:"TEXT",raw:"Header"}).codes).toEqual(["SOURCE_LAYOUT"]);expect(explainRow(p,1,line,{kind:"TEXT"}).codes).toEqual(["SOURCE_LINE"])});
 it("does not echo foreign ids or untrusted contents",()=>{const r=explainRow({...p,lineId:"sensitive foreign id"},2,undefined,{kind:"TEXT",raw:"Private text, not a recognized quote."});expect(r.codes).toContain("UNKNOWN_LINE_ID");expect(JSON.stringify(r)).not.toMatch(/foreign|Private/)});
 it("distinguishes exact ordinary money text from numeric document matching",()=>{const c={description:line.description,quantity:7,unit:"pcs",price:"2.20",currency:"AED"};expect(explainRow({...p,priceText:"2.2"},1,line,{kind:"TABLE",cell:c,literal:true}).codes).toEqual(["SOURCE_PRICE"]);expect(explainRow({...p,priceText:"2.2"},1,line,{kind:"TABLE",cell:c,literal:false}).codes).not.toContain("SOURCE_PRICE")});
 it("bounds schema feedback to known fields and valid row indexes",()=>{const s=schemaFeedback([{path:["rows",1,"currency"]},{path:["rows",1,"priceText"]},{path:["arbitrary PRIVATE"]},{path:["rows",50,"quantityText"]}]);expect(s[0]).toEqual({row:2,lineNo:null,sourceLine:null,codes:["ROW_SHAPE"],fields:["currency","priceText"]});expect(JSON.stringify(s)).not.toMatch(/PRIVATE|arbitrary|50/);});
});
