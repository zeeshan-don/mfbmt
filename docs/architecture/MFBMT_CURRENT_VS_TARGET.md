# MFBMT — Current Implementation vs Target Workflow

**Date:** 10 December 2026
**Baseline inspected:** working tree on `main` at commit `3daff53`, including uncommitted procurement-packet changes.
**Companion documents:** [`MFBMT_END_TO_END_WORKFLOW.md`](./MFBMT_END_TO_END_WORKFLOW.md), [`MFBMT_ACCEPTANCE_TESTS.md`](./MFBMT_ACCEPTANCE_TESTS.md).

**Classification key**

- **IMPLEMENTED** — the behaviour exists and is exercised by code; not necessarily proven end-to-end.
- **PARTIAL** — exists but misses a required condition or is not wired end-to-end.
- **CONFLICTING** — the code implements a different business rule from the target.
- **MISSING** — no durable implementation.
- **DOC DRIFT** — documentation claims differ from the code.

This audit was read-only. No application code, schema, prompt, configuration or record was changed. No database, provider or browser test was run for this document.

---

## 1. Executive summary

MFBMT is not a shallow prototype. It has a real tenant-scoped PostgreSQL schema, durable jobs, document processing, deterministic table/workbook extraction with cell provenance, deterministic technical verification, inventory matching, sourcing, supplier RFQs, supplier quotation ingestion, customer quotations, approvals, sales orders, supplier POs, acknowledgements, goods receipts, deliveries, invoices, payments, closure and an owner assistant.

The biggest risks are not missing tables. They are **inconsistent ownership of state and eligibility**:

1. Automatic supplier sourcing is effectively not triggered for a freshly extracted enquiry.
2. One `Enquiry.status` field attempts to represent several different lifecycles, contains a dead `SOURCING` state, and is written by unrelated stages.
3. Sourcing status has two vocabularies, and dashboard/assistant queries only recognise one of them.
4. Two document-role taxonomies coexist; the richer AI packet-understanding module is shadow-only.
5. Email replies are not correlated to existing enquiries except for supplier replies and quotation acceptance.
6. Stock reservation happens at quotation approval, although the stated operating model says acceptance.
7. Supplier qualification is not a real state; a discovered supplier can be used for an RFQ.
8. Learning is recorded but barely consumed; the general retrieval service is unused.

These are architectural contradictions, not cosmetic bugs. They match the observed ENQ-2026-0061/0062 symptoms.

---

## 2. Stage-by-stage comparison

### Stage 0 — Inbound correspondence

| Target | Current | Class | Evidence |
|---|---|---|---|
| Preserve original message and thread IDs | `Message` stores provider ID, conversation, body, HTML tables, headers; supplier replies store `providerThreadId`, `inReplyTo`, `referencesHeader` | IMPLEMENTED | `prisma/schema.prisma` (`Message`, `SupplierEmailReply`), `src/lib/email/sync.ts` |
| Deduplicate provider retries | unique `(organizationId, channel, externalMessageId)`, `WebhookEvent` unique key, job idempotency | IMPLEMENTED | schema, `src/lib/workflow/enquiry.ts#ingestInboundMessage` |
| Match sender to customer/contact | Contact resolved by phone/email; `Customer` link filled at quotation time | PARTIAL | `resolveContact`; `createQuotationDraft` creates/looks up `Customer` later |
| Identify new enquiry vs reply to existing enquiry | Supplier replies and customer acceptance replies are routed first; any other customer reply follows normal intake and can create a new enquiry. `Message.enquiryId` is unique and no thread-to-enquiry lookup exists. | **MISSING / CONFLICTING** | `src/lib/email/sync.ts` (supplier reply, acceptance, then intake); `processInboundMessage` only checks `message.enquiryId` |
| Evidence-based classification | Rule classifier + optional AI, confidence and reason stored | IMPLEMENTED | `src/lib/ai/classify.ts` |
| Ambiguous/unknown → review | `UNCLEAR`/`AVAILABILITY` create review records; unknown sender gets no AI | IMPLEMENTED | `processInboundMessage` |
| Email subject never becomes a product | Attachment workflow separates correspondence; legacy message-only path is gated by `hasExplicitMessageDemand` | IMPLEMENTED (with residual AI-path risk below) | `src/lib/intake/procurementPacket.ts#correspondenceExtraction` |
| Do not discard relevant correspondence | Body retained unless excluded contact | IMPLEMENTED | `ingestInboundMessage` |
| Body demand when attachments exist | Body tables are deliberately discarded (`hasAttachments ? [] : ...`), so a genuine request written only in the body is not extracted | **CONFLICTING with target** | `src/lib/workflow/enquiry.ts` (`const bodyTables = hasAttachments ? [] : ...`) |

Additional finding: `Message.enquiryId` is `@unique`, so a message can belong to at most one enquiry, but nothing associates a follow-up message with the enquiry it follows up. The schema supports the rule; the workflow does not implement it.

### Stage 1 — Document packet understanding

