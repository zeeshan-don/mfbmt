import "./load-env";

// Vercel's container build tooling (buildah) interprets STORAGE_DRIVER as its
// own graph-driver setting. Keep the application's historical variable name,
// but allow a non-colliding alias so production builds are not broken.
if (process.env.FILE_STORAGE_DRIVER && !process.env.STORAGE_DRIVER) {
  process.env.STORAGE_DRIVER = process.env.FILE_STORAGE_DRIVER;
}

import { z } from "zod";
import { stagingDatabaseProblem } from "./db-target";
import { parseAllowlist, parseOutboundMode } from "./email/outbound-guard";
import { storageConfigProblems } from "./storage-config";

/**
 * Central environment access. Server-only. Values are validated once; optional
 * integrations report themselves as unconfigured rather than crashing the app.
 *
 * Production is fail-closed: insecure defaults, demo mode, a SQLite URL or a
 * missing encryption key stop the server from starting instead of silently
 * running in an unsafe configuration.
 */
const schema = z.object({
  DATABASE_URL: z.string().default(""),
  APP_URL: z.string().default("http://localhost:3000"),
  AUTH_SECRET: z.string().default("insecure-development-secret-change-me"),
  CREDENTIAL_ENCRYPTION_KEY: z.string().default(""),
  NODE_ENV: z.string().default("development"),
  WORKER_POLL_MS: z.coerce.number().default(3000),
  /** Parallel job lanes in the continuous worker. Claims are atomic (SKIP LOCKED), so raising this scales throughput on a single process. */
  WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(16).default(1),
  WORKER_SECRET: z.string().default(""),
  CRON_SECRET: z.string().default(""),
  QSTASH_TOKEN: z.string().default(""),
  QSTASH_CURRENT_SIGNING_KEY: z.string().default(""),
  QSTASH_NEXT_SIGNING_KEY: z.string().default(""),
  QSTASH_DEV: z.string().default(""),

  /** Pusher realtime (optional). All four are required for live updates. */
  PUSHER_APP_ID: z.string().default(""),
  PUSHER_KEY: z.string().default(""),
  PUSHER_SECRET: z.string().default(""),
  PUSHER_CLUSTER: z.string().default(""),
  WORKER_STALE_MS: z.coerce.number().default(120_000),
  /**
   * Scheduled mode (Vercel + external cron). The drain runs every few minutes and
   * its heartbeat row is stable across invocations, so it needs a wider stale
   * window than the continuous worker's 120s poll loop.
   */
  SCHEDULED_WORKER_ID: z.string().default("scheduled-worker"),
  SCHEDULED_WORKER_STALE_MS: z.coerce.number().default(720_000),
  SCHEDULED_DRAIN_BUDGET_MS: z.coerce.number().default(240_000),
  SCHEDULED_MAX_JOBS: z.coerce.number().default(20),
  SCHEDULED_JOB_CONCURRENCY: z.coerce.number().int().min(1).max(6).default(3),
  /**
   * Minutes between scheduled drain runs. Must match the cron schedule in
   * vercel.json (a step schedule every N minutes); the UI uses it to show the
   * next run time.
   */
  SCHEDULED_INTERVAL_MINUTES: z.coerce.number().default(2),
  WORKER_HEARTBEAT_MS: z.coerce.number().default(20_000),
  INVENTORY_BATCH_CONCURRENCY: z.coerce.number().default(5),
  /**
   * Per-tenant fair-share limits for the durable queue. One busy company can
   * never occupy every worker slot, and expensive research is capped separately
   * from cheap, fast jobs so a single RFQ cannot starve the rest of the system.
   */
  JOB_TENANT_CONCURRENCY: z.coerce.number().default(12),
  JOB_TENANT_RESEARCH_CONCURRENCY: z.coerce.number().default(4),
  WORKER_HEALTH_PORT: z.coerce.number().default(3001),
  WORKER_HEALTH_HOST: z.string().default("0.0.0.0"),
  BUSINESS_TIMEZONE: z.string().default("Asia/Dubai"),
  DEMO_MODE: z.string().default("false"),
  SEED_DEMO_DATA: z.string().default("false"),

  AI_PROVIDER: z.string().default("none"),
  AI_API_KEY: z.string().default(""),
  AI_BASE_URL: z.string().default("https://api.openai.com/v1"),
  AI_MODEL: z.string().default("gpt-4o-mini"),
  AI_VISION_MODEL: z.string().default(""),
  // Optional independent model for a second original-pixel read. No fallback to the first reader.
  AI_VISION_VERIFIER_MODEL: z.string().default(""),
  /**
   * Central AI gateway model routing. Each capability may be pointed at a
   * different model without touching business logic; an unset capability falls
   * back to AI_MODEL (and vision falls back to AI_VISION_MODEL).
   */
  AI_MODEL_ROUTINE: z.string().default(""),
  AI_MODEL_REASONING: z.string().default(""),
  AI_MODEL_ESCALATION: z.string().default(""),
  /** Independent second-pass review. Never inherits the extractor's provider or key. */
  AI_GOVERNOR_ENABLED: z.enum(["true", "false"]).default("false"),
  AI_GOVERNOR_OPENAI_API_KEY: z.string().default(""),
  AI_GOVERNOR_MODEL: z.string().default("gpt-6.2-sol"),
  AI_GOVERNOR_INPUT_COST_PER_1M_USD: z.coerce.number().positive().default(2),
  AI_GOVERNOR_OUTPUT_COST_PER_1M_USD: z.coerce.number().positive().default(10),
  /** Consecutive provider failures before the breaker opens for that model. */
  AI_BREAKER_FAILURE_THRESHOLD: z.coerce.number().int().positive().default(5),
  /** How long an open breaker rejects calls before a single probe is allowed. */
  AI_BREAKER_RESET_MS: z.coerce.number().int().positive().default(60_000),
  /** Per-request timeout for text calls (ms). Vision reads use AI_VISION_TIMEOUT_MS. */
  AI_REQUEST_TIMEOUT_MS: z.coerce.number().default(45_000),
  /** Per-request timeout for image transcription (ms). Larger than text calls. */
  AI_VISION_TIMEOUT_MS: z.coerce.number().int().positive().default(35_000),
  AI_VISION_TOTAL_TIMEOUT_MS: z.coerce.number().int().positive().default(75_000),
  /** Vercel deployment environment: production | preview | development. Used to scope
   * deployment-specific overrides such as a Preview-only vision model. Not the same as
   * NODE_ENV, which Vercel sets to production on both production and preview builds. */
  VERCEL_ENV: z.string().default(""),
  /** Provider rates in USD per million tokens, used for deterministic cost evidence. */
  AI_INPUT_COST_PER_1M_USD: z.coerce.number().default(0.15),
  AI_OUTPUT_COST_PER_1M_USD: z.coerce.number().default(0.6),
  /** Send messages from unknown senders to the AI provider. Off by default. */
  AI_FOR_UNKNOWN_SENDERS: z.string().default("false"),

  META_APP_ID: z.string().default(""),
  META_APP_SECRET: z.string().default(""),
  META_EMBEDDED_SIGNUP_CONFIG_ID: z.string().default(""),
  META_EMBEDDED_SIGNUP_CONFIG_ID_COEXISTENCE: z.string().default(""),
  META_GRAPH_API_VERSION: z.string().default("v23.0"),
  WHATSAPP_VERIFY_TOKEN: z.string().default(""),
  /** Legacy static credentials. Embedded Signup stores per-account credentials instead. */
  WHATSAPP_ACCESS_TOKEN: z.string().default(""),
  WHATSAPP_PHONE_NUMBER_ID: z.string().default(""),
  WHATSAPP_BUSINESS_ACCOUNT_ID: z.string().default(""),

  EMAIL_INTAKE_PROVIDER: z.string().default("none"),
  EMAIL_AUTO_SYNC: z.string().default("true"),
  EMAIL_POLL_INTERVAL_MS: z.coerce.number().default(120_000),
  EMAIL_MAX_MESSAGES_PER_RUN: z.coerce.number().default(50),
  /** Bounded first scan. Years of historical mail are never ingested by default. */
  EMAIL_INITIAL_SYNC_DAYS: z.coerce.number().default(30),
  GMAIL_CLIENT_ID: z.string().default(""),
  GMAIL_CLIENT_SECRET: z.string().default(""),
  GMAIL_REDIRECT_URI: z.string().default(""),
  GMAIL_PUBSUB_TOPIC: z.string().default(""),
  GMAIL_PUBSUB_VERIFICATION_TOKEN: z.string().default(""),
  MICROSOFT_CLIENT_ID: z.string().default(""),
  MICROSOFT_CLIENT_SECRET: z.string().default(""),
  MICROSOFT_TENANT_ID: z.string().default("common"),
  MICROSOFT_REDIRECT_URI: z.string().default(""),
  ZOHO_CLIENT_ID: z.string().default(""),
  ZOHO_CLIENT_SECRET: z.string().default(""),
  ZOHO_REDIRECT_URI: z.string().default(""),
  ZOHO_ACCOUNTS_URL: z.string().default("https://accounts.zoho.com"),
  ZOHO_API_URL: z.string().default("https://mail.zoho.com"),
  GRAPH_WEBHOOK_CLIENT_STATE: z.string().default(""),
  GRAPH_SUBSCRIPTION_MINUTES: z.coerce.number().default(4200),
  INBOUND_EMAIL_SECRET: z.string().default(""),
  COMPANY_EMAIL_FROM: z.string().default(""),
  EMAIL_FILTER: z.string().default(""),
  EMAIL_FOLDER: z.string().default("inbox"),
  /**
   * Staging/E2E outbound restriction. "off" leaves normal sending untouched;
   * "deny" prevents every send; "allowlist" restricts recipients to the list.
   * Hosted Preview requires one of these restrictions. Production rejects both.
   */
  E2E_OUTBOUND_MODE: z.string().default("off"),
  E2E_OUTBOUND_ALLOWLIST: z.string().default(""),

  WEB_SEARCH_PROVIDER: z.string().default("none"),
  TAVILY_API_KEY: z.string().default(""),
  SERPER_API_KEY: z.string().default(""),
  BRAVE_SEARCH_API_KEY: z.string().default(""),
  SEARCH_MAX_RESULTS: z.coerce.number().default(10),
  SEARCH_REQUEST_TIMEOUT_MS: z.coerce.number().default(15000),
  SEARCH_MAX_QUERIES: z.coerce.number().default(4),
  SEARCH_PAGE_FETCH_LIMIT: z.coerce.number().default(5),
  /** Deep research is bounded by default; each value is clamped by lib/sourcing/research/limits. */
  DEEP_RESEARCH_MAX_ROUNDS: z.coerce.number().default(3),
  DEEP_RESEARCH_MAX_QUERIES: z.coerce.number().default(20),
  DEEP_RESEARCH_MAX_URLS: z.coerce.number().default(20),
  DEEP_RESEARCH_MAX_PAGES_PER_DOMAIN: z.coerce.number().default(5),
  DEEP_RESEARCH_MAX_CONCURRENT_PAGES: z.coerce.number().default(3),
  DEEP_RESEARCH_MAX_FOLLOWUP_AI_PASSES: z.coerce.number().default(1),
  DEEP_RESEARCH_MAX_AI_CALLS: z.coerce.number().default(12),
  DEEP_RESEARCH_BUDGET_AED: z.coerce.number().default(25),
  DEEP_RESEARCH_MAX_PAGE_BYTES: z.coerce.number().default(750_000),
  DEEP_RESEARCH_REQUEST_TIMEOUT_MS: z.coerce.number().default(12_000),
  SUPPLIER_DAILY_SEND_LIMIT: z.coerce.number().default(20),
  SUPPLIER_REMINDER_DAYS: z.coerce.number().default(3),
  SUPPLIER_REMINDER_MAX: z.coerce.number().default(1),

  OCR_PROVIDER: z.string().default("auto"),
  OCR_LANGUAGES: z.string().default("eng"),
  /** Directory containing pre-baked Tesseract language files (Docker worker). */
  OCR_LANG_PATH: z.string().default(""),
  OCR_PDF_MAX_PAGES: z.coerce.number().default(10),
  /**
   * How many page images one document may send to the vision model. Each image
   * is read in its own request once there are several, so this is also the
   * per-document ceiling on vision calls. Pages beyond it are reported as not
   * read, never silently dropped.
   */
  PDF_VISION_MAX_PAGES: z.coerce.number().default(20),
  /** A hung parser is reported instead of holding a worker open indefinitely. */
  DOCUMENT_PARSER_TIMEOUT_MS: z.coerce.number().default(30_000),

  EXCHANGE_RATE_PROVIDER: z.string().default("none"),
  EXCHANGE_RATE_API_KEY: z.string().default(""),
  FIXED_USD_AED: z.coerce.number().default(3.6725),

  STORAGE_DRIVER: z.string().default("local"),
  /** Explicit opt-in for a self-hosted deployment with a mounted persistent volume. */
  STORAGE_ALLOW_LOCAL_VOLUME: z.string().default("false"),
  STORAGE_ROOT: z.string().default("./storage"),
  S3_ENDPOINT: z.string().default(""),
  S3_REGION: z.string().default("auto"),
  S3_BUCKET: z.string().default(""),
  S3_ACCESS_KEY_ID: z.string().default(""),
  S3_SECRET_ACCESS_KEY: z.string().default(""),
  S3_FORCE_PATH_STYLE: z.string().default("false"),

  MAX_UPLOAD_MB: z.coerce.number().default(15),
  UPLOAD_LINK_TTL_MINUTES: z.coerce.number().default(10),
  PLATFORM_ADMIN_USER_IDS: z.string().default(""),
  AUTH_SESSION_DAYS: z.coerce.number().default(7),
});

