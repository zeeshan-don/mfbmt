import path from "node:path";
import { createHash } from "node:crypto";
import { readFileSync, existsSync } from "node:fs";
import { configDefaults, defineConfig } from "vitest/config";
import profile from "./tests/contract-profiles.json";
import retired from "./tests/removed-history.json";

type Whole = { reason: string; successors: string[]; sourceSha256: string };
type HistoricalCase = { test: string; reason: string; successors: string[]; count?: number; optional?: boolean };
const whole = profile.archivedFiles as Record<string, Whole>;
const mixed = profile.archivedCases as Record<string, HistoricalCase[]>;
function verifyProfile() {
  // Historical executable code is absent from this checkout; its originals are
  // hash-sealed against the immutable previous revision rather than compiled.
  if (retired.version !== 1 || !/^[a-f0-9]{40}$/.test(retired.revision)) throw Error("Invalid historical archive revision");
  const checkSuccessor = (f: string) => /^tests\/[\w./-]+\.test\.ts$/.test(f) && existsSync(f) && !(f in whole);
  for (const [f, row] of Object.entries(retired.wholeFiles)) {
    if (!/^tests\/[\w./-]+\.test\.ts$/.test(f) || existsSync(f) || !/^[a-f0-9]{64}$/.test(row.sourceSha256) || !row.reason.trim() || !row.successors.length || !row.successors.every(checkSuccessor)) throw Error("Invalid retired file archive: " + f);
  }
  for (const [f, row] of Object.entries(retired.removedCases)) {
    if (!/^tests\/[\w./-]+\.test\.ts$/.test(f) || !/^[a-f0-9]{64}$/.test(row.sourceSha256) || !row.cases.length || new Set(row.cases.map(c => c.test)).size !== row.cases.length || row.cases.some(c => !c.test.trim() || !c.reason.trim() || !c.successors.length || !c.successors.every(checkSuccessor))) throw Error("Invalid retired case archive: " + f);
  }

  for (const [f, row] of Object.entries(retired.portedCases)) {
    if (!existsSync(f) || !/^[a-f0-9]{64}$/.test(row.sourceSha256) || !row.reason.trim() || !row.successors.length || !row.successors.every(checkSuccessor) || !row.historicalDeclarations.length || !row.currentDeclarations.length) throw Error("Invalid ported case archive: " + f);
  }
  for (const [file, entry] of Object.entries(whole)) {
    const source = readFileSync(file, "utf8").replace(/\r\n/g,"\n");
    if (createHash("sha256").update(source).digest("hex") !== entry.sourceSha256)
      throw Error("Archived suite changed: " + file + ". Review any new/updated assertions for current CI.");
  }
  for (const [file, rows] of [...Object.entries(whole).map(([f, e]) => [f, [e]] as const), ...Object.entries(mixed)]) {
    if (!/^tests\/[\w./-]+\.test\.ts$/.test(file) || !existsSync(file)) throw Error("Invalid contract file: " + file);
    for (const row of rows) {
      if (!row.reason.trim() || !row.successors.length || row.successors.some(f => !/^tests\/[\w./-]+\.test\.ts$/.test(f) || !existsSync(f) || f in whole))
        throw Error("Missing current successor evidence: " + file);
    }
  }
}
export function argusVitestConfig(contractProfile: "current" | "historical") {
  verifyProfile();
  return defineConfig({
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
    include: contractProfile === "current" ? ["tests/**/*.test.ts"] : [...Object.keys(whole), ...Object.keys(mixed)],
    exclude: [...configDefaults.exclude, ...(contractProfile === "current" ? Object.keys(whole) : [])],
    runner: "./tests/contract-profile-runner.ts",
    env: { ARGUS_CI_PROFILE: contractProfile },
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
  });
}
export default argusVitestConfig("current");
