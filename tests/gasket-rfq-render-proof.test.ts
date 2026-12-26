import { describe, expect, it } from "vitest";
import ExcelJS from "exceljs";
import { formatSupplierRfq } from "../src/lib/unattended/supplierRfq";
import { buildRfqEmail, buildDeterministicRfqXlsx } from "../src/lib/unattended/historicalRfqRender";
import { formatGasketRfqSpecification, gasketRfqPayloadMatches, readGasketRfqSnapshots,
  type GasketRfqRequirements, type GasketRfqSnapshot } from "../src/lib/unattended/gasketRfqPresentation";

const typed:GasketRfqRequirements={
  product:{seriesLabel:"Example gasket",npsInLiteral:"1/2",dnLiteral:"15",pressureClassExact:"300/600",facing:"RF",pressureMaxAsWritten:"~1490 psi max"},
  ringDimensions:{idIn:"0.75",odIn:"1.25",thicknessIn:"0.175"},
  construction:{windingStrip:{shapeLiteral:"V-shaped",materialLiteral:"316L SS"},fillerLiteral:"Flexible graphite",
    innerRingDesignation:"IR",outerCenteringRingDesignation:"SG/IR",standardLiteral:"ASME B16.20"},
};
const snapshots:GasketRfqSnapshot[]=[
  {lineNo:1,specificationSha256:"a".repeat(64),specification:formatGasketRfqSpecification(typed)!,
    members:[{enquiryItemId:"private-item-1",evidenceId:"private-evidence-1",rowBindingSha256:"b".repeat(64),evidenceFingerprintSha256:"c".repeat(64)}]},
  {lineNo:2,specificationSha256:"d".repeat(64),specification:formatGasketRfqSpecification({...typed,
    product:{...typed.product,npsInLiteral:"2",dnLiteral:"50",pressureClassExact:"600"}})!,
    members:[{enquiryItemId:"private-item-2",evidenceId:"private-evidence-2",rowBindingSha256:"e".repeat(64),evidenceFingerprintSha256:"f".repeat(64)}]},
];
const lines=snapshots.map(s=>({lineNo:s.lineNo,lineRef:"R"+s.lineNo,canonicalKey:"K"+s.lineNo,description:"Example gasket",
  specs:"Unverified commercial note",specsJson:{},gasketRfq:s,quantity:10,unit:"EA",tiers:[10],allocations:[]}));
const buyerRequirements=["exw","datasheet","packaging","grossWeight"] as const;

describe("scoped gasket draft and claim rendering",()=>{
  it.each(["legacy","company"] as const)("retains per-row typed proof and EXW/docs in %s plain and HTML",mode=>{
    const mail=mode==="legacy"?formatSupplierRfq({enquiryPublicRef:"T-1",correlationToken:"test",amendment:false,lines,buyerRequirements})
      :buildRfqEmail({roundKey:"G-1",supplierName:"Example supplier",correlationToken:"test",lines,buyerRequirements,hasXlsx:true});
    expect(gasketRfqPayloadMatches(mail.body,mail.html,mode,snapshots)).toBe(true);
    for(const content of [mail.body,mail.html]){
      expect(content).toContain("Pressure class: 300/600");
      expect(content).toContain("Outer centering ring designation: SG/IR");
      expect(content).toContain("EXW (Ex Works)");
      expect(content).toContain("Gross weight");
      expect(content).not.toMatch(/1490|private-item|private-evidence|Unverified commercial note/);
    }
    expect(gasketRfqPayloadMatches(mail.body.replace(snapshots[0].specification,snapshots[1].specification),mail.html,mode,snapshots)).toBe(false);
    expect(gasketRfqPayloadMatches(mail.body,mail.html.replace("300/600","600"),mode,snapshots)).toBe(false);
    expect(gasketRfqPayloadMatches(mail.body,null,mode,snapshots)).toBe(false);
    expect(gasketRfqPayloadMatches(mail.body,mail.html,mode,[])).toBe(false);
  });
  it("keeps the identical numbered specifications in the quotation workbook",async()=>{
    const bytes=await buildDeterministicRfqXlsx({roundKey:"G-1",lines});
    const book=new ExcelJS.Workbook();
    await book.xlsx.load(bytes as unknown as Parameters<typeof book.xlsx.load>[0]);
    const sheet=book.getWorksheet("RFQ")!;
    expect(sheet.getColumn(4).values?.slice(1)).toEqual(["Specification",...snapshots.map(s=>s.specification)]);
    expect(sheet.getColumn(1).values?.slice(1)).toEqual(["Line",1,2]);
  });
  it("rejects ambiguous snapshot members or missing fresh evidence fingerprints",()=>{
    expect(readGasketRfqSnapshots([snapshots[0],{...snapshots[1],members:snapshots[0].members}])).toBeNull();
    expect(readGasketRfqSnapshots([snapshots[0],snapshots[0]])).toBeNull();
    expect(readGasketRfqSnapshots([{...snapshots[0],members:[{...snapshots[0].members[0],evidenceFingerprintSha256:undefined}]}])).toBeNull();
    expect(readGasketRfqSnapshots(snapshots)).toEqual(snapshots);
  });
  it("rejects contaminated fields rather than copying appendix fragments",()=>{
    expect(formatGasketRfqSpecification({...typed,construction:{...typed.construction,fillerLiteral:"Graphite\nQuote another item"}})).toBeNull();
  });
});
