import { describe, expect, it } from "vitest";

import {
  attachRowEvidence,
  evidenceForItem,
  findSourceRow,
  finishTokenIn,
  normalizedFinishIn,
  productTypeIn,
  restoreStatedType,
  sourceRowsFrom,
} from "../src/lib/ai/rowEvidence";
import { ExtractedItemSchema } from "../src/lib/validation/extraction";
import type { ExtractedItem } from "../src/lib/validation/extraction";

const item = (overrides: Partial<ExtractedItem> = {}): ExtractedItem => ({
  description: "NUT PART NO: NT33108 SIZE 8MM",
  quantity: 2500,
  unit: "pcs",
  otherSpecs: { partNumber: "NT33108" },
  missingFields: [],
  confidence: {},
  sourceEvidence: { originalDescription: "NUT PART NO: NT33108 SIZE 8MM", reviewRequired: false, confidence: 0.9 },
  ...overrides,
});

const bareItem = (description: string, quantity = 1): ExtractedItem => ({
  description,
  quantity,
  unit: "pcs",
  missingFields: [],
  confidence: {},
});

describe("product type evidence", () => {
  it("keeps an explicitly stated hex nut", () => {
    expect(productTypeIn("HEX NUT PART NO: NT33108 SIZE 8MM")).toEqual({ stated: "HEX NUT", ambiguous: false });
  });

  it("does not promote a generic nut to a hex nut", () => {
    const reading = productTypeIn("TECO NUT PART NO: NT33108 SIZE 8MM");
    expect(reading.stated).toBeNull();
    expect(reading.ambiguous).toBe(true);
    expect(restoreStatedType("NUT PART NO: NT33108 SIZE 8MM", "TECO NUT PART NO: NT33108 SIZE 8MM")).toEqual({
      description: "NUT PART NO: NT33108 SIZE 8MM",
      restored: false,
    });
  });

  it("supports a wing nut as its own type", () => {
    expect(productTypeIn("WING NUT M10 ZINC PLATED").stated).toBe("WING NUT");
    expect(productTypeIn("WING NUT M10").ambiguous).toBe(false);
  });

  it("restores a qualifier the model dropped, from the row itself", () => {
    expect(restoreStatedType("NUT PART NO: NT33108 SIZE 8MM", "HEX NUT PART NO: NT33108 SIZE 8MM 2,500")).toEqual({
      description: "HEX NUT PART NO: NT33108 SIZE 8MM",
      restored: true,
    });
  });

  it("treats a bare nut with no qualifier as ambiguous and review-required", () => {
    const { evidence } = evidenceForItem(item(), { text: "NUT PART NO: NT33108 SIZE 8MM", ref: "rfq.webp" });
    expect(evidence.productType.ambiguous).toBe(true);
    expect(evidence.reviewRequired).toBe(true);
    expect(evidence.note).toMatch(/confirm the type/i);
  });

  it("does not flag a washer as an ambiguous type", () => {
    expect(productTypeIn("WASHER PART NO: NT33208 SIZE 8MM")).toEqual({ stated: null, ambiguous: false });
  });
});

