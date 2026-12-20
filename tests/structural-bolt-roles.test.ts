import { describe, expect, it } from "vitest";
import { finalizeItems } from "../src/lib/ai/extract";
import { structuralBoltSourceRoles } from "../src/lib/fasteners/structuralBoltRoles";
import { readDemandTable } from "../src/lib/intake/procurementTable";
import { verifyBodySchedule } from "../src/lib/intake/bodyScheduleProof";
import { classifyProcurementPacket, extractProcurementRows } from "../src/lib/intake/procurementPacket";

const localRow = (description: string) => ({ description, quantity: 73, unit: "set", sourceRef: "row 2", confidence: {}, missingFields: [] });

describe("proved structural bolt semantic roles", () => {
  it("never uses a bare design designation as a claimed material or grade", () => {
    const row = localRow("Hex bolt M20 x 75 mm ASTM-A325");
    const [item] = finalizeItems([{ ...row, material: "A325", grade: "ASTM A325" }]);
    expect(item).toMatchObject({ description: row.description, material: null, grade: null, standard: "ASTM A325",
      fastenerSpec: { material: null, propertyClass: null, standard: "ASTM A325" } });
    expect(item.rowReview).toBeUndefined();
  });
  it("keeps source labels, physical kit ordering and the design and property class separate", () => {
    const row = localRow("Hex bolt M20 x 75 mm, bolt: ASTM-A325-10.9, nut: ASTM A563M, washer: F436M");
    const [item] = finalizeItems([row]);
    expect(item).toMatchObject({
      description: row.description, quantity: 73, standard: "ASTM A325", material: null, grade: "10.9",
      fastenerSpec: { standard: "ASTM A325", propertyClass: "10.9" },
      otherSpecs: { boltStandard: "ASTM-A325", boltPropertyClass: "10.9", nutDesignation: "ASTM A563M", washerDesignation: "F436M" },
      rowReview: { unsure: true, flags: ["structural_fastener_assembly_verification"] },
    });
  });
  it("binds an exact proved authored note to its own row, not another document or adjacent nut", () => {
    const body = [
      "Please quote the items below.",
      "Number Description Unit of Measure Quantity ExternalNote",
      "1 BLT ASSY;HXGN,M20,75MM,CS,10.9,2.5MM,1 Set 73 ;Item text:BOLT ASSEMBLY;",
      "MATERIAL: CS", "MATERIAL GRADE: 10.9", "MATERIAL SPECIFICATION: ASTMA325/A153",
      "NUT QUANTITY: 1", "NUT MATERIAL: STL ASTM A563M",
      "2 Hex bolt M16 x 60 mm ASTM A325 Each 12 ;Item text: use sealed packaging.",
      "Best regards,",
    ].join("\n");
    const proof = verifyBodySchedule(body);
    if (proof.kind !== "verified") throw Error("invalid source proof: " + JSON.stringify(proof));
    const parsed = readDemandTable(proof.table, true);
    const packet = classifyProcurementPacket([], { id: "source-a", subject: "RFQ", body });
    parsed.rows.forEach((row, index) => packet.rows.push({ ...row, sourceDocumentId: "source-a", filename: "Email body", key: "source-a:" + index }));
    const { items } = extractProcurementRows(packet, { verifiedAuthoredBodyDocumentId: "source-a" });
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({ material: "CS", grade: "10.9", standard: "ASTM A325",
      fastenerSpec: { standard: "ASTM A325", propertyClass: "10.9", material: "CS" },
      otherSpecs: { boltStandard: "ASTMA325", nutDesignation: "STL ASTM A563M", assemblyCoatingStandard: "A153" },
      rowReview: { flags: expect.arrayContaining(["structural_fastener_assembly_verification"]) } });
    expect(items[1]).toMatchObject({ material: null, grade: null, standard: "ASTM A325" });
    expect(items[1].otherSpecs?.nutDesignation).toBeUndefined();
    expect(items[1].otherSpecs?.assemblyCoatingStandard).toBeUndefined();
    const unproved = extractProcurementRows(packet, { verifiedAuthoredBodyDocumentId: "not-this-document" }).items[0];
    expect(unproved.otherSpecs?.nutDesignation).toBeUndefined();
    expect(unproved.otherSpecs?.assemblyCoatingStandard).toBeUndefined();
  });
  it("does not use a component standard alone to infer the bolt design, coating or steel", () => {
    expect(structuralBoltSourceRoles("Hex bolt M18", "NUT MATERIAL: ASTM A563M\nWASHER: F436M")).toBeNull();
    expect(structuralBoltSourceRoles("Hex nut M18 for ASTM A325 bolt", "NUT MATERIAL: ASTM A563M")).toBeNull();
    expect(structuralBoltSourceRoles("Hex bolt M18", "NUT DETAILS:\nMATERIAL SPECIFICATION: ASTM A325")).toBeNull();
    const roles = structuralBoltSourceRoles("Hex bolt M18 ASTM A325", "MATERIAL SPECIFICATION: ASTM A325/A153");
    expect(roles).toMatchObject({ standard: "ASTM A325", material: null, grade: null, otherSpecs: { assemblyCoatingStandard: "A153" } });
    const [item] = finalizeItems([localRow("Hex bolt M18 ASTM A325/A153")]);
    expect(item.fastenerSpec?.finish).toBeNull();
  });
  it("never selects one of two conflicting scoped grades or A325 suffixes", () => {
    const row = localRow("Hex bolt M18 ASTM A325-8.8");
    const [item] = finalizeItems([row], { verifiedFastenerNote: { sourceRef: row.sourceRef,
      text: "Bolts: ASTM A325M-10.9\nGRADE: 10.9" } });
    expect(item).toMatchObject({ grade: null, standard: null, fastenerSpec: { propertyClass: null, standard: null },
      otherSpecs: { boltStandard: "ASTM A325 / ASTM A325M", boltPropertyClass: "10.9 / 8.8" },
      rowReview: { unsure: true } });
  });
  it("does not retype an A325 grade qualifier or silently choose among multiple designs", () => {
    expect(structuralBoltSourceRoles("Hex bolt M20 ASTM F3125 Grade A325", null)).toBeNull();
    const [mixed] = finalizeItems([localRow("Hex bolt M20 ASTM A325/F3125")]);
    expect(mixed).toMatchObject({ standard: null, fastenerSpec: { standard: null },
      otherSpecs: { boltStandard: "ASTM A325 / F3125" },
      rowReview: { flags: ["structural_fastener_assembly_verification"] } });
  });
  it("does not borrow an optional source note across multiple rows", () => {
    const rows = [localRow("Hex bolt M18 ASTM A325"), { ...localRow("Hex bolt M20 ASTM A325"), sourceRef: "row 3" }];
    const out = finalizeItems(rows, { verifiedFastenerNote: { sourceRef: rows[0].sourceRef, text: "NUT: ASTM A563M" } });
    expect(out.every(item => !item.otherSpecs?.nutDesignation)).toBe(true);
  });
  it("leaves independently classified ASTM metal grades and DIN kits untouched", () => {
    const [pipe, stud, ding] = finalizeItems([
      localRow("Pipe ASTM A106 GR.B seamless DN 50"),
      localRow("Stud bolt M18 ASTM A193 B7"),
      localRow("Hex bolt M18 x 45 DIN 933"),
    ]);
    expect(pipe.standard).toMatch(/ASTM A106/);
    expect(stud.fastenerSpec?.propertyClass).toBe("A193 B7");
    expect(ding.fastenerSpec?.standard).toBe("DIN 933");
    expect(ding.rowReview).toBeUndefined();
  });
});
