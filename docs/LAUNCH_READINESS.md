# MFBMT launch readiness — production recovery report

Generated 2026-12-01. Updated after the three migrations were applied to production.
Production application code was **not** redeployed: the live deployment
(`systems.zeeshstudios.in`) is unchanged. The only production writes were the three
migrations, one short-lived verification session (deleted after use), and the Neon
backup branch `pre-migrate-20261201`.

## A. Root cause analysis

### A1. Authenticated dashboard failure (confirmed)

Runtime logs from the serving production deployment contained:

```
Error [PrismaClientKnownRequestError]: Invalid prisma.researchRun.findMany() invocation:
The column ResearchRun.reservedAt does not exist in the current database.
code: 'P2022', clientVersion: '6.16.2', digest: '1169727209', path: /
```

* The dashboard's failed-research section called `researchRun.findMany({ include: ... })`,
  which makes Prisma select **every scalar column** of `ResearchRun`.
* Three migrations were pending in production (verified read-only with
  `prisma migrate status`), including `20261130120000_research_run_policy_snapshot`,
  which adds `reservedAt`, `policySnapshotJson` and `finalProviderMetaJson`.
* The application code was written against the migrated schema; the database was behind.
  That is schema drift, not an auth, connection or tenant bug.
* The dashboard query now uses an explicit `select` of only the fields the owner work
  queue renders, so the page no longer depends on unmigrated columns. This is a
  compatibility fix, not a substitute for the migration: the research engine and cost
  ledger still require those columns.

### A2. Why the migrations were not applied (confirmed)

The build script is `prisma generate && next build`; it deliberately does not migrate.
Deployments therefore drifted ahead of the database with nothing detecting it.
A read-only release gate (`npm run check:db`) now reports pending/incomplete
migrations and missing required columns, and exits non-zero.

### A3. Worker heartbeat staleness (confirmed, independent of the dashboard crash)

`GET /api/health` returns `degraded` with `worker: stale`. The `WorkerHeartbeat`
rows are all continuous-mode (`pid:1099`/`pid:1098`, `{"status":"idle","pollMs":3000}`),
newest `2026-11-29T15:37:55Z`; there is no scheduled-mode heartbeat. `vercel.json`
declares no crons. The health verdict is therefore accurate and **not** caused by the
dashboard exception.

### A4. Vercel Hobby deployment failure (confirmed cause, mitigation unproven at deploy time)

Production deployment failed with "No more than 12 Serverless Functions can be added
to a Deployment on the Hobby plan." A clean Linux (`WSL2 Ubuntu`, Node 24/26) build was
run with `npx vercel build --yes`; the generated output contains:

| Kind | Count |
| --- | --- |
| API route functions | 20 |
| Page functions | 37 |
| RSC handler functions (`*.rsc.func`) | 57 |
| **Total `*.func` directories** | **114** |

So 20 API routes do not equal 20 functions: every App Router page emits a page handler
and an RSC handler. This count cannot be reduced to 12 by deleting or merging routes
without changing application architecture.

Mitigation applied: the Vercel Next builder merges functions only when its documented
build flag is set. `vercel.json` now sets `build.env.NEXT_EXPERIMENTAL_FUNCTION_BUNDLING=1`.
In the verified Linux build every generated `.vc-config.json` now reports
`"experimentalAllowBundling": true` (before the change: `false`), which is what permits
the platform to bundle routes into fewer deployed functions. **The deployed function
count itself cannot be verified without deploying, which this task forbids.** If an
authorized deployment still reports more than 12 functions, the Hobby plan cannot host
this route set safely.

### A5. Unsafe E2E configuration (confirmed, fixed)

* `testDir: "./tests/e2e"` inside `tests/e2e/playwright.acceptance.config.ts` resolved to
  a non-existent nested directory, so zero tests were collected.
* `TARGET_URL` defaulted to the **production** domain even though the suite signs in,
  creates enquiries, approves quotations and runs destructive fixtures. The spec itself
  also hardcoded `https://systems.zeeshstudios.in`, bypassing the config entirely.
* Fixture scripts read `DATABASE_URL` from `.env`, which on this machine is the production
  Neon database; the `webServer.env` override never reaches `execSync` children.
