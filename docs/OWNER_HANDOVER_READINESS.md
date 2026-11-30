# Owner handover readiness

Status as of 27 November 2026. **Handover is not accepted.** The application builds, its full test suite
passes, and the browser workflow is usable locally, but the commercial end-to-end run has not happened on
a working staging environment because Preview cannot start (missing storage credentials) and no controlled
mailbox exists yet. Every statement below says which parts were actually executed.

## 1. Git

| Commit | Purpose | In `origin/main`? |
|---|---|---|
| `ec3161f` | D1 mobile overflow fix | No |
| `6a6b614` | Outbound safety guard | No |
| `fc4000f` | Owner queue browser tests + acceptance report | No |
| `f35a856` | PDF E2E timing correction | No |
| `2a82567` | Unified integration health service | No |
| `d3bcfc2` | Staging checklist, mailbox instructions, read-only smoke test | No |

`main` is 6 commits ahead of `origin/main`. **Nothing was pushed. No commit was rewritten, amended or
reset.** `f35a856`'s follow-on work (the sign-out helper correction) is in a new commit rather than an
amend, because rewriting history was explicitly forbidden.

## 2. Phase 1 — local verification (executed)

| Check | Command | Result |
|---|---|---|
| Schema | `npx prisma validate` | **PASS** (exit 0) |
| Types | `npm run typecheck` | **PASS** (exit 0) |
| Unit/integration tests | `npm test` | **PASS** — 537 tests, 71 files, 0 failures |
| Lint | `npm run lint` | **PASS** (exit 0) |
| Production build | `npm run build` | **PASS** (exit 0), 92s compile |

The first build attempt failed with `EPERM … query_engine-windows.dll.node` because a `next dev` server
was running and holding the Prisma engine. Re-run with no dev server: pass. This is a Windows file-lock
artefact, not a code defect.

## 3. Phase 2/3 — Preview environment (BLOCKED, owner secrets required)

Preview currently defines 11 variables: `DATABASE_URL`, `STAGING_DATABASE_HOST`, `APP_URL`,
`AUTH_SECRET`, `CREDENTIAL_ENCRYPTION_KEY`, and six Pusher keys.

`productionConfigProblems()` applies to Preview (its `NODE_ENV` is `production`), so the deployment refuses
to start until storage is configured. The startup check requires **all** of `S3_BUCKET`,
`S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, plus `STORAGE_DRIVER=s3`; `S3_ENDPOINT` (R2/MinIO) and a real
region are needed when buckets are not on AWS S3. Nothing was invented or copied from production.

Missing and owned by the owner (names only — `vercel env add <NAME> preview`):

```
STORAGE_DRIVER=s3
S3_BUCKET, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY, S3_REGION, S3_ENDPOINT, S3_FORCE_PATH_STYLE
AI_PROVIDER, AI_API_KEY, AI_MODEL           (AI_VISION_MODEL if the provider supports images)
WEB_SEARCH_PROVIDER, TAVILY_API_KEY         (or SERPER_API_KEY / BRAVE_SEARCH_API_KEY)
OCR_PROVIDER, OCR_LANGUAGES
MICROSOFT_CLIENT_ID, MICROSOFT_CLIENT_SECRET, MICROSOFT_TENANT_ID, MICROSOFT_REDIRECT_URI
COMPANY_EMAIL_FROM, EMAIL_INTAKE_PROVIDER, INBOUND_EMAIL_SECRET
WORKER_SECRET, CRON_SECRET (or QSTASH_*)
E2E_OUTBOUND_MODE=allowlist, E2E_OUTBOUND_ALLOWLIST=<four controlled addresses>
```

Storage was the exact failure of the previous Preview deploy. The smoke test was run against the existing
unprovisioned Preview (`mfbmt-pcs95j9fc-zeesh.vercel.app`): **0/4 checks pass** — every request is answered
with `302` to `vercel.com/sso-api` by Deployment Protection, so the application is never reached. Exit code
1, as intended. Against `https://systems.zeeshstudios.in` the script refuses before making any request
(exit 1), confirming the production rail.

So the smoke test itself is verified, but staging readiness is **FAIL** until storage is provisioned and
Protection is bypassed.

## 4. Phase 4 — outbound safety (VERIFIED locally, 8/8)

`tests/outbound-guard.test.ts` covers every required behaviour: exact allowlisted address passes; a
non-allowlisted address is refused; a domain entry does not match lookalike domains; an empty list denies
everything; an unrecognised mode fails closed; a production deployment that enables the list refuses to
start; and production is unaffected when the guard is unset.

Preview configuration is **NOT_CONFIGURED** until the four controlled mailboxes exist (they are
owner-created identities). No real supplier or customer address is on any list.

## 5. Phase 5 — controlled mailboxes (NOT_CONFIGURED)

No mailbox was created: that requires mailbox accounts the owner controls. `docs/CONTROLLED_MAILBOXES.md`
lists the four identities. Microsoft 365 in production is still `EXPIRED` (authorisation lapsed 25 Nov
15:08) — the interactive grant is an owner action. Gmail is not required for this customer's workflow and
is left unconfigured deliberately, rather than forced green.

## 6. Phase 6 — integration health (PARTIAL)

The unified service is in place and was exercised against a real database: Settings, Integrations and
Observability now agree on all eight providers. No provider check was run on staging (no staging
deployment) and **the paid AI check was not run** — it needs explicit approval and a cost limit.

