import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { evaluateUnassignedVisualTableEvidence, evaluateVisualTableEvidence, readOrderedVisualCells, type VisualTableOcrPass } from "../src/lib/intake/visualTableEvidence";

const source = new Uint8Array([3, 7, 11, 29]);
const heading = "level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext";
type Mutation = { xOffset?: number; changed?: [string, string]; extraHeader?: string; wrongUnit?: string; footer?: boolean };
function tsv(options: Mutation = {}): string {
  const { xOffset = 0, changed, extraHeader, wrongUnit, footer } = options;
  const lines = [
    heading,
    "1\t1\t0\t0\t0\t0\t0\t0\t1000\t460\t-1\t",
  ];
  const row = (top: number, cells: readonly [string, number, number][]) => {
    for (const [i, [text, left, width]] of cells.entries()) {
      const value = changed?.[0] === text ? changed[1] : text;
      lines.push(["5", "1", "1", "1", "1", String(i + 1), String(left + xOffset), String(top), String(width), "19", "91", value].join("\t"));
    }
  };
  row(42, [["Description", 90, 96], ["Required", 490, 70], ["By", 565, 18], ["Quantity", 693, 70], ["Project", 842, 60], ...(extraHeader ? [[extraHeader, 923, 49] as [string, number, number]] : [])]);
  row(106, [["Stainless", 90, 68], ["connector", 166, 72], ["23-11-2031", 490, 90], [wrongUnit ?? "EA", 680, 19], ["23", 748, 20], ["10243", 842, 40]]);
  row(130, [["with", 90, 28], ["washer", 126, 55]]);
  row(166, [["Stainless", 90, 68], ["connector", 166, 72], ["23-11-2031", 490, 90], ["EA", 680, 19], ["23", 748, 20], ["10243", 842, 40]]);
  row(190, [["with", 90, 28], ["washer", 126, 55]]);
  if (footer) row(250, [["Subtotal", 601, 61], ["46", 748, 20]]);
  return lines.join("\n");
}
function two(first = tsv(), second = tsv({ xOffset: 1 })): VisualTableOcrPass[] {
  return [{ profile: "sparse-lanczos", tsv: first }, { profile: "sparse-lanczos-binarized", tsv: second }];
}

describe("evidence-only boxed OCR reader", () => {
  it("aligns date/project away from demand, keeps wrap lines and preserves duplicate-looking rows", () => {
    const result = evaluateVisualTableEvidence(source, "BUYER_RFQ_DEMAND_TABLE", two());
    expect(result).toMatchObject({
      status: "evidence-only",
      sourceSha256: createHash("sha256").update(source).digest("hex"),
      rows: [
        { row: 1, description: "Stainless connector with washer", quantityLiteral: "23", unitLiteral: "EA" },
        { row: 2, description: "Stainless connector with washer", quantityLiteral: "23", unitLiteral: "EA" },
      ],
    });
  });
  it("never accepts an issued quote or an unverified role regardless of OCR agreement", () => {
    for (const role of ["ISSUED_QUOTE", "UNKNOWN"] as const) expect(evaluateVisualTableEvidence(source, role, two())).toEqual({ status: "held", reason: "UNVERIFIED_DEMAND_ROLE" });
  });
  it("rejects even a misrouted quote table with a Price column", () => {
    expect(evaluateVisualTableEvidence(source, "BUYER_RFQ_DEMAND_TABLE", two(tsv({ extraHeader: "Price" }), tsv({ extraHeader: "Price", xOffset: 1 })))).toEqual({ status: "held", reason: "UNPROVEN_TABLE_LAYOUT" });
  });
  it("rejects descriptions, quantities, or units that differ across passes", () => {
    for (const changed of [["washer", "bracket"], ["23", "28"], ["EA", "PCS"]] as const) {
      expect(evaluateVisualTableEvidence(source, "BUYER_RFQ_DEMAND_TABLE", two(tsv(), tsv({ xOffset: 1, changed: [changed[0], changed[1]] })))).toEqual({ status: "held", reason: "READS_DISAGREE" });
    }
  });
  it("does not create a partial proof from missing units, a footer, or a repeated raw read", () => {
    for (const bad of [two(tsv({ wrongUnit: "SKU" })), two(tsv({ footer: true })), two(tsv(), tsv())]) {
      expect(evaluateVisualTableEvidence(source, "BUYER_RFQ_DEMAND_TABLE", bad)).toEqual({ status: "held", reason: "UNPROVEN_TABLE_LAYOUT" });
    }
  });
  it("requires layout and source geometry and rejects logo-like text", () => {
    const logo = [heading, "1\t1\t0\t0\t0\t0\t0\t0\t1000\t460\t-1\t", "5\t1\t1\t1\t1\t1\t200\t90\t180\t60\t94\tWORKSHOP"].join("\n");
    expect(evaluateVisualTableEvidence(source, "BUYER_RFQ_DEMAND_TABLE", two(logo, logo.replace("200", "201")))).toEqual({ status: "held", reason: "UNPROVEN_TABLE_LAYOUT" });
    expect(evaluateVisualTableEvidence(source, "BUYER_RFQ_DEMAND_TABLE", two(tsv(), tsv({ xOffset: 52 })))).toEqual({ status: "held", reason: "READS_DISAGREE" });
  });
});

