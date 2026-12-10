# MFBMT — Acceptance Tests and Pass Conditions

**Date:** 10 December 2026
**Purpose:** define the measurable checks that prove the canonical workflow, not merely that the code compiles.
**Companions:** [`MFBMT_END_TO_END_WORKFLOW.md`](./MFBMT_END_TO_END_WORKFLOW.md), [`MFBMT_CURRENT_VS_TARGET.md`](./MFBMT_CURRENT_VS_TARGET.md).

## How to use this document

- Each acceptance test has an ID, a level, prerequisites, a procedure and objective pass conditions.
- A test passes only when **all** pass conditions hold and the evidence is stored (record IDs, query output, screenshots where the check is visual).
- These tests are intended to run against an isolated PostgreSQL database and a tenant seeded with the sanitized OGS packets, never production.
- Tests that involve external providers (mail, search, AI) must also run in a deterministic "provider simulated" mode so the business assertions do not depend on live vendor behaviour. A separate live smoke test may be run when credentials exist, but it does not replace the deterministic test.

## Test data prerequisites

| Fixture | Contents | Used by |
|---|---|---|
| `PACKET_VALVES` | sanitized Manual Valves MTO workbook + technical PDF + email (already in `tests/fixtures/ogs-procurement.ts`) | AT-01…AT-08, AT-20 |
| `PACKET_SS` | sanitized SS MATERIAL workbook (47 rows) + email instruction; must be committed to the repo, not loaded from an absolute user path | AT-09…AT-12 |
| `PACKET_EMPTY_REF` | email with a technical PDF only, no demand table | AT-06 |
| `PACKET_BODY_ONLY` | email with a quantified line-item table in the body and no attachment | AT-02 |
| `PACKET_BODY_PLUS_SPEC` | email body with a request + attached specification with no demand table | AT-02b (policy-dependent) |
| `STOCK_FIXTURE` | products/locations/stocks covering exact, equivalent, partial, stale, incompatible and zero cases | AT-13…AT-16 |
| `SUPPLIER_FIXTURE` | verified/unverified suppliers, contacts, quotes, offers | AT-17…AT-23 |
| `ORDER_FIXTURE` | approved quotation, accepted PO, POs, receipts, deliveries, invoices | AT-24…AT-30 |

The repo must never depend on a developer's home directory. Any golden test that points outside the repository is a finding, not a fixture.

---

## A. Intake and packet understanding

### AT-01 — Provider replay creates one message and one enquiry
**Level:** integration
**Procedure:** deliver the same webhook/message twice with the same external ID.
**Pass:**
- one `Message`;
- one `Enquiry`;
- one extraction job;
- second response is a duplicate/no-op, not an error;
- audit contains no duplicate enquiry creation.

### AT-02 — Message-only quantified demand creates lines
**Level:** integration
**Procedure:** ingest `PACKET_BODY_ONLY` (no attachments, explicit quantity+unit lines).
**Pass:**
- each genuine line exists exactly once;
- every line sourceRef points to the body/table row;
- no greeting, signature, subject or instruction becomes a product;
- quantity and unit are correct and non-zero.

### AT-02b — Body demand with attachments (policy)
**Level:** integration, decision-dependent
**Procedure:** ingest `PACKET_BODY_PLUS_SPEC`.
**Pass (recommended policy):** an explicitly quantified body table may create lines, flagged `body_demand`; instructions/notes never create lines; the attached specification creates no lines.
**Pass (current code policy):** body demand is not extracted, and the review reason states that attachment correspondence is context only.
**Fail either way:** silent loss of a genuine line with no visible reason.

### AT-03 — Reply to an existing enquiry does not create a second enquiry
**Level:** integration
**Procedure:** send a customer follow-up with `In-Reply-To`/`References` to the enquiry's original message, then process it.
**Pass:**
- the message is linked to the existing enquiry (`Message.enquiryId` or a durable reply link);
- no second enquiry/publicRef is created;
- the enquiry timeline shows the reply;
- classification `FOLLOW_UP`/clarification is recorded.

