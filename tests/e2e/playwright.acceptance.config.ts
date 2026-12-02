import { defineConfig, devices } from "@playwright/test";
import { describeE2eDatabase, requireE2eDatabaseUrl } from "./e2e-database";

const configuredPort = process.env.PORT ?? "3100";
if (!/^\d{1,5}$/.test(configuredPort) || Number(configuredPort) < 1 || Number(configuredPort) > 65535) {
  throw new Error("PORT must be a valid TCP port for the isolated acceptance server.");
}
const PORT = Number(configuredPort);
const TARGET_URL = `http://127.0.0.1:${PORT}`;
for (const target of [process.env.TARGET_URL, process.env.PLAYWRIGHT_BASE_URL]) {
  if (target?.trim() && target.trim().replace(/\/+$/, "") !== TARGET_URL) {
    throw new Error("The write-capable Playwright suite must use its own isolated local server.");
  }
}

const databaseUrl = requireE2eDatabaseUrl();
const database = describeE2eDatabase(databaseUrl);
if (!database || !["127.0.0.1", "localhost"].includes(database.host)) {
  throw new Error("TEST_E2E_DATABASE_URL must point to an isolated local database.");
}

(process.env as Record<string, string>).NODE_ENV = "test";
process.env.E2E_RUN_ID ??= new Date().toISOString().replace(/[:.]/g, "-");

const offlineProviders = {
  AI_PROVIDER: "none",
  AI_API_KEY: "",
  WEB_SEARCH_PROVIDER: "none",
  TAVILY_API_KEY: "",
  SERPER_API_KEY: "",
  BRAVE_SEARCH_API_KEY: "",
  EMAIL_INTAKE_PROVIDER: "none",
  EXCHANGE_RATE_PROVIDER: "none",
  STORAGE_DRIVER: "local",
  STORAGE_ROOT: "./tmp-verify/e2e-storage",
  QSTASH_TOKEN: "",
  PUSHER_APP_ID: "",
  NEXT_PUBLIC_PUSHER_KEY: "",
  NEXT_PUBLIC_PUSHER_CLUSTER: "",
};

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
    ...(process.env.PLAYWRIGHT_CHANNEL ? { channel: process.env.PLAYWRIGHT_CHANNEL } : {}),
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  webServer: {
    command: `npm run dev -- --hostname 127.0.0.1 -p ${PORT}`,
    url: `${TARGET_URL}/login`,
    reuseExistingServer: false,
    timeout: 180_000,
    env: {
      ...offlineProviders,
      DATABASE_URL: databaseUrl,
      APP_URL: TARGET_URL,
      VERCEL_ENV: "",
      NODE_ENV: "development",
      DEMO_MODE: "true",
      SEED_DEMO_DATA: "true",
      E2E_OUTBOUND_MODE: "deny",
      E2E_OUTBOUND_ALLOWLIST: "",
    },
  },
});
