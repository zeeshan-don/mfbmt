# Release report — 2026-11-19

## Current checkpoint — 30 November 2026

**NOT DEPLOYED. DATABASE-BACKED TESTS, THE PRODUCTION BUILD AND A STRICTLY CAPPED LIVE-PROVIDER PROBE PASS. FULL COMMERCIAL ACCEPTANCE IS NOT CLAIMED.**

This working tree keeps the structured-HTML-table, product-evidence-regex, OEM part-number and AED 25 default corrections, and completes the remaining cost-control blockers:

- **Rate cards cover every paid path.** `SEARCH` (Tavily/Serper/Brave), `PAGE_FETCH`, `AI_TEXT` and `VISION` (any call carrying images is reserved as VISION) reserve before the network request. OCR is local Tesseract and has no provider charge, so it creates no monetary reservation. `DOCUMENT` is defined for a future billable document provider and is currently never called.
- **Reservations are atomic across workers.** A PostgreSQL transaction-scoped advisory lock keyed on the organization serializes the check-and-insert. Two simultaneous workers cannot both consume the same daily balance.
- **Costs are separate.** `reservedCostAed`, `estimatedCostAed` and `actualCostAed` are independent columns on both the reservation and the run. Settlement prices actual usage from the rate/FX snapshot captured at reservation time, then releases the unused reservation to zero.
- **Limits stop work before overspend.** Per-run, organization-daily and organization-monthly AED limits are checked inside the locked transaction. Unpriced providers are governed by an explicit request ceiling and reported as `UNPRICED_CEILING`/`MIXED`; the code does not claim a monetary hard cap without a verified price and FX rate.
- **Failures release or conservatively retain.** Cancellation releases open reservations; transport failures after a metered request conservatively settle rather than releasing.

Actual verification on this host:

| Check | Result |
|---|---|
| Node | v24.18.0 |
| PostgreSQL | 16.15, disposable local databases on ports 5443 and 55432 |
| `npx prisma validate` / `generate` / `migrate deploy` | PASS on a freshly dropped and recreated `mfbmt_test` |
| `npm run typecheck` | PASS — 0 errors |
| `npm run lint` | PASS — 0 errors, 24 pre-existing warnings |
| `npm test` | PASS — 74 files / 550 tests |
| `npm run build` | PASS after removing the stale `.next` cache (Windows EPERM resolved) |
| Golden MOL Pakistan `.msg` → PostgreSQL | PASS — 2 items, `2-3-0700-755` and `3-2350-122`, quantities 1/1, units pcs/kit |
| Structured HTML tables through real services | PASS — supplier-reply and customer-acceptance tests persist exact header/row cells |
| Current + old part numbers across iterations | PASS — both present in the initial plan and in all three simulated follow-up rounds |
| Budget concurrency | PASS — 1 of 2 simultaneous workers reserves a shared AED 25 daily balance; separate estimated/actual settlement; unpriced ceiling |
| Live provider probe | PASS — real Gemini `gemini-3.1-flash-lite` and Tavily under per-run/daily/monthly AED 0.001 and one unpriced request; actual AI cost AED 0.000058 |

No production deployment, hosted-database migration or real supplier/customer message was performed. The live probe was synthetic and used a dedicated local database.

Fixes found and corrected while producing this evidence: an invalid Prisma `@@allow` attribute that blocked client generation; a missing forward migration for `ResearchRun.policySnapshotJson`, `finalProviderMetaJson` and `reservedAt`; the research engine aliasing `db = rawDb` and thereby bypassing tenant stamping (which broke the `ResearchQuery` foreign key); and a test setup/global-setup port mismatch (5432 vs 5443).

## Classification

**MULTI-COMPANY FOUNDATION READY FOR STAGING. NOT LIVE-VERIFIED WITH PROVIDERS.**

MFBMT functionality and historical data ownership are preserved and the full local regression suite passes.
OGS exists as an independent, empty tenant with its own configuration surface. The app must not be described
as production-verified until live WhatsApp, Gmail/Microsoft, AI, search and FX credentials are connected,
each provider test succeeds, and the managed database/backups/monitoring are in place.

## 1. Architecture changes

