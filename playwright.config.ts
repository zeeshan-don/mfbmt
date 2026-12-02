import { defineConfig, devices } from "@playwright/test";
import acceptanceConfig from "./tests/e2e/playwright.acceptance.config";

export default defineConfig({
  ...acceptanceConfig,
  testDir: "./tests/e2e",
  projects: [
    ...(acceptanceConfig.projects ?? []),
    { name: "mobile", use: { ...devices["Pixel 5"] } },
  ],
});
