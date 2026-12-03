import { beforeEach, describe, expect, it, vi } from "vitest";

const { completeJson } = vi.hoisted(() => ({ completeJson: vi.fn() }));

vi.mock("../src/lib/ai/provider", () => ({
  aiStatus: () => ({ configured: true, provider: "test", model: "test" }),
  completeJson,
  DATA_ONLY_RULE: "data-only",
}));

import sharp from "sharp";
import { extractEnquiry } from "../src/lib/ai/extract";
import { catalogueProductsFromItems } from "../src/lib/catalog/catalogue";
import { normalizeTranscription, transcribeImageRows } from "../src/lib/ai/visionTranscription";
import { ExtractionSchema, parseExtractedItemRow } from "../src/lib/validation/extraction";

const IMAGE = "data:image/png;base64,AAAA";

function transcript(rows: Array<Record<string, unknown>>, overrides: Record<string, unknown> = {}) {
  return {
    ok: true,
    data: { rowCountSeen: rows.length, rows, unreadableParts: [], notes: null, ...overrides },
  };
}

function row(rowIndex: number, description: string, quantity: number | null) {
  return { rowIndex, description, quantity, unsure: false, unsureReason: null };
}

/**
 * The reference photograph, row by row. Expected quantities are the acceptance
 * values from the task; the wording is what is visibly printed in the image
 * (including the blue stamp covering the start of the NUT/WASHER rows).
 */
const EXPECTED_ROWS: Array<{ description: string; quantity: number }> = [
  { description: "THREADED ROD PART NO: NT33008 SIZE 8 MM 3 METER LENGTH", quantity: 1600 },
  { description: "THREADED ROD PART NO: NT33010 SIZE 10 MM 3 METER LENGTH", quantity: 3950 },
  { description: "THREADED ROD PART NO: NT33012 SIZE 12 MM 3 METER LENGTH", quantity: 5500 },
  { description: "THREADED ROD PART NO: NT33014 SIZE 14 MM 3 METER LENGTH", quantity: 100 },
  { description: "THREADED ROD PART NO: NT33016 SIZE 16 MM 3 METER LENGTH", quantity: 70 },
  { description: "THREADED ROD PART NO: NT33020 SIZE 20 MM 3 METER LENGTH", quantity: 20 },
  { description: "NUT PART NO: NT33108 SIZE 8MM", quantity: 2500 },
  { description: "NUT PART NO: NT33110 SIZE 10", quantity: 57000 },
  { description: "NUT PART NO: NT33112 SIZE 12", quantity: 8000 },
  { description: "WASHER PART NO: NT33208 SIZE 8MM", quantity: 6000 },
  { description: "WASHER PART NO: NT33210 SIZE 10MM", quantity: 70000 },
  { description: "WASHER PART NO: NT33212 SIZE 12", quantity: 12000 },
  { description: "MTC Threaded Rod EG Finish M10 x 3000mm CN", quantity: 811 },
  { description: "MTC Threaded Rod EG Finish M12 x 3000mm CN", quantity: 179 },
  { description: "MTC Flat Washer EG Finish M10", quantity: 31500 },
  { description: "MTC Flat Washer EG Finish M12", quantity: 5200 },
  { description: "MTC Hex Nut FG Finish M10", quantity: 15750 },
  { description: "MTC Hex Nut FG Finish M12", quantity: 2600 },
  { description: "MTC Drop in Anchor EG Finish M10", quantity: 7725 },
  { description: "MTC Drop in Anchor EG Finish M12", quantity: 1300 },
];

beforeEach(() => completeJson.mockReset());