- Added a fail-closed tenant guard. `src/lib/db.ts` scopes tenant queries in the caller's async context,
  immediately before dispatch. It deliberately does **not** use a Prisma query extension: Prisma 6 runs
  extension callbacks outside the caller's `AsyncLocalStorage`, so the first implementation silently
  fell back to MFBMT for explicit webhook/job tenants. `tests/tenant-isolation.test.ts` caught this and
  now proves both directions.
- Tenant context comes from the server-side session row or trusted evidence: WhatsApp Phone Number ID,
  Gmail mailbox address, signed Graph `clientState`, supplier response token, job row, or explicit
  `runWithTenant`. Browser-supplied organization IDs are never used for authorization.
- `db.$transaction` wraps the callback's `tx` with the same scoping rules. Global models
  (`Organization`, `WorkerHeartbeat`) and raw SQL pass through; raw code must supply the tenant itself.
- Worker claims run unscoped, then execute each job inside its own tenant context. Jobs, integration
  lookups, file access, audit entries and retries are tenant-scoped.
- Login is workspace-aware (`/login?org=<slug>`), sessions are organization-bound, suspended tenants are
  refused and their sessions are deleted. `OWNER`/`STAFF` roles remain per company. Password reset
  tokens are tenant-bound.
- WhatsApp webhooks route by receiving Phone Number ID; Gmail push routes by the connected mailbox;
  Microsoft subscriptions use `clientState = org:<organizationId>:<secret>`; inbound email forwarding
  requires `x-organization-slug`.
- PDFs, quotation numbers, tax/currency/terms, sender identity and supplier RFQ wording read the
  authenticated organization's configuration.

## 2. Database schema and migration

Additions in this pass include the full Deep Research cost accounting schema (`ResearchBudgetPolicy`, `ProviderRateCard`, `ResearchCostReservation`), an advisory-lock-based reservation engine, per-run / daily / monthly monetary limits, a strict unpriced-request ceiling, separate reserved / estimated / actual cost tracking on the research run, a cancellation path that releases open reservations, and a Prisma migration that adds the supplier body-tables and customer acceptance body-tables tables. None of those were wired in before this pass.

- Additive and forward-only. No table is dropped, recreated or truncated.
- Every historical tenant row is backfilled to `org_mfbmt` before ownership becomes required.
- The tenant models already in the schema carry `organizationId` with a foreign key and cascade delete.
- Global uniques became organization-scoped, including user email, integration key, enquiry reference,
  product SKU, conversation/message provider IDs, job idempotency key, quotation number, sequences and
  settings.
- `org_ogs` is provisioned empty. No MFBMT data, legal details, users, suppliers, prices or credentials
  were copied or invented.
- Database defaults use a deliberate `__unset__` sentinel; an unguarded create fails the foreign key
  instead of silently writing an unowned row.
- The 30 November migration `20261130120000_research_run_policy_snapshot` adds the research-run policy snapshot columns. All migrations were applied to freshly recreated disposable `mfbmt_test` databases on this host (ports 5443 and 55432). The hosted database in `.env` was **not** touched.

Backup and rollback: take a verified PostgreSQL backup first; rollback is restore of that backup. See
`docs/MULTITENANCY.md` and `docs/DEPLOYMENT.md`.

## 3. Files created and modified

**Created**
- `src/lib/tenant.ts` (tenant context, guard helpers, `runWithTenant`, `scopeTenantArgs`)
- `src/lib/db-base.ts` (explicit unscoped client)
- `src/lib/organization.ts`, `src/lib/email/routing.ts`
- `src/lib/catalog/industrialSpec.ts`
- `src/scripts/provision-organization.ts`
- `tests/tenant-isolation.test.ts`, `tests/industrial-spec.test.ts`
- `tests/e2e/prepare.ts`
- `docs/MULTITENANCY.md`

**Modified (principal)**
- `prisma/schema.prisma`, the tenancy migration, `src/lib/db.ts`, auth/account/integration/job/worker
  modules, WhatsApp/Gmail/Microsoft/inbound-email routes, supplier response and file download routes,
  quotation/PDF and supplier quote modules, inventory matching/checking, supplier reliability, sourcing
  adapters, settings/onboarding/dashboard copy, seed/demo/provisioning scripts.
