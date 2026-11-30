import { beforeEach, describe, expect, it, vi } from "vitest";

const { completeJson } = vi.hoisted(() => ({ completeJson: vi.fn() }));

vi.mock("../src/lib/ai/provider", () => ({
  aiStatus: () => ({ configured: true, provider: "test", model: "test" }),
  completeJson,
  DATA_ONLY_RULE: "data-only",
}));

import { extractEnquiry, imageFingerprint, tableItems, finalizeItems } from "../src/lib/ai/extract";
import { env } from "../src/lib/env";
import { normalizeDiameter, parseFastenerSpec } from "../src/lib/fasteners/spec";
import { buildSearchQueries } from "../src/lib/sourcing/queries";
import { buildResearchPlan, specText } from "../src/lib/sourcing/research/planner";
import { visionImagesAreTransient } from "../src/lib/intake/documentPackage";
import type { ExtractedTable } from "../src/lib/intake/documents-core";

const baseData = {
  isRfq: true,
  classification: "RFQ",
  classificationConfidence: 0.92,
  classificationReason: "Customer asked for a quotation.",
  customerName: null,
  customerPhone: null,
  customerEmail: null,
  deliveryLocation: null,
  deliveryDate: null,
  currency: null,
  unreadableParts: [],
  notes: null,
};

function aiResult(overrides: Record<string, unknown> = {}) {
  return {
    ok: true,
    data: {
      ...baseData,
      customerContext: {
        greeting: null,
        urgency: null,
        requestedDeliveryTimeframe: null,
        deliveryLocation: null,
        instructions: [],
        commercialRequirements: [],
        certifications: [],
        notes: [],
      },
      items: [],
      ...overrides,
    },
  };
}

const IMAGE_A = "data:image/png;base64,AAAA";
const IMAGE_B = "data:image/png;base64,BBBB";

const imageDocument = (images: string[] = [IMAGE_A]) => ({
  filename: "rfq-photo.png",
  kind: "image" as const,
  text: "",
  images,
});

beforeEach(() => completeJson.mockReset());

