import { describe, expect, it } from "vitest";
import { bodyCatalogueCapabilityMatches, bodyCatalogueSearchQueries, readBodyCatalogueIdentity } from "../src/lib/sourcing/bodyCatalogueIdentity";
import { canonicalKeyForItem } from "../src/lib/sourcing/consolidation";

const enquiry = JSON.stringify({procurement:{
  bodyVerification:{method:"original_body_cells",scope:"source_body_rows_only",completeBody:true,spans:[{from:4,to:7}]},
  roles:[{sourceDocumentId:"message-1",role:"PROCUREMENT_DEMAND",decision:"EXTRACT_ROWS"}],
}});
const item = (maker="Northwind Pumps", part="AA-123.4") => ({
  description:"Interstage seal kit", sourceRef:"Email body row 4", unit:"kit",
  extractedJson:JSON.stringify({messageId:"message-1",procurementEvidence:{
    sourceDocumentId:"message-1",rowNumber:4,fields:{
      description:{address:"column 3, row 4",value:"Interstage seal kit"},partNumber:{address:"column 2, row 4",value:part},
    },otherFields:{Manufacturer:{address:"column 1, row 4",value:maker}},
  }}),
});

describe("body-authored catalogue identity",()=>{
  it("keeps the whole exact part number in search and the RFQ grouping spec",()=>{
    const source=item(), identity=readBodyCatalogueIdentity(source,enquiry)!;
    expect(identity).toEqual({makerLabel:"Northwind Pumps",makers:["Northwind Pumps"],partNumber:"AA-123.4"});
    expect(bodyCatalogueSearchQueries(identity,"UAE",1)).toEqual(['Northwind Pumps "AA-123.4" supplier UAE']);
    const {key,spec}=canonicalKeyForItem({...source,verifiedBodyCatalogueIdentity:identity});
    expect([spec.manufacturer,spec.partNumber]).toEqual(["Northwind Pumps","AA-123.4"]);
    expect(key).not.toBe(canonicalKeyForItem({...source,verifiedBodyCatalogueIdentity:{...identity,partNumber:"AA/123.4"}}).key);
  });
  it.each([
    ["Northwind Pumps; manufacturer part number AA-123.4.",true],
    ["Northwind Pumps; manufacturer part number AA-123.40",false],
    ["Northwind Pumps; manufacturer part number AA-123.4.B",false],
    ["Northwind Pumps; manufacturer part number XX/AA-123.4",false],
    ["Northwind Pumps; manufacturer part number AA/123.4",false],
    ["Northwind Pumps; general seal kit",false],
    ["Northwind Pumps; seal kit YY-001\nOther Pumps; part number AA-123.4",false],
    ["Northwind Pumps; seal kit YY-001; Other Pumps; part number AA-123.4",false],
    ["Manufacturer: Northwind Pumps; Part Number: AA-123.4",true],
    ["P/N AA-123.4; Manufacturer: Northwind Pumps",true],
    ["Other Pumps; manufacturer part number AA-123.4",false],
    ["Northwind Pumps; contact page " + "-".repeat(155) + " AA-123.4",false],
  ])("checks exact near-by model and maker in %s", (capability,expected)=>{
    expect(bodyCatalogueCapabilityMatches(readBodyCatalogueIdentity(item(),enquiry)!,capability)).toBe(expected);
  });
  it("retains an explicit alternative list and qualifies only a stated maker",()=>{
    const id=readBodyCatalogueIdentity(item("Northwind Pumps / Southwind Engineering"),enquiry)!;
    expect(id.makerLabel).toBe("Northwind Pumps / Southwind Engineering");
    expect(id.makers).toEqual(["Northwind Pumps","Southwind Engineering"]);
    expect(bodyCatalogueCapabilityMatches(id,"Southwind Engineering AA-123.4")).toBe(true);
    expect(bodyCatalogueCapabilityMatches(id,"Westwind Engineering AA-123.4")).toBe(false);
  });
  it("does not turn a pending manufacturer into a generic exact match",()=>{
    const identity=readBodyCatalogueIdentity(item("TBC"),enquiry)!;
    expect(identity.makers).toEqual([]);
    expect(bodyCatalogueSearchQueries(identity,"UAE",3)).toEqual([]);
    expect(bodyCatalogueCapabilityMatches(identity,"TBC: AA-123.4")).toBe(false);
  });
  it("never borrows identity from a different row, historical message, or edited description",()=>{
    const source=item();
    expect(readBodyCatalogueIdentity({...source,extractedJson:source.extractedJson.replace("column 2, row 4","column 2, row 5")},enquiry)).toBeNull();
    expect(readBodyCatalogueIdentity(source,enquiry.replace("message-1","old-message"))).toBeNull();
    expect(readBodyCatalogueIdentity({...source,description:"Different seal kit"},enquiry)).toBeNull();
    expect(readBodyCatalogueIdentity(source,enquiry.replace('"completeBody":true','"completeBody":false'))).toBeNull();
  });
});