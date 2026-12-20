import { describe, expect, it } from "vitest";
import type { SourceDocument } from "../src/lib/ai/extract";
import { verifyVisualDemand, type VisualDemandCandidate } from "../src/lib/intake/visualDemandVerification";

const header = "Line | Description | Qty | Unit";
const line1 = "1 | Hex bolts M16 x 80 ASTM A193 B7 | 24 | PCS";
const line2 = "2 | Gate valve NPS 2 CL 600 A182 F316L | 3 | EA";
const text = [header, line1, line2, "Total item lines: 2"].join("\n");
const image = (overrides: Partial<SourceDocument> = {}): SourceDocument => ({
  id: "fixture-image", filename: "schedule.jpg", format: "JPEG", kind: "image", pageCount: 1,
  text, unreadable: false, metadata: { ocrConfidence: 98 },
  images: ["data:image/jpeg;base64,offline-fixture"], ...overrides,
});
const bolt: VisualDemandCandidate = {
  sourceRef: "schedule.jpg image row 1", description: "Hex bolts M16 x 80 ASTM A193 B7", quantity: 24, unit: "pcs",
};
const valve: VisualDemandCandidate = {
  sourceRef: "schedule.jpg image row 2", description: "Gate valve NPS 2 CL 600 A182 F316L", quantity: 3, unit: "each",
};

