import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { db } from "../lib/db";
import { rawDb } from "../lib/db-base";

async function main() {
  const org = await rawDb.organization.findUnique({ where: { slug: "hamza" } });
  if (!org) {
    console.error("Hamza org not found");
    process.exit(1);
  }
  const enquiries = await rawDb.enquiry.findMany({
    where: { organizationId: org.id },
    include: { items: true },
    orderBy: { createdAt: "asc" },
  });
  const outDir = join(process.cwd(), "eval", "hamza-cases");
  await mkdir(outDir, { recursive: true });
  const labels: Array<{ id: string; sourceKind: string; expected: { rfq: boolean; category: string | null; quantity: number | null } }> = [];
  let n = 0;
  for (const e of enquiries) {
    const id = `hamza-${String(++n).padStart(3, "0")}`;
    const text = [e.rawText, e.internalNotes].filter(Boolean).join("\n\n");
    await writeFile(join(outDir, `${id}.txt`), text || "(no text)", "utf8");
    const first = e.items[0];
    labels.push({
      id,
      sourceKind: e.channel || "EMAIL",
      expected: {
        rfq: e.classification === "RFQ",
        category: first?.category ?? null,
        quantity: first?.quantity ?? null,
      },
    });
  }
  await writeFile(join(outDir, "labels.json"), JSON.stringify({ cases: labels }, null, 2), "utf8");
  console.log(`Exported ${enquiries.length} enquiries to ${outDir}`);
  await db.$disconnect();
  await rawDb.$disconnect();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
