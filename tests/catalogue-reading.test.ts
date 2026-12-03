import { describe, expect, it } from "vitest";
import {
  classifyTableHeaderDetailed,
  finalizeItems,
  imageReferences,
  tableItems,
  type SourceDocument,
} from "../src/lib/ai/extract";
import { coerceVisionAttributes, normalizeTranscription } from "../src/lib/ai/visionTranscription";
import { evaluateFastenerReadiness, quoteBlockingMessage } from "../src/lib/fasteners/requirements";
import { parseFastenerSpec } from "../src/lib/fasteners/spec";
import { catalogueProductsFromItems } from "../src/lib/catalog/catalogue";
import type { ExtractedTable } from "../src/lib/intake/documents-core";

function table(header: string[], rows: string[][]): ExtractedTable {
  return {
    id: "t1",
    source: "hamza.pdf",
    page: 4,
    sheet: null,
    slide: null,
    header,
    rows: rows.map((cells, index) => ({ rowNumber: index + 1, cells })),
    units: [],
    confidence: "HIGH",
  };
}

describe("composite catalogue headers", () => {
  it("recognises the description half of a composite heading", () => {
    const reading = classifyTableHeaderDetailed("Description / Size");
    expect(reading.column).toBe("description");
    expect(reading.attributes).toContain("description");
    expect(reading.attributes).toContain("size");
  });

  it("recognises grouped attribute headings instead of ignoring them", () => {
    expect(classifyTableHeaderDetailed("Type / Finish").column).toBe("finish");
    expect(classifyTableHeaderDetailed("Type / Finish").attributes).toContain("finish");
    expect(classifyTableHeaderDetailed("Quality / Grade").column).toBe("grade");
    expect(classifyTableHeaderDetailed("Quality / Grade").attributes).toContain("propertyClass");
    expect(classifyTableHeaderDetailed("Material / Finish").attributes).toEqual(
      expect.arrayContaining(["material", "finish"]),
    );
    expect(classifyTableHeaderDetailed("Size / Length").attributes).toEqual(
      expect.arrayContaining(["size", "length"]),
    );
    expect(classifyTableHeaderDetailed("Diameter / Length").attributes).toEqual(
      expect.arrayContaining(["diameter", "length"]),
    );
  });

  it("keeps a product heading with a part-number half readable", () => {
    const reading = classifyTableHeaderDetailed("Part Number / Description");
    expect(reading.attributes).toEqual(expect.arrayContaining(["partNumber", "description"]));
    const productSpec = classifyTableHeaderDetailed("Product / Specification");
    expect(productSpec.column).toBe("description");
    expect(productSpec.attributes).toContain("specification");
  });

  it("still reads a multi-row heading stacked over its columns", () => {
    // A grouped heading arrives as "Size\nLength" once the group cell is joined.
    const reading = classifyTableHeaderDetailed("Size\nLength");
    expect(reading.attributes).toEqual(expect.arrayContaining(["size", "length"]));
  });
});

describe("catalogue table rows", () => {
  const catalogue = table(
    ["Description / Size", "Type / Finish", "Quality / Grade"],
    [
      ["FULL THREADED BOLTS DIN 933", "", ""],
      ["M8 x 30", "MS Black", "Gr 8.8"],
      ["M8 x 30", "Zinc Plated", "Gr 8.8"],
      ["M10 x 40", "Zinc Plated", "Gr 8.8"],
      ["HEX NUTS", "", ""],
      ["M10", "Zinc Plated", "Gr 8"],
    ],
  );

  const items = finalizeItems(tableItems(catalogue, "hamza.pdf"));

  it("reads one product per data row and ignores the heading rows", () => {
    expect(items).toHaveLength(4);
  });

  it("uses the section heading as the product family for the rows beneath it", () => {
    expect(items[0].description).toContain("FULL THREADED BOLTS DIN 933");
    expect(items[0].description).toContain("M8 x 30");
    expect(items[0].fastenerSpec?.type).toBe("HEX_BOLT");
    expect(items[0].fastenerSpec?.standard).toBe("DIN 933");
  });

  it("keeps variants that differ only by finish as separate products", () => {
    expect(items[0].fastenerSpec?.finish).toBeNull();
    expect(items[0].fastenerSpec?.rawFinishToken).toMatch(/black/i);
    expect(items[1].fastenerSpec?.finish).toBe("ZINC_PLATED");
    expect(items[0].fastenerSpec?.diameter).toBe("M8");
    expect(items[2].fastenerSpec?.lengthMm).toBe(40);
  });

  it("does not carry a heading onto an unrelated product section", () => {
    const nut = items[3];
    expect(nut.description).toContain("HEX NUTS");
    expect(nut.fastenerSpec?.type).toBe("HEX_NUT");
    expect(nut.fastenerSpec?.lengthMm).toBeNull();
    expect(nut.fastenerSpec?.standard).toBeNull();
  });

  it("reads the grade from a composite quality column", () => {
    expect(items[0].fastenerSpec?.propertyClass).toBe("8.8");
    expect(items[3].fastenerSpec?.propertyClass).toBe("8");
  });
});

