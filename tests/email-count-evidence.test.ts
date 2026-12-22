import { describe, expect, it } from "vitest";
import { finalizeItems } from "../src/lib/ai/extract";
import { emailCountProof, normalizeEmailCount } from "../src/lib/intake/emailCountEvidence";
import { parseExtractedItemRow } from "../src/lib/validation/extraction";

const description = "M12 × 50 mm fully threaded hex bolts, DIN 933, property class 8.8, zinc plated";
const quote = "100 " + description;
const item = {
  description,
  quantity: 100,
  unit: null,
  sourceRef: "Email body",
  evidence: [{ field: "countUnit", value: "pcs", quote, sourceRef: "Email body" }],
};
const body = "Hello,\n\nCould you quote " + quote + ", for delivery to Dubai? Please include price in AED and lead time.\n\nThanks.";

describe("model-proposed count unit in plain-text enquiries", () => {
  it("accepts bought-as-individuals count with proof through model validation and strict finalization", () => {
    const model = parseExtractedItemRow(item);
    expect(model.ok).toBe(true);
    if (!model.ok) return;
    const [line] = finalizeItems([normalizeEmailCount(model.item, body)], { strictUnits: true });
    expect(line!.unit).toBe("pcs");
    expect(line!.quantity).toBe(100);
    expect(line!.missingFields).not.toContain("unit");
    expect(line!.evidence).toEqual(expect.arrayContaining([item.evidence[0]]));
  });

  it("does not populate a default without the model's grounded interpretation", () => {
    expect(normalizeEmailCount({ ...item, evidence: [] }, body).unit).toBeNull();
    expect(normalizeEmailCount(item, "Could you quote 100 zinc plated hex bolts?").unit).toBeNull();
  });

  it("preserves explicit, non-count commercial units", () => {
    expect(normalizeEmailCount({ ...item, unit: "box" }, body).unit).toBe("box");
  });

  it.each([
    "Could you quote 10 " + description + "?",
    "Could you quote 1100 " + description + "?",
    "Could you quote 1,100 " + description + "?",
    "Could you quote 1.100 " + description + "?",
    "Could you quote 100 boxes of " + description + "?",
    "Could you quote " + quote + " or 5 boxes?",
    "Could you quote approximately " + quote + "?",
    "Could you quote " + quote + " or " + quote + "?\n" + quote,
    "> Could you quote " + quote + "?",
  ])("holds output that cannot be tied to a single unambiguous count: %s", (source) => {
    expect(emailCountProof(item, source)).toBeNull();
  });

  it("does not import unit evidence from an attachment or table cell", () => {
    expect(emailCountProof({ ...item, sourceRef: "Sheet1 row 2" }, body)).toBeNull();
    expect(emailCountProof({ ...item, sourceRef: "Email body table 1 row 2" }, body)).toBeNull();
  });
});
