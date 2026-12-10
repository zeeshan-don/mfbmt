import { describe, expect, it } from "vitest";
import ExcelJS from "exceljs";
import { extractExcel } from "../src/lib/intake/documents-core";
import { readDemandTable } from "../src/lib/intake/procurementTable";
import type { ExtractedTable } from "../src/lib/intake/documents-core";
import type { WorkbookCell, WorkbookRow } from "../src/lib/intake/workbookEvidence";

function workbookTable(sheet: string, sourceRows: Array<{ rowNumber: number; values: Array<string | number | null> }>): ExtractedTable {
  const workbookRows: WorkbookRow[] = sourceRows.map(({ rowNumber, values }) => {
    const cells: Record<number, WorkbookCell> = {};
    values.forEach((value, index) => {
      if (value == null) return;
      cells[index + 1] = {
        address: `${String.fromCharCode(65 + index)}${rowNumber}`,
        value,
      };
    });
    return { rowNumber, cells };
  });
  return {
    id: `fixture:${sheet}`,
    source: "fixture.xlsx",
    page: null,
    sheet,
    slide: null,
    header: [],
    rows: [],
    units: [],
    confidence: "HIGH",
    workbook: { rows: workbookRows, hidden: false },
  };
}

describe("SS MATERIAL workbook layout", () => {
  it("native Excel extraction preserves both size columns in its table and row parser", async () => {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet("Sheet1");
    sheet.addRows([
      ["S. No.", "Material Description ", "End1Size", "End2Size", "Req.  Qty", "Unit"],
      [1, "RED-TEE, BE, ASME B16.9, A420-WPL6, SMLS, S-40 x S-80", 3, 2, 4, "Pcs"],
    ]);
    const buffer = Buffer.from(await workbook.xlsx.writeBuffer());
    const document = await extractExcel(buffer);
    const extracted = document.tables?.[0];

    expect(document.status).toBe("TEXT_OK");
    expect(extracted?.header).toEqual(["S. No.", "Material Description", "End1Size", "End2Size", "Req.  Qty", "Unit"]);
    expect(extracted?.rows).toHaveLength(1);
    const parsed = readDemandTable(extracted!);
    expect(parsed.rows[0].fields.size?.value).toBe(3);
    expect(parsed.rows[0].fields.secondarySize?.value).toBe(2);
    expect(document.text).toContain("3 2");
  });

  it("maps End1Size and End2Size without losing the reducing dimension", () => {
    const table = workbookTable("Sheet1", [
      { rowNumber: 1, values: ["S. No.", "Material Description ", "End1Size", "End2Size", "Req.  Qty", "Unit", null, "UNIT PRICE", "TOTAL", "VENDORS'S REMARKS"] },
      { rowNumber: 2, values: [1, "RED-TEE, BE, ASME B16.9, A420-WPL6, SMLS, S-40", 6, 3, 22, "Pcs", null, null, null, null] },
      { rowNumber: 3, values: [2, "RED-TEE, BE, ASME B16.9, A420-WPL6, SMLS, S-40 x S-80", 3, 2, 4, "Pcs", null, null, null, null] },
    ]);

    const result = readDemandTable(table);
    expect(result.recognized).toBe(true);
    expect(result.rows).toHaveLength(2);
    expect(result.rows[0].fields.size?.value).toBe(6);
    expect(result.rows[0].fields.secondarySize?.value).toBe(3);
    expect(result.rows[1].fields.size?.value).toBe(3);
    expect(result.rows[1].fields.secondarySize?.value).toBe(2);
    expect(result.rows[1].quantity).toBe(4);
    expect(result.rows[1].unit).toBe("pcs");
  });

  it("retains customer-defined columns instead of silently discarding them", () => {
    const table = workbookTable("Manual Valves", [
      { rowNumber: 2, values: ["Sr. No.", "NPS (IN)", "DESCRIPTION", "3-T-0402", "3-T-0452", "MISSING DRAWING", "MTC Certification", "Final QTY"] },
      { rowNumber: 3, values: [1, '3/4"', "GATE VALVE, 800# SW × NPTF, API 602", null, null, 3, 3.2, 3] },
      { rowNumber: 4, values: [2, '2"', "BALL VALVE, API 6D", 1, 1, null, 3.2, 2] },
    ]);

    const result = readDemandTable(table);
    expect(result.recognized).toBe(true);
    expect(result.rows).toHaveLength(2);
    expect(result.rows[0].fields.size?.value).toBe('3/4"');
    expect(result.rows[0].fields.missingDrawing?.value).toBe(3);
    expect(result.rows[0].fields.certification?.value).toBe(3.2);
    expect(result.rows[0].otherFields?.["3-T-0402"]?.value).toBeNull();
    expect(result.rows[1].otherFields?.["3-T-0402"]?.value).toBe(1);
    expect(result.rows[1].otherFields?.["3-T-0452"]?.value).toBe(1);
    // The source workbook has no UOM column. Do not invent EA/pcs.
    expect(result.rows.every((row) => row.unit === null)).toBe(true);
    expect(result.rows.every((row) => row.issues.includes("unit_missing_or_invalid"))).toBe(true);
  });
});
