import { defineConfig, devices } from "@playwright/test";

const TARGET_URL = process.env.TARGET_URL ?? "https://systems.zeeshstudios.in";

export default defineConfig({
  testDir: "./tests/e2e",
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
        command: `npm run dev -- -p ${process.env.PORT ?? 3100}`,
        url: `http://127.0.0.1:${process.env.PORT ?? 3100}/login`,
        reuseExistingServer: false,
        timeout: 180_000,
        env: {
          ...process.env,
          DATABASE_URL: process.env.TEST_E2E_DATABASE_URL ?? "postgresql://postgres:postgres@127.0.0.1:5432/mfbmt_e2e?schema=public",
          NODE_ENV: "development",
          DEMO_MODE: "true",
          SEED_DEMO_DATA: "true",
          E2E_OUTBOUND_MODE: "deny",
          E2E_OUTBOUND_ALLOWLIST: "",
        },
      },
});