### AT-04 — Document roles: demand vs reference vs correspondence
**Level:** unit + integration
**Procedure:** classify `PACKET_VALVES`.
**Pass:**
- exactly one `PROCUREMENT_DEMAND` document (the MTO workbook);
- the PDF is `TECHNICAL_REFERENCE` and produces zero rows;
- the email is `CORRESPONDENCE` and produces zero rows;
- every decision has confidence and rationale;
- no line description matches a PDF heading, table of contents entry, sample, greeting or subject.

### AT-05 — Formula quantity integrity
**Level:** unit + integration
**Pass:**
- `SUM(D3:F3)` with numeric inputs 1,2,3 yields 6, method `calculated`;
- a cached 7 against inputs 1,2,3 yields the cached value **and** `quantity_formula_conflict`;
- a formula referencing another row or an unmapped column is `unresolved` with `quantity = null`;
- no missing quantity is stored as 0.

### AT-06 — Reference-only packet creates no demand
**Level:** integration
**Procedure:** ingest `PACKET_EMPTY_REF`.
**Pass:**
- zero active `EnquiryItem`;
- enquiry is `NEEDS_REVIEW` with a reason that no demand source was found;
- the reference document and its text are retained;
- no sourcing job is queued.

### AT-07 — Technical enrichment cannot overwrite explicit customer values
**Level:** unit
**Pass:**
- equal value → `validated`;
- different value → `conflict`, row `NEEDS_REVIEW`, original retained;
- reference value fills a missing field only with page/section/quote evidence;
- a tag appearing on multiple rows does not auto-link;
- no evidence is accepted if the quoted text is not present on the cited page.

### AT-08 — Independent source-row verification
**Level:** unit
**Procedure:** mutate a candidate (quantity, unit, size, certification, category, duplicate, invented source row, missing row).
**Pass:** each mutation yields its specific code:
`quantity_source_mismatch`, `unit_source_mismatch`, `size_source_mismatch`, `certification_source_mismatch`, `category_source_mismatch`, `duplicate_source_row`, `unsupported_source_row`, `missing_source_row`.
No mutated line is treated as verified.

### AT-09 — SS MATERIAL: every source row accounted for
**Level:** golden document
**Procedure:** run `PACKET_SS` from the repo fixture.
**Pass:**
- exactly one active line per source row (expected count verified manually from the workbook; 47 is an assertion to re-verify, not a hardcoded truth);
- no line from the email instruction;
- size, material, grade, quantity and unit match the source cells;
- fractional quantities preserved;
- distinct duplicate descriptions remain distinct rows;
- every line has sheet + row + cell provenance.

### AT-10 — No AI-only line without a source locator
**Level:** integration
**Procedure:** force the AI path to return an extra line with only a filename reference and one with a fabricated row.
**Pass:**
- neither becomes an active verified line;
- both are stored as rejected candidates with a reason;
- no duplicate is created when the same source row is already present structurally.

### AT-11 — Manual valves: no heading becomes a product
**Level:** golden document
**Procedure:** ingest `PACKET_VALVES`.
**Pass:**
- every active line maps to an MTO row;
- PDF pages 1/2 headings and sample tables produce no lines;
- `316L` is a material, not `316 l`;
- `800#` is a rating;
- `4"` is a size;
- `MTC 3.2` is a certification;
- an unresolved unit prevents RFQ readiness but does not delete the line.

### AT-12 — Reviewed line survives re-extraction
**Level:** integration + concurrency
**Procedure:** confirm a line, then run forced extraction twice concurrently, including one run with a missing stored file.
**Pass:**
- reviewed values are not overwritten;
- line IDs and counts are stable;
- the missing-file run does not replace the last good reading;
- audit records a superseded extraction when values changed.

---

## B. Stock intelligence

### AT-13 — Unknown inventory is not zero and not covered
**Level:** integration
**Procedure:** tenant without inventory configuration; request 23 pcs.
**Pass:**
- `inventoryStatus = NOT_CONFIGURED`;
- `toSource = 23`;
- `covered = false`;
- no stock allocation;
- UI says inventory is unknown, not "in stock" or "covered".

### AT-14 — Only compatible fresh stock allocates
**Level:** integration
**Pass:**
- exact compatible stock 30 → allocate 23, shortage 0;
- partial stock 10 → allocate 10, shortage 13;
- zero stock → allocate 0, shortage 23;
- incompatible material/size/rating → allocate 0, shortage 23;
- stale stock → allocate 0, shortage 23, visible stale flag;
- incompatible unit → allocate 0, shortage 23, no invented conversion.

