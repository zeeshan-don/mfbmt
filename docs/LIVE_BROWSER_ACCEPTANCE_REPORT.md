# MFBMT — Live Browser Acceptance Report

> Current checkpoint, 29 November 2026: this report remains **NOT ACCEPTED**. No new live-browser or provider claim was made in the current working tree; controlled mailboxes, verified providers and the isolated database remain unavailable. Code-only changes to structured inbound tables and OEM research require the blocked regression and staging sequence before any status can move to LIVE_STAGING_VERIFIED.

**Run date:** 27 November 2026
**Commit under test:** `02edcaa` (owner next-action queue) + uncommitted QA changes listed in §6
**Verdict: NOT ACCEPTED.** The owner daily-workflow path is proven in a real browser. Every commercial
journey that depends on email (customer intake, supplier RFQ, supplier replies, customer PO, supplier
invoice) is **BLOCKED** because no outbound mailbox is connected in this environment. Nothing in this
report is inferred from a page load alone, and nothing blocked is reported as a pass.

---

## 1. Test environment

| Item | Value | How it was proven |
|---|---|---|
| Isolated staging app | `http://127.0.0.1:3100` | Playwright `webServer` in `playwright.config.ts` |
| Isolated staging DB | `postgresql://…@127.0.0.1:5432/mfbmt_e2e` | `tests/e2e/prepare.ts` refuses any non-localhost host and any DB name without `e2e` |
| Production deployment (read-only checks) | `https://systems.zeeshstudios.in` | Live owner session |
| Test tenant | `org_mfbmt` (workspace `mfbmt`) | `prepare.ts` upserts the tenant; workspace shown in the sidebar |
| Test identities | `owner@mfbmt.local`, `staff@mfbmt.local` (+ fixture clones `ENQ-E2E-VERIFY`, `ENQ-E2E-AUTH`) | `tests/e2e/seed-fixture.ts` |
| Browser | Playwright 1.65.1 / bundled Chromium 1255; Node 24.18.0 | `npx playwright --version` |
| Viewports exercised | 1440×900 (desktop project), 390×844 (explicit mobile context) | E2E projects + explicit context |
| Worker | Active on production ("Worker active · checked 11:29"); 0 queued / 0 running | Dashboard system-status region |
| Test cost | **0 AED** — no paid provider call was made (see §5) | No live AI/search request issued |

**Database isolation:** confirmed. `prepare.ts` drops and recreates only a local database whose name
contains `e2e`, and refuses anything else before Playwright starts. No production database was written to
at any point. All production interaction in this report was **read-only navigation**.

### Connected providers (as reported by the app's own Integrations page, 27 Nov)

| Integration | Status | Consequence for this run |
|---|---|---|
| WhatsApp Business | Connected and checked (success 25 Nov 20:05) | inbound channel only |
| **Gmail** | **Not configured** — `GMAIL_CLIENT_ID` / `GMAIL_CLIENT_SECRET` absent | outbound + sync blocked |
| **Microsoft 365 / Outlook** | **Needs attention** — authorisation expired (last success 25 Nov 15:08) | outbound + sync blocked |
| AI reading service | gemini / gemini-3.1-flash-lite — **not verified yet** (never checked) | live extraction not proven |
| Web search | key present — **not verified yet** (never checked) | live research not proven |
| OCR | enabled (`eng`) — **not verified yet** | live OCR not proven |
| File storage | configured — **not verified yet** | not proven |
| Currency rates | **Not configured** | cross-currency totals incomplete by design |

There is **no connected mailbox**, therefore no controlled customer/supplier mailbox pair, therefore no
legitimate way to perform Parts 4, 8, 9, 12 and 16 end-to-end. Those are environment blockers, not
licence to simulate.

---

## 2. Safety work performed (Part 1)

The codebase had **no staging-only outbound restriction**. Automated runs could in principle email a real
supplier. Implemented:

- `src/lib/email/outbound-guard.ts` — pure decision function. `E2E_OUTBOUND_MODE=deny|allowlist` restricts
  recipients to `E2E_OUTBOUND_ALLOWLIST`; an **empty allowlist denies everything**; an unrecognised mode
  fails closed instead of sending.