const parsed = schema.safeParse(process.env);
if (!parsed.success) {
  throw new Error(`Invalid environment configuration: ${parsed.error.message}`);
}

export const env = parsed.data;

export const isDemoMode = env.DEMO_MODE === "true";
export const isProd = env.NODE_ENV === "production";

/**
 * The effective upload cap. Server Actions are limited to 12 MB in
 * next.config.ts, so advertising or accepting more would fail at the transport
 * layer with a confusing error. One number is used by the form, the storage
 * validator and the documentation.
 */
export const MAX_UPLOAD_MB = Math.min(12, Math.max(1, env.MAX_UPLOAD_MB));

const INSECURE_SECRETS = new Set([
  "insecure-development-secret-change-me",
  "replace-with-64-hex-characters",
  "changeme",
  "secret",
  "test-secret-value-not-for-production",
]);

export type ConfigProblem = { variable: string; problem: string };

const PRODUCTION_WEB_HOSTS = new Set([
  "systems.zeeshstudios.in", "mfbmt.vercel.app", "mfbmt-zeesh.vercel.app", "mfbmt-git-main-zeesh.vercel.app",
]);

function previewPlatformProblem(appUrl: string): string | null {
  const validVercelHost = (value: string | undefined) => !!value && /^[a-z0-9-]+[.]vercel[.]app$/i.test(value);
  const deployedHost = process.env.VERCEL_URL;
  const branchHost = process.env.VERCEL_BRANCH_URL;
  const productionHost = process.env.VERCEL_PROJECT_PRODUCTION_URL;
  if (process.env.VERCEL !== "1" || process.env.VERCEL_ENV !== "preview" ||
      !validVercelHost(deployedHost) || !productionHost || !/^[a-z0-9-]+(?:[.][a-z0-9-]+)+$/i.test(productionHost)) {
    return "Preview requires the platform-provided Vercel deployment, environment and production-origin metadata.";
  }
  try {
    const { hostname, protocol, pathname, port, username, password, hash, search } = new URL(appUrl);
    const isOrigin = protocol === "https:" && pathname === "/" && !port && !username && !password && !hash && !search;
    const matchesPreview = hostname === deployedHost!.toLowerCase() ||
      (validVercelHost(branchHost) && hostname === branchHost!.toLowerCase());
    if (isOrigin && matchesPreview && hostname !== productionHost.toLowerCase() &&
        !PRODUCTION_WEB_HOSTS.has(hostname) && !PRODUCTION_WEB_HOSTS.has(deployedHost!.toLowerCase()) &&
        deployedHost!.toLowerCase() !== productionHost.toLowerCase()) return null;
  } catch { /* An invalid URL fails closed below. */ }
  return "APP_URL must be this deployment's exact Vercel Preview origin, not any production URL.";
}