| Target | Current | Class | Evidence |
|---|---|---|---|
| One packet per enquiry | `DocumentPackage` + attachments; package summary stored | IMPLEMENTED | `src/lib/intake/documentPackage.ts` |
| Role per document | Heuristic classifier with four roles (`PROCUREMENT_DEMAND`, `TECHNICAL_REFERENCE`, `CORRESPONDENCE`, `UNKNOWN`) and decisions (`EXTRACT_ROWS`, `READ_DEMAND`, `ENRICH_ONLY`, `CONTEXT_ONLY`, `REVIEW`, `SKIP`) | PARTIAL | `src/lib/intake/procurementPacket.ts#classifyProcurementPacket` |
| Role per section/table | Not implemented in production; `documentUnderstanding.ts` defines sections but is shadow-only | **MISSING** | `documentUnderstanding.ts` not referenced outside its own tests |
| Rich packet-level AI understanding | `understandDocumentPacket()` exists with a 17-role schema and validation, but no production caller | **MISSING / DEAD CODE** | `src/lib/intake/documentUnderstanding.ts`; only `tests/document-understanding.test.ts` imports it |
| Reference cannot create demand | `isReference` documents go to `references`, only `schedules` rows become demand; sample/catalogue tables skipped | IMPLEMENTED (heuristic) | `classifyProcurementPacket` |
| Duplicate documents | SHA-256 dedupe per message; package summary records duplicates | IMPLEMENTED | `Attachment @@unique([messageId, sha256])`, package duplicate handling |
| Unknown documents flagged | `REVIEW` + issue list | IMPLEMENTED | `classifyProcurementPacket` |

Classification is keyword/regex based: `specification`, `normative`, `orderContext`, `sample`, table header mappings. It is evidence-based, but brittle for headings that contain "specification" or a demand PDF that does not contain the expected words.

### Stage 2 — Procurement demand extraction

| Target | Current | Class | Evidence |
|---|---|---|---|
| Structural Excel reading | Workbook rows, cells, formulas, cached values, merged cells, hidden rows, sheet names, row numbers | IMPLEMENTED | `src/lib/intake/documents-core.ts` (ExcelJS), `workbookEvidence.ts`, `procurementTable.ts` |
| Header mapping | Field aliases mapped to description/size/material/qty/unit/etc.; multiple quantity columns flagged ambiguous | PARTIAL | `procurementTable.ts` `fieldNames`, `qty` |
| Formula handling | Same-row SUM/addition only; cached value compared to inputs; mismatch → `quantity_formula_conflict`; no cache → `unresolved` | IMPLEMENTED (bounded) | `readQuantity`, `formulaInputs` |
| Every source row accounted for | `extractProcurementRows` + `verifyProcurementRows` detect missing/duplicate/altered rows | IMPLEMENTED | `procurementPacket.ts` |
| Source locator per line | `sourceKey = JSON([documentId, sheet, page, slide, rowNumber])`; `sourceRef` string; cell addresses on evidence | IMPLEMENTED | schema `EnquiryItem.sourceKey`; recent migration |
| AI extraction of general documents | `extractEnquiry` with deterministic parser + optional AI, schema validation, vision | PARTIAL | `src/lib/ai/extract.ts` |
| AI rows traceable to source | `acceptedLegacy` filters only by filename prefix (`sourceRef` equals/starts with demand filename), not by row identity | **PARTIAL / RISK** | `src/lib/workflow/enquiry.ts` |
| No duplicate structural + AI rows | AI items are concatenated with structural items; dedupe uses `sourceKey` for structural and `["legacy", ref, dedupeKey]` for AI, so the same source row can exist twice under different keys | **CONFLICTING** | `extraction.items = [...structured.items, ...acceptedLegacy]`; persistence key logic |
| Never invent quantity | Quantity is nullable; missing/invalid retained; `procurementReadiness` blocks | IMPLEMENTED | schema migration; `procurementReadiness.ts` |
| Material/rating not units | `procurementUnit` rejects unknown tokens; tests cover `316L`, `800#`, `4"`, `MTC 3.2` | IMPLEMENTED | `procurementUnits.ts`; `tests/ogs-procurement-packet.test.ts` |
| Preserve incomplete genuine lines | Rows with missing quantity/unit retained with issues | IMPLEMENTED | `readDemandTable`, readiness |

Residual AI risk: a model can return a line whose `sourceRef` begins with the workbook filename but does not correspond to any row. It is accepted into `extraction.items`, and because it has no structural `sourceKey`, it is persisted under a legacy key. Verification only covers `structured.items`.

### Stage 3 — Technical enrichment

| Target | Current | Class | Evidence |
|---|---|---|---|
| Link reference to line via tag/part | Unique tag required; anchor regex `Tag: X`; section must end with tag | PARTIAL | `technicalEvidence` |
| Preserve evidence per field | Field provenance includes document, page, section, quote, confidence, decision `stated/validated/conflict` | IMPLEMENTED | `FieldProvenance` |
| Never overwrite explicit customer value | `support` is applied only where baseline field is null; conflicts flag the row | IMPLEMENTED | `finalizeRow` |
| Conflicts visible | `technical_conflict:<field>` in `procurementIssues`, row review | IMPLEMENTED | `finalizeRow` |
| Match by item number/drawing reference | Only tag/part anchor; `scheduleReference` header is mapped but not used for linking | MISSING | `technicalEvidence` |
| Section-level reference handling | Page/section split by blank lines; no table/heading structure | PARTIAL | `technicalEvidence` |

### Stage 4 — Independent verification