describe("two-stage photographed RFQ extraction", () => {
  it("reads all 20 reference rows with the expected quantities and derives part numbers", async () => {
    completeJson.mockResolvedValue(
      transcript(EXPECTED_ROWS.map((entry, index) => row(index + 1, entry.description, entry.quantity))),
    );

    const output = await extractEnquiry(
      {
        text: "Please quote the attached list.",
        documents: [{ filename: "rfq.webp", kind: "image", text: "", images: [IMAGE] }],
      },
      { force: true },
    );

    expect(output.source).toBe("ai");
    expect(output.vision).toMatchObject({ attempted: true, succeeded: true, imageCount: 1 });
    expect(output.items).toHaveLength(EXPECTED_ROWS.length);

    for (const expected of EXPECTED_ROWS) {
      const item = output.items.find((candidate) => candidate.description.includes(expected.description));
      expect(item, expected.description).toBeDefined();
      expect(item?.quantity, expected.description).toBe(expected.quantity);
    }

    const request = completeJson.mock.calls[0][0] as { system: string; user: string; images: string[] };
    expect(request.images).toEqual([IMAGE]);
    expect(request.system).toMatch(/sectionHeading/);
    expect(request.system).toMatch(/evidence/);
    expect(request.system).toMatch(/Never use a dimension as the quantity/);
    expect(request.system).toMatch(/data-only/);
  });

  it("reads the catalog’s headings and variants without turning grades into order quantities", async () => {
    const product = {
      ...row(4, "Threaded (5mm – 48mm) (Thick) | Length (300mm)", 8.8),
      role: "CATALOG",
      sectionHeading: "Full Threaded Bolts DIN 993",
      rowText: "Threaded (5mm – 48mm) (Thick) | Length (300mm) | Zinc Plated | Gr 8.8",
      attributes: {
        size: { value: "5mm – 48mm", evidence: "Threaded (5mm – 48mm)" },
        length: { value: "300mm", evidence: "Length (300mm)" },
        finish: { value: "Zinc Plated", evidence: "Zinc Plated" },
        grade: { value: "Gr 8.8", evidence: "Gr 8.8" },
        standard: { value: "DIN 993", evidence: "Full Threaded Bolts DIN 993" },
        material: { value: "SS316", evidence: "Zinc Plated" },
      },
    };
    completeJson.mockResolvedValueOnce(transcript([])).mockResolvedValueOnce(transcript([product]));

    const output = await extractEnquiry({
      text: "",
      documents: [{
        filename: "HAMZA-FASTENERS-CATALOG.pdf",
        kind: "pdf",
        text: "",
        images: [IMAGE, "data:image/png;base64,BBBB"],
        imagePages: [1, 4],
      }],
    }, { force: true });

    expect(output.items).toEqual([]);
    expect(output.extraction.isRfq).toBe(false);
    expect(output.extraction.catalogEntries).toHaveLength(1);
    const entry = output.extraction.catalogEntries?.[0];
    expect(entry).toMatchObject({
      heading: product.sectionHeading,
      sourceRef: "HAMZA-FASTENERS-CATALOG.pdf page 4 row 4",
      attributes: {
        size: product.attributes.size,
        length: product.attributes.length,
        finish: product.attributes.finish,
        grade: product.attributes.grade,
        standard: product.attributes.standard,
      },
    });
    expect(entry?.attributes.material).toBeUndefined();
    expect(entry?.reviewNotes.join(" ")).not.toMatch(/quantity/i);
    expect(catalogueProductsFromItems(output.items, output.extraction.catalogEntries)).toMatchObject([{
      size: "5mm – 48mm",
      grade: "Gr 8.8",
      standard: "DIN 993",
      stock: { state: "UNKNOWN", quantity: null },
      fastenerSpec: null,
    }]);
    expect(completeJson.mock.calls.map(([request]) => request.images)).toEqual([[IMAGE], ["data:image/png;base64,BBBB"]]);
  });

  it("uses the RFQ section heading and quantity unit and preserves a written product", async () => {
    completeJson.mockResolvedValueOnce(transcript([{
      ...row(1, "M10 x 30 mm", 25),
      role: "REQUEST",
      sectionHeading: "Hex bolts DIN 931",
      rowText: "M10 x 30 mm | 25 | KG",
      attributes: { unit: { value: "KG", evidence: "KG" } },
    }]));
    const output = await extractEnquiry({
      text: "Need 50 pcs flat washer M12",
      documents: [{ filename: "rfq.pdf", kind: "pdf", text: "", images: [IMAGE], imagePages: [2] }],
    }, { force: true });

    expect(output.items).toHaveLength(2);
    expect(output.items.find((item) => item.unit === "kg")).toMatchObject({
      quantity: 25,
      sourceRef: "rfq.pdf page 2 row 1",
      fastenerSpec: { diameter: "M10", lengthMm: 30, standard: "DIN 931" },
      missingFields: [],
    });
    expect(output.items.some((item) => item.quantity === 50)).toBe(true);
  });

  it("preserves catalog entries and identifies a page whose read failed", async () => {
    completeJson
      .mockResolvedValueOnce(transcript([{ ...row(1, "M12 flat washers", null), role: "CATALOG" }]))
      .mockResolvedValueOnce({ ok: false, error: "Image read failed." });

    const output = await extractEnquiry({
      text: "",
      documents: [{
        filename: "catalog.pdf",
        kind: "pdf",
        text: "",
        images: [IMAGE, "data:image/png;base64,BBBB"],
        imagePages: [7, 8],
      }],
    }, { force: true });

    expect(output.extraction.catalogEntries).toHaveLength(1);
    expect(output.extraction.unreadableParts).toEqual([expect.stringContaining("catalog.pdf page 8")]);
  });

  it("keeps all rows when one row has a numeric otherSpecs value, an empty currency or a long unit", () => {
    const rawRows = Array.from({ length: 20 }, (_, index) => ({
      description: `SS316 elbow ${index + 1} inch`,
      quantity: index === 4 ? "1,600" : 10,
      unit: index === 2 ? "x".repeat(200) : "pcs",
      otherSpecs: index === 7 ? { length: 3000, quantity: "10" } : {},
      currency: index === 9 ? "" : "AED",
    }));

    const parsed = rawRows.map((entry) => parseExtractedItemRow(entry));
    expect(parsed.filter((entry) => entry.ok)).toHaveLength(20);
    const numericSpecs = parsed[7];
    expect(numericSpecs.ok && numericSpecs.item.otherSpecs?.length).toBe("3000");
    expect(numericSpecs.ok && numericSpecs.item.otherSpecs?.quantity).toBe("10");

    const envelope = ExtractionSchema.safeParse({
      isRfq: true,
      classification: "RFQ",
      classificationConfidence: 0.9,
      classificationReason: "Quotation request",
      currency: "",
      items: rawRows,
      unreadableParts: [],
    });
    expect(envelope.success).toBe(true);
    if (envelope.success) {
      expect(envelope.data.items).toHaveLength(20);
      expect(envelope.data.items[4].quantity).toBe(1600);
      expect(envelope.data.currency).toBeNull();
    }
  });

  it("flags a row with a missing quantity instead of guessing one", async () => {
    completeJson.mockResolvedValue(
      transcript([
        row(1, "MTC Drop in Anchor EG Finish M10", 7725),
        row(2, "MTC Drop in Anchor EG Finish M12", null),
      ]),
    );

    const output = await extractEnquiry(
      {
        text: "Photo of anchors required.",
        documents: [{ filename: "anchors.webp", kind: "image", text: "", images: [IMAGE] }],
      },
      { force: true },
    );

    const flagged = output.items.find((item) => item.description.includes("M12"));
    expect(flagged).toBeDefined();
    expect(flagged?.quantity).toBeNull();
    expect(flagged?.rowReview?.flags).toContain("quantity_missing");
    expect(flagged?.rowReview?.reasons.join(" ")).toMatch(/No readable quantity/i);

    const clean = output.items.find((item) => item.description.includes("M10"));
    expect(clean?.rowReview).toBeUndefined();
  });

  it("flags a quantity that is also a stated dimension without changing it", () => {
    const normalized = normalizeTranscription({
      rowCountSeen: 2,
      rows: [
        { rowIndex: 1, description: "MTC Threaded Rod M10 x 3000mm", quantity: 3000, unsure: false },
        { rowIndex: 2, description: "MTC Threaded Rod M10 x 3000mm", quantity: 811, unsure: false },
      ],
    });

    expect(normalized.rows[0].flags).toContain("quantity_looks_like_dimension");
    expect(normalized.rows[0].quantity).toBe(3000);
    expect(normalized.rows[1].flags).not.toContain("quantity_looks_like_dimension");
  });

  it("retries a truncated response once on overlapping top and bottom halves", async () => {
    const png = await sharp({
      create: { width: 600, height: 900, channels: 3, background: "#ffffff" },
    })
      .png()
      .toBuffer();
    const image = `data:image/png;base64,${png.toString("base64")}`;

    completeJson
      .mockResolvedValueOnce({ ok: false, truncated: true, error: "AI response was truncated at the token limit." })
      .mockResolvedValueOnce(
        transcript([
          row(1, "THREADED ROD PART NO: NT33008 SIZE 8 MM 3 METER LENGTH", 1600),
          row(2, "THREADED ROD PART NO: NT33010 SIZE 10 MM 3 METER LENGTH", 3950),
        ]),
      )
      .mockResolvedValueOnce(
        transcript([
          // The overlap row appears in both halves and must not be duplicated.
          row(1, "THREADED ROD PART NO: NT33010 SIZE 10 MM 3 METER LENGTH", 3950),
          row(2, "THREADED ROD PART NO: NT33012 SIZE 12 MM 3 METER LENGTH", 5500),
        ]),
      );

    const result = await transcribeImageRows({ images: [image], ocrText: null });

    expect(completeJson).toHaveBeenCalledTimes(3);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.splitRetry).toBe(true);
      expect(result.attempts).toBe(3);
      expect(result.rows.map((entry) => entry.description)).toEqual([
        "THREADED ROD PART NO: NT33008 SIZE 8 MM 3 METER LENGTH",
        "THREADED ROD PART NO: NT33010 SIZE 10 MM 3 METER LENGTH",
        "THREADED ROD PART NO: NT33012 SIZE 12 MM 3 METER LENGTH",
      ]);
      expect(result.rows.map((entry) => entry.quantity)).toEqual([1600, 3950, 5500]);
    }
  });
});
