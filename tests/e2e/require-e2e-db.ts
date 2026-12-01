import { applyE2eDatabaseTarget } from "./e2e-database";

/**
 * Importing this module makes the current process use the explicit E2E
 * database (or throw). Import it FIRST, before anything that imports
 * `src/lib/db`, so the production DATABASE_URL from `.env` can never be used.
 *
 * Running it directly is a preflight: it validates TEST_E2E_DATABASE_URL and
 * exits non-zero with a credential-free message when the value is missing,
 * unsafe, or points at the production host.
 */
function isMainModule(): boolean {
  return /require-e2e-db\.(?:ts|js|mjs|cjs)$/.test(process.argv[1] ?? "");
}

try {
  const target = applyE2eDatabaseTarget();
  if (isMainModule()) {
    console.log(`[e2e] database target: ${target.host}/${target.database}`);
  }
} catch (error) {
  if (!isMainModule()) throw error;
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
