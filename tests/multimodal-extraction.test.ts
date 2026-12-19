import { beforeEach, describe, expect, it, vi } from "vitest";

const { completeJson } = vi.hoisted(() => ({ completeJson: vi.fn() }));

vi.mock("../src/lib/ai/provider", () => ({
  aiStatus: () => ({ configured: true, provider: "test", model: "test" }),
  completeJson,
  DATA_ONLY_RULE: "data-only",
}));

import { extractEnquiry, imageFingerprint, tableItems, finalizeItems } from "../src/lib/ai/extract";
import { attachRowEvidence, sourceRowsFrom } from "../src/lib/ai/rowEvidence";
import { env } from "../src/lib/env";
import { normalizeDiameter, parseFastenerSpec } from "../src/lib/fasteners/spec";
import { buildSearchQueries } from "../src/lib/sourcing/queries";
import { buildResearchPlan, specText } from "../src/lib/sourcing/research/planner";
import { visionImagesAreTransient } from "../src/lib/intake/documentPackage";
import type { ExtractedTable } from "../src/lib/intake/documents-core";
import type { ExtractedItem } from "../src/lib/validation/extraction";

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

/** Stage-1 transcription response: rows only, no specifications. */
function transcript(rows: Array<Record<string, unknown>>, overrides: Record<string, unknown> = {}) {
  return {
    ok: true,
    data: { rowCountSeen: rows.length, rows, unreadableParts: [], notes: null, ...overrides },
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
  it("sends the original image and the OCR cross-check to the configured vision model", async () => {
    completeJson.mockResolvedValue(
      transcript([
        { rowIndex: 1, description: "THREADED ROD NT33008 8 MM 3 METER LENGTH", quantity: 1600, unsure: false, unsureReason: null },
      ]),
    );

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
    // Stage 1 reads the image and receives the OCR text as a cross-check only.
    expect(request.user).toMatch(/<ocr_text>/);
    expect(request.user).toMatch(/THREADED ROD NT33008/);
    // Transcription asks for no specification fields and no evidence quotes.
    expect((request as { system?: string }).system).not.toMatch(/otherSpecs/);
  });

  it("keeps an independent first read blind even if an assisted read was cached", async () => {
    const input = {text:"Please quote",documents:[{...imageDocument(),filename:"unique-blind.png",text:"INJECTED WRONG QUANTITY 9999"}]};
    completeJson.mockResolvedValue({...transcript([{rowIndex:1,description:"M10 hex bolts",quantity:12}]),providerModel:"actual-pixel-model"});
    await extractEnquiry(input,{force:true});
    const blind = await extractEnquiry(input,{blindVisionRead:true});
    expect(completeJson).toHaveBeenCalledTimes(2);
    expect(completeJson.mock.calls[0][0].user).toContain("INJECTED WRONG QUANTITY");
    expect(completeJson.mock.calls[1][0].user).not.toContain("INJECTED WRONG QUANTITY");
    expect(completeJson.mock.calls[1][0].user).not.toContain("unique-blind.png");
    expect(blind.vision?.includedOcrText).toBe(false);
    expect(blind.vision?.sourceReads?.[0]).toMatchObject({blind:true,providerModel:"actual-pixel-model"});
  });

  it("records complete image reads separately from unreadable pages and text fallbacks", async () => {
    completeJson.mockResolvedValue(transcript([
      { rowIndex: 1, description: "THREADED ROD NT33008 8 MM 3 METER LENGTH", quantity: 1600, unsure: false, unsureReason: null },
    ]));
    const good = await extractEnquiry({text: "Please quote the attachment.", documents: [imageDocument()]}, {force:true});
    expect(good.vision?.sourceReads).toMatchObject([{filename:"rfq-photo.png",page:null,complete:true,demandRowNumbers:[1]}]);

    completeJson.mockResolvedValue({ok:false,error:"Test provider unavailable"});
    const failed = await extractEnquiry({text: "Please quote the attachment.", documents: [imageDocument()]}, {force:true});
    expect(failed.vision?.sourceReads).toMatchObject([{filename:"rfq-photo.png",page:null,complete:false,demandRowNumbers:[]}]);
  });

  it("records a failed vision read and never re-reads the OCR text as if it were the image", async () => {
    completeJson.mockResolvedValueOnce({ ok: false, error: "model does not support image input" });

    const result = await extractEnquiry(
      { text: "Please quote the attached photo.", documents: [imageDocument()] },
      { industrial: true },
    );

    // The image cannot be split, so there is no second call, and the text model
    // is never asked to reconstruct a table it cannot see.
    expect(completeJson).toHaveBeenCalledTimes(1);
    expect(result.source).toBe("rule");
    expect(result.vision).toMatchObject({
      attempted: true,
      succeeded: false,
      imageCount: 1,
      error: "model does not support image input",
    });
    expect(result.aiError).toMatch(/images could not be read/i);
  });

  it("stops after one failed image call in Vercel Preview", async () => {
    const previousEnvironment = env.VERCEL_ENV;
    const previousModel = env.AI_VISION_MODEL;
    env.VERCEL_ENV = "preview";
    env.AI_VISION_MODEL = "owner-selected-test-vision-model";
    completeJson.mockResolvedValueOnce({ ok: false, error: "AI provider returned 429." });
    try {
      const result = await extractEnquiry(
        { text: "Controlled rate-limit case", documents: [imageDocument()] },
        { force: true },
      );
      expect(completeJson).toHaveBeenCalledTimes(1);
      expect(completeJson.mock.calls[0][0]).toMatchObject({ model: env.AI_VISION_MODEL, images: [IMAGE_A] });
      expect(result.source).toBe("rule");
      expect(result.vision).toMatchObject({
        attempted: true,
        succeeded: false,
        environment: "preview",
        error: "AI provider returned 429.",
      });
    } finally {
      env.VERCEL_ENV = previousEnvironment;
      env.AI_VISION_MODEL = previousModel;
    }
  });

  it("keeps multimodal cache entries scoped to the enquiry and respects disabled AI", async () => {
    const input = { text: "Quote attached sample", documents: [imageDocument()] };
    completeJson.mockResolvedValue(
      transcript([{ rowIndex: 1, description: "SS316 elbow 1 inch", quantity: 10, unsure: false, unsureReason: null }]),
    );
    await extractEnquiry(input, { enquiryId: "first-enquiry" });
    const cached = await extractEnquiry(input, { enquiryId: "first-enquiry" });
    expect(cached.vision?.reused).toBe(true);
    expect((await extractEnquiry(input, { enquiryId: "first-enquiry", allowAi: false })).source).toBe("rule");
    await extractEnquiry(input, { enquiryId: "second-enquiry" });
    expect(completeJson).toHaveBeenCalledTimes(2);
  });

  it("does not reuse a cache entry when the image content changed", async () => {
    completeJson.mockResolvedValue(
      transcript([{ rowIndex: 1, description: "SS316 elbow 1 inch", quantity: 10, unsure: false, unsureReason: null }]),
    );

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
      .mockResolvedValueOnce(
        transcript([
          { rowIndex: 1, description: "SS316 elbow 1 inch", quantity: 10, unsure: false, unsureReason: null },
        ]),
      );

    const input = { text: "Degraded read retry check.", documents: [imageDocument()] };
    const first = await extractEnquiry(input, { industrial: true });
    const second = await extractEnquiry(input, { industrial: true });
    const third = await extractEnquiry(input, { industrial: true });

    // The failure is never cached: the next attempt really retries the image.
    expect(first.vision?.succeeded).toBe(false);
    expect(second.vision?.succeeded).toBe(true);
    expect(third.vision?.reused).toBe(true);
    expect(completeJson).toHaveBeenCalledTimes(2);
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
  // The original image has a blue TECO stamp over the start of these three rows.
  // Tesseract OCR, a 10x crop of the pixels and a targeted vision reinspection all
  // read "NUT" with no HEX token, so the qualifier is not in the source. The rows
  // stay bare and are flagged as an ambiguous product type (see the
  // "row source evidence" suite below).
  ["NUT PART NO: NT33108 SIZE 8MM", "2,500"],
  ["NUT PART NO: NT33110 SIZE 10", "57,000"],
  ["NUT PART NO: NT33112 SIZE 12", "8,000"],
  ["WASHER PART NO: NT33208 SIZE 8MM", "6,000"],
  ["WASHER PART NO: NT33210 SIZE 10MM", "70,000"],
  ["WASHER PART NO: NT33212 SIZE 12", "12,000"],
  ["MTC Threaded Rod EG Finish M10 x 3000mm CN", "811"],
  ["MTC Threaded Rod EG Finish M12 x 3000mm CN", "179"],
  ["MTC Flat Washer EG Finish M10", "31,500"],
  ["MTC Flat Washer EG Finish M12", "5,200"],
  ["MTC Hex Nut FG Finish M10", "15,750"],
  // Row 18 is EG on the original: the pixels (12x crop), this row's own OCR text
  // and a targeted reinspection all read EG. FG is row 17 only.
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
    expect(items.map((item) => item.otherSpecs?.partNumber ?? null)).toEqual([
      "NT33008", "NT33010", "NT33012", "NT33014", "NT33016", "NT33020",
      "NT33108", "NT33110", "NT33112", "NT33208", "NT33210", "NT33212",
      ...Array(8).fill(null),
    ]);
  });

  it("classifies threaded rod, hex nut, washer and drop-in anchor as fasteners", () => {
    expect(items.slice(0, 6).map((item) => item.fastenerSpec?.type)).toEqual(
      Array(6).fill("THREADED_ROD"),
    );
    expect(items.slice(6, 9).map((item) => item.fastenerSpec?.type)).toEqual(Array(3).fill(null));
    expect(items.slice(6, 9).every((item) => item.missingFields.includes("Fastener type"))).toBe(true);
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
    expect(items.slice(0, 6).map((item) => item.fastenerSpec?.lengthMm)).toEqual(Array(6).fill(3000));
    expect(items[12].fastenerSpec?.diameter).toBe("M10");
    expect(items.slice(12, 14).map((item) => item.fastenerSpec?.lengthMm)).toEqual(Array(2).fill(3000));
    expect(items[17].fastenerSpec?.lengthMm).toBeNull();

    // "EG Finish" states electro-galvanized, which is zinc plating. Country of
    // origin (CN) is not a material, so it is never mapped onto one.
    expect(items[12].fastenerSpec?.finish).toBe("ZINC_PLATED");
    expect(items[12].fastenerSpec?.material).toBeNull();
    expect(items[12].description).toMatch(/EG Finish/);
    expect(items[12].description).toMatch(/CN/);
  });

  it("keeps the original wording and row evidence for owner verification", () => {
    expect(items[0].description).toMatch(/THREADED ROD PART NO: NT33008 SIZE 8 MM 3 METER LENGTH/);
    expect(items[16].description).toBe("MTC Hex Nut FG Finish M10");
    expect(items[17].description).toBe("MTC Hex Nut EG Finish M12");
    expect(items[0].sourceRef).toMatch(/row 1/);
    expect(items[0].evidence?.some((entry) => entry.field === "quantity")).toBe(true);
    // Missing engineering data stays missing and is visible, not defaulted.
    expect(items[0].fastenerSpec).toMatchObject({ material: null, propertyClass: null, finish: null });
    expect(items[0].missingFields).toEqual([]);
  });
});

