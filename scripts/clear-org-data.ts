import { PrismaClient } from "@prisma/client";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const orgId = process.env.CLEAR_ORG_ID || process.argv.find((arg) => arg.startsWith("--org="))?.slice(6);
const apply = process.argv.includes("--apply");
const confirm = process.env.CONFIRM_CLEAR_ORG_DATA === "YES";

type Table = { model: string; table: string; column: string };

function tablesForOrg(): Table[] {
  const schema = readFileSync(resolve(process.cwd(), "prisma/schema.prisma"), "utf8");
  const models = [...schema.matchAll(/model (\w+) \{([\s\S]*?)\n\}/g)];
  const result: Table[] = [];
  for (const [, model, body] of models) {
    if (model === "User" || model === "Organization") continue;
    const field = body.match(/(?:^|\n)\s*organizationId\s+(\w+)(?:\s+@map\("([^"]+)"\))?/);
    if (!field) continue;
    const column = field[2] || "organizationId";
    const map = body.match(/@@map\("([^"]+)"\)/);
    const table = map?.[1] || model;
    result.push({ model, table, column });
  }
  return result;
}

async function main() {
  if (!orgId) {
    console.error("Set CLEAR_ORG_ID or pass --org=org_mfbmt.");
    process.exit(1);
  }
  if (apply && !confirm) {
    console.error("Refusing to delete. Set CONFIRM_CLEAR_ORG_DATA=YES and pass --apply.");
    process.exit(1);
  }

  const dbUrl = process.env.DATABASE_URL || "";
  const isLocal = /^postgres(ql)?:\/\/[^@]+@(127\.0\.0\.1|localhost)(:\d+)?\//i.test(dbUrl);
  if (apply && !isLocal && process.env.CONFIRM_NONLOCAL_DB !== "YES") {
    console.error("Refusing to delete from a non-local database. Set CONFIRM_NONLOCAL_DB=YES after taking a backup.");
    process.exit(1);
  }

  const prisma = new PrismaClient();
  const tables = tablesForOrg();
  console.log(`Organization: ${orgId}`);
  console.log(`Tables with organization data: ${tables.length}`);
  console.log(apply ? "Mode: APPLY" : "Mode: DRY RUN");

  const counts: Array<{ table: string; count: number }> = [];
  for (const item of tables) {
    const rows = await prisma.$queryRawUnsafe<{ count: bigint }[]>(
      `SELECT COUNT(*)::bigint AS count FROM "${item.table}" WHERE "${item.column}" = $1`,
      orgId,
    );
    counts.push({ table: item.table, count: Number(rows[0]?.count ?? 0) });
  }

  const total = counts.reduce((sum, row) => sum + row.count, 0);
  console.log("\nCounts:");
  for (const row of counts.filter((row) => row.count > 0).sort((a, b) => b.count - a.count)) {
    console.log(`${row.table}: ${row.count}`);
  }
  console.log(`Total rows: ${total}`);

  if (!apply) {
    await prisma.$disconnect();
    return;
  }

  await prisma.$transaction(async (tx) => {
    await tx.$executeRawUnsafe("SET LOCAL session_replication_role = replica;");
    for (const item of tables) {
      await tx.$executeRawUnsafe(
        `DELETE FROM "${item.table}" WHERE "${item.column}" = $1`,
        orgId,
      );
    }
  });

  console.log("\nDeletion complete.");
  await prisma.$disconnect();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