function previewOutboundProblem(input: typeof env): string | null {
  const mode = parseOutboundMode(input.E2E_OUTBOUND_MODE);
  if (mode === "deny") return null;
  // A controlled trial may send only to approved individual addresses, never to
  // an entire domain or to a display-name/recipient-list string.
  const recipients = parseAllowlist(input.E2E_OUTBOUND_ALLOWLIST);
  if (mode === "allowlist" && recipients.length > 0 && recipients.every((address) =>
    /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9-]+(?:[.][a-z0-9-]+)+$/i.test(address))) return null;
  return "Preview requires deny mode or an allowlist containing only explicit email addresses.";
}

/**
 * Problems that make a production deployment unsafe. An empty list means the
 * deployment may start. Development returns [] so local work is never blocked.
 */
export function productionConfigProblems(input: typeof env = env): ConfigProblem[] {
  if (input.NODE_ENV !== "production") return [];
  const problems: ConfigProblem[] = [];

  if (!input.DATABASE_URL) {
    problems.push({ variable: "DATABASE_URL", problem: "is required (a PostgreSQL connection string)." });
  } else if (!/^postgres(ql)?:\/\//i.test(input.DATABASE_URL)) {
    problems.push({
      variable: "DATABASE_URL",
      problem: "must be a PostgreSQL URL. SQLite files are not supported in production.",
    });
  }

  const authSecret = input.AUTH_SECRET ?? "";
  if (authSecret.length < 32 || INSECURE_SECRETS.has(authSecret)) {
    problems.push({
      variable: "AUTH_SECRET",
      problem: "must be at least 32 random characters and must not be a default example value.",
    });
  }

  const encryptionKey = input.CREDENTIAL_ENCRYPTION_KEY ?? "";
  if (encryptionKey.length < 32 || INSECURE_SECRETS.has(encryptionKey)) {
    problems.push({
      variable: "CREDENTIAL_ENCRYPTION_KEY",
      problem:
        "must be a separate secret of at least 32 random characters. Integration credentials are not encrypted with AUTH_SECRET in production.",
    });
  } else if (encryptionKey === authSecret) {
    problems.push({
      variable: "CREDENTIAL_ENCRYPTION_KEY",
      problem: "must be different from AUTH_SECRET so rotating one does not break the other.",
    });
  }

  if (input.DEMO_MODE === "true") {
    problems.push({ variable: "DEMO_MODE", problem: "must be false in production." });
  }
  if (parseOutboundMode(input.E2E_OUTBOUND_MODE) !== "off" &&
      (previewPlatformProblem(input.APP_URL) || stagingDatabaseProblem(input.DATABASE_URL) || previewOutboundProblem(input))) {
    problems.push({
      variable: "E2E_OUTBOUND_MODE",
      problem: "must be off in production. A test recipient allowlist must never govern real customer or supplier mail.",
    });
  }
  if (input.SEED_DEMO_DATA === "true") {
    problems.push({ variable: "SEED_DEMO_DATA", problem: "must be false in production." });
  }
  if (!/^https:\/\//i.test(input.APP_URL)) {
    problems.push({ variable: "APP_URL", problem: "must be the public https URL used in links and OAuth callbacks." });
  }
  // Storage is validated separately so a production build cannot start with
  // ephemeral local disk or a half-configured bucket. The same rules are used
  // by the storage driver itself, which fails closed on any problem.
  problems.push(...storageConfigProblems(input));
  return problems;
}