/**
 * Row-level evidence over the same reference rows, transcribed from the original
 * image. The stamp over rows 7-9 and the EG/FG tokens on rows 17-18 are the two
 * places where the fixture used to disagree with the source.
 */
describe("reference RFQ row source evidence", () => {
  const sourceRows = sourceRowsFrom([
    {
      filename: "whatsapp-rfq.webp",
      text: REFERENCE_ROWS.map(([description, quantity]) => `${description} ${quantity}`).join("\n"),
    },
  ]);
  // `ocrText` is the OCR transcription recorded for this image. It is passed
  // separately so the layer compares the two readings row by row; here they agree.
  const ocrText = REFERENCE_ROWS.map(([description, quantity]) => `${description} ${quantity}`).join("\n");
  const evidenceItems = attachRowEvidence(
    REFERENCE_ROWS.map(
      ([description, quantity]): ExtractedItem => ({
        description,
        quantity: Number(quantity.replace(/,/g, "")),
        unit: "pcs",
        missingFields: [],
        confidence: {},
      }),
    ),
    sourceRows,
    { ocrText },
  );

  it("keeps rows 7-9 as a bare nut, never a hex nut invented from the fixture", () => {
    for (const index of [6, 7, 8]) {
      expect(evidenceItems[index].description).toMatch(/^NUT PART NO: NT331/);
      expect(evidenceItems[index].description).not.toMatch(/HEX/);
    }
  });

  it("marks rows 7-9 as an ambiguous product type that requires owner review", () => {
    for (const index of [6, 7, 8]) {
      expect(evidenceItems[index].sourceEvidence?.productType?.stated).toBeNull();
      expect(evidenceItems[index].sourceEvidence?.productType?.ambiguous).toBe(true);
      expect(evidenceItems[index].sourceEvidence?.reviewRequired).toBe(true);
      expect(evidenceItems[index].missingFields).toContain("Product type");
    }
  });

  it("keeps row 17 on FG and row 18 on EG as the image shows", () => {
    expect(evidenceItems[16].sourceEvidence?.finish?.originalToken).toBe("FG");
    expect(evidenceItems[16].sourceEvidence?.finish?.ocrToken).toBe("FG");
    expect(evidenceItems[17].sourceEvidence?.finish?.originalToken).toBe("EG");
    expect(evidenceItems[17].sourceEvidence?.finish?.ocrToken).toBe("EG");
  });

  it("keeps rows 13-16 and 19-20 on EG", () => {
    for (const index of [12, 13, 14, 15, 18, 19]) {
      expect(evidenceItems[index].sourceEvidence?.finish?.originalToken).toBe("EG");
    }
  });

  it("never infers a finish from a neighbouring row", () => {
    // Every MTC row carries the token printed on its own line: four EG rod/washer
    // rows, then FG, then EG, then two EG anchor rows.
    expect(evidenceItems.slice(12, 20).map((item) => item.sourceEvidence?.finish?.originalToken)).toEqual([
      "EG", "EG", "EG", "EG", "FG", "EG", "EG", "EG",
    ]);
    // A row is never flagged as disagreeing with its own OCR reading.
    expect(evidenceItems.slice(12, 20).every((item) => item.sourceEvidence?.finish?.disagreement === false)).toBe(
      true,
    );
    // The threaded-rod rows state no finish, so none is supplied from the MTC rows below.
    expect(evidenceItems.slice(0, 12).every((item) => item.sourceEvidence?.finish?.originalToken == null)).toBe(
      true,
    );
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
