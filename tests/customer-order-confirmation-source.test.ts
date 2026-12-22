import { describe, expect, it } from "vitest";
import { CustomerPurchaseOrderSchema } from "../src/lib/ai/customerPo";
import { exactConfirmationSourceRows } from "../src/lib/orders/customerOrderConfirmationSource";
import type { ExtractedTable } from "../src/lib/intake/documents-core";

const lines = CustomerPurchaseOrderSchema.parse({is_purchase_order:true, po_number:"TEST-PO-1", currency:"AED", lines:[
  {description:"Hex bolt",quantity:5,unit:"pcs",unit_price:3},
]}).lines;
const body = "PO TEST-PO-1\nItem: Hex bolt\nQuantity: 5 pcs\nUnit price: AED 3.00";
const table: ExtractedTable = {id:"source",source:"Email body",page:null,sheet:null,slide:null,confidence:"HIGH",units:[],
  header:["Description","Qty","Unit","Unit price AED"],rows:[{rowNumber:2,cells:["Hex bolt","5","EA","3.00"]}]};
describe("current commercial row confirmation proof",()=>{
  it("binds each source quantity, unit and price to a single body row or a complete HTML table",()=>{
    expect(exactConfirmationSourceRows(body,[],lines,"AED")).toBe(true);
    expect(exactConfirmationSourceRows("",[table],lines,"AED")).toBe(true);
  });
  it.each([
    body.replace("5 pcs","2 pcs"), body.replace("5 pcs","5 sets"), body.replace("AED","USD"),
    body.replace("AED 3.00","AED 2.00"), body.replace("Quantity: 5 pcs","Quantity: 5"),
    body.replace("Quantity: 5 pcs\n",""), body+"\nQuantity: 7 pcs",
    body+"\nItem: Hex nut\nQuantity: 1 pcs\nUnit price: AED 1.00",
  ])("will not infer or overwrite terms that are missing, extra or changed in %s",(source)=>{
    expect(exactConfirmationSourceRows(source,[],lines,"AED")).toBe(false);
  });
  it("rejects ambiguous merged and duplicate rows rather than assuming they are current",()=>{
    expect(exactConfirmationSourceRows("",[{...table,rows:[{...table.rows[0],merged:true}]}],lines,"AED")).toBe(false);
    expect(exactConfirmationSourceRows("",[table,table],lines,"AED")).toBe(false);
    expect(exactConfirmationSourceRows(body+"\n"+body,[],[...lines,...lines],"AED")).toBe(false);
  });
});