describe("vision attributes are grounded in the row", () => {
  const description = "HEX BOLT M8 X 30MM ZINC PLATED GR 8.8";

  it("keeps values printed on the row and drops invented ones", () => {
    const result = coerceVisionAttributes(
      {
        finish: { value: "Zinc plated", evidence: "ZINC PLATED" },
        length: { value: "30 mm", evidence: "30MM" },
        grade: { value: "10.9", evidence: "GR 10.9" },
        standard: { value: "DIN 931", evidence: "DIN 931" },
      },
      description,
    );
    expect(result.attributes.finish?.value).toBe("Zinc plated");
    expect(result.attributes.length?.value).toBe("30 mm");
    // "GR 10.9" is not printed on this row, so the grade is discarded rather
    // than trusted. Only the row's own "GR 8.8" may become a property class.
    expect(result.attributes.grade).toBeUndefined();
    expect(result.attributes.standard).toBeUndefined();
    expect(result.dropped).toEqual(expect.arrayContaining(["grade", "standard"]));
  });

  it("accepts a value whose evidence is the value itself", () => {
    const result = coerceVisionAttributes({ grade: { value: "8.8" } }, description);
    expect(result.attributes.grade?.value).toBe("8.8");
    expect(result.attributes.grade?.evidence).toBe("8.8");
  });

  it("flags the discarded attribute without rejecting the row", () => {
    const normalized = normalizeTranscription({
      rowCountSeen: 1,
      rows: [
        {
          rowIndex: 1,
          description: "HEX BOLT M8 X 30MM",
          quantity: 100,
          attributes: { standard: { value: "DIN 931", evidence: "DIN 931" } },
        },
      ],
    });
    expect(normalized.rejected).toHaveLength(0);
    expect(normalized.rows).toHaveLength(1);
    expect(normalized.rows[0].flags).toContain("attribute_unsupported");
    expect(normalized.rows[0].attributes.standard).toBeUndefined();
  });

  it("keeps a product-specific attribute only when it is evidenced", () => {
    const normalized = normalizeTranscription({
      rowCountSeen: 1,
      rows: [
        {
          rowIndex: 1,
          description: "GATE VALVE 2 INCH CL 150 SS316",
          quantity: 2,
          extraAttributes: [
            { label: "Pressure class", value: "150", evidence: "CL 150" },
            { label: "Operator", value: "Gear", evidence: "Gear" },
          ],
        },
      ],
    });
    expect(normalized.rows[0].extraAttributes["Pressure class"]?.value).toBe("150");
    expect(normalized.rows[0].extraAttributes.Operator).toBeUndefined();
    expect(normalized.rows[0].flags).toContain("attribute_unsupported");
  });
});

