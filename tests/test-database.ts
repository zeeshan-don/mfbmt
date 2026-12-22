import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";

export const DEFAULT_TEST_DATABASE_URL = "postgresql://postgres:postgres@127.0.0.1:5443/mfbmt_test?schema=public";

export type TestDatabaseFixture = { adminUrl: string; templateName: string; prefix: string };
declare module "vitest" {
  export interface ProvidedContext {
    testDatabaseFixture: TestDatabaseFixture;
  }
}

export function validateTestDatabaseUrl(value: string): URL {
  const url = new URL(value);
  if (!["postgresql:", "postgres:"].includes(url.protocol) ||
      !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
      !/^\/[a-z0-9_]*test[a-z0-9_]*$/i.test(url.pathname) ||
      ![undefined, "public"].includes(url.searchParams.get("schema") ?? undefined)) {
    throw new Error("TEST_DATABASE_URL must name a test database on loopback PostgreSQL using the public schema.");
  }
  return url;
}

export function testDatabaseUrl(base: string | URL, database: string): string {
  const url = new URL(base);
  url.pathname = "/" + database;
  url.searchParams.set("schema", "public");
  return url.toString();
}

function quoteTestName(name: string): string {
  if (!/^argus_vt_[0-9a-f]{12}_test_(?:template|[0-9a-f]{16})$/.test(name)) {
    throw new Error("Refusing to create or remove a database outside this test fixture.");
  }
  return '"' + name + '"';
}

export function makeTestFixture(url: URL): TestDatabaseFixture {
  const prefix = "argus_vt_" + randomUUID().replace(/-/g, "").slice(0, 12) + "_test_";
  return { prefix, templateName: prefix + "template", adminUrl: testDatabaseUrl(url, "postgres") };
}

export async function createTestDatabase(fixture: TestDatabaseFixture, name: string, template?: string) {
  if (!name.startsWith(fixture.prefix) || (template && template !== fixture.templateName)) {
    throw new Error("Test database must belong to this release-test fixture.");
  }
  const admin = new PrismaClient({ datasources: { db: { url: fixture.adminUrl } } });
  try {
    const sql = "CREATE DATABASE " + quoteTestName(name) +
      (template ? " TEMPLATE " + quoteTestName(template) : "");
    await admin.$executeRawUnsafe(sql);
  } finally {
    await admin.$disconnect();
  }
}

export async function cloneTestDatabase(fixture: TestDatabaseFixture) {
  const name = fixture.prefix + randomUUID().replace(/-/g, "").slice(0, 16);
  await createTestDatabase(fixture, name, fixture.templateName);
  return { url: testDatabaseUrl(fixture.adminUrl, name), storageRoot: "./storage-test/" + name };
}

/** For a long single-worker release run, dispose just the completed file's local database instead of retaining hundreds until global teardown. */
export async function releaseFinishedTestDatabase(fixture:TestDatabaseFixture,source:string){
 const u=validateTestDatabaseUrl(source),name=u.pathname.slice(1);if(!/^argus_vt_[0-9a-f]{12}_test_$/.test(fixture.prefix)||!name.startsWith(fixture.prefix)||name===fixture.templateName||source!==testDatabaseUrl(fixture.adminUrl,name)||process.env.ARGUS_TRANSPORT!=="recording"||!process.env.NODE_OPTIONS?.includes("integration-net-fence"))throw Error("Expected this completed file's isolated local recording database");
 const quoted=quoteTestName(name);const c=new PrismaClient({datasources:{db:{url:fixture.adminUrl}}});try{await c.$executeRawUnsafe("DROP DATABASE IF EXISTS "+quoted+" WITH (FORCE)");}finally{await c.$disconnect();}
}
export async function destroyTestFixture(fixture: TestDatabaseFixture) {
  const admin = new PrismaClient({ datasources: { db: { url: fixture.adminUrl } } });
  try {
    const names = await admin.$queryRawUnsafe<{ datname: string }[]>(
      "SELECT datname FROM pg_database WHERE starts_with(datname, $1)", fixture.prefix,
    );
    for (const { datname } of names) {
      if (!datname.startsWith(fixture.prefix)) throw new Error("Unexpected database outside this test fixture.");
      await admin.$executeRawUnsafe("DROP DATABASE IF EXISTS " + quoteTestName(datname) + " WITH (FORCE)");
    }
  } finally {
    await admin.$disconnect();
  }
}
