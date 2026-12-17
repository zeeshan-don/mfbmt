import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { PrismaClient } from "@prisma/client";

const baseAdmin = process.env.MIGRATION_TEST_ADMIN_URL ?? "postgresql://postgres:postgres@127.0.0.1:5432/postgres?schema=public";
const freshDbName = "mfbmt_migration_fresh_test";
const upgradeDbName = "mfbmt_migration_upgrade_test";
const newMigration = "20261214120000_unattended_sourcing";

function dbUrl(name) {
  const url = new URL(baseAdmin);
  url.pathname = `/${name}`;
  return url.toString();
}

if (!/^postgres(ql)?:\/\//i.test(baseAdmin)) throw new Error("MIGRATION_TEST_ADMIN_URL must be PostgreSQL.");
const adminTarget = new URL(baseAdmin);
if (!["127.0.0.1", "localhost"].includes(adminTarget.hostname)) {
  throw new Error("Migration tests only run against local disposable PostgreSQL.");
}

function run(cmd, args, env = {}) {
  console.log(`> ${cmd} ${args.join(" ")}`);
  return execFileSync(cmd, args, {
    stdio: "pipe",
    shell: process.platform === "win32",
    env: { ...process.env, NODE_ENV: "test", ...env },
    encoding: "utf8",
  });
}

async function recreateDatabase(name) {
  if (!/test/i.test(name)) throw new Error(`Refusing migration test database without 'test' in name: ${name}`);
  const adminUrl = new URL(baseAdmin);
  adminUrl.pathname = "/postgres";
  adminUrl.searchParams.set("schema", "public");
  const admin = new PrismaClient({ datasources: { db: { url: adminUrl.toString() } } });
  try {
    await admin.$executeRawUnsafe(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${name}' AND pid <> pg_backend_pid()`,
    );
    await admin.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${name}"`);
    await admin.$executeRawUnsafe(`CREATE DATABASE "${name}"`);
  } finally {
    await admin.$disconnect();
  }
}

async function dropDatabase(name) {
  const adminUrl = new URL(baseAdmin);
  adminUrl.pathname = "/postgres";
  adminUrl.searchParams.set("schema", "public");
  const admin = new PrismaClient({ datasources: { db: { url: adminUrl.toString() } } });
  try {
    await admin.$executeRawUnsafe(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${name}' AND pid <> pg_backend_pid()`,
    );
    await admin.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${name}"`);
  } finally {
    await admin.$disconnect();
  }
}

async function tableExists(db, table) {
  const rows = await db.$queryRawUnsafe(
    `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name = '${table}'`,
  );
  return rows.length > 0;
}

async function columnExists(db, table, column) {
  const rows = await db.$queryRawUnsafe(
    `SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = '${table}' AND column_name = '${column}'`,
  );
  return rows.length > 0;
}

const NEW_TABLES = [
  "SourcingPolicy",
  "SourcingOutreachPlan",
  "SourcingDiscoveryLine",
  "SourcingCandidateEvidence",
  "SupplierThread",
  "SupplierThreadLine",
  "SourcingMessage",
  "SourcingOfferVersion",
  "SourcingAllocationPlan",
  "SourcingAllocationLine",
  "SourcingBaseline",
  "SourcingDigest",
  "SourcingEvent",
];
const NEW_TABLES_EXTRA = ["SupplierThread"];
// SupplierThread may have existed before; the test below only asserts tables introduced by the new migration.

async function main() {
  const result = { fresh: {}, upgrade: {}, legacyPreserved: null };

  // 1) Fresh installation from all migrations.
  await recreateDatabase(freshDbName);
  const freshUrl = dbUrl(freshDbName);
  run("npx", ["prisma", "migrate", "deploy"], { DATABASE_URL: freshUrl });
  const fresh = new PrismaClient({ datasources: { db: { url: freshUrl } } });
  try {
    for (const table of NEW_TABLES) {
      if (!(await tableExists(fresh, table))) throw new Error(`Fresh install missing table ${table}`);
    }
    for (const [table, column] of [
      ["SupplierQuote", "enquiryId"],
      ["SupplierQuote", "sourcingThreadId"],
      ["SupplierQuoteItem", "enquiryItemId"],
      ["SupplierQuoteItem", "lineNo"],
      ["SupplierOffer", "sourcingOfferVersionId"],
    ]) {
      if (!(await columnExists(fresh, table, column))) throw new Error(`Fresh install missing ${table}.${column}`);
    }
    const migrationCount = await fresh.$queryRawUnsafe("SELECT COUNT(*)::int AS count FROM _prisma_migrations WHERE finished_at IS NOT NULL");
    result.fresh = { tables: NEW_TABLES.length, migrationsApplied: migrationCount[0].count, schemaColumnsPresent: true };
  } finally {
    await fresh.$disconnect();
  }
  // Prisma schema drift must be empty after a fresh deploy.
  try {
    run("npx", [
      "prisma",
      "migrate",
      "diff",
      "--from-url",
      freshUrl,
      "--to-schema-datamodel",
      "prisma/schema.prisma",
      "--exit-code",
    ]);
    result.fresh.driftFree = true;
  } catch (error) {
    result.fresh.driftFree = false;
    console.error(error.stdout || error.message);
    throw new Error("Fresh migration schema has drift against prisma/schema.prisma.");
  }

  // 2) Upgrade from the previous checkpoint with seeded legacy offer rows.
  await recreateDatabase(upgradeDbName);
  const upgradeUrl = dbUrl(upgradeDbName);
  const tempRoot = path.resolve("tmp-verify", "argus-overnight", "migration-upgrade", "prisma");
  fs.rmSync(tempRoot, { recursive: true, force: true });
  fs.mkdirSync(path.join(tempRoot, "migrations"), { recursive: true });
  fs.copyFileSync("prisma/schema.prisma", path.join(tempRoot, "schema.prisma"));
  for (const entry of fs.readdirSync("prisma/migrations", { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name === newMigration) continue;
    fs.cpSync(path.join("prisma/migrations", entry.name), path.join(tempRoot, "migrations", entry.name), { recursive: true });
  }
  fs.copyFileSync("prisma/migrations/migration_lock.toml", path.join(tempRoot, "migrations", "migration_lock.toml"));
  const tempSchema = "tmp-verify/argus-overnight/migration-upgrade/prisma/schema.prisma";
  run("npx", ["prisma", "migrate", "deploy", "--schema", tempSchema], { DATABASE_URL: upgradeUrl });

  const legacy = new PrismaClient({ datasources: { db: { url: upgradeUrl } } });
  const legacyIds = {
    orgId: "",
    supplierId: "legacy_supplier_0001",
    enquiryId: "legacy_enquiry_0001",
    itemId: "legacy_item_0001",
    quoteId: "legacy_quote_0001",
    quoteItemId: "legacy_quote_item_0001",
    offerId: "legacy_offer_0001",
  };
  try {
    if (await tableExists(legacy, "SourcingPolicy")) throw new Error("Legacy schema unexpectedly already has SourcingPolicy");
    const org = await legacy.organization.findFirst({ orderBy: { createdAt: "asc" } });
    if (!org) throw new Error("Legacy migrations did not provision an organization.");
    legacyIds.orgId = org.id;
    // Use raw SQL because the current generated client selects columns that the
    // previous migration checkpoint does not have yet; these rows represent
    // legacy single-line records created before the upgrade.
    await legacy.$executeRawUnsafe(
      `INSERT INTO "Supplier" ("id","organizationId","name","email","status","identityStatus","updatedAt") VALUES ($1,$2,$3,$4,'VERIFIED','CONTACT_CONFIRMED',NOW())`,
      legacyIds.supplierId,
      org.id,
      "Legacy Single-Line Supplier LLC",
      "legacy-single@example.test",
    );
    await legacy.$executeRawUnsafe(
      `INSERT INTO "Enquiry" ("id","organizationId","publicRef","channel","customerName","rawText","status","updatedAt") VALUES ($1,$2,'LEG-UPG-0001','MANUAL','Legacy Customer','Legacy single-line gate valve SS316 DN50','SOURCING',NOW())`,
      legacyIds.enquiryId,
      org.id,
    );
    await legacy.$executeRawUnsafe(
      `INSERT INTO "EnquiryItem" ("id","organizationId","enquiryId","lineNo","description","quantity","unit","updatedAt") VALUES ($1,$2,$3,1,'Legacy single-line gate valve SS316 DN50',4,'pcs',NOW())`,
      legacyIds.itemId,
      org.id,
      legacyIds.enquiryId,
    );
    await legacy.$executeRawUnsafe(
      `INSERT INTO "SupplierQuote" ("id","organizationId","supplierId","enquiryItemId","token","status","expiresAt") VALUES ($1,$2,$3,$4,'legacy-upgrade-token-0001','RESPONDED',$5)`,
      legacyIds.quoteId,
      org.id,
      legacyIds.supplierId,
      legacyIds.itemId,
      new Date("2026-12-31T00:00:00Z"),
    );
    await legacy.$executeRawUnsafe(
      `INSERT INTO "SupplierQuoteItem" ("id","organizationId","quoteId","description","quantity","unit","unitPrice","currency") VALUES ($1,$2,$3,'Legacy single-line gate valve SS316 DN50',4,'pcs',185,'AED')`,
      legacyIds.quoteItemId,
      org.id,
      legacyIds.quoteId,
    );
    await legacy.$executeRawUnsafe(
      `INSERT INTO "SupplierOffer" ("id","organizationId","enquiryItemId","supplierId","supplierName","productTitle","quoteItemId","unitPrice","currency","leadTimeDays","createdAt","updatedAt") VALUES ($1,$2,$3,$4,'Legacy Single-Line Supplier LLC','Legacy gate valve SS316 DN50',$5,185,'AED',2,NOW(),NOW())`,
      legacyIds.offerId,
      org.id,
      legacyIds.itemId,
      legacyIds.supplierId,
      legacyIds.quoteItemId,
    );
  } finally {
    await legacy.$disconnect();
  }

  run("npx", ["prisma", "db", "execute", "--file", "prisma/migrations/20261214120000_unattended_sourcing/migration.sql", "--url", upgradeUrl]);
  run("npx", ["prisma", "migrate", "resolve", "--applied", newMigration], { DATABASE_URL: upgradeUrl });
  const upgraded = new PrismaClient({ datasources: { db: { url: upgradeUrl } } });
  try {
    for (const table of NEW_TABLES) {
      if (!(await tableExists(upgraded, table))) throw new Error(`Upgrade missing table ${table}`);
    }
    for (const [table, column] of [
      ["SupplierQuote", "enquiryId"],
      ["SupplierQuote", "sourcingThreadId"],
      ["SupplierQuoteItem", "enquiryItemId"],
      ["SupplierQuoteItem", "lineNo"],
      ["SupplierOffer", "sourcingOfferVersionId"],
    ]) {
      if (!(await columnExists(upgraded, table, column))) throw new Error(`Upgrade missing ${table}.${column}`);
    }
    const oldOffer = await upgraded.supplierOffer.findUnique({ where: { id: legacyIds.offerId } });
    const oldQuote = await upgraded.supplierQuote.findUnique({ where: { id: legacyIds.quoteId }, include: { items: true } });
    if (!oldOffer || Number(oldOffer.unitPrice) !== 185 || oldOffer.quoteItemId !== legacyIds.quoteItemId) {
      throw new Error("Legacy SupplierOffer row was not preserved by the upgrade.");
    }
    if (!oldQuote || oldQuote.items.length !== 1 || oldQuote.items[0].lineNo !== null) {
      throw new Error("Legacy SupplierQuote/SupplierQuoteItem rows were not preserved with nullable new fields.");
    }
    // New duplicate-per-line capability: the old unique quoteItemId index must be gone.
    const uniqueIndexes = await upgraded.$queryRawUnsafe(
      `SELECT indexname FROM pg_indexes WHERE schemaname='public' AND tablename='SupplierOffer' AND indexname='SupplierOffer_quoteItemId_key'`,
    );
    if (uniqueIndexes.length !== 0) throw new Error("Legacy unique SupplierOffer.quoteItemId index still exists after upgrade.");
    const migrationCount = await upgraded.$queryRawUnsafe("SELECT COUNT(*)::int AS count FROM _prisma_migrations WHERE finished_at IS NOT NULL");
    result.upgrade = { tables: NEW_TABLES.length, migrationsApplied: migrationCount[0].count, legacyRowPreserved: true };
    result.legacyPreserved = { quoteItemId: oldOffer.quoteItemId, unitPrice: Number(oldOffer.unitPrice), currency: oldOffer.currency };
  } finally {
    await upgraded.$disconnect();
  }
  try {
    run("npx", [
      "prisma",
      "migrate",
      "diff",
      "--from-url",
      upgradeUrl,
      "--to-schema-datamodel",
      "prisma/schema.prisma",
      "--exit-code",
    ]);
    result.upgrade.driftFree = true;
  } catch (error) {
    result.upgrade.driftFree = false;
    console.error(error.stdout || error.message);
    throw new Error("Upgraded migration schema has drift against prisma/schema.prisma.");
  }

  const outDir = path.resolve("tmp-verify", "argus-overnight");
  fs.mkdirSync(outDir, { recursive: true });
  const outFile = path.join(outDir, "migration-test-summary.json");
  fs.writeFileSync(outFile, JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result, null, 2));
  console.log(`Migration tests passed. Summary: ${outFile}`);
}

main()
  .catch((error) => {
    console.error(error?.stdout || "");
    console.error(error?.stderr || "");
    console.error(error?.message || error);
    process.exitCode = 1;
  })
  .finally(async () => {
    try {
      await dropDatabase(freshDbName);
    } catch {}
    try {
      await dropDatabase(upgradeDbName);
    } catch {}
  });