/**
 * Preview is a staging environment, never a second production runtime. Refuse
 * to start a Preview deployment unless DATABASE_URL is the explicitly
 * configured staging branch and not any known production endpoint.
 */
export function previewConfigProblems(input: typeof env = env): ConfigProblem[] {
  if (process.env.VERCEL_ENV !== "preview") return [];
  const problems: ConfigProblem[] = [];
  const platformProblem = previewPlatformProblem(input.APP_URL);
  if (platformProblem) problems.push({ variable: "APP_URL", problem: platformProblem });
  const databaseProblem = stagingDatabaseProblem(input.DATABASE_URL);
  if (databaseProblem) problems.push({
    variable: "DATABASE_URL",
    problem: `${databaseProblem} Preview deployments must use the isolated staging Neon branch.`,
  });
  const outboundProblem = previewOutboundProblem(input);
  if (outboundProblem) problems.push({ variable: "E2E_OUTBOUND_MODE", problem: outboundProblem });
  return problems;
}

export function assertRuntimeConfig(): void {
  const problems = [...productionConfigProblems(), ...previewConfigProblems()];
  if (problems.length === 0) return;
  throw new Error(
    `Refusing to start with an unsafe configuration:\n${problems
      .map((p) => `  - ${p.variable} ${p.problem}`)
      .join("\n")}`,
  );
}