- `src/lib/email/send.ts` — the guard is evaluated before any provider call.
- `src/lib/env.ts` — production refuses to start with `E2E_OUTBOUND_MODE` set, so a test variable can
  never govern real customer or supplier mail.
- `playwright.config.ts` — every E2E run now defaults to `deny` with an empty allowlist.
- `tests/outbound-guard.test.ts` — 6 tests: inert when off, empty-list deny, exact match, domain suffix
  without lookalike matches (`example.test.evil.com` denied), fail-closed on typo, defensive parsing.
  **6/6 pass.**

No production sending safeguard was weakened; the guard is additive and inert unless switched on.

---

## 3. Results

Status vocabulary: **PASS** = proven through the browser with evidence · **FAIL** · **BLOCKED** = depends
on something not available · **NOT CONFIGURED** = provider absent · **NOT RUN**.

| Part | Area | Status | Evidence / reason |
|---|---|---|---|
| 1 | Safety & environment inspection | **PASS** | §1, §2 |
| 2 | Real browser testing | **PASS** | Screenshots in `tests/e2e/reports/*`, Playwright report, live session |
| 3 | Owner login & daily workflow | **PASS** | 6 new browser tests (below) + live production dashboard |
| 4 | Customer email + document intake | **BLOCKED** | No connected mailbox (Gmail not configured, Outlook expired) |
| 5 | Universal document intelligence | **NOT RUN** | E2E server runs `DEMO_MODE=true`; AI/OCR would be simulated, which must not be labelled live |
| 6 | Inventory & stock allocation | **NOT RUN** | Not exercised in this run |
| 7 | Live deep supplier research | **NOT RUN / NOT VERIFIED** | Search + AI present but never verified by the app; a live run was not started because the providers are unproven and would spend budget without a verified path |
| 8 | Supplier RFQ generation & send | **BLOCKED** | Outbound mailbox absent |
| 9 | Real supplier email replies | **BLOCKED** | No controlled supplier mailboxes, no inbound sync |
| 10 | Commercial comparison | **NOT RUN** | Depends on 7 and 9 |
| 11 | Customer quotation | **PARTIAL** | Quotation page + PDF proven (content, page count, VAT, no supplier cost/margin/internal text); **sending BLOCKED** |
| 12 | Customer acceptance / PO reconciliation | **BLOCKED** | No mailbox for the inbound PO |
| 13 | Supplier purchase orders | **BLOCKED** | Send path unavailable |
| 14 | Goods receipt & delivery | **NOT RUN** | Not exercised |
| 15 | Customer invoicing | **NOT RUN** | Not exercised; emailing the invoice is blocked |
| 16 | Supplier invoice three-way match | **BLOCKED** | No mailbox for the inbound invoice |
| 17 | Payments & deal closure | **NOT RUN** | Not exercised |
| 18 | Failure recovery & security | **PARTIAL** | Authorization bypass tests pass (staff cannot approve via replayed server action; owner-only pages redirect to `denied=1`; supplier costs redacted for staff). Injected provider failures, duplicate jobs, double dispatch and double payment were **not** injected |
| 19 | Owner experience | **PARTIAL** | Walked the dashboard → action → record path; measured below |
| 20 | Mobile 390×844 | **PASS (after fix)** | Defect D1 fixed and re-verified: 658px → 374px |
| 21 | Business value / ROI | **NOT MEASURED** | No manual baseline was run and no live supplier outcome was produced; fabricating either would be false |
| 22 | This report | **PASS** | — |

### Part 3 evidence (browser, isolated database)

`tests/e2e/owner-work-queue.spec.ts` — **6/6 pass** (desktop project, 1.0 min):

1. **One live next action per deal** — the rendered queue is non-empty, every row has a plain-language
   title, a priority badge from the allowed set, a button label and a destination; the footer arithmetic
   (`Showing N of M active deals`) matches the rendered row count; `N ≤ M`; `N ≤ 12`.
2. **No duplicate deals** — record references (`ENQ-…`, `SO-…`, `PO-…`, `QT-…`) extracted from every row's
   detail line are unique across the list.
3. **Counts reconcile with the database** — "N open sales orders" and "N quotations outstanding" are
   compared against `salesOrder.count(...)` and `customerQuotation.count(...)` computed independently.