* The acceptance spec used a demo password (`Owner2026!Secure`) that `seed.ts` does not
  write (`ChangeMe123!`), so the suite could not sign in to an isolated seeded database.

## B. Files changed

| File | Change |
| --- | --- |
| `src/lib/workflow/ownerWorkQueue.ts` | Failed-research query uses an explicit `select` (id, error, updatedAt, enquiry id/publicRef/customerName, enquiryItem id/description) inside the tenant-scoped client; no catch-and-empty. |
| `tests/owner-work-queue-query-shape.test.ts` | Regression test: `select` present, no `include`, no `reservedAt`/`policySnapshotJson`, tenant client used. |
| `src/scripts/check-db-readiness.ts` | New read-only release gate: host/database identity, applied count, pending/incomplete migrations, required columns, exit 1 when not ready. |
| `package.json` | Added `check:db`. |
| `vercel.json` | Added `build.env.NEXT_EXPERIMENTAL_FUNCTION_BUNDLING=1`. |
| `.github/workflows/ci.yml` | Node 20 → 24, matching `engines.node`. |
| `tests/e2e/playwright.acceptance.config.ts` | `testDir: "."`; local default target; production target refused; smoke spec ignored; dev server fails fast without `TEST_E2E_DATABASE_URL`. |
| `tests/e2e/target-safety.ts` | New write-suite target guard and production host list. |
| `tests/e2e/playwright.smoke.config.ts` | New read-only smoke config. |
| `tests/e2e/smoke.spec.ts` | New read-only GET checks (login, `/` redirect, `/api/health`). |
| `tests/e2e/e2e-database.ts` | New: required `TEST_E2E_DATABASE_URL`, production-host and same-as-`DATABASE_URL` refusal, e2e name requirement, credential-free messages, installs the URL before Prisma loads. |
| `tests/e2e/require-e2e-db.ts` | New side-effect/CLI preflight. |
| `tests/e2e/prepare.ts`, `seed-fixture.ts`, `owner-work-queue.spec.ts`, `release.spec.ts` | Use the validated E2E URL; children receive it. |
| `tests/e2e/acceptance.spec.ts` | Removed hardcoded production URL; demo credentials match `seed.ts` (overridable by env). |

## C. Migration safety

### C1. `20261130120000_research_run_policy_snapshot`
Adds `policySnapshotJson TEXT NOT NULL DEFAULT '{}'`, `finalProviderMetaJson TEXT NOT NULL
DEFAULT '{}'`, `reservedAt TIMESTAMP(3) NULL`. Safe: existing rows get `'{}'`, and all
three columns are written by `engine.ts`/`costs.ts`. The header comment claiming
`reservedAt` is unused is **wrong** — `costs.ts` reads and writes it. The comment must be
corrected in a follow-up; applied migrations must not be edited.

### C2. `20261130130000_research_cost_schema_alignment`
`ResearchCostReservation.monetaryCovered` default `false → true`,
`ProviderRateCard.organizationId` default `'__unset__'`, two indexes dropped and replaced.
Financial check: every creation path (`costs.ts` reservation create) explicitly supplies
`monetaryCovered: priced.covered`, and the unpriced path is covered by
`research-budget-concurrency.test.ts` (`monetaryCovered: false`). No path relies on the
database default, so the default change cannot silently turn an unpriced call into a
priced one. Aligning with `prisma/schema.prisma` (`@default(true)`) is correct.

### C3. `20261130140000_schema_index_alignment`
Adds 16 composite indexes with `IF NOT EXISTS`, adds
`ExchangeRate(organizationId, base, quote, fetchedAt)` unique, renames the truncated
`ProviderRateCard` index via a guarded `DO` block, and drops legacy defaults on
`AuditLog.organizationId`, `Customer.updatedAt`, `Organization.id`. Notes:
* The new unique `ExchangeRate` index is additive to the existing global one; it costs
  extra write/storage but is required by the organization-scoped data model.
* `CREATE INDEX` (not `CONCURRENTLY`) takes a write-blocking lock on each table for the
  duration of the build. On a small production dataset this is seconds; on a large one it
  must be scheduled in a maintenance window.
* No `IF NOT EXISTS` covers the dropped/replaced `ResearchCostReservation` indexes, but
  those are `DROP INDEX IF EXISTS` and `CREATE INDEX` with new names, so a re-run is safe.

