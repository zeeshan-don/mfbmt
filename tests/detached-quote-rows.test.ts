import {expect,it} from "vitest";
import {quoteTableRows,quoteTextRows} from "../src/lib/intake/detachedQuoteRows";
import {currentMessageScope} from "../src/lib/ai/currentMessageIntent";
const table={id:"sheet:1",source:"a",sheet:"q",slide:null,page:null,confidence:"HIGH" as const,units:[],header:["Unit","Price","Quantity","Material Description","Sr. No."],rows:[
 {rowNumber:8,cells:["pcs","1.40","200","washer","2"]},{rowNumber:9,cells:["pcs","1.40","200","washer","3"]}]};
it("preserves repeated observations and stops at the quoted conversation",()=>{
 const body="Pleased to provide the following quote.\n*1.BOLT <http://example.invalid/> M10-30NOS - 2.80 EA*\n*2.NUT M10-3NOS - 3.00 EA*\nOn Tuesday, Customer wrote:\n> 1.Different part-50NOS - 1.00 EA";
 const rows=quoteTextRows(currentMessageScope(body,"","EMAIL").body,"authored:fixture");
 expect(rows.map(r=>[r.description,r.quantity,r.observedPrice,r.priceBasis,r.currency,r.pricingEligible])).toEqual([["BOLT M10",30,"2.80","EA",null,false],["NUT M10",3,"3.00","EA",null,false]]);
});
it("keeps actual column meanings, row positions and null price basis/currency",()=>{
 const r=quoteTableRows(table,"file:fixture");expect(r.map(x=>[x.rowNumber,x.sourceLine,x.observedPrice,x.priceBasis,x.currency])).toEqual([[2,8,"1.40",null,null],[3,9,"1.40",null,null]]);
 expect(quoteTableRows({...table,header:["Unit","Price","requested on","Description","Sr. No."]},"file")).toEqual([]);
 expect(quoteTableRows({...table,header:["Unit","Price","Qty","Description","Price"]},"file")).toEqual([]);
 expect(quoteTableRows({...table,rows:[{...table.rows[0],merged:true}]},"file")).toEqual([]);
});
