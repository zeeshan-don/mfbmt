import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { alternateWorkbook, gateDescription, ogsBody, ogsSubject, ogsWorkbook, technicalPdf, waferDescription } from "./fixtures/ogs-procurement";
import { analyzeDocument } from "../src/lib/intake/documentIntelligence";
import { classifyProcurementPacket, extractProcurementRows, verifyProcurementRows, type PacketItem } from "../src/lib/intake/procurementPacket";
import { procurementQuantity } from "../src/lib/catalog/procurementUnits";
import { db, rawDb } from "../src/lib/db";
import { ingestInboundMessage, processInboundMessage, extractEnquiryById } from "../src/lib/workflow/enquiry";
import { procurementReadiness, procurementSummary } from "../src/lib/workflow/procurementReadiness";
import { updateEnquiryItemValues } from "../src/lib/workflow/itemEdit";
import { createDraftSupplierQuoteRequest } from "../src/lib/workflow/supplierQuotes";
import { runSourcingForItem } from "../src/lib/sourcing/engine";
import { runWithTenant } from "../src/lib/tenant";

async function workbookSource(buffer: Buffer, id: string) {
  const doc = await analyzeDocument(buffer, "material.xlsx");
  return { ...doc, id, filename: "material.xlsx", kind: "excel" as const };
}

async function referenceSource(buffer: Buffer, id: string) {
  const doc = await analyzeDocument(buffer, "support.pdf");
  return { ...doc, id, filename: "support.pdf", kind: "pdf" as const };
}

const email = { id: "fixture-email", body: ogsBody, subject: ogsSubject };

