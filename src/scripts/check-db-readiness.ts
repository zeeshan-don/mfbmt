import { readdirSync } from "node:fs";
import path from "node:path";
import { rawDb } from "../lib/db-base";
import { parseDatabaseTarget } from "../lib/db-target";

/**
 * Read-only database readiness gate.
 *
 * It answers one question before a release: can this application build run
 * against the database it is pointed at? It never migrates, never writes and
 * never prints a credential — only the host and database name, which are
 * needed to prove which branch is being inspected.
 *
 * Exit code 1 means "do not release": pending migrations, an incomplete or
 * failed migration, or a schema the running code requires is missing.
 */

type MigrationRow = {
  migration_name: string;
  finished_at: Date | null;
  rolled_back_at: Date | null;
};

type ColumnRow = { table_name: string; column_name: string };

/** Columns the current application code reads or writes. */
const REQUIRED_COLUMNS: Array<[string, string]> = [
  ["ResearchRun", "reservedAt"],
  ["ResearchRun", "policySnapshotJson"],
  ["ResearchRun", "finalProviderMetaJson"],
  ["ResearchCostReservation", "monetaryCovered"],
  ["ResearchCostReservation", "reservedAt"],
  ["ResearchBudgetPolicy", "id"],
  ["ProviderRateCard", "id"],
];

function localMigrations(): string[] {
  const root = path.join(process.cwd(), "prisma", "migrations");
  return readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

async function main() {
  const target = parseDatabaseTarget(process.env.DATABASE_URL ?? "");
  if (!target) {
    console.error("FAIL  database target — DATABASE_URL is not a valid PostgreSQL connection string.");
    process.exitCode = 1;
    return;
  }
  console.log(`Database: ${target.host}/${target.database}`);

  const expected = localMigrations();
  const latest = expected[expected.length - 1] ?? "(none)";

  let rows: MigrationRow[];
  try {
    rows = await rawDb.$queryRaw<MigrationRow[]>`
      SELECT "migration_name", "finished_at", "rolled_back_at"
      FROM "_prisma_migrations"
      ORDER BY "migration_name"
    `;
  } catch (error) {
    console.error(
      `FAIL  migration history — ${error instanceof Error ? error.message.slice(0, 200) : "unreadable"}`,
    );
    console.error("      The database is not migrated at all, or the connection lacks read access.");
    process.exitCode = 1;
    return;
  }

  const applied = new Set(rows.filter((row) => row.finished_at && !row.rolled_back_at).map((row) => row.migration_name));
  const incomplete = rows.filter((row) => !row.finished_at && !row.rolled_back_at).map((row) => row.migration_name);
  const pending = expected.filter((name) => !applied.has(name));
  const unknown = [...applied].filter((name) => !expected.includes(name));

  console.log(`Applied migrations: ${applied.size}`);
  console.log(`Latest local migration: ${latest}`);
  console.log(`Pending migrations: ${pending.length === 0 ? "none" : pending.join(", ")}`);
  console.log(`Failed or incomplete migrations: ${incomplete.length === 0 ? "none" : incomplete.join(", ")}`);
  if (unknown.length > 0) {
    console.log(`Applied but not present locally (drift): ${unknown.join(", ")}`);
  }

  const columns = await rawDb.$queryRaw<ColumnRow[]>`
    SELECT table_name, column_name
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name IN ('ResearchRun', 'ResearchCostReservation', 'ResearchBudgetPolicy', 'ProviderRateCard')
  `;
  const present = new Set(columns.map((row) => `${row.table_name}.${row.column_name}`));
  const missing = REQUIRED_COLUMNS.map(([table, column]) => `${table}.${column}`).filter((key) => !present.has(key));
  console.log(`Required columns: ${missing.length === 0 ? "all present" : `missing ${missing.join(", ")}`}`);

  const ok = pending.length === 0 && incomplete.length === 0 && missing.length === 0;
  console.log(`\n${ok ? "READY" : "NOT READY"} for release against ${target.host}/${target.database}.`);
  if (!ok) {
    console.log(
      "Apply the pending migrations through the controlled procedure (backup → staging → separately authorized production migration), then rerun this check.",
    );
    process.exitCode = 1;
  }
}

main()
  .catch((error) => {
    console.error("database readiness check failed:", error instanceof Error ? error.message.slice(0, 200) : "unknown error");
    process.exitCode = 1;
  })
  .finally(async () => {
    await rawDb.$disconnect().catch(() => undefined);
  });