- `tests/global-setup.ts`, `tests/e2e/seed-fixture.ts`, `playwright.config.ts`, `package.json`.
- `docs/ARCHITECTURE.md`, `DATABASE.md`, `SECURITY.md`, `INTEGRATIONS.md`, `WHATSAPP.md`, `EMAIL.md`,
  `SUPPLIERS.md`, `DEPLOYMENT.md`, `ONBOARDING.md`, `LIMITATIONS.md`, this report.
- User-facing MFBMT copy was replaced with neutral/trading-company wording; company identity in
  documents and email is dynamic. Demo seed names remain MFBMT because they belong to the MFBMT demo
  tenant.

## 4. Organization isolation verification

`tests/tenant-isolation.test.ts` creates deliberately overlapping data in MFBMT and OGS and verifies:

- identical SKUs and emails can coexist, while each tenant sees only its own row;
- a record ID owned by the other tenant returns `null`;
- WhatsApp Phone Number IDs route to the owning company and credentials never cross;
- supplier offers and enquiries cannot be read by the other tenant;
- job idempotency keys and document number sequences are independent;
- audit entries do not leak.

The guard throws `TenantContextError` when no tenant can be established. It never falls back in
production.

## 5. MFBMT regression results

All existing fastener behaviour is intact: extraction, deterministic specification matching, approved
equivalence, inventory matching, sourcing, landed cost, supplier RFQ approval, quotation generation,
PDF privacy and authorization. **74 test files / 550 Vitest tests pass against a freshly recreated isolated `mfbmt_test` database, including the research-budget concurrency suite, the database-path golden MOL `.msg` test, and the real supplier-reply/customer-acceptance table tests.**

## 6. OGS feature results

- Independent tenant, organization configuration fields (identity, tax, currency, timezone, quotation
  prefix/validity/terms, logo, status) and workspace login.
- Configurable industrial schemas for Pipes, Valves, Flanges, Fittings, Chemicals and Industrial
  Spares, with required attributes and deterministic `EXACT` / `EQUIVALENT` / `INSUFFICIENT` /
  `NO_MATCH` comparison. Approved substitution is required for material equivalence. 10 unit tests.
- **Not yet wired:** every OGS category is not yet surfaced in the enquiry extraction UI, and the
  automated supplier-reply-to-RFQ matching path is not implemented. Existing secure supplier response
  forms and manual supplier quotation entry remain available. This is recorded as a limitation, not
  claimed as complete.

## 7. WhatsApp and email onboarding status

- **WhatsApp:** per-organization credential storage, encrypted secrets, Phone Number ID routing,
  duplicate webhook receipts, signed Embedded Signup state and failed-send reporting are implemented.
  Live Meta verification is **BLOCKED BY EXTERNAL CREDENTIALS**.
- **Gmail:** per-organization OAuth and mailbox-bound push routing implemented. **NOT LIVE-VERIFIED.**
- **Microsoft 365:** per-organization OAuth and signed `clientState` webhook routing implemented.
  Existing subscriptions must be recreated/renewed to carry the new state. **NOT LIVE-VERIFIED.**
- **Inbound forwarding:** shared-secret authentication plus mandatory workspace header/slug. Older
  forwarders without a workspace will be rejected. **NOT LIVE-VERIFIED.**

## 8. Supplier RFQ and reply handling

The owner approval gate before outreach, professional RFQ content, secure token response form, supplier
quotation comparison and landed-cost calculation are implemented and covered by existing tests. Email
sending and WhatsApp sending are tenant-scoped; real provider delivery is **NOT LIVE-VERIFIED**.
Automatic ingestion/matching of supplier email replies into the correct RFQ is **NOT IMPLEMENTED**;
the safe manual/secure-form path remains. No purchase orders or payments are created.

## 9. Security and cross-tenant testing

- Cross-tenant reads/writes, credentials, jobs, sequences and audit entries: PASS
  (`tests/tenant-isolation.test.ts`).
- Existing authorization, approval-replay, webhook idempotency, worker lease and production-safety
  tests: PASS.
- Secrets remain AES-256-GCM encrypted per organization; no secrets are logged or committed.
- Platform provisioning is a server-side CLI with no automatic customer-data access. A support-access
  workflow with explicit authorization and audit is **NOT IMPLEMENTED**.