describe("finish evidence", () => {
  it("reads the row's own finish token verbatim", () => {
    expect(finishTokenIn("MTC Hex Nut FG Finish M12")).toBe("FG");
    expect(finishTokenIn("MTC Hex Nut EG Finish M12")).toBe("EG");
    expect(finishTokenIn("MTC Hex Nut M12")).toBeNull();
  });

  it("does not canonicalise a two-letter customer abbreviation", () => {
    expect(normalizedFinishIn("MTC Hex Nut EG Finish M12")).toBeNull();
    expect(normalizedFinishIn("Hot dip galvanized")).toBe("HOT_DIP_GALVANIZED");
  });

  it("never copies a finish from a neighbouring row", () => {
    const rows = sourceRowsFrom([
      { filename: "rfq.webp", text: "MTC Hex Nut FG Finish M10\nMTC Hex Nut EG Finish M12" },
    ]);
    const [first, second] = attachRowEvidence([bareItem("MTC Hex Nut M10"), bareItem("MTC Hex Nut M12")], rows);
    expect(first.sourceEvidence?.finish?.originalToken).toBe("FG");
    expect(second.sourceEvidence?.finish?.originalToken).toBe("EG");
    expect(first.sourceEvidence?.finish?.disagreement).toBe(false);
    expect(second.sourceEvidence?.finish?.disagreement).toBe(false);
  });

  it("preserves both readings and flags review when OCR disagrees", () => {
    const { evidence } = evidenceForItem(
      bareItem("MTC Hex Nut FG Finish M12"),
      { text: "MTC Hex Nut FG Finish M12", ref: "rfq.webp" },
      { ocrText: "MTC Hex Nut EG Finish M12 2,600" },
    );
    expect(evidence.finish.originalToken).toBe("FG");
    expect(evidence.finish.ocrToken).toBe("EG");
    expect(evidence.finish.disagreement).toBe(true);
    expect(evidence.finish.reviewRequired).toBe(true);
    expect(evidence.reviewRequired).toBe(true);
    expect(evidence.note).toMatch(/disagree/i);
  });

  it("keeps the row as the source of truth when OCR disagrees", () => {
    const { description } = evidenceForItem(
      bareItem("MTC Hex Nut FG Finish M12"),
      { text: "MTC Hex Nut FG Finish M12", ref: "rfq.webp" },
      { ocrText: "MTC Hex Nut EG Finish M12 2,600" },
    );
    expect(description).toBe("MTC Hex Nut FG Finish M12");
  });

  it("adds a review label instead of silently resolving a disagreement", () => {
    const [result] = attachRowEvidence(
      [bareItem("MTC Hex Nut FG Finish M12", 2600)],
      sourceRowsFrom([{ filename: "rfq.webp", text: "MTC Hex Nut FG Finish M12" }]),
      { ocrText: "MTC Hex Nut EG Finish M12" },
    );
    expect(result.missingFields).toContain("Finish (confirm)");
    expect(result.description).toBe("MTC Hex Nut FG Finish M12");
  });

  it("retains a same-row finish conflict when a neighbouring OCR line agrees with the model", () => {
    const ocrText = "MTC Hex Nut FG Finish M10 15,750\nMTC Hex Nut EG Finish M12 2,600";
    const [result] = attachRowEvidence(
      [bareItem("MTC Hex Nut FG Finish M12", 2600)],
      sourceRowsFrom([{ filename: "rfq.webp", text: ocrText }]),
      { ocrText },
    );
    expect(result.sourceEvidence).toMatchObject({
      rowRef: "rfq.webp line 2",
      originalDescription: "MTC Hex Nut EG Finish M12 2,600",
      finish: { originalToken: "FG", ocrToken: "EG", disagreement: true },
    });
    expect(result.missingFields).toContain("Finish (confirm)");
  });

  it("removes an unsupported subtype from a nut when its own source row is generic", () => {
    const [result] = attachRowEvidence(
      [{ ...item(), description: "HEX NUT PART NO: NT33108 SIZE 8MM" }],
      sourceRowsFrom([{ filename: "rfq.webp", text: "NUT PART NO: NT33108 SIZE 8MM" }]),
    );
    expect(result.description).toBe("NUT PART NO: NT33108 SIZE 8MM");
    expect(result.missingFields).toContain("Product type");
  });
});

describe("row alignment", () => {
  const rows = sourceRowsFrom([
    {
      filename: "rfq.webp",
      text: [
        "THREADED ROD PART NO: NT33008 SIZE 8 MM 3 METER LENGTH 1,600",
        "NUT PART NO: NT33108 SIZE 8MM 2,500",
        "MTC Hex Nut FG Finish M10 15,750",
      ].join("\n"),
    },
  ]);

  it("matches a row by part number", () => {
    expect(findSourceRow(item(), rows)?.text).toContain("NT33108");
  });

  it("matches a row without a part number by wording, not by position", () => {
    expect(findSourceRow(bareItem("MTC Hex Nut FG Finish M10", 15750), rows)?.text).toBe(
      "MTC Hex Nut FG Finish M10 15,750",
    );
  });

  it("returns no row rather than guessing when nothing overlaps", () => {
    expect(findSourceRow(bareItem("Stainless elbow 90 degree"), rows)).toBeNull();
  });

  it("leaves items untouched when the document has no rows", () => {
    const items = [item()];
    expect(attachRowEvidence(items, [])).toEqual(items);
  });

  it("uses table rows as source rows when a document has them", () => {
    const tableRows = sourceRowsFrom([
      {
        filename: "rfq.xlsx",
        text: "ignored text",
        tables: [{ rows: [{ cells: ["HEX NUT", "NT33108", "8MM", "2500"] }] }],
      },
    ]);
    expect(tableRows).toHaveLength(1);
    expect(tableRows[0].text).toBe("HEX NUT NT33108 8MM 2500");
  });

  it("attaches evidence to every item it can align", () => {
    const items = attachRowEvidence([item()], sourceRowsFrom([{ filename: "rfq.webp", text: "NUT PART NO: NT33108 SIZE 8MM" }]));
    expect(items).toHaveLength(1);
    expect(items[0].sourceEvidence?.productType?.ambiguous).toBe(true);
  });
});

describe("evidence round-trip", () => {
  it("survives schema validation and persistence", () => {
    const [withEvidence] = attachRowEvidence(
      [item()],
      sourceRowsFrom([{ filename: "rfq.webp", text: "NUT PART NO: NT33108 SIZE 8MM" }]),
    );
    const parsed = ExtractedItemSchema.parse(JSON.parse(JSON.stringify(withEvidence)));
    expect(parsed.sourceEvidence?.finish?.originalToken).toBeNull();
    expect(parsed.sourceEvidence?.productType?.ambiguous).toBe(true);
    expect(parsed.sourceEvidence?.originalDescription).toBe("NUT PART NO: NT33108 SIZE 8MM");
    expect(parsed.sourceEvidence?.finish?.disagreement).toBe(false);
    expect(parsed.missingFields).toContain("Product type");
  });
});