4. **Every action opens its own record** — each destination returns < 400, renders a heading, shows no
   "Application error", and on a detail route contains the reference the action described.
5. **Stable on refresh** — the full `title|href` list is identical after reload.
6. **Role separation** — staff sees "Needs your attention", never "Your next actions".

Live production dashboard (read-only), 27 Nov: **8 actions, "Showing 8 of 8 active deals"**, each a distinct
`ENQ-2026-000n` reference, no duplicate deal; "Failed jobs 10" is visible and linked; commercial panel shows
0 open sales orders / 0 quotations outstanding / 0 supplier POs, consistent with the seeded state.

### Part 19/20 measurement

Owner path measured on the live dashboard: **1 step** from login to the highest-priority action
(dashboard renders it first, "Urgent" sorts above "Needs attention"), **1 step** to open the record,
**1 step** back. No manual searching, no re-typing, no raw error text was required. Full detail in §5.
Mobile: after D1, no horizontal page scroll; action buttons are ≥ 24px and visible.

---

## 4. Defects

| # | Defect | Severity | Status |
|---|---|---|---|
| **D1** | Dashboard overflowed sideways by 268px on a 390px phone: the "Recent enquiries" `DataTable` (min-width 640) sat in a grid item with default `min-width:auto`, so `.scroll-x` never scrolled and the whole page became 658px wide. Owner had to pan the page horizontally to reach actions and nav. | Medium — mobile usability | **FIXED.** `min-w-0` on the two dashboard grid children (`src/app/(app)/dashboard/page.tsx`). Re-verified: document 658px → **374px** at a 390px viewport; the mobile test now passes |
| **D2** | `release.spec.ts` "complete approval, quotation approval and PDF flow": after clicking **Download PDF** the Playwright `download` event never fires on the desktop project and the test times out (still at 240s). The same test passes in the mobile project (14.9s), and the separate PDF-content test passes (9.0s), so PDF generation itself works. | Medium — test integrity | **OPEN.** Not caused by this change; needs a look at the download route's response headers on the desktop path |
| **D3** | No outbound mailbox connected (Gmail never configured; Outlook authorisation expired 25 Nov). Every email-dependent workflow is unreachable. | High — environment | **OPEN** (owner action: reconnect a mailbox in Settings) |
| **D4** | AI, web search, OCR and storage all show "Not verified yet" in Integrations — configured but never successfully checked by the app. | High — unproven capability | **OPEN** (owner action: run each "Run check") |
| **D5** | No staging outbound allowlist existed; an automated run could have emailed a real supplier. | High — safety | **FIXED** (§2) |

---

## 5. Commercial readiness

**Genuinely proven**

- The deployed application renders the owner's next-action queue from live data, one action per deal, with
  working destinations and counts that reconcile with the database.
- Role separation and server-side authorization hold under a replayed server-action attack.
- Customer quotation PDFs are generated and contain no supplier cost, margin or internal notes.
- Mobile layout no longer scrolls sideways (after D1).
- No automated run can email an address that is not explicitly allowlisted.

**Still needs the owner / remains unverified**

- Connecting a mailbox (D3) and verifying AI, search, OCR and storage (D4). Until then **no** supplier
  research, supplier RFQ, supplier reply, customer acceptance, supplier invoice or invoice send is proven.
- Deep research matching behaviour (EXACT vs POSSIBLE), comparison/landed-cost logic, inventory allocation,
  POs and acknowledgements, receipts and deliveries, invoicing, three-way match, payments and closure: all
  **unverified** in this run.
- Concurrency and failure-injection guarantees (duplicate dispatch, double payment, worker restart, unknown
  send status) were not exercised.

**Cost & ROI:** not reported. Actual AI/search spend for this run was **0**; no manual baseline was measured
and no live supplier outcome was produced, so any time-saving or cost-per-enquiry figure would be invented.

---

## 6. Changes made by this run