describe("independent local OCR verification for visual demand", () => {
  it("preserves the canonical original row and corroborates exact spec, quantity and explicit unit", () => {
    expect(verifyVisualDemand([image()], [valve, bolt])).toEqual({
      verified: true,
      rows: [
        { sourceDocumentId: "fixture-image", filename: "schedule.jpg", rowNumber: 1,
          sourceRef: bolt.sourceRef, description: bolt.description, quantity: 24, unit: "pcs", originalText: line1 },
        { sourceDocumentId: "fixture-image", filename: "schedule.jpg", rowNumber: 2,
          sourceRef: valve.sourceRef, description: valve.description, quantity: 3, unit: "pcs", originalText: line2 },
      ],
    });
  });

  it("binds reordered cells only to unique printed headers on complete sources", () => {
    const cells = ["Qty", "UOM", "Description"];
    const values = ["24", "PCS", bolt.description];
    for (const order of [[0,1,2],[0,2,1],[1,0,2],[1,2,0],[2,0,1],[2,1,0]]) {
      const head = ["Line", ...order.map(i => cells[i])].join(" | ");
      const row = ["1", ...order.map(i => values[i])].join(" | ");
      const doc = (h:string, r:string) => image({text:[h,r,"Total item lines: 1"].join("\n")});
      expect(verifyVisualDemand([doc(head,row)], [bolt])).toMatchObject({verified:true,rows:[{originalText:row}]});
      for (const [h,r] of [[head.replace("Qty","Price"), row],[head.replace("Qty","UOM"),row],
        [head,row+" | discount"],[head,row.replace("24","12")],[head,row.replace("PCS","")]])
        expect(verifyVisualDemand([doc(h,r)], [bolt]).verified).toBe(false);
    }
  });
  it.each([
    { ...valve, description: "Gate valve NPS 2 CL 600 A182 F316" },
    { ...valve, description: "Gate valve NPS 2 CL 300 A182 F316L" },
    { ...valve, description: "Gate valve NPS 2 CL 600 A182 F316L - fast delivery" },
    { ...valve, description: "Gate valve NPS 2 CL 600 A182 f316l" },
    { ...valve, quantity: 600 },
    { ...valve, quantity: 24 },
    { ...valve, quantity: null },
    { ...valve, unit: "set" },
    { ...valve, unit: undefined },
  ])("holds if any specification, quantity, or unit differs", (candidate) => {
    expect(verifyVisualDemand([image()], [bolt, candidate])).toEqual({ verified: false, reason: "candidate_mismatch" });
  });

  it("does not promote an unverified field even when the exact product matches", () => {
    const modelAdded = { ...bolt, model: "fictional", otherSpecs: { material: "not stated" } };
    const result = verifyVisualDemand([image()], [modelAdded, valve]);
    expect(result.verified).toBe(true);
    if (result.verified) {
      expect(result.rows[0]).not.toHaveProperty("model");
      expect(result.rows[0]).not.toHaveProperty("otherSpecs");
    }
  });

  it("holds on duplicate locators, undefined/duplicate original document identities, or extra rows", () => {
    expect(verifyVisualDemand([image()], [bolt, bolt, valve])).toEqual({ verified: false, reason: "duplicate_candidate_row" });
    expect(verifyVisualDemand([image({ id: undefined })], [bolt, valve])).toEqual({ verified: false, reason: "ambiguous_source" });
    expect(verifyVisualDemand([image(), image({ id: "second", filename: "SCHEDULE.JPG" })], [bolt, valve]))
      .toEqual({ verified: false, reason: "ambiguous_source" });
    expect(verifyVisualDemand([image(), image({ filename: "another.jpg" })], [bolt, valve]))
      .toEqual({ verified: false, reason: "ambiguous_source" });
    expect(verifyVisualDemand([image()], [bolt, valve, { ...valve, sourceRef: "schedule.jpg image row 3" }]))
      .toEqual({ verified: false, reason: "unknown_candidate_row" });
    expect(verifyVisualDemand([image()], [bolt, { ...valve, sourceRef: "schedule.jpg page 1 row 2" }]))
      .toEqual({ verified: false, reason: "unknown_candidate_row" });
  });

  it("does not match another image on the same packet or allow a partially covered second source", () => {
    const second = image({ id: "second", filename: "second.jpg", text: [header, line1, "Total item lines: 1"].join("\n") });
    expect(verifyVisualDemand([image(), second], [bolt, valve])).toEqual({ verified: false, reason: "missing_candidate_rows" });
    expect(verifyVisualDemand([image(), second], [bolt, valve, { ...bolt, sourceRef: "second.jpg image row 1" }]).verified).toBe(true);
    expect(verifyVisualDemand([image(), second], [bolt, { ...valve, sourceRef: "second.jpg image row 1" }]))
      .toEqual({ verified: false, reason: "candidate_mismatch" });
  });

  it.each([
    text.replace("Total item lines: 2", ""),
    text.replace("Total item lines: 2", "Total quantity: 27"),
    text.replace("Total item lines: 2", "Total item lines: 3"),
    text.replace(line2, line2.replace("2 |", "3 |")),
    text.replace(line2, line2.replace("2 |", "1 |")),
  ])("holds if the original physical row count/sequence cannot be reconciled", (incomplete) => {
    expect(verifyVisualDemand([image({ text: incomplete })], [bolt, valve])).toEqual({ verified: false, reason: "incomplete_ocr_rows" });
  });

  it("holds if the model omitted an independently visible source row", () => {
    expect(verifyVisualDemand([image()], [bolt])).toEqual({ verified: false, reason: "missing_candidate_rows" });
  });

  it.each([
    text.replace(" | 3 | EA", " | 600 psi | EA"),
    text.replace(" | 3 | EA", " | 3 days | EA"),
    text.replace(" | 3 | EA", " | 3 |"),
    text.replace(" | 3 | EA", " | 3,000 | EA"),
    text.replace(" | 3 | EA", " | 3 | EA | delivery: urgent"),
    text.replace(line2, "2 | ASTM A193 grade B7 | 3 | EA"),
    text.replace(line2, "2 | Lead time for Gate valve in working days | 3 | EA"),
  ])("holds rather than sourcing material alone, ignoring a column or reading a delivery figure as demand", (malformed) => {
    expect(verifyVisualDemand([image({ text: malformed })], [bolt, valve])).toEqual({ verified: false, reason: "invalid_demand_row" });
  });

  it("holds on OCR that flattened away table columns or contains unrecognized text around the schedule", () => {
    const flat = text.replaceAll(" | ", " ");
    expect(verifyVisualDemand([image({ text: flat })], [bolt, valve])).toEqual({ verified: false, reason: "unstructured_ocr" });
    expect(verifyVisualDemand([image({ text: "Customer notes and more requirements\n" + text })], [bolt, valve]))
      .toEqual({ verified: false, reason: "unstructured_ocr" });
    expect(verifyVisualDemand([image({ text: text + "\n3 more products continued" })], [bolt, valve]))
      .toEqual({ verified: false, reason: "incomplete_ocr_rows" });
  });

  it.each([
    { kind: "pdf" as const, format: "PDF" },
    { format: "PNG" },
    { pageCount: 2, imagePages: [1, 2] },
    { imagePages: [1] },
    { images: undefined },
    { recoveredFromSaved: true },
    { unreadable: true },
  ])("holds without an original attested single-frame image", (overrides) => {
    expect(verifyVisualDemand([image(overrides)], [bolt, valve])).toEqual({ verified: false, reason: "unsupported_source" });
  });

  it("holds without high-confidence independent OCR, even with perfectly consistent model rows", () => {
    for (const metadata of [undefined, { ocrConfidence: 92 }, { ocrConfidence: "99" }, { ocrConfidence: Infinity }]) {
      expect(verifyVisualDemand([image({ metadata })], [bolt, valve])).toEqual({ verified: false, reason: "unreliable_ocr" });
    }
  });
});