| Target | Current | Class | Evidence |
|---|---|---|---|
| Missing/extra/duplicate/altered rows | Deterministic `verifyProcurementRows` returns codes | IMPLEMENTED | `procurementPacket.ts` |
| Quantity/unit/size/cert/category source agreement | Implemented as specific checks | IMPLEMENTED | same |
| Verify technical evidence supported by source text | Checks page exists, quote appears, section ends with tag | IMPLEMENTED | same |
| Verify AI lines | AI/legacy lines bypass structural verification | **MISSING** | `acceptedLegacy` |
| Rejected candidates retained | `rejectedCandidates` stored in package summary/`extractedJson` | IMPLEMENTED | `packetEvidence` |
| Verification blocks readiness | Unresolved verification adds review and requires owner review; readiness per line still may be READY if row issues absent | PARTIAL | `requiresReview`; `procurementReadiness` |

### Stage 5 — Product normalisation and taxonomy

| Target | Current | Class | Evidence |
|---|---|---|---|
| Extensible industrial taxonomy | Category rules + OGS `industrialSpec` schemas for valves/pipes/fittings/flanges/fasteners/etc. | IMPLEMENTED (partial coverage) | `catalog/categories.ts`, `catalog/industrialSpec.ts`, `fasteners/spec.ts` |
| Preserve original wording | `description` preserved; rawText/sourceEvidence retained | IMPLEMENTED | `EnquiryItem`, `extractedJson` |
| Separate grade/material/size/rating/standard/schedule | Separate columns + structured JSON | IMPLEMENTED | schema |
| Do not force uncertain subtype | `resolveIndustrialCategory`/`demandCategory` fall back to `Other Industrial Supplies` + issue `category_uncertain` | PARTIAL | `procurementPacket.finalizeRow` |
| One taxonomy owner | Two category resolvers: `demandCategory` in procurementPacket and `resolveIndustrialCategory`/`inferCategoryFromDescription` in catalog | **CONFLICTING** | `procurementPacket.ts`, `catalog/*` |

### Stage 6 — Completeness and clarification

| Target | Current | Class | Evidence |
|---|---|---|---|
| Category-aware mandatory fields | Fastener requirements detailed; generic category list + industrial schema missing fields | PARTIAL | `fasteners/requirements.ts`, `procurementReadiness.ts` |
| Clarification per missing field | `missingFields` JSON + `clarificationQuestion` | IMPLEMENTED | schema, readiness |
| Do not make every field mandatory | Advisory set for fittings; fastener clarifications | PARTIAL | `procurementReadiness` |
| Distinguish discovery-ready vs RFQ-ready | `supplierSearchEligibility.discoveryOnly` | IMPLEMENTED | `supplierSearchEligibility.ts` |
| Clarification counters agree with lines | Both page and list use `procurementSummary`/`procurementReadiness` | IMPLEMENTED in those screens | `enquiries/[id]/page.tsx`, `enquiries/page.tsx` |

### Stage 7 — Inventory intelligence

| Target | Current | Class | Evidence |
|---|---|---|---|
| Physical/available/reserved/allocation | `quantityOnHand`, `quantityReserved`, `availableQuantity`, `stockSplit` | IMPLEMENTED | `inventory/matching.ts` |
| Live recomputation | `currentInventoryCoverage` rechecks stock and reservations | IMPLEMENTED | `inventory/currentCoverage.ts` |
| Stale stock excluded | 30-day cutoff | IMPLEMENTED | `isStockStale` |
| Technical compatibility | Deterministic matcher for fasteners, industrial spec, generic attributes; owner-approved material equivalences | IMPLEMENTED | `inventory/matching.ts`, `MaterialEquivalence` |
| Unknown inventory ≠ zero | `NOT_CONFIGURED` state | IMPLEMENTED | `checkInventoryForItem` |
| Partial allocation | `stockSplit` | IMPLEMENTED | matching |
| Only one live stock truth | UI/eligibility reads stored `quantityFromStock`; sourcing/queue recompute live; persisted `quantityToSource` is set by check but ignored by coverage | **CONFLICTING / RISK** | `coverage.ts` vs `currentCoverage.ts`; `queueSupplierSearch` uses live, page uses stored |
| Reservation timing | Reservations created on quotation approval | **CONFLICTING with stated model** | `workflow/approvals.ts` |
| Counters cannot contradict | `supplierSearchEligibility` derives shortage from requested−fromStock, so `quantityToSource=0` with zero stock still shows a shortage; other screens may read the stored field | PARTIAL | `tests/supplier-search-coverage.test.ts` documents the old contradiction |
| DB-enforced invariants | No DB constraint for allocated ≤ requested or shortage arithmetic | MISSING | schema |

### Stage 8 — Sourcing eligibility

| Target | Current | Class | Evidence |
|---|---|---|---|
| Based on verified shortage | `supplierSearchEligibility` uses `inventoryCoverage` (stored allocation) | PARTIAL | `supplierSearchEligibility.ts` |
| Separate discovery from RFQ | `eligible` vs `discoveryOnly` | IMPLEMENTED | same |
| Never hide discovery for missing allocation record | UNCHECKED still yields shortage (fromStock 0) and shows search | IMPLEMENTED | `coverage.ts`; regression test |
| Automatic sourcing after extraction | Extraction loop requires `eligibility.status !== "UNCHECKED"`; new lines are `UNCHECKED`; the inventory batch that later sets status does not enqueue sourcing | **BROKEN** | `src/lib/workflow/enquiry.ts` sourcing loop; `applyInventoryCheck`; `process.ts#CHECK_INVENTORY_BATCH` |
| Owner manual sourcing action | `queueSupplierSearch` used by UI/assistant | IMPLEMENTED | `queueSupplierSearch.ts`, `runSourcingAction` |

