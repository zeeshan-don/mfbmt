import { defineConfig, devices } from "@playwright/test";
import { writeSuiteTarget } from "./target-safety";

const PORT = process.env.PORT ?? 3100;

/**
 * The write-capable acceptance suite.
 *
 * It signs in, approves quotations, creates enquiries and seeds fixtures. It
 * therefore must never default to the production origin: the default is the
 * local dev server, and an explicit TARGET_URL that resolves to a production
 * host is refused. Production gets its own read-only smoke config
 * (`playwright.smoke.config.ts`).
 */
const TARGET_URL = writeSuiteTarget(process.env.TARGET_URL, `http://127.0.0.1:${PORT}`);

/**
 * This config lives inside `tests/e2e`, and Playwright resolves `testDir`
 * relative to the config file. `testDir: "."` therefore means `tests/e2e`,
 * which is where the spec files are; `"./tests/e2e"` would resolve to the
 * nonexistent `tests/e2e/tests/e2e` and match zero tests.
 */

/**
 * The dev server started below must never inherit the application's
 * DATABASE_URL: on developer machines that value is the production Neon
 * database. Only an explicitly supplied E2E database is accepted, and the
 * server is refused when it is missing.
 */
const E2E_DATABASE_URL = (process.env.TEST_E2E_DATABASE_URL ?? "").trim();
const MISSING_E2E_DATABASE =
  "console.error('TEST_E2E_DATABASE_URL is required to start the E2E dev server. " +
  "Refusing to fall back to DATABASE_URL. Run `npx tsx tests/e2e/prepare.ts` against an isolated database first.');" +
  "process.exit(1);";

export default defineConfig({
  testDir: ".",
  // The smoke spec is read-only and belongs to playwright.smoke.config.ts.
  testIgnore: ["**/smoke.spec.ts"],
  fullyParallel: false,
  workers: 1,
  timeout: 120_000,
  expect: { timeout: 15_000 },
  reporter: [["list"]],
  projects: [
    {
      name: "desktop",
      use: { ...devices["Desktop Chrome"] },
    },
  ],
  use: {
    baseURL: TARGET_URL,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  webServer: process.env.PLAYWRIGHT_BASE_URL
    ? undefined
    : {
        command: E2E_DATABASE_URL
          ? `npm run dev -- -p ${PORT}`
          : `node -e ${JSON.stringify(MISSING_E2E_DATABASE)}`,
        url: `http://127.0.0.1:${PORT}/login`,
        reuseExistingServer: false,
        timeout: 180_000,
        env: {
          ...process.env,
          ...(E2E_DATABASE_URL ? { DATABASE_URL: E2E_DATABASE_URL } : {}),
          NODE_ENV: "development",
          DEMO_MODE: "true",
          SEED_DEMO_DATA: "true",
          E2E_OUTBOUND_MODE: "deny",
          E2E_OUTBOUND_ALLOWLIST: "",
        },
      },
});