describe("local unassigned visual evidence", () => {
  // Real PNG container to exercise exact-byte receipt fencing. OCR cells are
  // synthetic unit-test inputs, not measurements from this one-pixel image.
  const original = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAADUlEQVR4AQECAP3/AAAAAgABfgUN0gAAAABJRU5ErkJggg==", "base64");
  const receipt = {
    sha256: createHash("sha256").update(original).digest("hex"),
    byteLength: original.byteLength,
    width: 1,
    height: 1,
    originalFrameCount: 1,
  };
  const input = {
    mode: "local-ocr-rehearsal" as const,
    context: "CURRENT_BUYER_REQUEST" as const,
    original,
    receipt,
    passes: two(),
  };
  it("keeps agreed original-linked rows unassigned and out of sourcing", () => {
    expect(evaluateUnassignedVisualTableEvidence(input)).toMatchObject({
      status: "unassigned",
      assignment: "UNVERIFIED",
      eligibleForSourcing: false,
      sourceSha256: receipt.sha256,
      rows: [{ row: 1, quantityLiteral: "23", unitLiteral: "EA" }, { row: 2, quantityLiteral: "23", unitLiteral: "EA" }],
    });
  });
  it("requires the context to be a current buyer request, not a quote or unknown", () => {
    for (const context of ["ISSUED_QUOTE", "UNKNOWN"] as const) {
      expect(evaluateUnassignedVisualTableEvidence({ ...input, context })).toEqual({ status: "held", reason: "UNVERIFIED_CONTEXT" });
    }
  });
  it("holds a malformed companion or unproven original frame even if decoded evidence looks readable", () => {
    const withTail = Buffer.concat([original, Buffer.from("stray-trailer")]);
    const tailReceipt = {
      ...receipt,
      sha256: createHash("sha256").update(withTail).digest("hex"),
      byteLength: withTail.byteLength,
    };
    for (const variant of [
      { original: withTail, receipt: tailReceipt },
      { original, receipt: { ...receipt, originalFrameCount: null } },
      { original, receipt: { ...receipt, originalFrameCount: 2 } },
      { original, receipt: { ...receipt, width: 2 } },
      { original, receipt: { ...receipt, sha256: "bad-receipt" } },
    ]) expect(evaluateUnassignedVisualTableEvidence({ ...input, ...variant })).toEqual({ status: "held", reason: "SOURCE_INTEGRITY_UNPROVEN" });
  });
});


describe("strict ordered visual cells",()=>{
  function guardedTsv(changes:{dx?:number;change?:[string,string];score?:number;extra?:boolean}={}){
    const head=heading+"\n1\t1\t0\t0\t0\t0\t0\t0\t1000\t460\t-1";
    const cells:Array<Array<[string,number,number]>>=[
      [["Line",10,32],["Description",120,106],["Qty",600,32],["Unit",800,40]],
      [["1",12,14],["Hex",121,37],["Bolt",166,43],["26",602,23],["PCS",803,34]],
      [["2",12,14],["Hex",121,37],["Nut",166,43],["30",602,23],["PCS",803,34]],
    ];
    if(changes.extra)cells.push([["Total",121,43],["56",604,23]]);
    return [head,...cells.flatMap((row,i)=>row.map(([text,left,w],j)=>
      ["5","1","1","1",i+1,j+1,left+(changes.dx??0),42+i*85,w,22,text==="Bolt"?(changes.score??95):95,
        changes.change?.[0]===text?changes.change[1]:text].join("\t")))].join("\n");
  }
  it("retains exact ordered slots and rejects mismatches, unread rows, wrong geometry and a footer",()=>{
    const pass=guardedTsv();
    expect(readOrderedVisualCells(two(pass,guardedTsv({dx:1})),2,250,115)?.rows.map(x=>x.cells)).toEqual([
      ["1","Hex Bolt","26","PCS"],["2","Hex Nut","30","PCS"]]);
    for(const changed of [{dx:1,change:["26","28"] as [string,string]}, {dx:1,score:87},{dx:1,extra:true},{dx:55},
      {dx:1,change:["2","3"] as [string,string]}]){
      expect(readOrderedVisualCells(two(pass,guardedTsv(changed)),2,250,115)).toBeNull();
    }
    expect(readOrderedVisualCells(two(pass,guardedTsv({dx:1})),3,250,115)).toBeNull();
  });
});
