import { expect, it } from "vitest";
import { makeCurrentOfficeQuote } from "./fixtures/supplierOptionOffice";
import { readOfficeOptionTable } from "../src/lib/unattended/sourceOptionsOfficeTable";

const rows:[number,string,number,string,number,string][]=[
 [1,"SS BOLT 16X70",30,"NOS",1.80,"AED"],
 [2,"SS SELF LOCKING NUT M16",50,"NOS",0.85,"AED"],
 [3,"MS TAPPING BOLT FULL THREAD M20X40",50,"NOS",1.46,"AED"],
 [4,"MS NUT&BOLT 20X70",80,"NOS",2.2,"AED"],
 [5,"MS NUT&BOLT 16X60",50,"NOS",1.25,"AED"],
 [6,"MS NUT&BOLT 12X50",50,"NOS",0.93,"AED"],
 [7,"MS NUT&BOLT 18X80",12,"NOS",2.60,"AED"],
];
it.each(["PDF","XLSX"] as const)("reads the exact original %s quote matrix",async format=>{
 const received=await readOfficeOptionTable(await makeCurrentOfficeQuote(format,rows),format);
 expect(received.ok,received.ok?"":received.note).toBe(true);
 if(!received.ok)throw new Error(received.note);
 expect(received.matrix.slice(1)).toEqual(rows.map(r=>r.map(String)));
 expect(received.rows[2].cells[4]).toMatchObject(format==="PDF"?
  {address:"column 5, row 4",value:"1.46"}:{address:"E5",value:1.46});
});