This is the clearest reproduction of test case B ("supplier search actions appearing for some lines but missing for other positive shortages"): the button can appear, but no automatic job runs after a fresh extraction. Automatic sourcing only happens on a later re-extraction of already-checked lines, or when another path (manual action, price reply) queues it.

### Stage 9 — Supplier discovery and qualification

| Target | Current | Class | Evidence |
|---|---|---|---|
| Discovery with evidence | Research runs, sources, pages, evidence, candidates | IMPLEMENTED | `sourcing/research/*`, schema |
| Identity/classification | `ResearchCandidate.classification`, `matchStatus`, confidence; Supplier `identityStatus` | PARTIAL | schema, research qualification |
| Never invent contact data | Contacts extracted from evidence; no fabrication rules | IMPLEMENTED (by design) | `sourcing/contacts.ts` |
| Discovered ≠ approved | `Supplier.status` default `UNVERIFIED` for prospects | PARTIAL | `suppliers/prospects.ts` |
| Approved for category | No qualification model; RFQ send checks contact/status only | **MISSING** | schema `Supplier`; `createSupplierQuoteRequest` |
| Reusable/auditable research | Research records retained | IMPLEMENTED | schema |
| RFQ safety | Guard checks supplier email/WhatsApp, suppression, daily caps | IMPLEMENTED | `suppliers/sendGuard.ts` |

### Stage 10 — Supplier RFQ

| Target | Current | Class | Evidence |
|---|---|---|---|
| Built from verified requirements | Readiness + live shortage + technical requirements | IMPLEMENTED | `createSupplierQuoteRequest` |
| Draft vs send separation | `DRAFT`, `AWAITING_APPROVAL`, `SENT`; approval type `SUPPLIER_QUOTE_SEND` | IMPLEMENTED | `supplierQuotes.ts`, `approvals.ts` |
| No duplicate RFQ | Checks existing non-expired quote per supplier+item; outbound ledger | IMPLEMENTED | same |
| Versioning | No explicit RFQ version field; one row per supplier+item; changes overwrite subject/body | **PARTIAL** | `SupplierQuote` schema |
| Reminder approval | `SUPPLIER_REMINDER` approval + job | IMPLEMENTED | `approvals.ts`, `supplierQuotes.ts` |
| Response tracking | `sentAt`, `respondedAt`, `expiresAt`, `reminderCount` | IMPLEMENTED | schema |
| Never auto-send | Default manual; send only after approval | IMPLEMENTED (policy-dependent) | approvals |

### Stage 11 — Supplier quotation processing

| Target | Current | Class | Evidence |
|---|---|---|---|
| Correlate reply to supplier/RFQ | Opaque token, thread/message headers, explicit review status | IMPLEMENTED | `supplierReply.ts`, `SupplierEmailReply` |
| Extract products/quantities/prices/terms | Deterministic + AI extraction, attachments, tables | IMPLEMENTED | `supplierExtraction.ts`, `supplierReply.ts` |
| Preserve provenance | Reply body summary, tables, attachment metadata, extracted JSON | IMPLEMENTED | schema |
| Technical match | Deterministic matcher; deviations retained | IMPLEMENTED | supplier reply → match |
| Unverified until review | Offer verification status UNVERIFIED and owner review | IMPLEMENTED | schema, workflow |
| Quantity/unit normalization | Same procurement unit helpers | PARTIAL | shared helpers |
| Duplicate reply handling | Unique `(org, provider, externalMessageId)` | IMPLEMENTED | schema |

### Stage 12 — Comparison and procurement decision

| Target | Current | Class | Evidence |
|---|---|---|---|
| Technical/commercial/supplier comparison | Landed cost, technical match, ranking, evaluation snapshot | IMPLEMENTED | `costing/*`, `sourcing/engine.ts` |
| Never rank cheapest alone | Eligibility + match status + landed cost; owner chooses | IMPLEMENTED | ranking/evaluation |
| Missing values not zero | Nullable price/cost; incomplete cost not ranked | IMPLEMENTED | schema, costing |
| Explain recommendation | Evaluation/evidence JSON | PARTIAL (UI-dependent) | `landedCostJson` |
| Owner approval required | `SOURCING` approval, optional auto-approve policy with limits | IMPLEMENTED | `approvals.ts` |
| Auto-approve safety | Verified supplier + proven history + value/enquiry caps | IMPLEMENTED (but relies on qualification gap) | `ensureSourcingApproval` |
| Approved offer ≠ purchase | Separate PO approval | IMPLEMENTED | `purchaseOrders.ts` |

### Stage 13 — Customer pricing and quotation