### Applied to production (executed 2026-12-01)
1. Backed up first: Neon branch `pre-migrate-20261201` (`br-square-dream-bagynm80`)
   created from `main` in project `old-grass-31360162` — instant, full-data rollback point.
2. `npx prisma migrate deploy` applied all three migrations successfully (exit 0).
3. `npm run check:db` against production: `Applied migrations: 27`, `Pending: none`,
   `Failed or incomplete: none`, `Required columns: all present` → **READY**.
4. Rollback if ever needed: restore `pre-migrate-20261201`, or delete the branch once
the release is confirmed healthy.

## D. Test results

| Check | Result |
| --- | --- |
| `npm run typecheck` | PASS (`tsc --noEmit`, exit 0) |
| `npm run lint` | PASS, 0 errors / 4 pre-existing warnings |
| `npm test` | PASS, 77 files / 588 tests |
| `npm run build` | PASS, Next.js 15.5.29 compiled |
| Playwright acceptance `--list` | 21 tests in 3 files |
| Playwright smoke `--list` | 3 tests in 1 file |
| E2E DB guard | missing → refused; production host → refused; non-e2e name → refused; `127.0.0.1/mfbmt_e2e` → accepted |
| Isolated local E2E DB | `prepare.ts` dropped/recreated `mfbmt_e2e`, applied 27 migrations, seeded demo data |
| Full write-capable acceptance run | **5 passed / 5 failed / 11 not run** (see below) |
| Generated function count (Linux) | 114 `.func` (20 API + 37 page + 57 RSC); `experimentalAllowBundling: true` |
| Staging DB migration status | blocked (no staging branch); local equivalent READY |
| Worker execution | source verified; no live scheduled execution possible without a deploy |

Acceptance run detail against the isolated database: app reachable, owner sign-in,
dashboard content, navigation and "no application errors on key pages" passed. Failures
were: enquiry creation waiting on `#customerName` (page rendered, form selector not
present), enquiry list/open and sourcing navigation timing out, and two suites whose
`beforeAll` runs `seed-fixture.ts` failing intermittently under the Windows runner.
`seed-fixture.ts` succeeds when run directly against the same E2E database, so this is a
Windows child-process/selector issue in the harness, not a database-safety hole.

### Live production verification after the migration

The deployed build was exercised end to end through a temporary owner session (created
for the check, deleted immediately afterwards):

| Route | Status | Application error | 5xx | Page errors |
| --- | --- | --- | --- | --- |
| `/` | 200 | none | 0 | 0 |
| `/enquiries` | 200 | none | 0 | 0 |
| `/sourcing` | 200 | none | 0 | 0 |
| `/approvals` | 200 | none | 0 | 0 |
| `/suppliers` | 200 | none | 0 | 0 |
| `/inventory` | 200 | none | 0 | 0 |
| `/customers` | 200 | none | 0 | 0 |
| `/orders` | 200 | none | 0 | 0 |
| `/suppliers/outreach` | 200 | none | 0 | 0 |

`GET /` unauthenticated still returns 307 to `/login` (correct), `/login` returns 200, and
`/api/health` reports `database: reachable`. The dashboard crash (digest `1169727209`) no
longer reproduces: the same full-row `ResearchRun` query that raised `P2022` now returns
rows normally against the migrated schema.

The demo credentials advertised on `/login` (`owner@mfbmt.local`) are **not** valid on
production — the production owner account uses a different password. That is a seeding
difference, not a defect; it also means the acceptance suite must run against an isolated
database, which is what it now enforces.

### Worker verification

| Fact | Evidence |
| --- | --- |
| No scheduler exists | `vercel.json` declares no `crons`; no QStash schedule is configured |
| Worker is not running | newest `WorkerHeartbeat` is `2026-11-29T15:37:55Z` (continuous mode, `pid:1099`); health reports `worker: stale` |
| Backlog is waiting, not failing | 2 QUEUED jobs due since 2026-11-30, `attempts: 0`, no lock, no lease |
| Scheduler/worker code is sound | `scheduled-processor`, `scheduler`, `worker-health`, `jobs-concurrency` tests: 32/32 pass |
| Endpoint is protected | `POST /api/cron/process-jobs` without `CRON_SECRET` → 401 |

