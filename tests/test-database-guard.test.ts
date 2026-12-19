import { describe, expect, it } from "vitest";
import { makeTestFixture, testDatabaseUrl, validateTestDatabaseUrl } from "./test-database";

describe("test database fixture address guard", () => {
  it.each([
    "postgresql://dev@db.example.test:5432/mfbmt_test",
    "postgresql://dev@127.0.0.1:5432/mfbmt_dev",
    "postgresql://dev@127.0.0.1:5432/mfbmt_test?schema=production",
    "https://127.0.0.1/mfbmt_test",
  ])("rejects non-isolated database destinations: %s", (value) => {
    expect(() => validateTestDatabaseUrl(value)).toThrow(/loopback PostgreSQL/);
  });

  it("uses a fresh named database instead of changing the configured test database", () => {
    const base = validateTestDatabaseUrl("postgresql://postgres:postgres@127.0.0.1:55448/mfbmt_test");
    const fixture = makeTestFixture(base);
    expect(new URL(fixture.adminUrl).pathname).toBe("/postgres");
    expect(fixture.templateName).toMatch(/^argus_vt_[a-f0-9]{12}_test_template$/);
    expect(new URL(testDatabaseUrl(base, fixture.templateName)).pathname).toBe("/" + fixture.templateName);
    expect(base.pathname).toBe("/mfbmt_test");
  });
});
