import ExcelJS from "exceljs";
import {describe,expect,it} from "vitest";
import {boundedBuyerWorkbook} from "../src/lib/procurement/buyerWorkbookCells";
import {extractExcel} from "../src/lib/intake/documents-core";
import {readDemandTable} from "../src/lib/intake/procurementTable";
import {soleBuyerWorkbookCover,standaloneBuyerOriginalFilenameAllowed} from "../src/lib/procurement/buyerOfficeRequestScope";

import {formatRfqQuantity} from "../src/lib/unattended/rfqSpecs";

async function workbook(mutation="valid"){
 const b=new ExcelJS.Workbook(),s=b.addWorksheet("Items");
 s.addRow(["Line","Description","End1Size","End2Size","Required Qty","Unit",null,"Unit Price","Total","Vendor Remarks"]);
 for(let i=1;i<=3;i++)s.addRow([i===1?1:{formula:"A"+i+"+1",result:i},"Fixture reducing fitting "+i,i+2,i+1,i*5,"PCS"]);
 if(mutation==="serial-cross-column")s.getCell("A3").value={formula:"C2+1",result:2};
 if(mutation==="serial-jump")s.getCell("A3").value={formula:"A1+1",result:2};
 if(mutation==="serial-cache")s.getCell("A3").value={formula:"A2+1",result:99};
 if(mutation==="serial-anchor")s.getCell("A2").value={formula:"1",result:1};
 if(mutation==="literal-price")s.getCell("H2").value=1.5;
 if(mutation==="commercial-formula")s.getCell("I2").value={formula:"E2*H2",result:0};
 if(mutation==="vendor-remark")s.getCell("J2").value="Alternative only";
 if(mutation==="qty-formula")s.getCell("E3").value={formula:"E2*2",result:10};
 if(mutation==="qty-zero")s.getCell("E3").value=0;
 if(mutation==="spec-formula")s.getCell("C3").value={formula:"C2+1",result:4};
 if(mutation==="hidden-row")s.getRow(3).hidden=true;
 if(mutation==="hidden-size")s.getColumn(3).hidden=true;
 if(mutation==="merged")s.mergeCells("C2:D2");
 if(mutation==="extra-header")s.insertRow(1,["Special alternative terms"]);
 if(mutation==="mixed-header")s.insertRow(2,[null,"Alternative products",null,null,null,"PCS"]);
 if(mutation==="later-header")s.insertRow(3,["Line","Description","End1Size","End2Size","Required Qty","Unit"]);
 return Buffer.from(await b.xlsx.writeBuffer());
}
describe("Physical workbook demand scope",()=>{
 it("does not turn row 2's actual Unit field into header evidence and accepts verified sequential serial formulas",async()=>{
  const raw=await workbook(),d=readDemandTable((await extractExcel(raw)).tables![0]);
  expect(d.rows).toHaveLength(3);
  expect(d.rows[0].headers.find(h=>h.field==="unit")?.headerCells.map(c=>c.address)).toEqual(["F1"]);
  const proof=await boundedBuyerWorkbook(raw);expect(proof).toHaveLength(3);
  for(const [i,x] of proof!.entries()){
   expect(x.locator.row).toBe(i+2);
   expect(x.fieldAddresses).toEqual(["A"+(i+2),"B"+(i+2)+",C"+(i+2)+",D"+(i+2),"E"+(i+2),"F"+(i+2)]);
   expect(x.cells).toEqual([String(i+1),"Fixture reducing fitting "+(i+1)+" | End1Size: "+(i+3)+" | End2Size: "+(i+2),String((i+1)*5),"PCS"]);
  }
 });
 it.each(["serial-cross-column","serial-jump","serial-cache","serial-anchor","literal-price","commercial-formula","vendor-remark","qty-formula","qty-zero","spec-formula","hidden-row","hidden-size","merged","extra-header","mixed-header","later-header"])("holds unsupported or conflicting %s",async kind=>{
  expect(await boundedBuyerWorkbook(await workbook(kind))).toBeNull();
 });
 it("retains exact numeric precision, rejects unsupported text and only cleans binary tails for RFQ display",async()=>{
  const b=new ExcelJS.Workbook(),s=b.addWorksheet("Items");
  s.addRow(["Line","Description","Required Qty","Unit"]);
  s.addRow([1,"Fixture pipe",421.60999999999984,"M"]);
  s.addRow([2,"Fixture wire",2.123456789012345,"M"]);

  const proof=await boundedBuyerWorkbook(Buffer.from(await b.xlsx.writeBuffer()));expect(proof).toHaveLength(2);
  expect(proof![0].cells[2]).toBe("421.60999999999984");expect(proof![0].sourceQuantityText).toBe(proof![0].cells[2]);
  expect(421.60999999999984).not.toBe(421.6099999999998);
  expect(421.60999999999984).not.toBe(421.61);
  expect(2.123456789012345).not.toBe(2.12345678901235);
  expect(10).not.toBe(10.000000000000002);
  expect(formatRfqQuantity(421.60999999999984)).toBe("421.61");expect(formatRfqQuantity(2.123456789012345)).toBe("2.123456789012345");
  expect(proof![1].cells[2]).toBe("2.123456789012345");expect(proof![1].sourceQuantityText).toBe(proof![1].cells[2]);
  s.addRow([3,"Fixture cable","421.60999999999984","M"]);expect(await boundedBuyerWorkbook(Buffer.from(await b.xlsx.writeBuffer()))).toBeNull();
  expect(proof!.every(r=>/^[a-f0-9]{64}$/.test(r.digest))).toBe(true);
 });
 it("reads a genuinely unit-only physical continuation when it contains no other demand or terms",async()=>{
  const b=new ExcelJS.Workbook(),s=b.addWorksheet("Items");
  s.addRow(["Line","Description","Required Qty"]);s.addRow([null,null,"PCS"]);s.addRow([1,"Fixture bearing",8]);
  const bytes=Buffer.from(await b.xlsx.writeBuffer()),proof=await boundedBuyerWorkbook(bytes);
  expect(proof).toHaveLength(1);expect(proof![0].locator.row).toBe(3);expect(proof![0].cells[2]).toBe("8");expect(proof![0].cells[3]).toBe("pcs");
 });
});
describe("Neutral current sole workbook cover",()=>{
 it.each(["prior_quotation.xlsx","old_quote.xlsx","REFERENCE_MATERIAL.xlsx","purchase_order.xlsx","supplier-offer.xlsx","catalogue_2026.xlsx"])("rejects a reference filename even with underscore separators: %s",name=>expect(standaloneBuyerOriginalFilenameAllowed(name)).toBe(false));
 it.each(["Request.xlsx","RFQ_material.xlsx","Material List (1).xlsx","Customer requirements.xlsx"])("does not reject generic current workbook name %s",name=>expect(standaloneBuyerOriginalFilenameAllowed(name)).toBe(true));
 const base={body:"Dear sir, please quote the following items at your best price",subject:"RFQ for materials",hasQuotedHistory:false,allowDocumentProcessing:true,attachments:[{mediaType:"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"}]};
 it.each([base.body,"Please quote the items at the best price","Kindly quote the products.","Please quote us the lines at your best price"])("accepts a narrow generic current request but does not confer any processing rights: %s",body=>expect(soleBuyerWorkbookCover({...base,body})).toBe(true));
 it.each([
  {...base,body:base.body+"\n1. Additional bolts 5 PCS"},
  {...base,body:"Please quote the items at the best price\n1. Separate demand 5 PCS"},
  {...base,body:"Please quote the items from our previous order"},
  {...base,body:"Please quote the items except row 2."},
  {...base,body:"Do not quote the items."},
  {...base,body:"Please quote the following items except row 2."},
  {...base,body:"Please quote the following items at AED 1.50"},
  {...base,body:"Please quote the following items from a previous offer"},
  {...base,subject:"Previous quotation reference"},
  {...base,subject:"prior_quotation"},
  {...base,subject:"reference_material"},
  {...base,subject:"purchase_order"},
  {...base,subject:"Supplier quotation"},
  {...base,subject:"Purchase order"},
  {...base,hasQuotedHistory:true},{...base,allowDocumentProcessing:false},
  {...base,attachments:[...base.attachments,...base.attachments]},
  {...base,attachments:[{mediaType:"application/pdf"}]},
 ])("refuses another source, conflicting scope or a reference",src=>expect(soleBuyerWorkbookCover(src)).toBeFalsy());
});
