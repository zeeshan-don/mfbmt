import { describe, expect, it } from "vitest";
import type { ExtractedTable } from "../src/lib/intake/documents-core";
import { readDemandTable } from "../src/lib/intake/procurementTable";

const table = (raw: string): ExtractedTable => ({
  id:"fixture", source:"Original table", page:null, sheet:null, slide:null, units:[], confidence:"HIGH",
  header:["Description","Quantity","Unit"], rows:[{rowNumber:2,cells:["M12 hex bolt DIN 933 A2-70",raw,"PCS"]}],
});

describe("quantity notation from original table cells", () => {
  it("retains original text without interpreting its comma as either grouping or decimal", () => {
    const row=readDemandTable(table("1,250"),true).rows[0];
    expect(row).toMatchObject({ quantity:null, unit:"pcs", quantityMethod:"unresolved", issues:expect.arrayContaining(["quantity_notation_ambiguous"]) });
    expect(row.fields.quantity.value).toBe("1,250");
  });
  it.each([["1250",1250],["1,250.00",1250],["1,250,000",1250000],["12,5",12.5],["1234,567",1234.567],["1234,567 PCS",1234.567]])("reads unambiguous %s", (raw,expected) => {
    expect(readDemandTable(table(raw),true).rows[0].quantity).toBe(expected);
  });
  it("uses the original typed number rather than inferring from displayed workbook punctuation", () => {
    const fixture=table("1,250");
    fixture.workbook={hidden:false,rows:[
      { rowNumber:1,cells:{1:{address:"A1",value:"Description"},2:{address:"B1",value:"Quantity"},3:{address:"C1",value:"Unit"}} },
      { rowNumber:2,cells:{1:{address:"A2",value:"M12 hex bolt DIN 933 A2-70"},2:{address:"B2",value:1250},3:{address:"C2",value:"PCS"}} },
    ]};
    expect(readDemandTable(fixture,true).rows[0]).toMatchObject({quantity:1250,quantityMethod:"numeric",issues:[]});
  });
});