### AT-15 — Allocation invariants hold over random cases
**Level:** property-based
For 10,000 generated cases of requested, on-hand, reserved, allocations:
- `0 ≤ allocated ≤ min(requested, available)`;
- `shortage = max(0, requested − allocated)`;
- `covered` implies `allocated = requested` and `shortage = 0`;
- `requested > 0 ∧ available = 0` implies `allocated = 0`, `shortage = requested`, `covered = false`;
- no negative stock after any operation.

### AT-16 — One live stock truth across UI, jobs and sourcing
**Level:** integration
**Procedure:** check stock, reserve from another quotation, re-open the line, queue sourcing.
**Pass:**
- the displayed allocation, the eligibility decision and the sourcing quantity all agree at the same instant;
- a persisted `quantityToSource = 0` cannot render "covered by stock" when live stock is zero;
- a reservation by another quotation reduces the first line's available quantity;
- stale caches are labelled and never used to promise stock.

---

## C. Sourcing, suppliers and RFQs

### AT-17 — Fresh extraction automatically queues sourcing for every eligible shortage
**Level:** end-to-end
**Procedure:** ingest a packet with three lines: one fully covered, one partial, one zero stock; wait for extraction and inventory jobs.
**Pass:**
- exactly one sourcing job per eligible shortage line (two jobs, not three);
- covered line has `sourcingStatus = NOT_REQUIRED`;
- zero-stock and partial lines have a positive sourcing quantity;
- no duplicate job after retry of extraction/inventory;
- if a line is not eligible, the reason is stored and visible.

### AT-18 — Approval does not send, and send does not duplicate
**Level:** integration
**Procedure:** create an RFQ, approve twice, retry the send, replay the job.
**Pass:**
- first approval authorises one send;
- second approval is refused;
- one `OutboundMessage`;
- one provider call;
- duplicate job execution does not send again;
- provider failure leaves a recorded error and a retryable state, not `SENT`.

### AT-19 — Discovered supplier is not approved
**Level:** integration
**Pass:**
- a discovered supplier with a website but no verified contact cannot be sent an RFQ;
- identity status and qualification status are distinct;
- owner override requires a reason and is audited;
- category approval is required before RFQ when policy enabled.

### AT-20 — RFQ content is complete and technical
**Level:** unit + integration
**Pass:**
- RFQ includes description, size, material, grade, rating, standard, quantity, unit and known certification/end connection;
- missing mandatory fields block RFQ (or produce discovery-only, not an RFQ);
- the message contains no customer-confidential price or margin;
- the RFQ references the enquiry line and requested quantity;
- a quality failure blocks the send with a specific reason.

### AT-21 — Supplier reply correlation
**Level:** integration
**Procedure:** send two RFQs, reply to one by thread, one by token, one with no reference.
**Pass:**
- threaded reply attaches to the correct RFQ;
- token reply attaches when the thread is lost;
- ambiguous reply is `NEEDS_REVIEW`, never attached by guess;
- duplicate provider delivery creates no second reply/offer.

### AT-22 — Quoted item must match the request technically
**Level:** unit + integration
**Pass:**
- cheaper SS304 offer against SS316L request → not eligible;
- missing pressure rating → `INSUFFICIENT`, not exact;
- approved material equivalence → `EQUIVALENT` with the rule cited;
- wrong size/rating/schedule/standard → deviation, not a valid match;
- a valid but more expensive offer can outrank a cheap incompatible one.

### AT-23 — Owner approves one offer; purchase remains separate
**Level:** end-to-end
**Pass:**
- approval selects exactly one offer and audits the choice;
- expired offer cannot be approved;
- ineligible offer requires a reason;
- no PO exists until a separate PO creation + approval;
- approved offer is not shown as purchased.

---

## D. Customer quotation and acceptance

### AT-24 — Unknown cost never becomes a price
**Level:** unit + integration
**Pass:**
- no approved offer / unknown stock cost → `unitPrice = null`, `priceStatus = UNPRICED`;
- total excludes unpriced lines without silently treating them as zero;
- approval with unpriced lines requires a recorded pricing exception;
- release is blocked for zero/unpriced lines.

