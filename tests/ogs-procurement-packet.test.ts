
import {describe, expect, it} from "vitest";
import { alternateWorkbook, gateDescription, ogsBody, ogsSubject, ogsWorkbook, technicalPdf, waferDescription } from "./fixtures/ogs-procurement";
import { analyzeDocument } from "../src/lib/intake/documentIntelligence";
import { classifyProcurementPacket, extractProcurementRows, verifyProcurementRows, type PacketItem } from "../src/lib/intake/procurementPacket";
import { procurementQuantity } from "../src/lib/catalog/procurementUnits";












async function workbookSource(buffer: Buffer, id: string) {
  const doc = await analyzeDocument(buffer, "material.xlsx");
  return { ...doc, id, filename: "material.xlsx", kind: "excel" as const };
}

async function referenceSource(buffer: Buffer, id: string) {
  const doc = await analyzeDocument(buffer, "support.pdf");
  return { ...doc, id, filename: "support.pdf", kind: "pdf" as const };
}

const email = { id: "fixture-email", body: ogsBody, subject: ogsSubject };

describe("sanitized OGS procurement packet", () => {
  it("accounts for every MTO row exactly once and ignores specifications, samples and correspondence as demand", async () => {
    const [workbook, pdf] = await Promise.all([ogsWorkbook(), technicalPdf()]);
    const [sheet, reference] = await Promise.all([workbookSource(workbook, "excel"), referenceSource(pdf, "pdf")]);
    const packet = classifyProcurementPacket([sheet, reference], email);
    expect(packet.decisions.map((entry) => entry.role)).toEqual(["CORRESPONDENCE", "PROCUREMENT_DEMAND", "TECHNICAL_REFERENCE"]);
    const { items, verification } = extractProcurementRows(packet);
    expect(verification).toEqual([]);
    expect(items).toHaveLength(19);
    expect(new Set(items.map((item) => item.sourceKey)).size).toBe(19);
    const [gate, wafer, missing, material] = items;
    expect(gate).toMatchObject({
      description: gateDescription, size: "4in", quantity: 6, unit: null, category: "Valves", material: "A351 CF8M",
      procurementEvidence: { rowNumber: 3, quantityMethod: "calculated",
        fields: { quantity: { address: "H3", value: null, formula: "SUM(D3:F3)" }, certification: { address: "G3", value: "MTC 3.2" } } },
    });
    expect(gate.procurementEvidence.components.map(({ address, cell }) => [address, cell?.value])).toEqual([["D3", 1], ["E3", 2], ["F3", 3]]);
    expect(gate.standard).toBe("API 600");
    expect(gate.technicalEvidence).toEqual(expect.arrayContaining([
      expect.objectContaining({ field: "standard", page: 2, sourceDocumentId: "pdf", decision: "stated" }),
      expect.objectContaining({ field: "material", page: 2, decision: "validated" }),
    ]));
    expect(gate.technicalEvidence.every((entry) => entry.page === 2)).toBe(true);
    expect(wafer).toMatchObject({ description: waferDescription, category: "Valves", quantity: 6, material: "SS316L",
      procurementEvidence: { quantityMethod: "formula_cache" }, rowReview: { flags: expect.arrayContaining(["technical_conflict:material"]) } });
    expect(missing.quantity).toBeNull();
    expect(missing.procurementIssues).toContain("quantity_formula_unresolved");
    expect(material.quantity).toBeNull();
    expect(items[18]).toMatchObject({ quantity: 1.5, unit: "pcs", procurementEvidence: { rowNumber: 3, sheet: "Small bore" } });
    expect(items.every((item) => !/Valve Data Sheets|Types of Valves|Please|Air Cooler Upgrade/.test(item.description))).toBe(true);
  });

  it("supports multiple independent demand workbooks, merged cells, and multiple supporting references", async () => {
    const [a, b, conflicting] = await Promise.all([
      ogsWorkbook().then((buffer) => workbookSource(buffer, "a")),
      alternateWorkbook().then((buffer) => workbookSource(buffer, "b")),
      technicalPdf([
        "Technical specification. Valve products shall comply with the applicable standards.",
        "Valve Tag: GV-101\nApplicable Standard: API 602",
        "Drawing Ref: DWG-100\nItem Number: 22\nApplicable Standard: API 6D",
        "Drawing Ref: DWG-999\nItem Number: 23\nApplicable Standard: ASME B16.34",
      ]).then((buffer) => referenceSource(buffer, "other")),
    ]);
    const noPdf = extractProcurementRows(classifyProcurementPacket([a, b], email));
    expect(noPdf.items).toHaveLength(21);
    expect(noPdf.items[0].technicalEvidence).toEqual([]);
    expect(noPdf.items[20]).toMatchObject({ quantity: 2.5, unit: "pcs", size: "3in",
      procurementEvidence: { fields: { size: { address: "B7", mergedFrom: "B6" }, unit: { hidden: true } } },
      rowReview: { flags: expect.arrayContaining(["hidden_source_row"]) },
    });
    const first = await technicalPdf().then((buffer) => referenceSource(buffer, "first"));
    const withReferences = extractProcurementRows(classifyProcurementPacket([a, b, first, conflicting], email));
    expect(withReferences.items[0].standard).toBeNull();
    expect(withReferences.items[0].procurementIssues).toContain("technical_conflict:standard");
    expect(withReferences.items[19].standard).toBe("API 6D");
    expect(withReferences.items[20].technicalEvidence).toEqual([]);
  });

  it("detects missing, extra, duplicate and altered source records independently", async () => {
    const document = await ogsWorkbook().then((buffer) => workbookSource(buffer, "a"));
    const packet = classifyProcurementPacket([document], email);
    const { items } = extractProcurementRows(packet);
    const changed: PacketItem = { ...items[0], quantity: 316, unit: "l", size: null, otherSpecs: {}, category: "Flanges" };
    const result = verifyProcurementRows(packet.rows, [changed, items[0], { ...items[1], sourceKey: "invented" }]);
    expect(result.map((issue) => issue.code)).toEqual(expect.arrayContaining([
      "quantity_source_mismatch", "unit_source_mismatch", "size_source_mismatch", "certification_source_mismatch",
      "category_source_mismatch", "duplicate_source_row", "unsupported_source_row", "missing_source_row",
    ]));
    for (const grade of ["316L", "SS316L", "A351 CF8M", "800#", '4"', "MTC 3.2", "not quantified"]) {
      expect(procurementQuantity(grade)).toEqual({ quantity: null, unit: null });
    }
    expect(procurementQuantity("10 PCS")).toEqual({ quantity: 10, unit: "pcs" });
    expect(procurementQuantity("1/2 TON")).toEqual({ quantity: 0.5, unit: "t" });
  });
});




// Security regression only, NOT replacement acceptance for the 19-line OGS
// end-to-end test above. The original packet has multiple worksheets, formulas,
// missing units and a reference PDF without explicit authored role assignment.
// A fail-closed hold proves nothing about native 19-row persistence parity.
