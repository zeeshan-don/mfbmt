import path from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  esbuild: { jsx: "automatic" },
  resolve: {
    alias: {
      "server-only": path.resolve(process.cwd(), "tests/server-only-stub.ts"),
      // Matches the tsconfig path alias so route handlers and server actions can
      // be imported directly by the end-to-end tests.
      "@": path.resolve(process.cwd(), "src"),
    },
  },
  test: {
    environment: "node",
    // Pure unit suites can opt out of the PostgreSQL fixture with SKIP_TEST_DB=1.
    // Database-backed suites keep the setup by default.
    globalSetup: process.env.SKIP_TEST_DB === "1" ? [] : ["./tests/global-setup.ts"],
    setupFiles: ["./tests/setup.ts"],
    include: ["tests/**/*.test.ts"],
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
});
