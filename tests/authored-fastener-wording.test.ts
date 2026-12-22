import { describe, expect, it } from "vitest";
import { classifyProcurementPacket, extractProcurementRows } from "../src/lib/intake/procurementPacket";
import { readDemandTable } from "../src/lib/intake/procurementTable";

function run(description: string, verified = true, name = "Email body") {
  const packet = classifyProcurementPacket([], { id: "request", body: "", subject: null });
  const table = readDemandTable({
    id: "verified-test", source: name, sheet: null, page: null, slide: null,
    confidence: "HIGH", units: [], header: ["Description", "Quantity", "Unit"],
    rows: [{ rowNumber: 4, cells: [description, "38", "NOS"] }],
  }, true);
  packet.rows.push({ ...table.rows[0], key: "exact-row", sourceDocumentId: "request", filename: name });
  return extractProcurementRows(packet, verified ? { verifiedAuthoredBodyDocumentId: "request" } : {}).items[0];
}

describe("authored fastener wording remains observational", () => {
  it("maps the source's explicit self-locking wording to the existing lock-nut family without guessing a variant", () => {
    const line = run("SS Self-locking nut M24");
    expect(line.authoredFastenerWording).toEqual({
      scope: "AUTHORED_BODY_DESCRIPTION_ONLY", sourceDocumentId: "request", rowRef: "Email body row 4",
      statedKind: "SELF_LOCKING_NUT", statedPhrase: "Self-locking nut",
      canonicalFamily: "LOCK_NUT", materialLiteral: "SS", threadCoverageLiteral: null,
    });
    expect(line.fastenerSpec).toEqual(run("SS Self-locking nut M24", false).fastenerSpec);
    expect(line.authoredFastenerWording).not.toHaveProperty("material");
    expect(line.authoredFastenerWording).not.toHaveProperty("grade");
    expect(line.authoredFastenerWording).not.toHaveProperty("pitch");
  });

  it("retains tapping, full-thread, and pair wording separately without becoming a hex bolt or changing NOS", () => {
    const tap = run("MS Tapping bolt Fully-threaded M14X35");
    expect(tap.authoredFastenerWording).toMatchObject({
      statedKind: "TAPPING_BOLT", statedPhrase: "Tapping bolt", canonicalFamily: null,
      materialLiteral: "MS", threadCoverageLiteral: "Fully-threaded",
    });
    expect(tap.fastenerSpec).toEqual(run("MS Tapping bolt Fully-threaded M14X35", false).fastenerSpec);
    const pair = run("MS BOLT + NUT 16X42");
    expect(pair.authoredFastenerWording).toMatchObject({ statedKind: "NUT_BOLT_PAIR", statedPhrase: "BOLT + NUT", canonicalFamily: null });
    expect(pair.authoredFastenerWording).not.toHaveProperty("quantity");
    expect(pair.quantity).toBe(38);
    expect(pair.procurementEvidence.fields.unit.value).toBe("NOS");
    expect(pair.fastenerSpec).toEqual(run("MS BOLT + NUT 16X42", false).fastenerSpec);
  });

  it("does not make claims from unproved files, negations, multi-item lines or conflicting coverage", () => {
    for (const phrase of ["Not a self locking nut", "Tapping bolt or hex bolt M14", "MS NUT & BOLT with washers", "SS BOLT 14X30"]) {
      expect(run(phrase).authoredFastenerWording).toBeUndefined();
    }
    expect(run("SS SELF LOCKING NUT M24", false).authoredFastenerWording).toBeUndefined();
    expect(run("MS TAPPING BOLT M12", true, "inline-catalogue").authoredFastenerWording).toBeUndefined();
    expect(run("MS TAPPING BOLT FULL THREAD PART THREAD M14").authoredFastenerWording?.threadCoverageLiteral).toBeNull();
  });
});
