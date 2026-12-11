#!/usr/bin/env tsx
/**
 * backfill-sourcing.ts — start supplier searches for lines that never got one.
 *
 * Automatic sourcing was skipped for lines whose stock check had not run yet
 * (see the fix in `src/lib/workflow/enquiry.ts`). Enquiries extracted before
 * that fix still show "Not searched". This script repairs them:
 *
 *   1. checks stock for lines that are still UNCHECKED;
 *   2. runs the normal sourcing pass for every line that then needs a supplier.
 *
 * Usage:
 *   npm run sourcing:backfill -- --org org_mfbmt --dry-run
 *   npm run sourcing:backfill -- --org org_mfbmt
 *
 * Options:
 *   --org <id|slug>   organisation to repair (required)
 *   --limit <n>       stop after n lines
 *   --concurrency <n> parallel lines (default 3)
 *   --dry-run         list what would be done, change nothing
 */
import "../lib/load-env";
import { rawDb } from "../lib/db-base";
import { runWithTenant } from "../lib/tenant";
import { applyInventoryCheck } from "../lib/inventory/check";
import { supplierSearchEligibility } from "../lib/workflow/supplierSearchEligibility";
import { procurementReadiness } from "../lib/workflow/procurementReadiness";
import { isServiceRequest } from "../lib/catalog/industrialSpec";

type Options = { org: string; limit: number; concurrency: number; dryRun: boolean };

function parseOptions(argv: string[]): Options {
  const get = (name: string): string | undefined => {
    const index = argv.indexOf(`--${name}`);
    return index >= 0 ? argv[index + 1] : undefined;
  };
  const org = get("org") ?? process.env.BACKFILL_ORG;
  if (!org) throw new Error("Pass --org <organization id or slug>.");
  const int = (value: string | undefined, fallback: number): number => {
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
  };
  return {
    org,
    limit: int(get("limit"), Number.MAX_SAFE_INTEGER),
    concurrency: Math.min(6, int(get("concurrency"), 3)),
    dryRun: argv.includes("--dry-run"),
  };
}

type Result = { id: string; description: string; outcome: string };

async function main(): Promise<void> {
  const options = parseOptions(process.argv.slice(2));

  const organization = await rawDb.organization.findFirst({
    where: { OR: [{ id: options.org }, { slug: options.org }] },
    select: { id: true, name: true },
  });
  if (!organization) throw new Error(`Organization ${options.org} was not found.`);
  const organizationId = organization.id;

  const candidates = await rawDb.enquiryItem.findMany({
    where: {
      organizationId,
      retiredAt: null,
      reviewStatus: { not: "REJECTED" },
      sourcingStatus: "NOT_STARTED",
      quantity: { gt: 0 },
    },
    orderBy: { createdAt: "asc" },
    take: options.limit,
    select: { id: true, description: true, inventoryStatus: true },
  });

  console.log(
    `${organization.name}: ${candidates.length} line(s) with no supplier search.` +
      (options.dryRun ? " Dry run — nothing will change." : ""),
  );

  const results: Result[] = [];

  async function processLine(line: (typeof candidates)[number]): Promise<void> {
    try {
      const outcome = await runWithTenant({ organizationId, source: "internal" }, async () => {
        let item = await rawDb.enquiryItem.findUniqueOrThrow({ where: { id: line.id } });
        if (item.inventoryStatus === "UNCHECKED") {
          if (!options.dryRun) {
            const checked = await applyInventoryCheck(item.id);
            if (checked?.item) item = checked.item;
          }
          if (supplierSearchEligibility(item).status === "UNCHECKED" && options.dryRun) {
            return "would check stock, then search if there is a shortage";
          }
        }
        if (isServiceRequest(item.category, item.description)) return "skipped: service line";
        if (!procurementReadiness(item).canRequest) return "skipped: details still missing";
        const eligibility = supplierSearchEligibility(item);
        if (eligibility.covered) return "skipped: covered by stock";
        if (!eligibility.eligible) return `skipped: ${eligibility.status.toLowerCase()}`;
        if (options.dryRun) return "would search suppliers";
        const { runSourcingForItem } = await import("../lib/sourcing/engine");
        const run = await runSourcingForItem(item.id);
        return `${run.status.toLowerCase()}: ${run.results} listing(s), ${run.offers} option(s)`;
      });
      results.push({ id: line.id, description: line.description.slice(0, 60), outcome });
    } catch (error) {
      results.push({
        id: line.id,
        description: line.description.slice(0, 60),
        outcome: `failed: ${error instanceof Error ? error.message.slice(0, 160) : String(error)}`,
      });
    }
    const done = results[results.length - 1];
    console.log(`[${results.length}/${candidates.length}] ${done.id} ${done.outcome} — ${done.description}`);
  }

  const queue = [...candidates];
  const workers = Array.from({ length: Math.min(options.concurrency, queue.length) }, async () => {
    while (queue.length > 0) {
      const line = queue.shift();
      if (!line) return;
      await processLine(line);
    }
  });
  await Promise.all(workers);

  const counts = new Map<string, number>();
  for (const result of results) {
    const key = result.outcome.split(":")[0];
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  console.log("Summary:", JSON.stringify(Object.fromEntries(counts)));
}

main()
  .catch((error) => {
    console.error("backfill-sourcing failed:", error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(() => rawDb.$disconnect());