describe("multimodal extraction", () => {
  it("sends the original image with the OCR text and tables to the configured vision model", async () => {
    completeJson.mockResolvedValue(aiResult());

    await extractEnquiry(
      {
        text: "Please quote the attached list.",
        subject: "RFQ",
        documents: [
          {
            ...imageDocument(),
            text: "THREADED ROD NT33008 8 MM 3 METER LENGTH",
            pages: [{ page: 1, text: "THREADED ROD NT33008 8 MM 3 METER LENGTH" }],
            tables: [
              {
                id: "t1",
                source: "rfq-photo.png",
                page: 1,
                sheet: null,
                slide: null,
                header: ["DESCRIPTION", "QTY"],
                rows: [{ rowNumber: 1, cells: ["THREADED ROD NT33008 8 MM 3 METER LENGTH", "1,600"] }],
                units: [],
                confidence: "MEDIUM" as const,
              },
            ],
          },
        ],
      },
      { industrial: true },
    );

    const request = completeJson.mock.calls[0][0] as {
      images?: string[];
      model?: string;
      user: string;
    };
    expect(request.images).toEqual([IMAGE_A]);
    expect(request.model).toBe(env.AI_VISION_MODEL.trim() || env.AI_MODEL);
    // OCR text and the structured table travel with the image.
    expect(request.user).toMatch(/THREADED ROD NT33008/);
    expect(request.user).toMatch(/<header><cell>DESCRIPTION<\/cell><cell>QTY<\/cell><\/header>/);
    expect(request.user).toMatch(/1,600/);
  });

  it("records a failed vision read and a visible degraded status when only the text read succeeds", async () => {
    completeJson
      .mockResolvedValueOnce({ ok: false, error: "model does not support image input" })
      .mockResolvedValueOnce(aiResult());

    const result = await extractEnquiry(
      { text: "Please quote the attached photo.", documents: [imageDocument()] },
      { industrial: true },
    );

    expect(completeJson).toHaveBeenCalledTimes(2);
    const retry = completeJson.mock.calls[1][0] as { images?: string[] };
    expect(retry.images).toBeUndefined();
    expect(result.source).toBe("ai");
    expect(result.vision).toMatchObject({
      attempted: true,
      succeeded: false,
      imageCount: 1,
      error: "model does not support image input",
    });
    expect(result.aiError).toMatch(/images could not be read/i);
  });

  it("does not reuse a cache entry when the image content changed", async () => {
    completeJson.mockResolvedValue(aiResult());

    const input = (images: string[]) => ({
      text: "Same caption, different photograph.",
      documents: [imageDocument(images)],
    });

    await extractEnquiry(input([IMAGE_A]), { industrial: true });
    await extractEnquiry(input([IMAGE_B]), { industrial: true });

    expect(completeJson).toHaveBeenCalledTimes(2);
    expect(imageFingerprint(IMAGE_A)).not.toBe(imageFingerprint(IMAGE_B));
    // The cache key never embeds the base64 payload itself.
    expect(imageFingerprint(IMAGE_A)).not.toContain("base64");
  });

  it("retries the image-aware read after a degraded result instead of caching it", async () => {
    completeJson
      .mockResolvedValueOnce({ ok: false, error: "vision timeout" })
      .mockResolvedValueOnce(aiResult())
      .mockResolvedValueOnce({ ok: false, error: "vision timeout" })
      .mockResolvedValueOnce(aiResult());

    const input = { text: "Degraded read retry check.", documents: [imageDocument()] };
    const first = await extractEnquiry(input, { industrial: true });
    const second = await extractEnquiry(input, { industrial: true });

    expect(first.vision?.succeeded).toBe(false);
    expect(second.vision?.succeeded).toBe(false);
    expect(completeJson).toHaveBeenCalledTimes(4);
  });

  it("honours an explicit forced re-run", async () => {
    completeJson.mockResolvedValue(aiResult());

    const input = { text: "Forced re-run check.", documents: [] };
    await extractEnquiry(input, { industrial: true });
    await extractEnquiry(input, { industrial: true, force: true });

    expect(completeJson).toHaveBeenCalledTimes(2);
  });
});

/**
 * The reference WhatsApp RFQ, expressed as the header-mapped table the OCR and
 * vision paths produce. This is a deterministic regression for row separation,
 * the rightmost quantity column, thousands separators and part numbers. It is
 * not an image-level acceptance test: that requires a live vision model.
 */
const REFERENCE_ROWS: Array<[string, string]> = [
  ["THREADED ROD PART NO: NT33008 SIZE 8 MM 3 METER LENGTH", "1,600"],
  ["THREADED ROD PART NO: NT33010 SIZE 10 MM 3 METER LENGTH", "3,950"],
  ["THREADED ROD PART NO: NT33012 SIZE 12 MM 3 METER LENGTH", "5,500"],
  ["THREADED ROD PART NO: NT33014 SIZE 14 MM 3 METER LENGTH", "100"],
  ["THREADED ROD PART NO: NT33016 SIZE 16 MM 3 METER LENGTH", "70"],
  ["THREADED ROD PART NO: NT33020 SIZE 20 MM 3 METER LENGTH", "20"],
  ["HEX NUT PART NO: NT33108 SIZE 8MM", "2,500"],
  ["HEX NUT PART NO: NT33110 SIZE 10", "57,000"],
  ["HEX NUT PART NO: NT33112 SIZE 12", "8,000"],
  ["WASHER PART NO: NT33208 SIZE 8MM", "6,000"],
  ["WASHER PART NO: NT33210 SIZE 10MM", "70,000"],
  ["WASHER PART NO: NT33212 SIZE 12", "12,000"],
  ["MTC Threaded Rod EG Finish M10 x 3000mm CN", "811"],
  ["MTC Threaded Rod EG Finish M12 x 3000mm CN", "179"],
  ["MTC Flat Washer EG Finish M10", "31,500"],
  ["MTC Flat Washer EG Finish M12", "5,200"],
  ["MTC Hex Nut EG Finish M10", "15,750"],
  ["MTC Hex Nut EG Finish M12", "2,600"],
  ["MTC Drop in Anchor EG Finish M10", "7,725"],
  ["MTC Drop in Anchor EG Finish M12", "1,300"],
];