### AT-25 — Margin floor and override
**Level:** integration
**Pass:**
- below configured margin without reason → approval blocked;
- below floor with reason → approved, reason audited, exception stored;
- calculated margin is deterministic from internal cost and subtotal.

### AT-26 — Quotation lifecycle is not acceptance
**Level:** end-to-end
**Pass:**
- draft → approval → PDF → sent are distinct records;
- sending creates no sales order and no stock movement;
- `SENT` does not imply `WON`;
- acceptance is required before a sales order exists.

### AT-27 — Changed customer PO requires an explicit decision
**Level:** integration
**Procedure:** customer accepts with changed price, quantity, tax, terms, and one missing line.
**Pass:**
- each change is a discrepancy;
- no order is created without `ACCEPT_ORIGINAL` or `APPROVE_REVISED`;
- `APPROVE_REVISED` requires a reason;
- order snapshot uses either the quotation values or the explicitly approved revision;
- the discrepancy record is resolved with the decision;
- replaying the same acceptance returns the same order.

### AT-28 — Reservation timing follows the owner policy
**Level:** integration
**Pass (if policy = acceptance):**
- quotation approval does not hold stock;
- acceptance creates reservations;
- a procurement-only line does not block quotation approval;
- approval reversal/rejection releases holds.
**Pass (if policy = approval):**
- the hold is visible, expiring and released on rejection/void;
- the UI and docs state the policy;
- a pure procurement line still does not block approval.

---

## E. Purchase, receipt and fulfilment

### AT-29 — PO approval and transmission
**Level:** integration
**Pass:**
- PO starts `AWAITING_APPROVAL`;
- approve → `APPROVED`, no send;
- send only from `APPROVED`;
- one provider message and one outbound ledger row;
- replay does not duplicate;
- unverified offer or missing supplier email blocks creation/approval.

### AT-30 — Receipt posting and stock integrity
**Level:** integration
**Pass:**
- receipt before send is refused;
- partial receipt posts only accepted quantity;
- accepted + rejected = received;
- damaged/wrong/excess never increase usable stock;
- second identical receipt returns the existing receipt and posts no stock;
- PO status reflects partial/full receipt;
- stock movement references the receipt.

### AT-31 — Dispatch cannot oversell
**Level:** integration + concurrency
**Pass:**
- dispatch > available accepted stock is refused;
- two concurrent dispatches cannot both consume the same stock;
- partial delivery keeps the order `PARTIALLY_DELIVERED`;
- dispatch creates a negative movement and releases the hold;
- no stock goes negative.

### AT-32 — Invoice, payment and closure
**Level:** end-to-end
**Pass:**
- invoiceable quantity ≤ delivered;
- payment allocation ≤ invoice balance;
- payment currency must match;
- reversal preserves history and restores balance;
- closure only when configured conditions hold, or with an audited owner override;
- derived sales-order status agrees with the underlying records at every step.

---

## F. Cross-cutting

### AT-33 — Tenant isolation
**Level:** integration
**Pass:** every read/write in every acceptance test is scoped to its org; a second tenant sees zero records; an ID from tenant A used by tenant B returns not found; public tokens are single-record and expiring; no cross-tenant file path is readable.

### AT-34 — Idempotency and retries
**Level:** integration
**Pass:** duplicate webhook, duplicate job, double approval, duplicate send, duplicate receipt, duplicate delivery, duplicate payment and worker crash mid-job each produce exactly one business record and one correct status. A retry after a partial failure either completes once or fails visibly.

### AT-35 — Assistant cannot bypass authority
**Level:** integration
**Pass:**
- read tools return real records only;
- write tools validate arguments and audit;
- consequential tools create a pending action, not an effect;
- a pending action cannot be confirmed by another user;
- a failed tool is reported as failed;
- a prompt injection inside an attachment cannot change the plan's authority;
- bulk tools report per-record success/failure.