export function assertProductionConfig(): void {
  const problems = [...productionConfigProblems(), ...previewConfigProblems()];
  if (problems.length === 0) return;
  throw new Error(
    `Refusing to start in production with an unsafe configuration:\n${problems
      .map((p) => `  - ${p.variable} ${p.problem}`)
      .join("\n")}`,
  );
}

// NOTE: the assertion is intentionally NOT run at module import time. Next.js
// sets NODE_ENV=production while collecting page data during `next build`, so a
// top-level throw would make production builds impossible on a machine that
// builds with development credentials. The check runs when a server or worker
// actually starts: see src/instrumentation.ts and src/worker.ts.

export function requireSecret(name: keyof typeof env): string {
  const value = env[name];
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(
      `Integration not configured: ${String(name)} is empty. Add it to .env before using this feature.`,
    );
  }
  return value;
}

/** Credentials needed to run Meta's Embedded Signup (app-level, not per account). */
export function whatsAppSignupConfig() {
  const missing: string[] = [];
  if (!env.META_APP_ID) missing.push("META_APP_ID");
  if (!env.META_APP_SECRET) missing.push("META_APP_SECRET");
  if (!env.META_EMBEDDED_SIGNUP_CONFIG_ID) missing.push("META_EMBEDDED_SIGNUP_CONFIG_ID");
  if (!env.WHATSAPP_VERIFY_TOKEN) missing.push("WHATSAPP_VERIFY_TOKEN");
  return { configured: missing.length === 0, missing };
}