describe("sanitized OGS procurement packet", () => {
  it("accounts for every MTO row exactly once and ignores specifications, samples and correspondence as demand", async () => {
    const [workbook, pdf] = await Promise.all([ogsWorkbook(), technicalPdf()]);
    const [sheet, reference] = await Promise.all([workbookSource(workbook, "excel"), referenceSource(pdf, "pdf")]);
    const packet = classifyProcurementPacket([sheet, reference], email);
    expect(packet.decisions.map((entry) => entry.role)).toEqual(["CORRESPONDENCE", "PROCUREMENT_DEMAND", "TECHNICAL_REFERENCE"]);
    const { items, verification } = extractProcurementRows(packet);
    expect(verification).toEqual([]);
    expect(items).toHaveLength(19);
    expect(new Set(items.map((item) => item.sourceKey)).size).toBe(19);
    const [gate, wafer, missing, material] = items;
    expect(gate).toMatchObject({
      description: gateDescription, size: "4in", quantity: 6, unit: null, category: "Valves", material: "A351 CF8M",
      procurementEvidence: { rowNumber: 3, quantityMethod: "calculated",
        fields: { quantity: { address: "H3", value: null, formula: "SUM(D3:F3)" }, certification: { address: "G3", value: "MTC 3.2" } } },
    });
    expect(gate.procurementEvidence.components.map(({ address, cell }) => [address, cell?.value])).toEqual([["D3", 1], ["E3", 2], ["F3", 3]]);
    expect(gate.standard).toBe("API 600");
    expect(gate.technicalEvidence).toEqual(expect.arrayContaining([
      expect.objectContaining({ field: "standard", page: 2, sourceDocumentId: "pdf", decision: "stated" }),
      expect.objectContaining({ field: "material", page: 2, decision: "validated" }),
    ]));
    expect(gate.technicalEvidence.every((entry) => entry.page === 2)).toBe(true);
    expect(wafer).toMatchObject({ description: waferDescription, category: "Valves", quantity: 6, material: "SS316L",
      procurementEvidence: { quantityMethod: "formula_cache" }, rowReview: { flags: expect.arrayContaining(["technical_conflict:material"]) } });
    expect(missing.quantity).toBeNull();
    expect(missing.procurementIssues).toContain("quantity_formula_unresolved");
    expect(material.quantity).toBeNull();
    expect(items[18]).toMatchObject({ quantity: 1.5, unit: "pcs", procurementEvidence: { rowNumber: 3, sheet: "Small bore" } });
    expect(items.every((item) => !/Valve Data Sheets|Types of Valves|Please|Air Cooler Upgrade/.test(item.description))).toBe(true);
  });

  it("supports multiple independent demand workbooks, merged cells, and multiple supporting references", async () => {
    const [a, b, conflicting] = await Promise.all([
      ogsWorkbook().then((buffer) => workbookSource(buffer, "a")),
      alternateWorkbook().then((buffer) => workbookSource(buffer, "b")),
      technicalPdf([
        "Technical specification. Valve products shall comply with the applicable standards.",
        "Valve Tag: GV-101\nApplicable Standard: API 602",
        "Drawing Ref: DWG-100\nItem Number: 22\nApplicable Standard: API 6D",
        "Drawing Ref: DWG-999\nItem Number: 23\nApplicable Standard: ASME B16.34",
      ]).then((buffer) => referenceSource(buffer, "other")),
    ]);
    const noPdf = extractProcurementRows(classifyProcurementPacket([a, b], email));
    expect(noPdf.items).toHaveLength(21);
    expect(noPdf.items[0].technicalEvidence).toEqual([]);
    expect(noPdf.items[20]).toMatchObject({ quantity: 2.5, unit: "pcs", size: "3in",
      procurementEvidence: { fields: { size: { address: "B7", mergedFrom: "B6" }, unit: { hidden: true } } },
      rowReview: { flags: expect.arrayContaining(["hidden_source_row"]) },
    });
    const first = await technicalPdf().then((buffer) => referenceSource(buffer, "first"));
    const withReferences = extractProcurementRows(classifyProcurementPacket([a, b, first, conflicting], email));
    expect(withReferences.items[0].standard).toBeNull();
    expect(withReferences.items[0].procurementIssues).toContain("technical_conflict:standard");
    expect(withReferences.items[19].standard).toBe("API 6D");
    expect(withReferences.items[20].technicalEvidence).toEqual([]);
  });

  it("detects missing, extra, duplicate and altered source records independently", async () => {
    const document = await ogsWorkbook().then((buffer) => workbookSource(buffer, "a"));
    const packet = classifyProcurementPacket([document], email);
    const { items } = extractProcurementRows(packet);
    const changed: PacketItem = { ...items[0], quantity: 316, unit: "l", size: null, otherSpecs: {}, category: "Flanges" };
    const result = verifyProcurementRows(packet.rows, [changed, items[0], { ...items[1], sourceKey: "invented" }]);
    expect(result.map((issue) => issue.code)).toEqual(expect.arrayContaining([
      "quantity_source_mismatch", "unit_source_mismatch", "size_source_mismatch", "certification_source_mismatch",
      "category_source_mismatch", "duplicate_source_row", "unsupported_source_row", "missing_source_row",
    ]));
    for (const grade of ["316L", "SS316L", "A351 CF8M", "800#", '4"', "MTC 3.2", "not quantified"]) {
      expect(procurementQuantity(grade)).toEqual({ quantity: null, unit: null });
    }
    expect(procurementQuantity("10 PCS")).toEqual({ quantity: 10, unit: "pcs" });
    expect(procurementQuantity("1/2 TON")).toEqual({ quantity: 0.5, unit: "t" });
  });
});

