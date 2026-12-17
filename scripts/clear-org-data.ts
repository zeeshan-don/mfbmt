import { PrismaClient } from "@prisma/client";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const orgId = process.env.CLEAR_ORG_ID || process.argv.find((arg) => arg.startsWith("--org="))?.slice(6);
const apply = process.argv.includes("--apply");
const confirm = process.env.CONFIRM_CLEAR_ORG_DATA === "YES";

type Table = { model: string; table: string; column: string; selfFks: string[] };

function parseSchema() {
  const schema = readFileSync(resolve(process.cwd(), "prisma/schema.prisma"), "utf8");
  const models = [...schema.matchAll(/model (\w+) \{([\s\S]*?)\n\}/g)];
  const orgModels = new Set<string>();
  const parsed: Array<{ model: string; body: string }> = [];
  for (const [, model, body] of models) {
    parsed.push({ model, body });
    if (/(^|\n)\s*organizationId\s+\w+/.test(body)) orgModels.add(model);
  }
  return { parsed, orgModels };
}

function tablesForOrg(): Table[] {
  const { parsed, orgModels } = parseSchema();
  const result: Table[] = [];
  for (const { model, body } of parsed) {
    if (model === "User" || model === "Organization" || !orgModels.has(model)) continue;
    const field = body.match(/(?:^|\n)\s*organizationId\s+(\w+)(?:\s+@map\("([^"]+)"\))?/);
    if (!field) continue;
    const column = field[2] || "organizationId";
    const map = body.match(/@@map\("([^"]+)"\)/);
    const table = map?.[1] || model;

    const selfFks: string[] = [];
    for (const match of body.matchAll(/^\s*(\w+)\s+(\w+)\??\s+@relation\((.*?)\)/gm)) {
      const type = match[2] || "";
      const rel = match[3] || "";
      if (type !== model) continue;
      const fields = rel.match(/fields:\s*\[([^\]]+)\]/);
      if (fields) {
        for (const fk of fields[1].split(",").map((value) => value.trim().replace(/"/g, ""))) {
          if (fk) selfFks.push(fk);
        }
      }
    }

    result.push({ model, table, column, selfFks: [...new Set(selfFks)] });
  }
  return result;
}

function deletionOrder(tables: Table[]): Table[] {
  const byModel = new Map(tables.map((table) => [table.model, table]));
  const { parsed } = parseSchema();
  const deps = new Map<string, Set<string>>();

  for (const table of tables) {
    deps.set(table.model, new Set());
  }

  for (const { model, body } of parsed) {
    if (!byModel.has(model)) continue;
    for (const match of body.matchAll(/^\s*(\w+)\s+(\w+)\??\s+@relation\((.*?)\)/gm)) {
      const type = match[2] || "";
      const rel = match[3] || "";
      if (type === model || !byModel.has(type)) continue;
      const fields = rel.match(/fields:\s*\[([^\]]+)\]/);
      if (fields) deps.get(model)?.add(type);
    }
  }

  const inDegree = new Map<string, number>();
  for (const model of byModel.keys()) inDegree.set(model, 0);
  for (const children of deps.values()) {
    for (const parent of children) inDegree.set(parent, (inDegree.get(parent) || 0) + 1);
  }

  const queue = [...byModel.keys()].filter((model) => (inDegree.get(model) || 0) === 0);
  const ordered: string[] = [];
  while (queue.length > 0) {
    const model = queue.shift()!;
    ordered.push(model);
    for (const parent of deps.get(model) || []) {
      inDegree.set(parent, (inDegree.get(parent) || 0) - 1);
      if ((inDegree.get(parent) || 0) === 0 && !ordered.includes(parent) && !queue.includes(parent)) {
        queue.push(parent);
      }
    }
  }

  for (const model of byModel.keys()) {
    if (!ordered.includes(model)) ordered.push(model);
  }

  return ordered.map((model) => byModel.get(model)!);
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

  const orderedTables = deletionOrder(tablesForOrg());
  if (process.argv.includes("--print-order")) {
    console.log(orderedTables.map((table) => table.model).join("\n"));
    process.exit(0);
  }
  const prisma = new PrismaClient();
  const tables = orderedTables;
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

  await prisma.$transaction(
    async (tx) => {
    for (const item of tables) {
      if (item.selfFks.length === 0) {
        await tx.$executeRawUnsafe(
          `DELETE FROM "${item.table}" WHERE "${item.column}" = $1`,
          orgId,
        );
        continue;
      }

      let remaining = true;
      while (remaining) {
        const condition = item.selfFks
          .map((fk) => `("${fk}" IS NULL OR "${fk}" NOT IN (SELECT id FROM "${item.table}" WHERE "${item.column}" = $1))`)
          .join(" AND ");
        const deleted = await tx.$executeRawUnsafe<number>(
          `DELETE FROM "${item.table}" WHERE "${item.column}" = $1 AND (${condition})`,
          orgId,
        );
        const left = await tx.$queryRawUnsafe<{ count: bigint }[]>(
          `SELECT COUNT(*)::bigint AS count FROM "${item.table}" WHERE "${item.column}" = $1`,
          orgId,
        );
        if (Number(left[0]?.count ?? 0) === 0) {
          remaining = false;
        } else if (deleted === 0) {
          await tx.$executeRawUnsafe(
            `DELETE FROM "${item.table}" WHERE "${item.column}" = $1`,
            orgId,
          );
          remaining = false;
        }
      }
    }
    },
    { timeout: 300000 },
  );

  console.log("\nDeletion complete.");
  await prisma.$disconnect();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