So the worker logic is verified, but **no worker is executing in production**. That cannot
be fixed by code alone: Vercel Hobby schedules at most one cron invocation per day, so a
5-minute drain needs an external scheduler (`cron-job.org` or Upstash QStash) POSTing to
`/api/cron/process-jobs` with `Authorization: Bearer $CRON_SECRET`, or a persistently
running container (`npm run worker`). Exactly one trigger must be enabled.

Backlog (read-only production query): 3244 COMPLETED, 2 QUEUED, 10 FAILED —
6 `RENEW_EMAIL_WATCH` (Gmail push subscription rejected, HTTP 308 redirect — the webhook
URL is not canonical; fix `APP_URL`/webhook domain), 3 `INGEST_MESSAGE` (duplicate
`(organizationId, publicRef)` enquiry reference — operator review, not a blind retry),
1 `SYNC_EMAIL` ("No mailbox is connected"). Both QUEUED jobs are due, unlocked, at
0 attempts: they need only a scheduler/worker that runs. Nothing was retried.

## E. Deployment configuration

* **Vercel**: `build.env.NEXT_EXPERIMENTAL_FUNCTION_BUNDLING=1` (in `vercel.json`).
  Node runtime 24.x. Function duration: `/api/cron/process-jobs` sets `maxDuration = 300`;
  the drain budget is `SCHEDULED_DRAIN_BUDGET_MS` and must stay below the actual Fluid
  Compute ceiling.
* **Environment variables** (names only): `DATABASE_URL`, `APP_URL`, `AUTH_SECRET`,
  `CRON_SECRET`, `WORKER_SECRET`, `SCHEDULED_WORKER_ID`, `EMAIL_AUTO_SYNC`,
  `EMAIL_POLL_INTERVAL_MS`, `SCHEDULED_DRAIN_BUDGET_MS`, `SCHEDULED_MAX_JOBS`,
  `SCHEDULED_WORKER_STALE_MS`, plus the integration keys already documented in
  `.env.production.example`. Do not add a second `DATABASE_URL` for tests.
* **Scheduler**: exactly one primary trigger. `POST https://<app>/api/cron/process-jobs`
  every 5 minutes with `Authorization: Bearer <CRON_SECRET>`. Do not enable both
  cron-job.org and the QStash schedule for the same endpoint; confirm existing QStash
  schedules before deleting anything.
* **E2E**: `TEST_E2E_DATABASE_URL` is mandatory for the write suite; the smoke suite is
  read-only and is the only suite allowed to target production.
* **Self-hosting fallback** (if bundling still exceeds 12): the app can run as a
  standard Node server (`next start`) plus the existing worker container. That removes
  the per-function cap but needs a host the owner already pays for.

## F. Final launch decision

**GO for the database and for the live dashboard; CONDITIONAL on deployment and worker.**

Solved and verified:

1. **Schema drift — fixed in production.** All three migrations applied, readiness gate
   reports READY, and a rollback branch exists.
2. **Dashboard crash — resolved.** All nine primary routes render signed-in with no
   application error, no 5xx and no client-side exception; the original `P2022` query no
   longer fails. This was achieved by the migration alone; the explicit-`select` change
   remains a useful hardening step for the next build.

Still open:

1. **No worker is executing.** Production has no scheduler, so two due jobs sit idle and
   the integration jobs stay failed. Fix by enabling exactly one external 5-minute trigger
   or running the worker container; requires the `CRON_SECRET` value, so it is an operator
   action.
2. **The next deployment must fit 12 functions.** Bundling is enabled in `vercel.json`
   (`experimentalAllowBundling: true` in the generated configs), but the deployed count is
   unverified. If Vercel still reports more than 12 functions, this route set is a NO-GO on
   Hobby and needs self-hosting or a reduced route set — not a plan upgrade.
3. **E2E harness** still has failing enquiry-form/navigation selectors and a flaky
   `seed-fixture.ts` child process on Windows; the suite is not yet green.
4. **10 failed jobs** need operator triage: 6 `RENEW_EMAIL_WATCH` (webhook URL rejects with
   308 — point `APP_URL` at the canonical host), 3 `INGEST_MESSAGE` (duplicate enquiry
   reference), 1 `SYNC_EMAIL` (no mailbox connected).