## 7. Phase 7 — production failed jobs (read-only inspection, executed)

`BackgroundJob`: 2528 `COMPLETED`, **10 `FAILED`** (all dead-lettered). `OutboundMessage`: 92
`FAILED_SAFE` notifications, 6 `SENT`, **0 `UNKNOWN`**.

| Group | Count | Failure | Replay safety |
|---|---|---|---|
| `SYNC_EMAIL` | 1 | "No mailbox is connected." (25 Nov 11:08) | Safe to re-queue once a mailbox is connected; polling is idempotent |
| `RENEW_EMAIL_WATCH` | 6 | Graph push subscription validation failed HTTP 400 (24 Nov, hourly) | Resolves once OAuth is valid; re-queue after reconnect |
| `INGEST_MESSAGE` | 3 | Unique violation on `(organizationId, publicRef)` (24 Nov) | **Not** the mailbox issue — see below |

The three `INGEST_MESSAGE` failures predate the locked-counter numbering in `src/lib/workflow/sequences.ts`
(`NumberSequence` with `ON CONFLICT … value + 1`, which cannot issue duplicates). No duplicate `publicRef`
exists now. The three source messages still exist in `Message`; nothing was lost from storage, but those
three emails were never turned into enquiries. Replaying them is safe only after confirming each has no
enquiry; it creates at most one enquiry per message because ingest is keyed by message id.

**Do not replay the 92 notifications in bulk.** They failed before any network call ("No company email
account is connected"), so no message left the server and no recipient saw anything — status is known, not
uncertain, and a replay cannot duplicate an email already received. But replaying all 92 would send 92
stale alerts to `owner@mfbmt.local` at once. Recommendation: after connecting the mailbox, let new
notifications flow and mark the old ones as superseded rather than replaying them.

Also recorded: **two real outbound messages were already `SENT` to `sales@sunnysteel.com` on 25 Nov**
(quotation request `ENQ-2026-0008`, purchase order `PO-2026-0001`). These were sent before this work and
were not touched. The owner should confirm that supplier contact was intended.

## 8. Phase 8 — desktop E2E (FIXED)

| Test | Before | After |
|---|---|---|
| PDF flow | timed out at 120–180s | **PASS**, 20–57s |
| Mobile navigation and sign-out | failed at sign-out | see below |

Root cause of the sign-out failure, established by direct inspection rather than assumption: Next renders a
server-action form as `action="javascript:throw …"`, and **that attribute remains the placeholder even
after the form is hydrated and works**. The old helper asserted the attribute was non-empty (which the
placeholder satisfies) and submitted with `requestSubmit()`, which bypasses React's submit handler — so the
click did nothing. It is a **test-harness defect, not an authentication defect**: clicking the button like
a user signs out correctly in the same browser. No authentication check was weakened or skipped.

A second, independent factor: on a cold `next dev`, the first client-side navigation to an enquiry can
finish before that route's chunks do, leaving the header unhydrated. The production build is precompiled
and hydrates immediately, and a warm dev server hydrates immediately, so this is a development-server race.
The helper now clicks, and retries once after a reload, still asserting the `/login` redirect.

## 9. Phase 9 — commercial acceptance (NOT_RUN)

Not started. It is gated on a booting Preview, verified integrations and connected controlled mailboxes.
No mock was substituted, and nothing is reported as passing.

## 10. Summary

| Area | Status |
|---|---|
| Local build, types, lint, 537 tests | **PASS** |
| Preview deployment | **BLOCKED** (storage credentials) |
| Staging smoke test | **FAIL** — 0/4 (Deployment Protection 302, unprovisioned) |
| Outbound guard | **PASS** (local tests, 8/8) |
| Controlled mailboxes | **NOT_CONFIGURED** |
| Integration health consistency | **PASS** (local) |
| Staging provider verification | **NOT_RUN** |
| Paid AI check | **NOT_RUN** (needs approval + cost limit) |
| Production job analysis | **PASS** (read-only) |
| Desktop PDF flow | **PASS** |
| Mobile sign-out | **PASS** after harness fix |
| Commercial workflow A–H | **NOT_RUN** |

## 11. Owner actions, in order

1. Create a staging bucket and its access keys; add the seven `S3_*`/`STORAGE_DRIVER` Preview variables.
2. Add the AI and web-search staging keys (separate from production; set a spend cap).
3. Create the four controlled mailboxes and add `E2E_OUTBOUND_MODE=allowlist` + the four addresses.
4. Reconnect Microsoft 365 on the staging account and grant `Mail.Send` separately from connect.
5. Authorise the one paid AI verification call and name its cost ceiling.
6. Push the commits (nothing is pushed) and deploy Preview from the approved branch.
7. Then the commercial run can start; until then it stays `NOT_RUN`.

# Current checkpoint — 29 November 2026

This handover is **not accepted**. The current working tree adds structured HTML-table preservation for supplier replies and customer acceptance, OEM part-number-first research and a finite AED 25 research default. `npx prisma validate`, typecheck and lint pass locally. Database-backed regression, build and live browser acceptance remain unverified because the isolated PostgreSQL service is down, Windows denied writes to the existing `.next` cache, and staging mailboxes/providers are still unavailable. See `MFBMT_DEEP_WORKFLOW_AUDIT.md` and `STATUS.md` for the authoritative limitations.