describe.skipIf(process.env.SKIP_TEST_DB === "1")("OGS packet persistence and readiness", () => {
  it("persists 19 active lines, retires old candidates and preserves corrections across concurrent retries", async () => {
    const slug = `ogs-packet-${randomUUID()}`;
    const organization = await rawDb.organization.create({ data: {
      slug, name: "Sanitized OGS regression", procurementProfile: "INDUSTRIAL",
    } });
    try {
      await runWithTenant({ organizationId: organization.id, source: "job" }, async () => {
      const [workbook, pdf] = await Promise.all([ogsWorkbook(), technicalPdf()]);
      const received = await ingestInboundMessage({
        channel: "EMAIL", externalMessageId: `ogs-packet-${randomUUID()}`, from: "fixture@example.test",
        subject: ogsSubject, body: ogsBody, attachments: [
          { filename: "Manual Valves - Air Cooler Upgrade.xlsx", buffer: workbook },
          { filename: "Piping and Pipeline Valves.pdf", buffer: pdf },
        ],
      });
      const handled = await processInboundMessage(received.messageId);
      if (!handled.enquiryId) throw new Error(`Unexpected ingestion result: ${handled.outcome}`);
      const enquiryId = handled.enquiryId;
      const stale = await db.enquiryItem.create({ data: {
        enquiryId, description: "Types of Valves", sourceRef: "Piping and Pipeline Valves.pdf page 1",
        quantity: 316, unit: "l", extractedJson: JSON.stringify({ description: "Types of Valves" }),
      }});
      expect(await extractEnquiryById(enquiryId)).toMatchObject({ items: 19, requiresReview: true });
      expect((await db.enquiryItem.findUniqueOrThrow({ where: { id: stale.id } })).retiredAt).toBeInstanceOf(Date);
      let active = await db.enquiryItem.findMany({ where: { enquiryId, retiredAt: null }, orderBy: { lineNo: "asc" } });
      const first = active[0];
      expect(first).toMatchObject({ quantity: 6, unit: null, size: "4in" });
      expect(procurementReadiness(first)).toMatchObject({ canRequest: false, reasons: expect.arrayContaining(["missing:unit"]) });
      expect(procurementReadiness(active[2]).reasons).toContain("missing:quantity");
      expect(procurementSummary(active)).toMatchObject({ total: 19, needsClarification: 18, missingCritical: 18, readyForRfq: 1 });
      expect(active[18]).toMatchObject({ unit: "pcs", quantity: 1.5 });
      expect(procurementReadiness(active[18]).canRequest).toBe(true);
      const supplier = await db.supplier.create({ data: { name: `Fixture supplier ${randomUUID()}`, email: "fixture-supplier@example.test" } });
      const owner = await db.user.create({ data: {
        email: "fixture-owner@example.test", name: "Fixture Owner", role: "OWNER", passwordHash: "not-a-real-password-hash",
      } });
      const request = { supplierId: supplier.id, enquiryItemId: first.id, userId: owner.id, actorLabel: "fixture" };
      expect(await createDraftSupplierQuoteRequest(request)).toMatchObject({ ok: false, error: expect.stringContaining("missing:unit") });

      await updateEnquiryItemValues({ itemId: first.id, values: { quantity: 7, unit: "PCS" }, confirm: true });
      expect(await createDraftSupplierQuoteRequest(request)).toMatchObject({ ok: true });
      expect(await runSourcingForItem(first.id)).toMatchObject({ status: expect.any(String) });
      const ids = active.map((item) => item.id);
      await Promise.all([extractEnquiryById(enquiryId, { forceDocumentProcessing: true }), extractEnquiryById(enquiryId)]);
      active = await db.enquiryItem.findMany({ where: { enquiryId, retiredAt: null }, orderBy: { lineNo: "asc" } });
      expect(active.map((item) => item.id)).toEqual(ids);
      expect(active[0]).toMatchObject({ quantity: 7, unit: "pcs" });
      expect(JSON.parse(active[0].extractedJson ?? "{}").procurementEvidence.quantity).toBe(6);
      expect(procurementReadiness(active[0]).canRequest).toBe(true);
      const enquiry = await db.enquiry.findUniqueOrThrow({ where: { id: enquiryId } });
      expect(JSON.parse(enquiry.extractedJson ?? "{}").customerContext).toMatchObject({ projectName: "Air Cooler Upgrade", messageId: received.messageId });
      expect(enquiry.responseDeadline?.toISOString().slice(0, 10)).toBe("2027-01-20");
      expect(enquiry.deliveryDate?.toISOString().slice(0, 10)).toBe("2027-02-15");

      const sheet = await db.attachment.findFirstOrThrow({ where: { enquiryId, filename: { endsWith: ".xlsx" } } });
      await db.attachment.update({ where: { id: sheet.id }, data: { storagePath: `missing/${randomUUID()}.xlsx` } });
      expect(await extractEnquiryById(enquiryId, { forceDocumentProcessing: true })).toMatchObject({ items: 19, requiresReview: true });
      expect((await db.enquiryItem.findUniqueOrThrow({ where: { id: first.id } })).quantity).toBe(7);
      await db.attachment.update({ where: { id: sheet.id }, data: { storagePath: sheet.storagePath } });
      expect(await extractEnquiryById(enquiryId, { forceDocumentProcessing: true })).toMatchObject({ items: 19 });
      expect(await db.enquiryItem.count({ where: { enquiryId, retiredAt: null } })).toBe(19);
      });
    } finally {
      await rawDb.organization.delete({ where: { id: organization.id } });
    }
  }, 60_000);
});
