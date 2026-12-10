import { readFile } from "node:fs/promises";
import path from "node:path";
import type { SourceDocument } from "../src/lib/ai/extract";
import { analyzeDocument } from "../src/lib/intake/documentIntelligence";
import { classifyProcurementPacket, extractProcurementRows } from "../src/lib/intake/procurementPacket";

const inputs = process.argv.slice(2);

async function main() {
  if (!inputs.length) {
    console.error('Usage: npm run repro:procurement-workbooks -- "path/to/first.xlsx" "path/to/second.xlsx"');
    process.exitCode = 2;
    return;
  }
  const documents: SourceDocument[] = [];
  for (const [index, filename] of inputs.entries()) {
    const analysis = await analyzeDocument(await readFile(filename), path.basename(filename));
    const id = String(index + 1);
    if (analysis.format !== "XLSX" || analysis.unreadable) {
      console.error(JSON.stringify({ input: id, detectedFormat: analysis.format, status: analysis.processingStatus }));
      process.exitCode = 1;
    }
    documents.push({ ...analysis, id, filename: path.basename(filename), kind: "excel" });
  }
  const packet = classifyProcurementPacket(documents, { id: "local-repro", body: "" });
  const { items, verification } = extractProcurementRows(packet);
  const counts = packet.decisions.slice(1).map((decision) => {
    const rows = items.filter((item) => item.procurementEvidence.sourceDocumentId === decision.sourceDocumentId);
    const grouped = new Map<string | null, { rows: number; quantity: number }>();
    for (const item of rows) {
      const unit = item.unit ?? null;
      const total = grouped.get(unit) ?? { rows: 0, quantity: 0 };
      total.rows += 1;
      total.quantity += item.quantity ?? 0;
      grouped.set(unit, total);
    }
    if (decision.role !== "PROCUREMENT_DEMAND" || !rows.length) process.exitCode = 1;
    return {
      input: decision.sourceDocumentId,
      classification: decision.role,
      rows: rows.length,
      rowsWithSecondarySize: rows.filter((item) => item.procurementEvidence.fields.secondarySize?.value != null).length,
      totalsByUnit: [...grouped.entries()].map(([unit, total]) => ({ unit, ...total })),
    };
  });
  const verificationCounts: Record<string, number> = {};
  for (const issue of verification) {
    const code = issue.code.split(":")[0];
    verificationCounts[code] = (verificationCounts[code] ?? 0) + 1;
  }
  console.log(JSON.stringify({ workbooks: counts, verificationCounts }, null, 2));
  if (verification.length) process.exitCode = 1;
}

main().catch(() => {
  console.error("The workbook reproduction could not read an input. Check the file paths and permissions.");
  process.exitCode = 1;
});