| Target | Current | Class | Evidence |
|---|---|---|---|
| Cost from stock/approved offers | Stock quantity and approved offer landed cost | IMPLEMENTED | `createQuotationDraft` |
| Unknown cost stays unknown | `costStatus`, unpriced lines; zero price blocked | IMPLEMENTED | `quotations.ts` |
| Deterministic pricing + margin | Pricing rules, margin floor, override reasons | IMPLEMENTED | `pricing/rules.ts`, approvals |
| Versioning | `version`, unique `(enquiryId, version)`; edits create versions | PARTIAL | `createQuotationDraft` version logic |
| Sending requires approval | Separate approval + send | IMPLEMENTED | `approvals.ts`, `sendApprovedQuotation` |
| Sending does not deduct stock | No movement on send | IMPLEMENTED | code |
| Approval reserves stock | Reservation in approval transaction | **CONFLICTING with target** | `decideApproval` |
| Unpriced quotation can be approved with reason | Explicit pricing exception | IMPLEMENTED | approvals |
| Pricing basis visible | Internal cost, per-line cost/price status | PARTIAL | UI |

### Stage 14 — Customer acceptance and sales order

| Target | Current | Class | Evidence |
|---|---|---|---|
| Detect actual acceptance/PO | Email correlation token, acceptance review, manual upload | IMPLEMENTED | `customerAcceptance.ts` |
| Compare to exact quotation version | Line-by-line comparison, discrepancies | IMPLEMENTED | `compareAcceptanceToQuotation` |
| No silent changed terms | `ACCEPT_ORIGINAL` / `APPROVE_REVISED` with reason | IMPLEMENTED | `createSalesOrderFromAcceptance` |
| Partial acceptance explicit | Missing-line warning requires decision | IMPLEMENTED | same |
| One order per version, idempotent | Unique `(org, idempotencyKey)` + quotation version key | IMPLEMENTED | schema |
| Preserve accepted quantities/terms | Immutable order snapshot | IMPLEMENTED | `SalesOrder` |
| Reserve relevant inventory | Existing quotation holds moved to `COMMITTED`; no new allocation at acceptance if approval did not reserve (e.g. stock added later) | PARTIAL | `salesOrder.ts` |

### Stage 15 — Purchase orders

| Target | Current | Class | Evidence |
|---|---|---|---|
| PO from chosen supplier/offer | `createSupplierPurchaseOrders` from approved offers | IMPLEMENTED | `purchaseOrders.ts` |
| Reference supplier quote/offer | `supplierOfferId` on line | IMPLEMENTED | schema |
| No duplicate PO | Idempotency key + unique org key | IMPLEMENTED | schema |
| Approval before send | `AWAITING_APPROVAL → APPROVED → SENT`; separate approvals | IMPLEMENTED | `approveSupplierPurchaseOrder`, `sendSupplierPurchaseOrder` |
| Never auto-purchase | Explicit owner approval | IMPLEMENTED | code |
| Versioning | `PurchaseOrderVersion` snapshots | IMPLEMENTED | schema |
| PO status vocabulary consistent | `ACKNOWLEDGED` vs legacy `ACKNOWLEDGEMENT_RECEIVED` accepted in guards | PARTIAL | `acknowledgements.ts`, `ownerWorkQueue.ts` |

### Stage 16 — Goods receipt and inventory

| Target | Current | Class | Evidence |
|---|---|---|---|
| Match receipt to PO | Line IDs validated | IMPLEMENTED | `receipts.ts` |
| Accepted/rejected/damaged/excess | Conditions, accepted+rejected=received, excess rejected | IMPLEMENTED | `receipts.ts` |
| Partial receipts | Remaining computed from prior accepted | IMPLEMENTED | same |
| Post accepted stock only | `postAcceptedStock` + movement | IMPLEMENTED | same |
| Receipt before send blocked | Status guard | IMPLEMENTED | same |
| Receive against unapproved supplier offer | PO creation requires verified offer (tested) | IMPLEMENTED | purchaseOrders |
| Certificates/inspection | Fields exist; no document linking to a certificate | PARTIAL | schema |
| Receipt idempotent | `(org, idempotencyKey)` | IMPLEMENTED | schema |

### Stage 17 — Customer fulfilment

| Target | Current | Class | Evidence |
|---|---|---|---|
| Dispatch against accepted stock/receipts | Metrics + locks; cannot go negative | IMPLEMENTED | `delivery.ts` |
| Partial delivery | Allowed per line | IMPLEMENTED | same |
| POD/delivered confirmation | `deliveredAt`, `proofOfDeliveryPath`, receivedBy | IMPLEMENTED | schema |
| Invoicing from delivered value | Invoice services | IMPLEMENTED | `invoicing.ts` |
| Payment allocation ≤ balance | Payment/allocations services + reversal | IMPLEMENTED | `payments.ts` |
| Closure conditions | Derived status + closure engine + override | IMPLEMENTED | `closure.ts`, `state.ts` |
| Returns | No customer return model/movement | **MISSING** | schema |

### Stage 18 — Business learning

| Target | Current | Class | Evidence |
|---|---|---|---|
| Durable events, idempotent | `LearningEvent` outbox with dedupe, lease, retry, quarantine | IMPLEMENTED | `learning/events.ts`, `processor.ts` |
| Approved vs inferred knowledge | Statuses and approval functions; version/supersession | PARTIAL | `learning/types.ts`, `knowledge.ts` |
| Only authoritative knowledge used | Alias lookup and price history only; `retrieveBusinessContext` unused | PARTIAL / mostly MISSING | `productSearch.ts`, `customerPriceHistory.ts`; no callers of retrieval |
| Status vocabulary consistent | Unknown status `APPROVED` used for workflow rules though not in `KnowledgeStatus` union; schema default `INFERRED` | **CONFLICTING** | `knowledge.ts`, `retrieval.ts`, `types.ts` |
| Owner review/deactivate | Approve/reject/deactivate/revalidate | IMPLEMENTED | `knowledge.ts` |

