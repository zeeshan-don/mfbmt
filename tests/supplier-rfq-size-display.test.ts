import { describe, expect, it } from "vitest";
import { formatRfqQuantity, rfqLineDescription } from "@/lib/unattended/rfqSpecs";
import { formatRfqSpecification, formatSupplierRfq, provisionalFastenerQuoteFields } from "@/lib/unattended/supplierRfq";

describe("supplier RFQ nominal sizes", () => {
  it.each([
    ["BLD FLG, CL 150, RF, ASME B16.5/SAMSS-011, A350-GR.LF2 CL1", "3"],
    ["SW FLG, CL 150, RF x SW END, ASME B16.5, A350-GR.LF2 CL1, S-80", "3"],
    ["PIPE, ASME B36.10M, ASTM A333 GR.6", "1-1/2"],
    ["ELBOW, SW, ASME B16.11", "3/4"],
    ["GATE VALVE, 800# SW x NPTF, API 602", "3/4"],
  ])("labels the separate source size on %s without changing the number", (description, size) => {
    const source = rfqLineDescription({ description, size });
    expect(source).toContain("Size " + size);
    expect(formatRfqSpecification(source)).toContain("NPS " + size);
  });

  it.each([
    ["EL-90, LR, BE, ASME B16.9/SAMSS-005, A420-WPL6, SMLS, S-40", "3"],
    ["EL-90, LR, CL 3000, SW END, ASME B16.11, A350-GR.LF2 CL1", "1.5"],
  ])("recognizes the sent EL-90 description %s and its source size", (product, size) => {
    expect(formatRfqSpecification(product + " (Size " + size + ")")).toBe(product + " (NPS " + size + ")");
    expect(formatRfqSpecification(product + " (Size " + size + "; Schedule S-40)"))
      .toBe(product + " (NPS " + size + "; Schedule S-40)");
    expect(formatRfqSpecification("EL-90, unknown standard (Size 2)"))
      .toBe("EL-90, unknown standard (Size 2)");
  });

  it("preserves line 26's actual Sockolet pair and preserves alternate schedule suffixes", () => {
    const product = "SOCKOLET, CL 3000, FWE x SW END, MSS SP-97/SAMSS-005, A350-GR.LF2 CL1, S-40";
    expect(formatRfqSpecification(product + " (Size 16 × 1.5 (end 1 × end 2))"))
      .toBe(product + " (NPS 16 × NPS 1.5 (end 1 × end 2))");
    expect(formatRfqSpecification(product + " (Size 16 x 1.5 (end 1 x end 2); Schedule S-40)"))
      .toBe(product + " (NPS 16 x NPS 1.5 (end 1 x end 2); Schedule S-40)");
  });

  it("keeps source End1/End2 order and both schedules for the original reducing tee", () => {
    const description = "RED-TEE, BE, ASME B16.9, A420-WPL6, SMLS, S-40 x S-80";
    const source = rfqLineDescription({ description, size: "3", extractedJson: JSON.stringify({ otherSpecs: { secondarySize: "2" } }) });
    expect(formatRfqSpecification(source)).toBe(description + " (NPS 3 × NPS 2 (end 1 × end 2))");
  });

  it("does not transpose a branch pair or normalize the source decimal notation", () => {
    expect(formatRfqSpecification("SOCKOLET, CL3000, MSS SP-97 (Size 24 × 1.5 (end 1 × end 2); Schedule 80)"))
      .toBe("SOCKOLET, CL3000, MSS SP-97 (NPS 24 × NPS 1.5 (end 1 × end 2); Schedule 80)");
    expect(formatRfqSpecification("Weldolet, MSS SP-97 (Size 0.75 x 12 (end 1 x end 2))"))
      .toBe("Weldolet, MSS SP-97 (NPS 0.75 x NPS 12 (end 1 x end 2))");
  });

  it.each([
    "RED-TEE, ASME B16.9 (Size 76 mm x 50 mm (end 1 x end 2))",
    "RED-TEE, ASME B16.9 (Size 3 x 50 mm (end 1 x end 2))",
    "Blind flange ASME B16.5 DN 80 (Size 3)",
    "Pipe, ASME B36.10M, OD 88.9 (Size 3)",
    "Pipe, ASME B36.10M (Size 3 in)",
    "BLD FLG per ASME B16.5 (Size 88.9)",
    "Blind flange (Size 3)",
    "Sheet ASME B16.5 (Size 3)",
    "Tube (Size 3)",
    "RED-TEE, ASME B16.9, 3 x 2, S-40",
  ])("leaves explicit units, diameters, and unproven sizes untouched: %s", (source) => {
    expect(formatRfqSpecification(source)).toBe(source);
  });
});

