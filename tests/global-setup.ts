import { execSync } from "node:child_process";
import { PrismaClient } from "@prisma/client";

import type { GlobalSetupContext } from "vitest/node";
import {
  createTestDatabase, DEFAULT_TEST_DATABASE_URL, destroyTestFixture,
  makeTestFixture, testDatabaseUrl, validateTestDatabaseUrl,
} from "./test-database";

export default async function setup({ provide }: GlobalSetupContext) {
  const base = validateTestDatabaseUrl(process.env.TEST_DATABASE_URL ?? DEFAULT_TEST_DATABASE_URL);
  const fixture = makeTestFixture(base);
  const url = testDatabaseUrl(fixture.adminUrl, fixture.templateName);
  try {
    await createTestDatabase(fixture, fixture.templateName);
    await migrateAndSeed(url);
    provide("testDatabaseFixture", fixture);
  } catch (error) {
    await destroyTestFixture(fixture);
    throw error;
  }
  console.log("[tests] Local PostgreSQL template ready; each test file gets an isolated database.");
  return () => destroyTestFixture(fixture);
}

async function migrateAndSeed(url: string) {
  execSync("npx prisma migrate deploy --schema=prisma/schema.prisma", {
    cwd: process.cwd(),
    stdio: "pipe",
    env: { ...process.env, DATABASE_URL: url, NODE_ENV: "test" },
  });

  // A previous test run may have cleared tenant rows. Tests never delete
  // organizations now, but the fixture is re-asserted so the suite is
  // order-independent and can run against a freshly migrated database.
  const db = new PrismaClient({ datasources: { db: { url } } });
  try {
    await db.organization.upsert({
      where: { id: "org_mfbmt" },
      update: {},
      create: {
        id: "org_mfbmt",
        slug: "mfbmt",
        name: "Multi Fasteners Building Materials Trading LLC",
        country: "AE",
        timezone: "Asia/Dubai",
        defaultCurrency: "AED",
        quotationPrefix: "QT",
        status: "ACTIVE",
      },
    });
    await db.organization.upsert({
      where: { id: "org_ogs" },
      update: {},
      create: {
        id: "org_ogs",
        slug: "ogs",
        name: "OGS & Chemicals FZC",
        country: "AE",
        timezone: "Asia/Dubai",
        defaultCurrency: "AED",
        quotationPrefix: "OGS",
        status: "ACTIVE",
      },
    });
  } finally {
    await db.$disconnect();
  }

}