### AT-36 — Derived counters agree
**Level:** integration
**Procedure:** construct enquiries covering every status and every sourcing status.
**Pass:** for each screen/API:
- counts equal a direct record query;
- no status written by a producer is invisible to the consumer;
- clarification counters equal the number of lines with open mandatory fields;
- "needs attention" does not omit a state that requires action.

### AT-37 — State machine rejects invalid transitions
**Level:** integration/property
For each state machine (enquiry, RFQ, supplier quote, customer quotation, sales order, PO, receipt, delivery):
- every allowed transition succeeds once;
- every disallowed transition is rejected by the service;
- the rejection is audited or returned as an explicit error;
- no status is set by a direct arbitrary string update from UI/tool.

### AT-38 — Fail-closed AI and provider behaviour
**Level:** failure injection
**Pass:**
- LLM timeout/429 → bounded retry/fallback; deterministic path remains; review flag if unverified;
- invalid JSON/schema → rejected; no partial persistence;
- AI disabled/unconfigured → deterministic path, explicitly marked;
- search adapter failure → other adapters used, coverage records the failure;
- no fabricated product, price, supplier or stock value on any path.

### AT-39 — Golden packet A (Manual Valves) end to end
**Level:** golden + end-to-end
**Pass:** AT-04, AT-05, AT-07, AT-11 all pass in one run; active lines equal the manually verified MTO count; zero lines from PDF headings or email; every line has provenance; sourcing eligibility is correct per line; review reasons are specific.

### AT-40 — Golden packet B (SS MATERIAL) end to end
**Level:** golden + end-to-end
**Pass:** AT-09, AT-10, AT-12, AT-14 all pass in one run; 47-row expectation re-verified against the committed fixture; email instruction not a line; sizes preserved; pipes categorised as pipes; stock/shortage arithmetic authoritative; every positive shortage either has a sourcing job or a stored reason why not.

### AT-41 — Stock contradiction is impossible
**Level:** property + UI assertion
**Pass:** there is no combination of records that renders `requested > 0`, `verified available = 0`, `allocated = 0`, `to buy = 0`, `covered by stock`. The UI text is derived from the same service the job uses.

### AT-42 — Documentation matches capabilities
**Level:** review gate
**Pass:** every capability named in `README.md`, `docs/ARCHITECTURE.md`, `docs/LIMITATIONS.md` and release notes maps to a module/test or is labelled planned. No doc claims POs/payments are absent when implemented, or vice versa.

---

## Required test pyramid and where these live

| Layer | Examples | Must run in CI |
|---|---|---|
| Unit | AT-05, AT-07, AT-08, AT-15, AT-20, AT-22, AT-24, AT-25, AT-37 | yes |
| Integration (PostgreSQL) | AT-01, AT-03, AT-06, AT-12, AT-13, AT-14, AT-16, AT-18, AT-21, AT-27, AT-29, AT-30, AT-33, AT-34, AT-36 | yes, against an isolated DB |
| Golden document | AT-09, AT-11, AT-39, AT-40 | yes, fixtures committed |
| End-to-end | AT-17, AT-23, AT-26, AT-32 | yes, headless |
| Failure injection | AT-34, AT-38 | yes |
| Browser/manual | AT-16 UI wording, AT-41 display, AT-42 docs | release gate |

## Pass/fail rules

- A skipped test is not a pass. Database-dependent tests must fail, not silently skip, in CI.
- A test that asserts against another LLM output is not a golden test.
- A screenshot is evidence for a visual assertion only; it does not prove backend state.
- Any contradictory counter, duplicate commercial record or negative stock is a **release blocker**, not a warning.
- Any business decision listed as open in `MFBMT_END_TO_END_WORKFLOW.md` §20 must be answered before the corresponding acceptance test can be finalized.

## Known gaps in the current test suite

- `tests/ss-material-ingestion.test.ts` reads `C:/Users/mazee/Downloads/SS MATERIAL.xlsx` and returns early if absent; it is not a reliable CI gate.
- Many integration tests are guarded by `SKIP_TEST_DB` and can be skipped without failing.
- The sanitized OGS fixture proves the deterministic packet path, not the original production documents.
- No test currently proves AT-03 (reply correlation), AT-17 (automatic sourcing), AT-19 (supplier qualification), AT-28 (reservation policy), AT-36 (all counters) or AT-41 end to end.
