import { beforeEach, describe, expect, it, vi } from "vitest";
const run = vi.hoisted(() => ({ review: vi.fn(), enabled: vi.fn(() => true) }));
vi.mock("../src/lib/ai/governor", () => ({
  governorEnabled: run.enabled,
  reviewWithGovernor: run.review,
}));
import { governExtraction } from "../src/lib/intake/extractionGovernor";
import { parseLineItems, type ItemDraft } from "../src/lib/ai/extract";
import { analyzeDocument } from "../src/lib/intake/documentIntelligence";
import { classifyProcurementPacket, extractProcurementRows, verifyProcurementRows } from "../src/lib/intake/procurementPacket";
import { ogsBody, ogsSubject, ogsWorkbook } from "./fixtures/ogs-procurement";
import { procurementReadiness } from "../src/lib/workflow/procurementReadiness";

const body = "10 PCS HEX NUT DIN 934 M16.\n20 PCS FLAT WASHER DIN 125 M16.";
const ready = (item: ItemDraft) => procurementReadiness({
  ...item, unit: item.unit ?? null, category: null, missingFields: "[]", extractedJson: JSON.stringify(item),
}).canRequest;
function extract() {
  return [
    "10 PCS HEX NUT DIN 934 M16.",
    "20 PCS FLAT WASHER DIN 125 M16.",
  ].map((line, i) => ({ ...parseLineItems(line, `Email body row ${i + 1}`)[0] }));
}

describe("source-line extraction governor", () => {
  beforeEach(() => {
    run.review.mockReset();
    run.enabled.mockReturnValue(true);
  });
  it("keeps an evidenced sibling moving and holds the row with a mismatched quantity", async () => {
    const items = extract();
    items[1].quantity = 25;
    run.review.mockResolvedValue({ ok: true, data: { rows: [
      { id: "0", verdict: "supported", evidence: "10 PCS HEX NUT DIN 934 M16." },
      { id: "1", verdict: "mismatch", evidence: "20 PCS FLAT WASHER DIN 125 M16." },
    ] } });
    const result = await governExtraction({ enquiryId: "REQ", items, sourceDocuments: [], body });
    expect(result).toEqual({ checked: 2, held: 1, semanticReviews: 1 });
    expect(ready(items[0])).toBe(true);
    expect(ready(items[1])).toBe(false);
    expect(items[1].quantity).toBe(25); // never silently rewrite a spec
  });
  it.each([true, false])("blocks duplicate original row references with paid reviewer enabled = %s", async (enabled) => {
    run.enabled.mockReturnValue(enabled);
    const [first] = extract();
    const items = [first, { ...first }];
    await governExtraction({ enquiryId: "REQ", items, sourceDocuments: [], body });
    expect(run.review).not.toHaveBeenCalled();
    for (const item of items) expect(item.rowReview?.flags).toContain("governor_duplicate_row");
  });
  it("rejects copied evidence and does not ask AI to corroborate a nonexistent original", async () => {
    const items = extract();
    run.review.mockResolvedValue({ ok: true, data: { rows: [
      { id: "0", verdict: "supported", evidence: "20 PCS FLAT WASHER" },
    ] } });
    await governExtraction({ enquiryId: "REQ", items, sourceDocuments: [], body: body.split("\n")[0] });
    expect(items[0].rowReview?.flags).toContain("governor_extraction_unverified");
    expect(items[1].rowReview?.flags).toContain("governor_missing_evidence");
  });
  it("reconciles all 19 spreadsheet lines and catches a cross-row valve substitution", async () => {
    const document = {
      ...await analyzeDocument(await ogsWorkbook(), "valves.xlsx"),
      id: "valves", filename: "valves.xlsx", kind: "excel" as const,
    };
    const packet = classifyProcurementPacket([document], { id: "mail", body: ogsBody, subject: ogsSubject });
    const { items } = extractProcurementRows(packet);
    expect(items).toHaveLength(19);
    const check = items.find((item) => item.industrialSpec?.attributes.valveType === "check");
    expect(check?.industrialSpec).toBeDefined();
    const corrupted = { ...check!, industrialSpec: { ...check!.industrialSpec!,
      attributes: { ...check!.industrialSpec!.attributes, valveType: "gate", operation: "Handwheel" } } };
    const problems = verifyProcurementRows(packet.rows, items.map((item) => item === check ? corrupted : item), packet.references);
    expect(problems).toEqual(expect.arrayContaining([
      { key: check!.sourceKey, code: "valve_type_source_mismatch" },
      { key: check!.sourceKey, code: "unsupported_valve_operation" },
    ]));
    expect(problems.every(({ key }) => key === check!.sourceKey)).toBe(true);
  });
  it("holds the row when the independent model is unavailable", async () => {
    const [item] = extract();
    run.review.mockResolvedValue({ ok: false, reason: "unavailable" });
    await governExtraction({ enquiryId: "REQ", items: [item], sourceDocuments: [], body });
    expect(item.rowReview?.flags).toContain("governor_extraction_unavailable");
  });
});