describe("supplier RFQ provisional fastener proposals", () => {
  it("names missing options only when a meaningful provisional quote is allowed and commitment still needs approval",()=>{
    const spec={type:"HEX_BOLT",diameter:"M24",threadSeries:"METRIC_COARSE",lengthMm:150};
    const fields=provisionalFastenerQuoteFields(JSON.stringify(spec),true);
    expect(fields).toEqual(["material","propertyClass","finish"]);
    expect(provisionalFastenerQuoteFields(JSON.stringify(spec),false)).toEqual([]);
    expect(provisionalFastenerQuoteFields(JSON.stringify({...spec,lengthMm:null}),true)).toEqual([]);
    expect(provisionalFastenerQuoteFields(JSON.stringify({...spec,material:"CARBON_STEEL",propertyClass:"8.8"}),true)).toEqual([]);
    expect(provisionalFastenerQuoteFields(JSON.stringify({...spec,finish:"ZINC_PLATED"}),true)).toEqual(["material","propertyClass"]);
    const quote=formatSupplierRfq({enquiryPublicRef:"TEST",correlationToken:"synthetic",amendment:false,
      lines:[{lineNo:1,description:"Hex bolt M24 x 150",quantity:1,unit:"pcs",provisionalQuoteFields:fields},
        {lineNo:2,description:"Gate valve",quantity:1,unit:"pcs"}]});
    for(const content of [quote.body,quote.html]){
      expect(content).toContain("Line 1: Still to be confirmed: material, strength grade, finish.");
      expect(content).toContain("For quotation only");
      expect(content).toContain("No substitution or order is authorized.");
      expect(content).not.toContain("Line 2: Still to be confirmed");
    }
  });
});

describe("supplier RFQ display quantities", () => {
  it("removes the observed line 14 floating tail in plain text and HTML", () => {
    const rfq = formatSupplierRfq({
      enquiryPublicRef: "ENQ-2026-0001",
      correlationToken: "abcdef0123456789",
      amendment: false,
      lines: [{ lineNo: 14, description: "PIPE, ASME B36.10M (Size 6)", quantity: 168.9099999999997, unit: "m" }],
    });
    expect(rfq.body).toContain("Line 14 | PIPE, ASME B36.10M (NPS 6) | Qty 168.91 m");
    expect(rfq.html).toContain(">168.91 m</td>");
    expect(rfq.body).not.toContain("168.9099999999997");
  });

  it("keeps real precision, tiny values, whole numbers, and meaningful shortages", () => {
    expect(formatRfqQuantity(1.234567890123456)).toBe("1.234567890123456");
    expect(formatRfqQuantity(168.91234567)).toBe("168.91234567");
    expect(formatRfqQuantity(0.000000125)).toBe("1.25e-7");
    expect(formatRfqQuantity(18)).toBe("18");
    expect(formatRfqQuantity(168.9, 168.91)).toBe("168.9");
    expect(formatRfqQuantity(0.30000000000000004)).toBe("0.3");
    expect(formatRfqQuantity(2.000000000000005, 2.000000000000005)).toBe("2.000000000000005");
  });
});
