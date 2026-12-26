import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { analyzeDocument } from "../src/lib/intake/documentIntelligence";
import { classifyProcurementPacket, extractProcurementRows } from "../src/lib/intake/procurementPacket";
import type { SourceDocument } from "../src/lib/ai/extract";
import { db, rawDb } from "../src/lib/db";
import { createHash } from "node:crypto";
import { deleteObject } from "../src/lib/storage";
import { runWithTenant } from "../src/lib/tenant";
import { ingestInboundMessage, processInboundMessage } from "../src/lib/workflow/enquiry";

const fixtureRoot = process.env.MFBMT_PROCUREMENT_FIXTURES;
const email = { id: "local-test", body: "" };
const xlsx = ["SS MATERIAL.xlsx", "Manual Valves - Air Cooler Upgrade.xlsx"] as const;
const technicalPdf = "AGPS-SP-PI-003 Piping and Pipeline Valves.pdf";

async function load(filename: string, kind: SourceDocument["kind"]) {
  const analysis = await analyzeDocument(await readFile(path.join(fixtureRoot!, filename)), filename);
  const document: SourceDocument = { ...analysis, kind, filename, id: filename };
  return { analysis, document };
}

describe.skipIf(!fixtureRoot)("original procurement documents", () => {
  it("works through both original Excel workbooks and preserves every source row", async () => {
    const docs = await Promise.all(xlsx.map((filename) => load(filename, "excel")));
    const packet = classifyProcurementPacket(docs.map(({ document }) => document), email);
    const { items, verification } = extractProcurementRows(packet);
    const [ss, valves] = xlsx.map((filename) => items.filter((item) => item.procurementEvidence.filename === filename));
    expect(docs.map(({ analysis }) => analysis.tables?.map((table) => table.sheet))).toEqual([["Sheet1"], ["Manual Valves"]]);
    expect(ss).toHaveLength(47);
    expect(valves).toHaveLength(19);
    expect(new Set(items.map((item) => item.sourceKey)).size).toBe(66);
    expect(verification).toEqual([]);
    const reducingTee = ss.find((item) => item.procurementEvidence.rowNumber === 21);
    expect(reducingTee?.procurementEvidence.fields.size.value).toBe(3);
    expect(reducingTee?.procurementEvidence.fields.secondarySize.value).toBe(2);
    expect(reducingTee?.size).toBe("3");
    expect(reducingTee?.otherSpecs?.secondarySize).toBe("2");
    expect(new Set(ss.map((item) => item.unit))).toEqual(new Set(["pcs", "m"]));
    expect(new Set(ss.map((item) => item.procurementEvidence.fields.unit.value))).toEqual(new Set(["Pcs", "m"]));
    expect(valves.reduce((total, item) => total + (item.quantity ?? 0), 0)).toBe(107);
    expect(valves.every((item) => item.unit === null && item.procurementIssues.includes("unit_missing_or_invalid"))).toBe(true);
    for (const item of items) {
      const row = item.procurementEvidence;
      expect(item.sourceEvidence?.originalDescription).toBe(row.fields.description.value);
      expect(item.quantity).toBe(row.fields.quantity.value);
    }
    for (const item of valves) {
      expect(item.procurementEvidence.fields.size.address).toMatch(/^[A-Z]+\d+$/);
      expect(item.procurementEvidence.fields.certification).toBeDefined();
      expect(item.procurementEvidence.fields.missingDrawing).toBeDefined();
      for (const [header, field] of [["3-T-0402", "source_3_t_0402"], ["3-T-0452", "source_3_t_0452"]]) {
        const cell = item.procurementEvidence.otherFields?.[header];
        expect(cell).toBeDefined();
        if (cell?.value != null) expect(item.otherSpecs?.[field]).toBe(String(cell.value).trim());
      }
    }
  });

  it("reads the original ADNOC PDF sections, tables and specification role", async () => {
    const { document, analysis } = await load(technicalPdf, "pdf");
    const packet = classifyProcurementPacket([document], email);
    expect(analysis.pageCount).toBe(115);
    expect(analysis.pages).toHaveLength(115);
    expect(analysis.metadata).toMatchObject({ documentNumber: "AGPS-SP-PI-003", revision: "00", issueDate: "12/08/2025", skippedPages: 0 });
    expect(packet.decisions[1]).toMatchObject({
      role: "TECHNICAL_REFERENCE", documentType: "TECHNICAL_SPECIFICATION", decision: "ENRICH_ONLY",
    });
    expect(packet.rows).toEqual([]);
    for (const [page, heading] of [[21, "10 SCOPE"], [23, "13 VALVE DESIGN"], [51, "14 VALVE MATERIALS"],
      [53, "15 VALVE MATERIAL TESTING"], [55, "16 PRESSURE TESTING"], [61, "20 PIPELINE VALVES"],
      [69, "APPENDIX 1 - SAMPLE VALVE DATASHEETS"]] as const) {
      expect(analysis.pages?.[page - 1]?.text.replace(/\s+/g, " ")).toContain(heading);
    }
    const table = analysis.tables?.find((entry) => entry.page === 25 && entry.pdf?.tableNumber === "1");
    expect(table?.header).toEqual(["Valve Size", "Pup Length (Excluding transition piece length if required)"]);
    expect(table?.rows).toHaveLength(4);
    expect(table?.rows[0].cells[1]).toBe("100 mm");
    expect(analysis.tables?.some((entry) => entry.page === 36 && entry.pdf?.tableNumber === "7")).toBe(true);
    expect(analysis.quality.issues.some((issue) => issue.code === "PDF_TABLE_REVIEW")).toBe(true);
    const valves = await load(xlsx[1], "excel");
    const combined = extractProcurementRows(classifyProcurementPacket([valves.document, document], email));
    const candidates = combined.items.flatMap((item) => item.technicalCandidates);
    expect(candidates.length).toBeGreaterThan(0);
    expect(candidates.every((entry) => entry.status === "APPLICABILITY_UNVERIFIED" &&
      entry.documentNumber === "AGPS-SP-PI-003" && entry.revision === "00" && entry.page > 0)).toBe(true);
  });

  it.skipIf(process.env.SKIP_TEST_DB === "1")("persists the original attachments in an isolated held intake and duplicate delivery preserves every original", async () => {
    const attachments = await Promise.all([...xlsx, technicalPdf].map(async (filename) => ({
      filename, buffer: await readFile(path.join(fixtureRoot!, filename)),
    })));
    const testId = randomUUID();
    const organization = await rawDb.organization.create({ data: {
      slug: `original-intake-${testId}`, name: "Original intake regression fixture", procurementProfile: "INDUSTRIAL",
    } });
    try {
      await runWithTenant({ organizationId: organization.id, source: "job" }, async () => {
        const received = await ingestInboundMessage({
          channel: "EMAIL", externalMessageId: testId, from: "fixture@example.test",
          subject: "Request for quote", body: "Please quote the attached lists.", attachments,
        });
        const handled = await processInboundMessage(received.messageId);
        expect(handled.enquiryId).toBeFalsy();
        const original=await db.message.findUniqueOrThrow({where:{id:received.messageId}});
        const retained=await db.attachment.findMany({where:{messageId:received.messageId},orderBy:{filename:"asc"}});
        expect(retained.map(a=>[a.filename,a.sha256])).toEqual(attachments.map(a=>[a.filename,createHash("sha256").update(a.buffer).digest("hex")]).sort((a,b)=>a[0].localeCompare(b[0])));
        const again=await ingestInboundMessage({channel:"EMAIL",externalMessageId:testId,from:"fixture@example.test",subject:"Request for quote",body:"Please quote the attached lists.",attachments});
        expect(again.duplicate).toBe(true);expect(again.messageId).toBe(received.messageId);
        expect(await db.message.findUniqueOrThrow({where:{id:received.messageId}})).toEqual(original);
        expect(await db.attachment.findMany({where:{messageId:received.messageId},orderBy:{filename:"asc"}})).toEqual(retained);
        expect(await db.enquiryItem.count()).toBe(0);expect(await db.outboundMessage.count()).toBe(0);
      });
    } finally {
      const originals = await rawDb.attachment.findMany({ where: { organizationId: organization.id },
        select: { storagePath: true } });
      try {
        await Promise.all(originals.map(({ storagePath }) => deleteObject(storagePath)));
      } finally {
        await rawDb.organization.delete({ where: { id: organization.id } });
      }
    }
  }, 60_000);
});
