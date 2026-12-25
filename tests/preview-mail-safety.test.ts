import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { outboundRecipientDecision } from "../src/lib/email/outbound-guard";

const deployment = "argus-trial-revision.vercel.app";
const previewBranch = "argus-trial-branch.vercel.app";
const production = "argus-primary.vercel.app";
const controlled = "staging-buyer@controlled.example";
const stageDb = "postgresql://fixture:offline@argus-preview.example/argus";
const knownProductionDbHost = "ep-royal-recipe-bag133h2-pooler.c-8.eu-central-1.aws.neon.tech";

// Use the actual Next startup hook and the worker's actual common runtime gate.
// No HTTP, database connection, storage action or OAuth is performed.
const webBoot = async () => (await import("../src/instrumentation")).register();
const workerGate = async () => (await import("../src/lib/env")).assertProductionConfig();

beforeEach(() => {
  vi.resetModules();
  for (const [key, value] of Object.entries({
    NODE_ENV: "production", NEXT_RUNTIME: "nodejs", VERCEL: "1", VERCEL_ENV: "preview",
    VERCEL_URL: deployment, VERCEL_BRANCH_URL: previewBranch, VERCEL_PROJECT_PRODUCTION_URL: production,
    APP_URL: "https://" + deployment, DATABASE_URL: stageDb, STAGING_DATABASE_HOST: "argus-preview.example",
    PRODUCTION_DATABASE_HOSTS: "another-production.example", AUTH_SECRET: "local-fixture-secret-testing-only-00001",
    CREDENTIAL_ENCRYPTION_KEY: "local-fixture-secret-testing-only-00002",
    STORAGE_DRIVER: "s3", S3_ENDPOINT: "https://isolated-storage.example", S3_REGION: "auto",
    S3_BUCKET: "staging-fixture", S3_ACCESS_KEY_ID: "fixture-key", S3_SECRET_ACCESS_KEY: "fixture-secret",
    DEMO_MODE: "false", SEED_DEMO_DATA: "false", E2E_OUTBOUND_MODE: "deny", E2E_OUTBOUND_ALLOWLIST: controlled,
  })) vi.stubEnv(key, value);
});
afterEach(() => vi.unstubAllEnvs());

describe("production-mode web and worker safety in a controlled Preview", () => {
  it("boots the isolated Preview in deny, even with a stale allowlist, but blocks every recipient", async () => {
    await expect(webBoot()).resolves.toBeUndefined();
    await expect(workerGate()).resolves.toBeUndefined();
    const { env } = await import("../src/lib/env");
    expect(outboundRecipientDecision(controlled, env.E2E_OUTBOUND_MODE, env.E2E_OUTBOUND_ALLOWLIST).allowed).toBe(false);
  });

  it("boots the exact Preview branch with individual test recipients only", async () => {
    vi.stubEnv("APP_URL", "https://" + previewBranch);
    vi.stubEnv("VERCEL_PROJECT_PRODUCTION_URL", "systems.zeeshstudios.in");
    vi.stubEnv("E2E_OUTBOUND_MODE", "allowlist");
    await expect(webBoot()).resolves.toBeUndefined();
    await expect(workerGate()).resolves.toBeUndefined();
    const { env } = await import("../src/lib/env");
    const canSend = (recipient: string) =>
      outboundRecipientDecision(recipient, env.E2E_OUTBOUND_MODE, env.E2E_OUTBOUND_ALLOWLIST).allowed;
    expect(canSend(controlled)).toBe(true);
    expect(canSend("unapproved@controlled.example")).toBe(false);
    expect(canSend("vendor@external.example")).toBe(false);
    expect(canSend("vendor@external.example, " + controlled)).toBe(false);
  });

  it.each([["off", controlled], ["", controlled], ["denyy", controlled], ["allowlist", ""], ["allowlist", "@controlled.example"]])(
    "rejects Preview mode %s and list %s if they do not constrain every send",
    async (mode, list) => {
      vi.stubEnv("E2E_OUTBOUND_MODE", mode);
      vi.stubEnv("E2E_OUTBOUND_ALLOWLIST", list);
      await expect(webBoot()).rejects.toThrow(/Preview requires deny mode or an allowlist/);
      await expect(workerGate()).rejects.toThrow(/Preview requires deny mode or an allowlist/);
    },
  );

  it("rejects production/default hosting changes and leaves normal production with guard off", async () => {
    vi.stubEnv("VERCEL_ENV", "production");
    vi.stubEnv("APP_URL", "https://" + production);
    await expect(webBoot()).rejects.toThrow(/must be off in production/);
    await expect(workerGate()).rejects.toThrow(/must be off in production/);
    vi.stubEnv("VERCEL_ENV", undefined);
    vi.stubEnv("E2E_OUTBOUND_MODE", "allowlist");
    vi.resetModules();
    await expect(webBoot()).rejects.toThrow(/must be off in production/);
    vi.stubEnv("E2E_OUTBOUND_MODE", "off");
    vi.resetModules();
    await expect(webBoot()).resolves.toBeUndefined();
  });

  it.each([
    ["VERCEL", undefined],
    ["VERCEL_URL", undefined],
    ["VERCEL_PROJECT_PRODUCTION_URL", undefined],
    ["APP_URL", "https://systems.zeeshstudios.in"],
    ["APP_URL", "https://argus-primary.vercel.app"],
    ["APP_URL", "https://not-this-deployment.vercel.app"],
    ["APP_URL", "https://argus-trial-revision.vercel.app:8443"],
  ])("does not treat a bare Preview label as proof when %s does not identify this Preview", async (name, value) => {
    vi.stubEnv(name, value);
    await expect(webBoot()).rejects.toThrow(/APP_URL.*Preview/);
    await expect(workerGate()).rejects.toThrow(/APP_URL.*Preview/);
  });

  it("blocks the production database even if a configured staging pointer or production list drifted", async () => {
    vi.stubEnv("DATABASE_URL", "postgresql://fixture:offline@" + knownProductionDbHost + "/argus");
    vi.stubEnv("STAGING_DATABASE_HOST", knownProductionDbHost);
    await expect(webBoot()).rejects.toThrow(/points at the production host/);
    await expect(workerGate()).rejects.toThrow(/points at the production host/);
  });

  it("blocks a missing or mismatched staging database attestation", async () => {
    vi.stubEnv("STAGING_DATABASE_HOST", "another-preview.example");
    await expect(webBoot()).rejects.toThrow(/does not match STAGING_DATABASE_HOST/);
    vi.stubEnv("STAGING_DATABASE_HOST", undefined);
    await expect(workerGate()).rejects.toThrow(/STAGING_DATABASE_HOST is not set/);
  });
});
