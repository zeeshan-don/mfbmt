/**
 * Staging smoke test. Read-only by construction.
 *
 * It performs GET requests only, sends no email, runs no AI or search query and
 * writes nothing — the app's own guard rails do the rest (unauthenticated reads
 * are refused). It refuses to run against a production hostname so a mistyped
 * URL cannot turn a smoke test into production traffic.
 *
 * Usage:
 *   STAGING_URL=https://<preview>.vercel.app npm run smoke:staging
 */

const PRODUCTION_HOSTS = [
  "systems.zeeshstudios.in",
  "mfbmt.vercel.app",
  "mfbmt-zeesh.vercel.app",
  "mfbmt-git-main-zeesh.vercel.app",
];

type Check = { name: string; ok: boolean; detail: string };

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return "";
  }
}

async function main() {
  const base = (process.env.STAGING_URL ?? "").replace(/\/$/, "");
  if (!base) {
    console.error("STAGING_URL is required, e.g. STAGING_URL=https://mfbmt-abc123-zeesh.vercel.app");
    process.exitCode = 1;
    return;
  }

  const host = hostOf(base);
  if (!host) {
    console.error(`STAGING_URL is not a valid URL: ${base}`);
    process.exitCode = 1;
    return;
  }
  if (PRODUCTION_HOSTS.includes(host)) {
    console.error(`Refusing to smoke-test production host ${host}. Point STAGING_URL at a Preview deployment.`);
    process.exitCode = 1;
    return;
  }
  if (!/^https:\/\//i.test(base)) {
    console.error("STAGING_URL must be https.");
    process.exitCode = 1;
    return;
  }

  const checks: Check[] = [];
  const add = (name: string, ok: boolean, detail: string) => checks.push({ name, ok, detail });

  const get = async (path: string) => {
    const response = await fetch(`${base}${path}`, { redirect: "manual", headers: { accept: "text/html" } });
    return { status: response.status, location: response.headers.get("location"), body: await response.text().catch(() => "") };
  };

  try {
    const login = await get("/login");
    add(
      "sign-in page renders",
      login.status === 200 && /sign in/i.test(login.body),
      `HTTP ${login.status}${login.status === 500 ? " — the deployment is refusing to start; check the runtime log for the missing variable" : ""}`,
    );

    const root = await get("/");
    add(
      "unauthenticated root is redirected",
      [302, 303, 307, 308].includes(root.status) && (root.location ?? "").includes("/login"),
      `HTTP ${root.status} → ${root.location ?? "no location"}`,
    );

    // A protected API route must refuse an anonymous caller before touching data.
    const pdf = await get("/api/quotations/smoke-nonexistent/pdf");
    add("protected API rejects anonymous callers", pdf.status === 401, `HTTP ${pdf.status}`);

    const dashboard = await get("/observability");
    add(
      "owner-only page is not exposed anonymously",
      [302, 303, 307, 308].includes(dashboard.status) && (dashboard.location ?? "").includes("/login"),
      `HTTP ${dashboard.status} → ${dashboard.location ?? "no location"}`,
    );
  } catch (error) {
    add("staging reachable", false, error instanceof Error ? error.message : "request failed");
  }

  for (const check of checks) console.log(`${check.ok ? "PASS" : "FAIL"}  ${check.name} — ${check.detail}`);
  const failures = checks.filter((check) => !check.ok);
  console.log(`\n${checks.length - failures.length}/${checks.length} staging checks passed for ${host}.`);
  if (failures.length > 0) process.exitCode = 1;
}

main().catch((error) => {
  console.error("staging smoke test failed:", error instanceof Error ? error.message : error);
  process.exitCode = 1;
});

// Keep this file a module: without an import/export TypeScript treats it as a
// global script and its `main` collides with other scripts' `main`.
export {};