const referenceTable: ExtractedTable = {
  id: "reference-rfq",
  source: "whatsapp-rfq.webp",
  page: 3,
  sheet: null,
  slide: null,
  header: ["DESCRIPTION", "QTY"],
  rows: REFERENCE_ROWS.map(([description, quantity], index) => ({
    rowNumber: index + 1,
    cells: [description, quantity],
  })),
  units: ["pcs", "pcs"],
  confidence: "HIGH",
};

describe("reference RFQ extraction (20 lines)", () => {
  const items = finalizeItems(tableItems(referenceTable, "whatsapp-rfq.webp"));

  it("extracts exactly one item per genuine product row, without merging or duplicating", () => {
    expect(items).toHaveLength(20);
    expect(new Set(items.map((item) => item.description)).size).toBe(20);
  });

  it("preserves every quantity as an integer, including thousands separators", () => {
    expect(items.map((item) => item.quantity)).toEqual([
      1600, 3950, 5500, 100, 70, 20, 2500, 57000, 8000, 6000, 70000, 12000, 811, 179, 31500, 5200,
      15750, 2600, 7725, 1300,
    ]);
  });

  it("preserves the manufacturer part numbers exactly", () => {
    expect(items[0].otherSpecs?.partNumber).toBe("NT33008");
    expect(items[7].otherSpecs?.partNumber).toBe("NT33110");
    expect(items[11].otherSpecs?.partNumber).toBe("NT33212");
  });

  it("classifies threaded rod, hex nut, washer and drop-in anchor as fasteners", () => {
    expect(items.slice(0, 6).map((item) => item.fastenerSpec?.type)).toEqual(
      Array(6).fill("THREADED_ROD"),
    );
    expect(items.slice(6, 9).map((item) => item.fastenerSpec?.type)).toEqual(Array(3).fill("HEX_NUT"));
    expect(items.slice(9, 12).map((item) => item.fastenerSpec?.type)).toEqual(
      Array(3).fill("FLAT_WASHER"),
    );
    expect(items.slice(12, 14).map((item) => item.fastenerSpec?.type)).toEqual(
      Array(2).fill("THREADED_ROD"),
    );
    expect(items.slice(14, 16).map((item) => item.fastenerSpec?.type)).toEqual(
      Array(2).fill("FLAT_WASHER"),
    );
    expect(items.slice(16, 18).map((item) => item.fastenerSpec?.type)).toEqual(
      Array(2).fill("HEX_NUT"),
    );
    expect(items.slice(18, 20).map((item) => item.fastenerSpec?.type)).toEqual(
      Array(2).fill("ANCHOR"),
    );
    expect(items.every((item) => item.category === "Industrial Fasteners")).toBe(true);
  });

  it("normalizes a stated metric diameter and a 3-metre length without inventing other specs", () => {
    expect(items[0].fastenerSpec?.diameter).toBe("M8");
    expect(items[0].size).toBe("M8");
    expect(items[0].fastenerSpec?.lengthMm).toBe(3000);
    expect(items[12].fastenerSpec?.diameter).toBe("M10");
    expect(items[12].fastenerSpec?.lengthMm).toBe(3000);
    expect(items[17].fastenerSpec?.lengthMm).toBeNull();

    // EG Finish and CN are not mapped onto an assumed canonical finish/material.
    expect(items[12].fastenerSpec?.finish).toBeNull();
    expect(items[12].fastenerSpec?.material).toBeNull();
    expect(items[12].description).toMatch(/EG Finish/);
    expect(items[12].description).toMatch(/CN/);
  });

  it("keeps the original wording and row evidence for owner verification", () => {
    expect(items[0].description).toMatch(/THREADED ROD PART NO: NT33008 SIZE 8 MM 3 METER LENGTH/);
    expect(items[0].sourceRef).toMatch(/row 1/);
    expect(items[0].evidence?.some((entry) => entry.field === "quantity")).toBe(true);
    // Missing engineering data stays missing and is visible, not defaulted.
    expect(items[0].missingFields.length).toBeGreaterThan(0);
  });
});

