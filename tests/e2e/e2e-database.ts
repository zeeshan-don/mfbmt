import { parseDatabaseTarget, productionDatabaseHosts } from "../../src/lib/db-target";

/**
 * E2E database safety.
 *
 * The developer `.env` on this project contains the *production* Neon
 * connection string. Any E2E script that reads `DATABASE_URL` therefore writes
 * to production unless it is explicitly handed a disposable database. This
 * module is the single place that decides which database E2E writes may use:
 *
 *   * only `TEST_E2E_DATABASE_URL` is accepted — never `DATABASE_URL`;
 *   * the value is required, so a missing variable fails immediately;
 *   * a production host is refused even if it was passed as the E2E variable;
 *   * the database name must contain "e2e", so `neondb`/`postgres` are refused;
 *   * messages only ever name the host and database, never credentials.
 */

export const E2E_DATABASE_ENV = "TEST_E2E_DATABASE_URL";

export type E2eDatabaseDescription = { host: string; database: string };

/** Host and database only — never user, password or query parameters. */
export function describeE2eDatabase(raw: string): E2eDatabaseDescription | null {
  const target = parseDatabaseTarget(raw);
  return target ? { host: target.host, database: target.database } : null;
}

function describeForLog(raw: string): string {
  const target = describeE2eDatabase(raw);
  return target ? `${target.host}/${target.database}` : "an unparseable connection string";
}

/**
 * Returns a reason the supplied URL may not be used for E2E database writes,
 * or null when it is safe. The returned message never contains credentials.
 */
export function e2eDatabaseProblem(raw: string | undefined): string | null {
  const value = (raw ?? "").trim();
  if (!value) {
    return (
      `${E2E_DATABASE_ENV} is required for E2E database writes. ` +
      "DATABASE_URL is never used as a fallback, because it may point at production."
    );
  }

  const target = describeE2eDatabase(value);
  if (!target) {
    return `${E2E_DATABASE_ENV} is not a valid PostgreSQL connection string.`;
  }

  if (productionDatabaseHosts().includes(target.host)) {
    return `${E2E_DATABASE_ENV} points at the production database host ${target.host}. Refusing to write to production.`;
  }

  const configured = parseDatabaseTarget((process.env.DATABASE_URL ?? "").trim());
  if (configured && configured.host === target.host && configured.database === target.database) {
    return (
      `${E2E_DATABASE_ENV} targets the same database as DATABASE_URL (${target.host}/${target.database}). ` +
      "E2E runs must use an isolated database."
    );
  }

  if (!/e2e/i.test(target.database)) {
    return `${E2E_DATABASE_ENV} database name "${target.database}" must contain "e2e" so an isolated database is provable.`;
  }

  return null;
}

/** Throws (with a credential-free message) unless the URL is an E2E database. */
export function requireE2eDatabaseUrl(raw: string | undefined = process.env[E2E_DATABASE_ENV]): string {
  const problem = e2eDatabaseProblem(raw);
  if (problem) throw new Error(`[e2e] ${problem}`);
  return (raw ?? "").trim();
}

/**
 * Points this process at the E2E database.
 *
 * `.env` is loaded first so unrelated settings (AUTH_SECRET, storage, providers)
 * keep working, then DATABASE_URL is overwritten with the validated E2E value —
 * `src/lib/load-env` only reads `.env` when DATABASE_URL is unset, so the
 * production value can never win. Must run before anything imports
 * `src/lib/db`.
 */
let appliedUrl: string | undefined;

export function applyE2eDatabaseTarget(raw: string | undefined = process.env[E2E_DATABASE_ENV]): E2eDatabaseDescription {
  if (raw && raw.trim() === appliedUrl && appliedUrl === process.env.DATABASE_URL) {
    return describeE2eDatabase(appliedUrl)!;
  }
  const url = requireE2eDatabaseUrl(raw);
  const loadEnvFile = (process as unknown as { loadEnvFile?: (path?: string) => void }).loadEnvFile;
  if (typeof loadEnvFile === "function") {
    try {
      loadEnvFile();
    } catch {
      // No .env file: defaults and the supplied values are still sufficient.
    }
  }
  process.env.DATABASE_URL = url;
  process.env[E2E_DATABASE_ENV] = url;
  appliedUrl = url;
  return describeE2eDatabase(url) ?? { host: "unknown", database: "unknown" };
}

export { describeForLog as describeE2eDatabaseForLog };