### Stage 19 — Owner assistant and automation

| Target | Current | Class | Evidence |
|---|---|---|---|
| Bounded plan/validate/execute | Max planning steps, strict JSON, tool registry | IMPLEMENTED | `assistant/engine.ts` |
| Reads from authoritative data | Tools query DB and services | IMPLEMENTED | `assistant/tools.ts` |
| Consequential actions require confirmation | `AssistantPendingAction`, single-use, owner-bound | IMPLEMENTED | engine/schema |
| Never claim success | Tool outcomes and failures recorded in steps | IMPLEMENTED | engine |
| Tenant/permission | Tenant context + owner-only tool checks | PARTIAL | tools; checks vary |
| Bulk safety | Bulk tools exist with caps | PARTIAL | tools |
| Complete lifecycle awareness | Many read/action tools; no dedicated "what needs attention today" derivation beyond work queue | PARTIAL | tools |
| No untrusted instruction authority | System prompt treats attachments as untrusted | IMPLEMENTED (prompt-level) | engine |

### Background jobs, configuration and observability

| Target | Current | Class | Evidence |
|---|---|---|---|
| Durable queue, leases, retries | `BackgroundJob` with SKIP LOCKED, leases, backoff, dead letter | IMPLEMENTED | `workflow/jobs.ts` |
| Idempotency | Unique `(org, idempotencyKey)` | IMPLEMENTED | schema |
| Worker liveness | `WorkerHeartbeat` | IMPLEMENTED | schema |
| Progress | `JobProgressEvent` durable replay | IMPLEMENTED | schema |
| Provider cost control | Research budgets, rate cards, cost reservations | IMPLEMENTED in schema/code (docs stale) | `ResearchBudgetPolicy`, `ProviderRateCard`, `ResearchCostReservation` |

---

## 3. Cross-cutting contradictions

### C1. Automatic sourcing is not wired after inventory

- `extractEnquiryById` computes eligibility from items loaded **before** the inventory batch runs.
- New lines are created with `inventoryStatus = "UNCHECKED"`.
- The loop requires `eligibility.status !== "UNCHECKED"`, so it skips every new line.
- `CHECK_INVENTORY_BATCH` later calls `applyInventoryCheck`, which updates stock fields but never queues sourcing.
- Result: a fresh enquiry has shortages but no sourcing jobs unless the owner clicks or another path queues them.

**Impact:** observed "supplier search actions missing for positive shortages". **Fix direction:** derive eligibility after the batch and enqueue one job per eligible line; or have `applyInventoryCheck` emit a sourcing-eligibility event.

### C2. `Enquiry.status` is overloaded

- `SOURCING` is in the comment/labels but never written.
- `READY` set by extraction; `AWAITING_APPROVAL` set by sourcing approval; `APPROVED` set by approvals; `QUOTED` set by quotation send **and** sales-order creation; `CLOSED` by order closure.
- It conflates extraction, sourcing, quotation and order lifecycle.

**Impact:** the enquiry list cannot truthfully say where a case is; a quotation sent before order creation shows `QUOTED`; an order-created case also shows `QUOTED`.

### C3. Sourcing status vocabularies diverge

Writers in `sourcing/engine.ts` use: `LEADS_READY`, `SUPPLIER_FOUND_QUOTE_NEEDED`, `OPTIONS_READY`, `NO_RESULTS`, `FAILED`, `NOT_CONFIGURED`, `NOT_REQUIRED`; approvals use `AWAITING_APPROVAL`, `APPROVED`; supplier replies use `RESULTS_READY`.

Readers:
- Dashboard `shortLines`: `NOT_STARTED | QUEUED | SEARCHING | NO_RESULTS` — misses `LEADS_READY`, `OPTIONS_READY`, `SUPPLIER_FOUND_QUOTE_NEEDED`.
- Assistant bulk queueing: `NOT_STARTED | FAILED | NO_RESULTS` — same omission.
- Constants labels include statuses the engine never writes and omit some it does.

**Impact:** undercounted attention lists and missed bulk actions.

### C4. Two document-role models

- Production: four-role heuristic in `intake/procurementPacket.ts`.
- Shadow: 17-role `DocumentRoleSchema` + LLM packet plan in `intake/documentUnderstanding.ts`, imported only by tests.
- `DOCUMENT_PARSER_VERSION` shows the production path is still evolving.

**Impact:** no single authoritative definition of what a document is; future work can implement a third interpretation.

### C5. Email replies do not attach to enquiries

- Supplier replies: correlated.
- Customer acceptance/PO: correlated by token.
- Any other customer reply: normal intake → may create a new enquiry (`Message.enquiryId` unique, no thread lookup).

**Impact:** duplicate enquiries, separate product lines, wrong counters, broken continuity.

### C6. Stock truth split