describe("quote readiness", () => {
  it("names the length when it is the only quote-blocking gap", () => {
    const spec = parseFastenerSpec({ description: "Hex Bolt M8 Zinc plated" });
    const readiness = evaluateFastenerReadiness(spec);
    expect(readiness.canQuote).toBe(false);
    expect(readiness.quoteMissing.map((field) => field.key)).toEqual(["lengthMm"]);
    expect(quoteBlockingMessage(spec)).toBe(
      "Hex bolt length is missing. Please confirm the required length before requesting a comparable quotation.",
    );
    expect(readiness.plainLanguage).toBe(quoteBlockingMessage(spec));
  });

  it("permits a provisional quotation when only material or finish needs confirming", () => {
    const spec = parseFastenerSpec({ description: "Hex Bolt M8 x 30 Zinc plated" });
    const readiness = evaluateFastenerReadiness(spec);
    expect(readiness.canQuote).toBe(true);
    expect(readiness.level).toBe("RFQ_WITH_CLARIFICATION");
    expect(readiness.purchaseBlocked).toBe(true);
    expect(readiness.clarifications.map((field) => field.key)).toEqual(
      expect.arrayContaining(["material", "propertyClass"]),
    );
    expect(quoteBlockingMessage(spec)).toBe("");
  });

  it("is fully ready when every relevant field is stated", () => {
    const spec = parseFastenerSpec({ description: "Hex Bolt M8 x 30 MS 8.8 Zinc Plated" });
    const readiness = evaluateFastenerReadiness(spec);
    expect(readiness.level).toBe("READY_FOR_RFQ");
    expect(readiness.canQuote).toBe(true);
    expect(readiness.purchaseBlocked).toBe(false);
  });

  it("does not block a nut on a length it cannot have", () => {
    const spec = parseFastenerSpec({ description: "Hex Nut M10 Zinc Plated 8" });
    const readiness = evaluateFastenerReadiness(spec);
    expect(readiness.quoteMissing.map((field) => field.key)).not.toContain("lengthMm");
    expect(readiness.clarifications.map((field) => field.key)).not.toContain("lengthMm");
  });

  it("still blocks a bolt whose length is genuinely absent", () => {
    const spec = parseFastenerSpec({ description: "Hex Bolt M10 Stainless Steel" });
    expect(evaluateFastenerReadiness(spec).canQuote).toBe(false);
  });
});

describe("image provenance", () => {
  it("attributes every image to its own file and page", () => {
    const documents: SourceDocument[] = [
      { filename: "hamza.pdf", kind: "pdf", text: "", images: ["a", "b"], imagePages: [3, 4] },
      { filename: "photo.webp", kind: "image", text: "", images: ["c"] },
    ];
    expect(imageReferences(documents)).toEqual([
      { image: "a", filename: "hamza.pdf", page: 3 },
      { image: "b", filename: "hamza.pdf", page: 4 },
      { image: "c", filename: "photo.webp", page: null },
    ]);
  });
});

describe("catalogue products", () => {
  it("records unknown stock as unknown and never as zero", () => {
    const [product] = catalogueProductsFromItems([
      { description: "Hex Bolt M8 x 30 Zinc Plated", sourceRef: "hamza.pdf page 4 row 2" },
    ]);
    expect(product.stock).toEqual({ state: "UNKNOWN", quantity: null });
    expect(product.source).toBe("hamza.pdf page 4 row 2");
    expect(product.sku).toMatch(/^CAT-[0-9A-F]{10}$/);
  });

  it("only records stock that the catalogue actually states", () => {
    const [withStock] = catalogueProductsFromItems([{ description: "Hex Nut M10 In Stock 250" }]);
    expect(withStock.stock).toEqual({ state: "STATED", quantity: 250 });
  });

  it("keeps original wording and normalised attributes apart", () => {
    const [product] = catalogueProductsFromItems([
      {
        description: "Hex Bolt M8 x 30 Zinc Plated",
        material: "MS",
        grade: "8.8",
        otherSpecs: { stated: "finish Zinc Plated" },
        sourceRef: "hamza.pdf page 4 row 2",
      },
    ]);
    expect(product.originalWording).toBe("Hex Bolt M8 x 30 Zinc Plated");
    expect(product.attributes.finish).toBe("Zinc Plated");
    expect(product.material).toBe("MS");
  });

  it("derives a stable reference so a re-import updates instead of duplicating", () => {
    const input = {
      description: "Hex Bolt M8 x 30 Zinc Plated",
      material: "MS",
      grade: "8.8",
      sourceRef: "hamza.pdf page 4 row 2",
    };
    expect(catalogueProductsFromItems([input])[0].sku).toBe(catalogueProductsFromItems([input])[0].sku);
  });

  it("uses a stated part number as the product reference", () => {
    const [product] = catalogueProductsFromItems([
      { description: "Socket Head Cap Screw M6 x 20", otherSpecs: { partNumber: "NT33008" } },
    ]);
    expect(product.sku).toBe("NT33008");
  });
});