export const integrationEnv = {
  /** App-level configuration only. A stored per-account connection is required too. */
  whatsappSignup: () => whatsAppSignupConfig(),
  ai: () => env.AI_PROVIDER !== "none" && env.AI_API_KEY.length > 0,
  webSearch: () =>
    Boolean(env.TAVILY_API_KEY || env.SERPER_API_KEY || env.BRAVE_SEARCH_API_KEY) &&
    (env.WEB_SEARCH_PROVIDER === "none" ||
      (env.WEB_SEARCH_PROVIDER === "tavily" && Boolean(env.TAVILY_API_KEY)) ||
      (env.WEB_SEARCH_PROVIDER === "serper" && Boolean(env.SERPER_API_KEY)) ||
      (env.WEB_SEARCH_PROVIDER === "brave" && Boolean(env.BRAVE_SEARCH_API_KEY))),
  gmail: () => Boolean(env.GMAIL_CLIENT_ID && env.GMAIL_CLIENT_SECRET),
  microsoft: () => Boolean(env.MICROSOFT_CLIENT_ID && env.MICROSOFT_CLIENT_SECRET),
  zoho: () => Boolean(env.ZOHO_CLIENT_ID && env.ZOHO_CLIENT_SECRET),
  exchangeRate: () => env.EXCHANGE_RATE_PROVIDER !== "none",
  s3: () => env.STORAGE_DRIVER === "s3" && Boolean(env.S3_BUCKET),
  gmailPush: () => Boolean(env.GMAIL_PUBSUB_TOPIC && env.GMAIL_PUBSUB_VERIFICATION_TOKEN),
  graphPush: () => Boolean(env.GRAPH_WEBHOOK_CLIENT_STATE),
};