describe("fastener diameter normalization", () => {
  it("reads an explicit metric millimetre diameter as a nominal diameter", () => {
    expect(normalizeDiameter("8 MM")).toEqual({ diameter: "M8", system: "METRIC" });
    expect(normalizeDiameter("10mm")).toEqual({ diameter: "M10", system: "METRIC" });
  });

  it("never turns a rod length into a diameter", () => {
    expect(normalizeDiameter("3000 mm")).toEqual({ diameter: null, system: null });
  });

  it("keeps M10 as canonical and inch sizes as imperial", () => {
    expect(normalizeDiameter("M10")).toEqual({ diameter: "M10", system: "METRIC" });
    expect(normalizeDiameter('3/8"')).toEqual({ diameter: "3/8", system: "IMPERIAL" });
  });

  it("parses a threaded rod row without inventing finish or material", () => {
    const spec = parseFastenerSpec({
      description: "THREADED ROD PART NO: NT33008 SIZE 8 MM 3 METER LENGTH",
    });
    expect(spec.type).toBe("THREADED_ROD");
    expect(spec.diameter).toBe("M8");
    expect(spec.lengthMm).toBe(3000);
    expect(spec.finish).toBeNull();
    expect(spec.material).toBeNull();
  });
});

describe("fastener-aware supplier search", () => {
  const spec = parseFastenerSpec({ description: "MTC Threaded Rod EG Finish M10 x 3000mm CN" });

  it("recognizes threaded rod and drop-in anchor families", () => {
    const rod = buildSearchQueries({ description: "Threaded rod", size: "M8" }, 6).join(" | ");
    expect(rod).toMatch(/threaded rod/i);
    expect(rod).toMatch(/M8/);

    const anchor = buildSearchQueries({ description: "Drop-in anchor M10" }, 6).join(" | ");
    expect(anchor).toMatch(/drop-in anchor/i);
  });

  it("retains the structured fastener attributes in the generated queries", () => {
    const queries = buildSearchQueries(
      {
        description: "MTC Threaded Rod EG Finish",
        size: "M10",
        location: "UAE",
        fastenerSpec: spec,
      },
      8,
    ).join(" | ");

    expect(queries).toMatch(/M10/);
    expect(queries).toMatch(/3000mm/);
    expect(queries).toMatch(/threaded rod|thread rod|all thread rod/i);
    expect(queries).toMatch(/UAE/i);
  });

  it("keeps the fastener specification in deep research", () => {
    const item = {
      id: "item-1",
      enquiryId: "enquiry-1",
      description: "MTC Threaded Rod EG Finish M10 x 3000mm CN",
      category: "Industrial Fasteners",
      brand: null,
      size: "M10",
      material: null,
      grade: null,
      pressureRating: null,
      schedule: null,
      standard: null,
      quantity: 811,
      unit: "pcs",
      missingFields: "[]",
      industrialSpecJson: null,
      fastenerSpecJson: JSON.stringify(spec),
      enquiry: { deliveryLocation: "Dubai" },
    };

    expect(specText(item as never)).toMatch(/M10/);
    expect(specText(item as never)).toMatch(/3000mm/);

    const plan = buildResearchPlan(item as never);
    expect(plan.product.diameter).toBe("M10");
    expect(plan.product.dimensions).toMatch(/3000/);
    expect(plan.queries.map((query) => query.query).join(" | ")).toMatch(/threaded rod/i);
  });
});

describe("vision image rehydration", () => {
  it("requires re-reading page renders for PDFs and photos, which are never stored", () => {
    expect(visionImagesAreTransient("PDF")).toBe(true);
    expect(visionImagesAreTransient("JPEG")).toBe(true);
    expect(visionImagesAreTransient("XLSX")).toBe(false);
    expect(visionImagesAreTransient("CSV")).toBe(false);
  });
});