| File | Change |
|---|---|
| `src/lib/email/outbound-guard.ts` (new) | Deny-by-default staging recipient guard |
| `src/lib/email/send.ts` | Guard enforced before any provider call |
| `src/lib/env.ts` | `E2E_OUTBOUND_MODE` / `E2E_OUTBOUND_ALLOWLIST`; production refuses to start with the guard on |
| `tests/outbound-guard.test.ts` (new) | 6 guard tests |
| `tests/e2e/owner-work-queue.spec.ts` (new) | 6 browser acceptance tests for the owner workflow |
| `playwright.config.ts` | E2E server defaults to `deny` with an empty allowlist |
| `src/app/(app)/(dashboard)/page.tsx` | `min-w-0` on the grid children (D1) |

Verification run: `tsc --noEmit` exit 0 · guard + queue unit tests 14/14 · new browser spec 6/6 ·
full suite 18 passed / 2 failed / 6 skipped (the 2 failures are D2 and the pre-fix D1).

## 7. How to repeat

```bash
npm run test:e2e                                    # full suite on the isolated local database
npx playwright test tests/e2e/owner-work-queue.spec.ts --project=desktop
npx vitest run tests/outbound-guard.test.ts tests/owner-work-queue.test.ts
```

Evidence (screenshots, traces on failure, Playwright error contexts) is written to
`tests/e2e/reports/<RUN_ID>/` and `test-results/`. To run against a hosted staging origin, set
`PLAYWRIGHT_BASE_URL`; the database must still be the local isolated one.

## 8. Final pass criteria — status

| # | Criterion | Met |
|---|---|---|
| 1 | Full enquiry → customer quotation journey in the browser | **No** (BLOCKED at intake) |
| 2 | Real staging AI and search exercised | **No** (never verified; 0 live calls) |
| 3 | Controlled supplier replies received and extracted | **No** (BLOCKED) |
| 4 | Commercial calculations independently match | **No** |
| 5 | Customer acceptance matched to quotation version | **No** (BLOCKED) |
| 6 | Supplier procurement and partial receipt | **No** |
| 7 | Delivery and invoicing do not overrun quantities | **No** |
| 8 | Supplier invoice matching detects discrepancies | **No** (BLOCKED) |
| 9 | Payments reconcile by currency | **No** |
| 10 | Deal closure respects obligations | **No** |
| 11 | Every outbound message controlled and auditable | **Yes** for control (allowlist enforced); audit unproven without a mailbox |
| 12 | No critical data loss / duplicate transaction / auth bypass | **Partly** — auth bypass proven absent; duplicates untested |
| 13 | Owner can move without getting lost | **Yes** on the dashboard → action path |
| 14 | Report contains real evidence | **Yes** — §3, §4 |

**Conclusion:** the owner dashboard change is verified and safe to keep. Handover acceptance **cannot** be
granted yet: the commercial chain is unproven from intake onward because no mailbox is connected and no
provider has been verified. Clearing D3 and D4 is the prerequisite for Parts 4–17.

---

## 9. Update — follow-up remediation run

- **D2 reclassified.** A real browser reproduces the flow correctly: after **Create PDF** the page redirects
to `?pdf=1` and the **Download PDF** link appears immediately, and the PDF is persisted
(`QT-2026-0004-v1.pdf`). The stored `pdfPath` and `pdfGeneratedAt` were confirmed in the database. There was
no state-refresh defect in the application; the failure was this suite's headless browser keeping the
pre-action render while the test exhausted its 120s budget. The step now asserts the link is visible and
falls back to the refresh an owner would use, so a genuinely missing PDF still fails. The test passes in
20.3s.
- **D6 fixed.** Settings, Integrations and Observability now share `src/lib/integrations/health.ts`
(`NOT_CONFIGURED` / `CONFIGURED` / `VERIFIED` / `FAILED` / `EXPIRED`). The contradictory "Not configured"
on Observability is gone.
- **Sign-out test fixed (closed).** The helper submitted with `requestSubmit()` after checking only that
the form's `action` was non-empty. Next keeps `action="javascript:throw …"` on a server-action form even
after it hydrates and works, so the placeholder satisfied that check and `requestSubmit()` — which bypasses
React's submit handler — did nothing. Clicking the button like a user signs out correctly. This was a
test-harness defect, not an authentication defect; no auth check was weakened or skipped. A second factor
is a cold `next dev` race where a route's chunks arrive after the client navigation; the helper now retries
once after a reload. The test passes in 29.1s.
