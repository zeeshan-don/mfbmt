import { PrismaClient } from "@prisma/client";
import { requireE2eDatabaseUrl } from "./e2e-database";
import { buildQuotationPdfBuffer, bufferHash } from "../../src/lib/pdf/documents";
import { quotationContentHash } from "../../src/lib/commercial/approvalBinding";

// Deliberately invoked by the browser test in a server-only subprocess. It
// reads only the explicitly isolated synthetic DB, never a configured app DB.
async function main() {
  const url = requireE2eDatabaseUrl();
  if (!["127.0.0.1", "localhost"].includes(new URL(url).hostname) || process.env.ARGUS_TRANSPORT !== "recording" || !process.env.NODE_OPTIONS?.includes("integration-net-fence")) throw new Error("Bound preview fixture requires isolated recorded E2E context.");
  const db = new PrismaClient({ datasources: { db: { url } } });
  try {
    const quotation = await db.customerQuotation.findFirstOrThrow({ where: { id: process.argv[2], organizationId: "org_mfbmt" }, include: { items: { orderBy: { id: "asc" } } } });
    const pdf = await buildQuotationPdfBuffer(quotation.id, db);
    if (!pdf.ok || !quotation.customerEmail) throw new Error("Fixture document could not be verified.");
    const pdfHash = bufferHash(pdf.buffer);
    const contentHash = quotationContentHash({ quotation, recipient: quotation.customerEmail, sender: "sales@argus.example", mailboxRole: "SALES", attachmentHash: pdfHash });
    process.stdout.write(JSON.stringify({ pdfHash, contentHash }));
  } finally {
    await db.$disconnect();
  }
}
void main().catch(error => { console.error(error); process.exitCode = 1; });
