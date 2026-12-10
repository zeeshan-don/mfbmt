import { describe, expect, it } from "vitest";
import fs from "node:fs";
import { extractExcel } from "../src/lib/intake/documents-core";
import { tableItems, finalizeItems } from "../src/lib/ai/extract";

const WORKBOOK = "C:/Users/mazee/Downloads/SS MATERIAL.xlsx";

describe("SS MATERIAL ingestion", () => {
  it("preserves all 47 source rows and structured attributes", async () => {
    if (!fs.existsSync(WORKBOOK)) return;
    const buf = fs.readFileSync(WORKBOOK);
    const doc = await extractExcel(buf);
    const table = doc.tables![0];
    expect(table.rows.length).toBe(47);
    const items = finalizeItems(tableItems(table, "SS MATERIAL.xlsx"));
    expect(items.length).toBe(47);
    // End1Size preserved
    expect(items[0].size).toBe("3");
    // End2Size preserved for reducing tee
    const red = items.find((i) => /RED-TEE.*S-40 x S-80/i.test(i.description));
    expect(red?.size).toBe("3");
    expect(red?.otherSpecs?.secondarySize).toBe("2");
    // fractional quantity preserved
    const frac = items.find((i) => i.quantity === 421.61 || i.quantity === 421.60999999999984);
    expect(frac).toBeTruthy();
    // units preserved
    expect(new Set(items.map((i) => i.unit))).toContain("m");
    // pipes classified consistently
    expect(items.filter((i) => /^PIPE,/i.test(i.description)).every((i) => i.category === "Pipes & Tubing")).toBe(true);
    // every row has provenance
    expect(items.every((i) => typeof i.sourceRef === "string" && i.sourceRef.includes("row"))).toBe(true);
    // distinct source rows not merged
    const descCounts = new Map<string, number>();
    for (const i of items) descCounts.set(i.description, (descCounts.get(i.description) ?? 0) + 1);
    const dupDesc = [...descCounts.entries()].find(([, c]) => c > 1);
    expect(dupDesc).toBeTruthy();
  });

  it("derives pipe outside diameter and wall thickness from ASME B36.10M", async () => {
    if (!fs.existsSync(WORKBOOK)) return;
    const doc = await extractExcel(fs.readFileSync(WORKBOOK));
    const items = finalizeItems(tableItems(doc.tables![0], "SS MATERIAL.xlsx"), { industrial: true });
    const sixInch = items.find((i) => /^PIPE, BE/i.test(i.description) && i.size === "6");
    expect(sixInch?.industrialSpec?.attributes.outsideDiameter).toBe("168.3 mm");
    expect(sixInch?.industrialSpec?.attributes.wallThickness).toBe("7.11 mm");
    expect(sixInch?.missingFields).not.toContain("Outside diameter");
    expect(sixInch?.missingFields).not.toContain("Wall thickness");
  });
});