## 10. Build and test results actually executed

| Check | Result |
|---|---|
| `npx prisma validate` | PASS |
| `npx tsc --noEmit` | PASS — 0 errors |
| `npm run lint` | PASS — 0 errors, 24 warnings (pre-existing) |
| `npm test` | PASS — 74 files / 550 tests (against a fresh disposable `mfbmt_test`) |
| `npm run test:e2e` | PASS — 7 Playwright Chromium tests |
| `npm run build` | PASS — stale `.next` removed; production build completed |
| Live provider calls | PASS — synthetic Gemini + Tavily probe under AED 0.001 and a 1-request ceiling; actual AI cost AED 0.000058 |
| Hosted/production database migration | NOT APPLIED — deliberately untouched |

E2E still seeds a disposable local `mfbmt_e2e` database when it is run. It refuses any
non-local database or a database name without `e2e`, so it cannot accidentally touch the hosted database
configured in `.env`.

## 11. Remaining external credentials and manual configuration

- Meta app credentials, WhatsApp Business Account, Phone Number ID and access token per company.
- Google Gmail OAuth client or Microsoft Graph app registration, redirect URIs and mailbox consent.
- AI provider key, web search API key, FX provider key (optional).
- S3-compatible private bucket if not using local disk.
- Managed PostgreSQL with backups, HTTPS reverse proxy, worker supervision and monitoring.
- Apply the migration and create the OGS owner through the documented onboarding flow.

## 12. Production deployment

1. Back up the current database and verify the restore.
2. Set production `DATABASE_URL`, `APP_URL`, `AUTH_SECRET`, `CREDENTIAL_ENCRYPTION_KEY`; keep
   `DEMO_MODE=false`, `SEED_DEMO_DATA=false`.
3. `npm ci && npx prisma migrate deploy && npm run build`.
4. Start the web process (`npm start`) and the supervised worker (`npm run worker`).
5. Terminate TLS in front; expose `/api/webhooks/*` and keep everything else authenticated.
6. `npm run provision:org` for a new tenant and `npm run provision:owner` for its first owner.
7. Connect each company's WhatsApp/email/AI/search credentials and press **Test connection**.
8. Verify `/api/health`, queue depth and worker heartbeat.
9. Do not run `db:seed` in production.

## 13. Known limitations

- The live-provider check is a synthetic connectivity/cost probe, not a full business research run. Tavily credits cannot be converted to AED from a verified plan rate here, so that request is reported as unpriced and governed by the request ceiling, not a monetary cap.
- No hosted or production migration was performed in this pass.
- Residual Prisma schema-vs-migrations drift (index definitions, some column types/defaults, and an extra `ResearchCostReservation.reservedAt` column) remains to be reconciled before a production migration. No application column is missing after the new migration.
- OCR uses local Tesseract and has no billable provider path; if a hosted OCR provider is added later it must get its own rate card and reservation.
- OGS extraction-screen wiring and automatic supplier email reply matching remain open.
- No platform-administration web UI; tenant lifecycle is CLI-only.
- No support-access workflow with audited customer-data access.
- No billing/subscription implementation (out of scope; no fake billing state exists).
- No automated accessibility, penetration or load audit.
- Approvals are in-app only; the owner must sign in. The app never purchases or pays.

## Addendum — 21 November 2026 (production hardening)

Implemented private S3/R2 storage with tenant-scoped keys and fail-closed production behavior, OGS industrial extraction/matching behind `procurementProfile=INDUSTRIAL`, Gmail/Microsoft supplier-reply correlation with UNVERIFIED offer drafts and owner review, single-use owner invitations, organization-scoped integration diagnostics, and concurrency/idempotency fixes found by load testing. The two items listed under "Known limitations" as open above — OGS extraction-screen wiring and automatic supplier email reply matching — are now implemented; the original limitation list is retained as historical context.

Verification in this working tree: typecheck passed, 24 Vitest files / 206 tests passed, Playwright 7/7 passed, production build passed, and a 30-request local synthetic burst completed with 30/30 ingested and 60/60 jobs completed after the conversation-race fix. No production migration, production env change, real outbound message, owner provisioning or deployment was performed.
