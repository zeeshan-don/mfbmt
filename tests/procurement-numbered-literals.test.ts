import {describe,expect,it} from "vitest";
import {parseLineItems} from "../src/lib/ai/extract";

const rows=[
 ["SS BOLT 16X70",30],["SS SELF LOCKING NUT M16",50],["MS TAPPING BOLT FULL THREAD M20X40",50],
 ["MS NUT&BOLT 20X70",80],["MS NUT&BOLT 16X60",50],["MS NUT&BOLT 12X50",50],["MS NUT&BOLT 18X80",12]
] as const;
describe("fallback preserves literal numbered procurement rows",()=>{
 it.each([".",". ",")",") "])("does not misread enumerators as demand, %s",delimiter=>{
  const message="DEAR SIR,\n\nPLEASE QUOTE U SBETS PRICE FOR THE FOLLOWING ITEM.\n\n"+rows.map(([d,q],i)=>(i+1)+delimiter+d+"-"+q+"NOS").join("\n\n");
  const items=parseLineItems(message,"message");
  expect(items.map(v=>[v.description,v.quantity,v.unit?.toLowerCase()])).toEqual(rows.map(([d,q])=>[d,q,"nos"]));
 });
 it("does not interpret a decimal dimension or list marker as requested quantity, or merge repeated rows",()=>{
  const items=parseLineItems("1. GASKET 1.5 INCH-2.5KG\n2. GASKET 1.5 INCH-2.5KG","message");
  expect(items.map(v=>[v.description,v.quantity,v.unit?.toLowerCase()])).toEqual([["GASKET 1.5 INCH",2.5,"kg"],["GASKET 1.5 INCH",2.5,"kg"]]);
 });
});
