# Preview (staging) environment checklist

A Preview deployment builds and promotes cleanly but **cannot serve a single page** until the variables
below exist. This is by design: `src/lib/env.ts` fails closed and refuses to start with an unsafe
configuration, which is exactly what happened on `mfbmt-pcs95j9fc-zeesh.vercel.app` (HTTP 500):

```
Refusing to start with an unsafe configuration:
- STORAGE_DRIVER is local in production. Vercel's filesystem is ephemeral …
```

**Nothing in this document is a secret.** Set every value in Vercel → Project → Settings → Environment
Variables with scope **Preview**, or with the CLI (`vercel env add <NAME> preview`). Never commit a value
to this repository, never paste one into an issue, chat or test fixture.

## 1. Why Preview is different from Production

- Preview must use the **isolated staging Neon branch**, not the production one.
  `previewConfigProblems()` checks `DATABASE_URL` against `STAGING_DATABASE_HOST` and refuses to start if
  the URL looks like a production endpoint.
- `NODE_ENV` is `production` in any Vercel build, so `productionConfigProblems()` applies to Preview too.
  That is why the storage, auth and encryption variables below are mandatory rather than optional.

## 2. Required for the app to start

| Variable | Purpose | Notes |
|---|---|---|
| `DATABASE_URL` | Staging branch connection string | Must resolve to the staging host (`STAGING_DATABASE_HOST`), not production |
| `DATABASE_URL_UNPOOLED` | Migrations | Only needed if you run `prisma migrate deploy` from CI |
| `AUTH_SECRET` | Session signing | ≥ 32 random chars, not an example value, different from production |
| `CREDENTIAL_ENCRYPTION_KEY` | Encrypts stored provider credentials | ≥ 32 random chars, **different** from `AUTH_SECRET` |
| `APP_URL` | OAuth callbacks, links | Exact HTTPS origin of the platform-provided Preview deployment or Preview branch, never a production alias; register the matching OAuth callback |
| `STORAGE_DRIVER` | File storage adapter | `s3` for Preview — the blocker on the current deployment |
| `S3_BUCKET`, `S3_REGION`, `S3_ENDPOINT`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` | Private staging bucket | Use a separate bucket/prefix from production |
| `S3_FORCE_PATH_STYLE` | Some S3-compatible endpoints | `true` for MinIO/R2-style endpoints |

## 3. Required to test the commercial workflow

| Variable | Purpose | Notes |
|---|---|---|
| `AI_PROVIDER`, `AI_API_KEY`, `AI_MODEL`, `AI_BASE_URL` | Document extraction | Use a **separate, budget-capped** staging key |
| `AI_INPUT_COST_PER_1M_USD`, `AI_OUTPUT_COST_PER_1M_USD` | Deterministic cost evidence | Match the staging key's price list |
| `DEEP_RESEARCH_BUDGET_AED`, `DEEP_RESEARCH_MAX_AI_CALLS`, `DEEP_RESEARCH_MAX_QUERIES`, `DEEP_RESEARCH_MAX_URLS` | Hard cost limits | Keep small for staging |
| `WEB_SEARCH_PROVIDER`, `TAVILY_API_KEY` / `SERPER_API_KEY` | Supplier research | Staging key with its own quota |
| `SEARCH_MAX_RESULTS`, `SEARCH_MAX_QUERIES`, `SEARCH_REQUEST_TIMEOUT_MS` | Search limits | |
| `OCR_PROVIDER`, `OCR_LANGUAGES` | Scanned documents | `auto` + `eng,ara` if Arabic is in scope |
| `EXCHANGE_RATE_PROVIDER` (or `FIXED_USD_AED`) | Cross-currency costing | Without it, cross-currency totals stay incomplete by design |
| `MICROSOFT_CLIENT_ID`, `MICROSOFT_CLIENT_SECRET`, `MICROSOFT_TENANT_ID`, `MICROSOFT_REDIRECT_URI` | Outlook mailbox | The redirect URI must point at the **Preview** origin and be registered in Azure |
| `GMAIL_CLIENT_ID`, `GMAIL_CLIENT_SECRET`, `GMAIL_REDIRECT_URI` | Gmail mailbox (alternative) | |
| `COMPANY_EMAIL_FROM` | Sender identity | A controlled staging mailbox |
| `E2E_OUTBOUND_MODE`, `E2E_OUTBOUND_ALLOWLIST` | Test-only send restriction | `allowlist` + controlled addresses. **Never set in Production** — the app refuses to start there |

## 4. Worker and queue

| Variable | Purpose |
|---|---|
| `WORKER_SECRET` | Worker → app authentication |
| `WORKER_POLL_MS`, `WORKER_HEALTH_PORT` | Worker timing/health |
| `QSTASH_TOKEN`, `QSTASH_CURRENT_SIGNING_KEY`, `QSTASH_NEXT_SIGNING_KEY` | Scheduled jobs, or `QSTASH_DEV` locally |
| `CRON_SECRET` | Cron caller authentication |

## 5. Verification order

1. `vercel env ls` — confirm each name exists with **Preview** scope (values stay hidden).
2. Deploy the Preview.
3. `vercel curl https://<preview>/login` → expect `200` and the sign-in page.
4. With the trial paused and `E2E_OUTBOUND_MODE=deny`, run `npm run smoke:staging` with `STAGING_URL=https://<preview>` — read-only checks only (see
   `docs/STAGING_SMOKE.md`).
5. Open Integrations and run each check; expect `Configured — not verified` → `Verified`.

## 6. Guard rails

- Confirm the exact deployment, environment, Git SHA and staging database branch in the Vercel and database dashboards before connecting mail. Enable Vercel's own system environment metadata; do not set `VERCEL`, `VERCEL_ENV`, `VERCEL_URL`, `VERCEL_BRANCH_URL` or `VERCEL_PROJECT_PRODUCTION_URL` manually as a substitute for a hosted Preview.
- A Preview refuses to boot without its own verified Vercel deployment/branch origin and isolated database, or with its mail guard unset/invalid. Start in `deny`; turn on an explicit individual-address allowlist only for a separately approved trial. Wildcard/domain entries do not qualify a hosted Preview.

- `E2E_OUTBOUND_MODE` must be absent or `off` in Production. A production deployment that sets it refuses
  to start (`productionConfigProblems`).
- Preview must never point at the production database or the production bucket.
- Rotate the staging AI and search keys independently of production so a staging overrun cannot consume
  the production budget.
