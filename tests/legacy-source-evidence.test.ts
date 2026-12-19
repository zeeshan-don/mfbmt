import { describe, expect, it } from "vitest";
import type { ItemDraft, SourceDocument } from "../src/lib/ai/extract";
import { legacyOriginalExcerpt } from "../src/lib/intake/legacySourceEvidence";

const item = (sourceRef: string, description: string) => ({ sourceRef, description } as ItemDraft);
const pdf: SourceDocument = {
  filename: "request.pdf", kind: "pdf", pageCount: 2,
  text: "Gate valve 10 pcs\nCheck valve 20 pcs",
  pages: [{ page: 1, text: "Gate valve 10 pcs" }, { page: 2, text: "Check valve 20 pcs" }],
};
const workbook: SourceDocument = {
  filename: "order.xlsx", kind: "excel", text: "Gate valve 10 pcs\nCheck valve 20 pcs",
  tables: ["A", "B"].map((sheet) => ({
    sheet, id: sheet, source: "order.xlsx", page: null, slide: null, units: [], confidence: "HIGH",
    header: ["Product", "Quantity"], rows: [{ rowNumber: 3, cells: sheet === "A" ? ["Gate valve", "10 pcs"] : ["Check valve", "20 pcs"] }],
  })),
};

describe("AI legacy extraction source provenance", () => {
  it("does not find matching product text on a different PDF page", () => {
    expect(legacyOriginalExcerpt(item("request.pdf page 1", "Check valve"), [pdf], "")).toBe("");
    expect(legacyOriginalExcerpt(item("request.pdf page 2", "Check valve"), [pdf], "")).toBe("Check valve 20 pcs");
    expect(legacyOriginalExcerpt(item("request.pdf page 7", "Check valve"), [pdf], "")).toBe("");
    expect(legacyOriginalExcerpt(item("request.pdf", "Check valve"), [pdf], "")).toBe("");
  });

  it("keeps sheet and row coordinates together", () => {
    expect(legacyOriginalExcerpt(item("order.xlsx · A row 3", "Check valve"), [workbook], "")).toBe("");
    expect(legacyOriginalExcerpt(item('order.xlsx sheet "B" row 3', "Check valve"), [workbook], "")).toBe("Check valve | 20 pcs");
    expect(legacyOriginalExcerpt(item("order.xlsx · B row 4", "Check valve"), [workbook], "")).toBe("");
  });

  it("does not turn a mismatched email row into a general search of its body", () => {
    const email = "10 PCS HEX NUT\n20 PCS FLAT WASHER";
    expect(legacyOriginalExcerpt(item("Email body row 1", "FLAT WASHER"), [], email)).toBe("");
    expect(legacyOriginalExcerpt(item("Email body row 2", "FLAT WASHER"), [], email)).toBe("20 PCS FLAT WASHER");
    expect(legacyOriginalExcerpt(item("Email body", "FLAT WASHER"), [], email)).toBe("20 PCS FLAT WASHER");
    expect(legacyOriginalExcerpt(item("Email body", "FLAT WASHER"), [], email + "\n20 PCS FLAT WASHER")).toBe("");
  });
});