- `inventoryCoverage` uses the persisted `quantityFromStock`, `stockIsStale`, `matchedProductId` and `inventoryStatus`.
- `currentInventoryCoverage` recomputes from stock rows and reservations.
- `queueSupplierSearch` and `runSourcingForItem` use live coverage; the enquiry page uses the persisted values through `supplierSearchEligibility`.
- `applyInventoryCheck` resets stock fields when a line is re-extracted, but does not reset `sourcingStatus`.

**Impact:** two screens can disagree about coverage; the test suite explicitly constructs a persisted `quantityToSource = 0` with zero stock and expects the UI to derive a positive shortage (it does now), but other consumers may still read the stored field.

### C7. Reservation timing

- Quotation approval reserves stock transactionally; insufficient stock blocks approval unless an owner overrides.
- Target model (and the user's stated lifecycle): quotation does not reserve; acceptance does.
- Because procurement lines have `stockQuantity = 0`, a pure sourcing quotation is not blocked; a partially stocked quotation reserves the stock portion at approval.

**Impact:** a quotation can hold stock before the customer accepts, and approval semantics are coupled to inventory.

### C8. Supplier qualification missing

- `Supplier.status` defaults to `UNVERIFIED` for prospects but there is no category approval.
- `createSupplierQuoteRequest` checks readiness, shortage, email/WhatsApp, duplicate, quality. It does not require `identityStatus = VERIFIED` or category approval.
- Auto-approve sourcing checks verified supplier + history, but manual approval/RFQ does not.

**Impact:** an unverified prospect can receive an RFQ and be treated as a source.

### C9. Learning is write-mostly

- Events and knowledge records are produced.
- `retrieveBusinessContext` has no production caller.
- Only product alias lookup and customer price history read knowledge.
- Status vocabulary is inconsistent (`APPROVED` not in the knowledge status union; schema default `INFERRED`).

**Impact:** the system does not yet "learn" in the sense of improving future extraction/pricing/sourcing decisions.

### C10. Documentation drift

Examples verified:

- `docs/LIMITATIONS.md` says "No purchase orders, payments or supplier commitments are created"; the code implements POs, acknowledgements, receipts, invoices and payments.
- `docs/ARCHITECTURE.md` starts with "Single organisation is assumed" and later adds multi-tenancy.
- `docs/MFBMT_DEEP_WORKFLOW_AUDIT.md` says provider rate cards and cost reservations are not implemented; the schema and research code now contain them.
- `docs/OWNER_WORKFLOW_GAP_AUDIT.md` is explicitly historical but easy to read as current.

**Impact:** operators and future agents cannot trust the docs as a capability inventory.

### C11. Counter and query drift

- `ownerWorkQueue` accepts `ACKNOWLEDGEMENT_RECEIVED`, a status not in the PO status comment; guards also accept it.
- Dashboard `shortLines` counts only a subset of sourcing statuses (C3).
- `procurementSummary` is consistent with line readiness in the enquiry screens, which is an improvement over the reported ENQ-2026-0062 counters.

### C12. Recent changes are uncommitted

The working tree contains the procurement packet, source-row migration (`20261210120000_procurement_source_rows`), new units/coverage/readiness modules and modified tests. The migration adds `sourceKey`, `retiredAt`, nullable quantity/unit and a unique index. Production deployment state is unknown.

---

## 4. Test cases A, B, C against the current code

### Test case A — ENQ-2026-0062 (Manual Valves)

The repository contains a sanitized fixture (`tests/fixtures/ogs-procurement.ts`) and a regression test (`tests/ogs-procurement-packet.test.ts`), not the original ENQ record. The test asserts:

- 19 MTO rows, exactly once, with `verification = []`.
- PDF headings, samples, correspondence and "Please…" text never become products.
- Gate valve: quantity calculated from `SUM(D3:F3)`, size `4in`, certification `MTC 3.2`, material `A351 CF8M`, standard enriched from page 2 and material validated.
- A conflicting wafer valve is flagged `technical_conflict:material`.
- A row with an unresolved formula has `quantity = null`.
- `316L`, `800#`, `4"`, `MTC 3.2` are not parsed as quantities/units.

This validates the intended fix at the deterministic-packet level. It does **not** prove the original 159-line failure is gone in production because:

1. The AI/legacy path can still add rows without structural verification.
2. The test fixture is sanitized, not the original workbook/PDF.
3. Email subject handling is asserted only through the fixture.

**Root causes addressed in code:** reference documents no longer produce rows; source keys make duplicate detection possible; units reject material tokens; sample/catalogue sheets are skipped; technical enrichment requires a unique tag.

**Residual risk:** keyword role classification, AI legacy rows, and documents whose demand table header does not match the expected aliases.

### Test case B — ENQ-2026-0061 (SS MATERIAL)

Evidence available: `tests/ss-material-ingestion.test.ts` references `C:/Users/mazee/Downloads/SS MATERIAL.xlsx`, an external path not present in the repository. The test is skipped at runtime if the file is absent. It asserts 47 rows, sizes preserved, fractional quantity, units, pipe category and provenance.

What the code now fixes:

- `finalizeItems(tableItems(...))` preserves each row and `sourceRef`.
- `procurementQuantity` rejects non-numeric quantity text.
- Pipe category resolution exists in catalog rules.
- `supplierSearchEligibility` derives shortage from requested quantity and stock, so a stored zero `quantityToSource` no longer renders "covered by stock".
- `tests/supplier-search-coverage.test.ts` encodes the exact 23 pcs / zero stock / Search suppliers case.

What remains unproven or conflicting:

- The original email instruction becoming a line: the current attachment path keeps correspondence out of demand, but the AI legacy path and message-only path can still produce a line from explicit body text. This is a policy decision (Q7).
- Size loss/`GR.` parsing: the deterministic row parser maps `size`, and normalisation handles grades, but the original workbook is not in the repo, so we cannot verify the exact cell was read.
- Auto-sourcing gap C1 means a positive shortage may still have no supplier job.
- Stock arithmetic is split (C6).

### Test case C — stock and supplier search

The current eligibility function prevents the exact displayed contradiction:

- With `requested = 23`, no compatible stock, `quantityFromStock = 0`, `stockMatchStatus = null`, `inventoryStatus = NONE`, `inventoryCoverage` returns `fromStock 0`, `toSource 23`, `covered false`.
- `showSearch` is true when readiness allows.
- The regression test asserts this and asserts "Covered by" is not rendered.

But the underlying records can still be inconsistent:

- `EnquiryItem.quantityToSource` is a stored field; older/seed rows can be `0` while `quantity` is `23`. The UI does not read it for this control, but other consumers might.
- `applyInventoryCheck` updates fields only for the checked line; reservations by other quotations change `quantityReserved` and therefore live coverage, not the stored `quantityFromStock`.
- There is no database constraint enforcing `allocated ≤ requested` or `shortage = requested − allocated`.

---

## 5. What is genuinely implemented

- Tenant-scoped schema with explicit `organizationId` on business models.
- Durable message intake with provider dedupe and excluded-contact handling.
- Document package with format detection, PDF text/OCR/vision paths, Excel/CSV/DOCX/ZIP handling, page/sheet/row provenance.
- Structural workbook reader with formulas, cached values, merged cells, hidden rows and header mapping.
- Packet role classifier (heuristic) and demand/reference separation.
- Deterministic row verification and technical evidence validation.
- Industrial spec and fastener schemas with deterministic matchers.
- Inventory matching, live coverage, reservations with row locks, stale-stock handling.
- Sourcing engine with adapters, coverage, offers, deep research, budgets and rate cards.
- Supplier RFQ drafting, quality checks, approval, outbound ledger, reminders.
- Supplier reply correlation and extraction into unverified offers.
- Costing/landed cost/ranking.
- Customer quotation draft, pricing rules, margin floor, approval, PDF, send.
- Customer acceptance comparison and idempotent sales orders.
- Supplier POs, approvals, acknowledgements, versions.
- Goods receipts, discrepancies, stock movements.
- Deliveries, invoices, payments, closure.
- Learning event outbox and knowledge records.
- Owner assistant with tool registry, validation, pending actions and audit.
- Durable background jobs, worker heartbeat, progress events.

## 6. What is missing or not wired

- Automatic sourcing after a fresh inventory check.
- One authoritative enquiry state machine.
- One sourcing-status vocabulary and one set of derived counters.
- One document-role taxonomy; section-level roles; production packet-level understanding.
- Source-row verification for AI/legacy lines.
- Customer reply/thread correlation to an existing enquiry.
- Supplier qualification and category approval.
- Reservation policy matching the stated lifecycle.
- General learning retrieval and consistent knowledge statuses.
- Database-enforced stock and financial invariants.
- Customer returns.
- Current, accurate capability documentation.
- A real golden corpus in the repository (the SS MATERIAL test depends on an external path).

---

## 7. Recommended change sequence

| Order | Change | Why | Risk if deferred |
|---|---|---|---|
| 1 | Derive and enqueue sourcing after inventory; one eligibility service | Closes the biggest business break | Enquiries silently never source |
| 2 | Replace `Enquiry.status` writes with derived/projection states | Removes contradictory UI | Wrong priorities, duplicate work |
| 3 | Unify sourcing statuses and dashboard/assistant queries | Counters must agree | Missed shortages and bulk actions |
| 4 | Unify document roles; wire or delete shadow module | One interpretation | Future divergence |
| 5 | Verify every persisted line against a source locator | Prevents fabricated/duplicate lines | 159-line repeats |
| 6 | Single live stock coverage used by UI and jobs | One stock truth | Contradictory stock displays |
| 7 | Supplier qualification gate | Commercial safety | Unqualified suppliers receive RFQs |
| 8 | Resolve reservation timing | Matches business policy | Quotes blocked or stock held wrongly |
| 9 | Reply/thread correlation | Continuity | Duplicate enquiries |
| 10 | Learning retrieval + status cleanup | Makes learning real | Knowledge is decorative |
| 11 | Golden corpus + E2E acceptance | Proof | Build success mistaken for correctness |

---

## 8. Verification status of this audit

- Source code, schema, migrations, tests and docs were inspected read-only.
- No test suite, build, database migration, provider call or browser run was performed for this document. Existing test comments were not treated as proof of current runtime behaviour.
- The working tree is uncommitted; `prisma/schema.prisma` and the new migration may not be applied in any deployed environment.
- The original ENQ-2026-0061/0062 records and source files are not in the repository. Conclusions about them are limited to the sanitized fixtures, regression tests and code paths; this is stated explicitly rather than presented as record-level proof.
