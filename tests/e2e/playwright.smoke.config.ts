import { defineConfig, devices } from "@playwright/test";

/**
 * Read-only production smoke suite.
 *
 * It only issues GET requests: no sign-in, no fixtures, no enquiry, approval or
 * quotation writes, no database access, no outbound messaging. Use it to prove
 * a deployment is serving pages before the owner opens the dashboard.
 */
const TARGET_URL = (process.env.SMOKE_TARGET_URL ?? "https://systems.zeeshstudios.in").replace(/\/+$/, "");

export default defineConfig({
  testDir: ".",
  testMatch: ["**/smoke.spec.ts"],
  fullyParallel: false,
  workers: 1,
  timeout: 30_000,
  expect: { timeout: 10_000 },
  reporter: [["list"]],
  projects: [
    {
      name: "smoke",
      use: { ...devices["Desktop Chrome"] },
    },
  ],
  use: {
    baseURL: TARGET_URL,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
});
