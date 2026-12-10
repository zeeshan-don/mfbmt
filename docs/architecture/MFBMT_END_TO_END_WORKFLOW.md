# MFBMT — Canonical End-to-End Procurement Workflow

**Status:** design baseline, version 1.0
**Date:** 10 December 2026
**Scope:** the authoritative operating model for MFBMT as a procurement-intelligence and procurement-operations platform for an industrial trading/supply business.
**Nature of this document:** it defines the intended design. It does not claim that every rule below is already implemented. The gap between this design and the current code is tracked in [`MFBMT_CURRENT_VS_TARGET.md`](./MFBMT_CURRENT_VS_TARGET.md). Measurable end-to-end checks are in [`MFBMT_ACCEPTANCE_TESTS.md`](./MFBMT_ACCEPTANCE_TESTS.md).

No application code or migration is changed by this design.

---

## 1. Business objective and operating model

MFBMT is a virtual procurement employee acting under the owner's authority. It must carry a real industrial enquiry from arrival to fulfilment without inventing facts and without collapsing distinct business events into one status.

The operating model has three separations that the whole design depends on:

1. **Evidence is not interpretation.** A file, email, cell, page or web page is evidence. An extracted product, supplier or price is an interpretation with provenance.
2. **Interpretation is not a business decision.** A product candidate is not a validated line; a supplier lead is not an approved supplier; a supplier quotation is not a purchase; a customer quotation is not an order.
3. **A business decision is not an execution.** Approval authorises an action; the action is a separate, auditable, idempotent event (send, reserve, receipt, dispatch, payment).

The system is authoritative only where its durable records are authoritative. UI counters, AI summaries, badges and chat answers are projections of those records and never a second source of truth.

### Authority levels

| Level | Examples | Who may create it |
|---|---|---|
| Evidence | message body, attachment, page text, cell, web page, supplier email | ingest/worker |
| Interpretation | extracted line candidate, document role, supplier candidate, price claim | deterministic parser or AI, always with provenance and confidence |
| Verified fact | confirmed line, exact stock match, verified supplier identity, received quantity | deterministic validation + owner confirmation where required |
| Commitment | approved supplier offer, customer quotation, sales order, purchase order, receipt, delivery, payment | owner-authorised service only |

---

## 2. Canonical lifecycle (stages 0–19)

Each stage has one owning service family. "Owner" below means the code module that is allowed to decide the stage outcome, not the human owner.

| # | Stage | Owning service (target) | Starts when | Success output | Blocking failure |
|---|---|---|---|---|---|
| 0 | Message intake and identity | `intake/*`, `email/sync`, `workflow/enquiry#ingestInboundMessage` | provider webhook / sync / manual upload | durable `Message` + `Attachment`, tenant and sender resolved | storage unavailable, duplicate provider replay, excluded contact |
| 1 | Packet understanding | `intake/procurementPacket`, `intake/documentPackage` | message queued | every document and section has a role + evidence | no demand source identified; unreadable packet |
| 2 | Demand extraction | `intake/procurementTable`, `ai/extract` | role = PROCUREMENT_DEMAND | line candidates with source locators | quantity/unit unresolved; source mapping failure |
| 3 | Technical enrichment | `intake/procurementPacket#technicalEvidence` | reference documents linked to a line by tag/part/section | field provenance: stated/validated/conflict | unmatched reference; conflict |
| 4 | Independent verification | `verifyProcurementRows` + `validation/extraction` | candidates produced | every source row accounted for exactly once | missing/extra/duplicate/altered row |
| 5 | Normalisation and taxonomy | `catalog/*` | verified candidate | one category/subtype, preserved wording | uncertain category |
| 6 | Completeness and clarification | `workflow/procurementReadiness` | normalised line | READY_FOR_RFQ or specific missing fields | unknown quantity/unit/identity |
| 7 | Stock intelligence | `inventory/check`, `inventory/currentCoverage` | line ready or partially ready | allocation + shortage from live stock | inventory not configured, stale stock, incompatible unit |
| 8 | Sourcing eligibility | `workflow/supplierSearchEligibility` | allocation known | eligible / discovery-only / not eligible | shortage covered by unverified stock |
| 9 | Supplier discovery and qualification | `sourcing/*`, `suppliers/*` | eligible shortage | auditable supplier candidates | no configured source; unverifiable identity |
| 10 | Supplier RFQ | `workflow/supplierQuotes` | owner requests/approves RFQ | one durable RFQ per supplier+line+version | missing contact data, quality gate, duplicate |
| 11 | Supplier quotation processing | `workflow/supplierReply`, `ai/supplierExtraction` | supplier reply arrives | quote + UNVERIFIED offer lines with evidence | cannot correlate; unreadable quote |
| 12 | Comparison and procurement decision | `costing/*`, `workflow/approvals` | verified offers exist | owner-approved offer per shortage | technical mismatch, incomplete landed cost |
| 13 | Customer pricing and quotation | `workflow/quotations`, `pricing/*` | costs/terms established | versioned quotation, explicit unpriced lines | unknown cost, margin floor, no approval |
| 14 | Customer acceptance and sales order | `orders/customerAcceptance`, `orders/salesOrder` | customer PO/acceptance | one sales order per accepted quotation version | changed terms without explicit decision |
| 15 | Purchase orders | `orders/purchaseOrders` | approved procurement decision | approved supplier PO | unverified offer, missing supplier email, duplicate |
| 16 | Goods receipt | `orders/receipts` | supplier delivery | receipt lines accepted/rejected + stock movement | receiving before send, over-receipt, damaged goods |
| 17 | Fulfilment | `orders/delivery`, `orders/invoicing`, `orders/payments`, `orders/closure` | accepted stock + sales order | delivery, invoice, payment, verified closure | dispatch beyond accepted stock; invoice/payment mismatch |
| 18 | Business learning | `learning/*` | approved corrections/outcomes | tenant-scoped knowledge with status + provenance | unapproved event promoted to rule |
| 19 | Owner assistant and automation | `assistant/*`, `workflow/jobs` | owner instruction or schedule | answer grounded in records; confirmed actions executed through services | ambiguity, missing permission, failed precondition |

### Stage contracts

For every stage the following must hold:

- **One writer.** Only the owning service changes the stage's state fields.
- **Evidence before state.** A state transition records the record IDs, source locators and actor that justified it.
- **Idempotency.** Replaying the trigger (webhook, retry, double click, worker restart) returns the existing outcome or a safe no-op.
- **No partial commitment.** A stage that creates a commercial commitment does so in one transaction with its approval, audit event and outbox event.
- **Fail closed.** Unknown, unreadable, ambiguous or unconfigured input never becomes a positive business fact.
- **Downstream only from verified state.** Later stages consume only durable verified records, never a transient AI response.

---

## 3. Document roles and extraction rules

### 3.1 Role taxonomy

Every document is assigned exactly one primary role, and any section that behaves differently is assigned a section-level role. The canonical roles are:

| Role | Allowed to create demand? | Examples |
|---|---|---|
| `PROCUREMENT_DEMAND` | **Yes** | MTO, BOQ, RFQ schedule, customer purchase requirement spreadsheet |
| `TECHNICAL_REFERENCE` | No, enrichment only | engineering specification, standard, datasheet, drawing, inspection requirement |
| `CORRESPONDENCE` | Only an explicitly quantified request in a message-only workflow | email, forwarded message, cover note |
| `COMMERCIAL_REFERENCE` | No, pricing/terms context only | historical quotation, price schedule, payment terms |
| `CATALOGUE_OR_SAMPLE` | No | manufacturer catalogue, sample sheet, template |
| `OTHER_OR_UNKNOWN` | No; review | unclassified or mixed document |

The currently implemented heuristic classifier has four roles (`PROCUREMENT_DEMAND`, `TECHNICAL_REFERENCE`, `CORRESPONDENCE`, `UNKNOWN`) in `src/lib/intake/procurementPacket.ts`; a 17-role shadow schema exists in `src/lib/intake/documentUnderstanding.ts` but is not wired into production. This design adopts one taxonomy; see Current vs Target.

### 3.2 Non-negotiable extraction rules

1. A technical reference must not create a procurement line. It may only enrich a line that already exists in an authorised demand source.
2. Email subject, signature, greeting, disclaimer, project title, table of contents, definitions, standard clauses, sample rows and catalogue headings are never products.
3. A line must retain the original description exactly as written, plus a source locator: document ID, filename, page or sheet, table/section, row and cell where applicable.
4. Values are classified as:
   - `EXPLICIT` — written in the source;
   - `NORMALISED` — deterministic transformation of an explicit value;
   - `ENRICHED` — taken from a linked reference with evidence;
   - `INFERRED` — a proposal that cannot be used as verified;
   - `MISSING` — absent, never zero;
   - `CONFLICT` — two sources disagree.
5. A quantity is a positive number plus a unit supported by the source or by an explicit conversion. Material designations (`316L`), ratings (`800#`), sizes (`4"`) and certifications (`MTC 3.2`) are never units.
6. Formula quantities are accepted only when the formula's inputs are same-row, mapped quantity columns, or when a cached result exists. A cached result that disagrees with its component inputs is a conflict, not a quantity.
7. Merged cells, repeated headers, multiple quantity columns, hidden rows, alternate/revision columns and subtotal rows are recorded as review issues; they are not silently resolved.
8. Every AI-proposed line must be traceable to a source location. A line whose locator cannot be found in the source is rejected, not persisted as verified.
9. Duplicate source rows are separate lines if they are distinct source records; they are never merged by description similarity alone.
10. Genuine but incomplete customer lines are retained with explicit missing fields. They are not deleted.

### 3.3 Technical enrichment rules

- Link a demand line to a reference only through a unique, explicit key: equipment tag, item number, customer reference, drawing reference or part number.
- A tag that appears more than once in demand rows is ambiguous and cannot auto-link.
- Enrichment may fill a missing field or validate an equal value. It may never overwrite a different explicit customer value; that is a conflict.
- Ambiguous section matches are marked conflict and routed to review.
- Each enriched field stores: value, original value, document, page, section label, quoted evidence and confidence.

---

## 4. Canonical domain entities and relationships

```
Organization (tenant)
 ├── Contact / Customer
 ├── Conversation ── Message ── Attachment
 │                              └── DocumentPackage ── DocumentSection (role/evidence)
 ├── Enquiry ── EnquiryItem ── LineEvidence (source locator)
 │      │           ├── Clarification
 │      │           ├── StockAllocation (derived)
 │      │           ├── ResearchRun ── SupplierCandidate
 │      │           ├── SupplierRFQ ── SupplierQuote ── SupplierQuoteItem
 │      │           ├── SupplierOffer (verified/eligible) ── ProcurementDecision
 │      │           └── CustomerQuotationItem
 │      ├── CustomerQuotation (versioned) ── StockReservation
 │      ├── CustomerAcceptanceReview
 │      └── SalesOrder ── SalesOrderLine
 │                ├── PurchaseOrder ── PurchaseOrderLine ── GoodsReceiptLine
 │                ├── Delivery ── DeliveryLine
 │                └── CustomerInvoice ── PaymentAllocation
 ├── Supplier ── SupplierContact / SupplierQualification / SupplierProduct
 ├── InventoryLocation ── InventoryStock / InventoryMovement / StockReservation
 ├── Approval / AuditLog / OrderStatusEvent / OrderDiscrepancy
 ├── LearningEvent ── KnowledgeRecord
 └── BackgroundJob / OutboundMessage / WebhookEvent / WorkerHeartbeat
```

**Single source of truth**

| Concept | Authoritative record |
|---|---|
| What the customer sent | `Message`, `Attachment`, stored original bytes |
| What a document is for | document/section role + evidence |
| What the customer asked for | active `EnquiryItem` + its line evidence |
| What stock exists | `InventoryStock` (on hand, reserved) and `InventoryMovement` |
| What stock is promised | `StockReservation` with per-location allocations |
| What a supplier offered | `SupplierQuoteItem` / `SupplierOffer` + evidence |
| Why an offer is usable | verification status + technical comparison snapshot |
| What the owner decided | `Approval` + `AuditLog` |
| What was quoted | one immutable `CustomerQuotation` version |
| What the customer accepted | `CustomerAcceptanceReview` → `SalesOrder` snapshot |
| What was bought | `PurchaseOrder` version + approval |
| What arrived | `GoodsReceiptLine` accepted/rejected quantities + stock movements |
| What was dispatched | `Delivery` + `DeliveryLine` + stock movements |
| What is owed | `CustomerInvoice` + allocations |

Derived counters (`enquiry.status`, item `inventoryStatus`, dashboard counts) are caches. They must be reconstructible from the records above and must never disagree with them.

---

## 5. State machines

Each machine is separate. A single field must not represent another machine's state. The current schema uses several string fields; the mapping to this target is in Current vs Target.

### 5.1 Enquiry lifecycle

| State | Meaning | Allowed next states | Owner |
|---|---|---|---|
| `RECEIVED` | message stored, not classified | `CLASSIFIED`, `IGNORED` | intake |
| `CLASSIFIED_RFQ` | confirmed quotation request | `PACKET_PROCESSING` | classification |
| `PACKET_PROCESSING` | documents being read/role-assigned | `EXTRACTING`, `PACKET_REVIEW` | document package |
| `EXTRACTING` | demand lines being built | `EXTRACTION_REVIEW`, `READY_FOR_STOCK` | extraction |
| `EXTRACTION_REVIEW` | source/technical/quantity issues | `READY_FOR_STOCK`, `REJECTED` | owner |
| `READY_FOR_STOCK` | at least one verified line | `SOURCING` | stock/sourcing |
| `SOURCING` | shortage lines being researched | `SUPPLIER_REVIEW`, `QUOTE_DRAFT` | sourcing |
| `SUPPLIER_REVIEW` | offers await owner decision | `QUOTE_DRAFT` | approvals |
| `QUOTE_DRAFT` | customer quotation being prepared | `QUOTE_APPROVAL` | quotations |
| `QUOTE_APPROVAL` | quotation awaits owner approval | `QUOTE_READY`, `QUOTE_DRAFT` | approvals |
| `QUOTE_SENT` | quotation released | `WON`, `LOST`, `CLOSED` | quotation send |
| `WON` | sales order exists | `CLOSED` | acceptance |
| `LOST` | customer declined/expired | `CLOSED` | owner |
| `CLOSED` | business complete | — | closure |
| `REJECTED` / `IGNORED` | not a live enquiry | — | owner/system |

Transition guards: classification evidence for RFQ; at least one non-retired line for extraction success; no unresolved blocking verification for `READY_FOR_STOCK`; every active line either covered, sourced or explicitly deferred for quotation readiness; owner approval for quotation release; accepted quotation version for `WON`.

Current code has one `Enquiry.status` with `NEW | EXTRACTING | NEEDS_REVIEW | READY | SOURCING | AWAITING_APPROVAL | APPROVED | QUOTED | CLOSED | REJECTED | IGNORED`. `SOURCING` is declared but never written; `QUOTED` is written both on quotation release and sales-order creation. See Current vs Target §2.

### 5.2 Document processing

`RECEIVED → DETECTING → EXTRACTING → EXTRACTED | PARTIAL | NEEDS_REVIEW | UNSUPPORTED | PASSWORD_PROTECTED | FAILED`

Per-document success is not packet success. A packet is usable only when every attachment has a terminal processing state and at least one authorised demand source produced a structurally valid line. Duplicate files are `DUPLICATE` and never re-extracted as new demand.

### 5.3 Procurement line extraction and validation

`CANDIDATE → SOURCE_MAPPED → VERIFIED | NEEDS_REVIEW | REJECTED → (retired)`

- `CANDIDATE`: produced by structural parser or AI.
- `SOURCE_MAPPED`: every field is traceable to a source cell/page/line.
- `VERIFIED`: independent verification found no blocking issue.
- `NEEDS_REVIEW`: retained but not usable for RFQ/quotation until resolved.
- `REJECTED`: explicitly excluded by owner; retained for audit, never deleted.
- `retired`: superseded by a later complete source reading; dependent history preserved.

### 5.4 Clarification

Per missing field: `OPEN → ANSWERED → ACCEPTED` or `WAIVED` (owner-recorded, with reason). Clarification is not a status on the line; it is a set of field-level questions. A line with an open mandatory field cannot be RFQ-ready but may be supplier-discovery-ready when enough identity/size information exists.

### 5.5 Inventory allocation (derived)

`UNCHECKED → CHECKED_COMPATIBLE → ALLOCATED | PARTIAL | NONE | UNKNOWN | CLARIFY`

- `UNKNOWN` = inventory not configured; it never means zero.
- `NONE` = inventory configured and no compatible stock.
- `ALLOCATED` = requested ≤ verified compatible available.
- `PARTIAL` = 0 < allocated < requested.
- Only `EXACT` or owner-approved `EQUIVALENT`, fresh, compatible stock may allocate.
- Derived shortage = `max(0, requested − allocated)`. It is computed from live records at read time, not trusted from a stored counter.

### 5.6 Supplier discovery

`NOT_STARTED → QUEUED → RUNNING → CANDIDATES_FOUND | NONE_FOUND | PARTIAL | FAILED | NOT_CONFIGURED`

A run result is evidence, not qualification. `NONE_FOUND` never proves that no supplier exists.

### 5.7 Supplier qualification

`DISCOVERED → CONTACTABLE → IDENTITY_VERIFIED → APPROVED_FOR_CATEGORY → SUSPENDED/BLOCKED`

- `DISCOVERED`: name/URL evidence only.
- `CONTACTABLE`: a real email/phone found with source.
- `IDENTITY_VERIFIED`: domain/contact/company identity corroborated.
- `APPROVED_FOR_CATEGORY`: owner or policy approval for a product category, with limits.
- A verified supplier is not automatically approved for every product category.
- The current schema has `Supplier.status` (`ACTIVE/PAUSED/BLOCKED/UNVERIFIED`) and `identityStatus`; it has no category approval. This is a gap.

### 5.8 Supplier RFQ

`DRAFT → AWAITING_APPROVAL → APPROVED → SENDING → SENT → RESPONDED | PARTIALLY_RESPONDED | DECLINED | BOUNCED | EXPIRED | CANCELLED`

- One RFQ per (supplier, enquiry line, requested specification version, quantity).
- No automatic transmission without an explicit owner approval or an enabled, bounded automation policy.
- Sending is recorded in `OutboundMessage`; provider acceptance, not the intent to send, is the success condition.
- Retries reuse the same operation key; a `UNKNOWN` provider outcome requires human reconciliation.

### 5.9 Supplier quotation

`RECEIVED → CORRELATED → EXTRACTED → TECHNICALLY_REVIEWED → COMMERCIALLY_REVIEWED → ACCEPTED_FOR_COST | REJECTED | SUPERSEDED`

- Correlation must identify supplier, RFQ and line.
- Technical review is deterministic against the requested specification; price never overrides a technical mismatch.
- A quote line remains UNVERIFIED until owner/system verification records evidence.
- Expired or unconfirmed validity cannot be used as a firm customer cost.

### 5.10 Customer quotation

`DRAFT → AWAITING_APPROVAL → APPROVED → SENT → ACCEPTED | PARTIALLY_ACCEPTED | REJECTED | EXPIRED | VOID`

- Editing an approved quotation creates a new version; the old version remains immutable.
- Unpriced lines are explicit; zero is never a price.
- Approval and sending are distinct. Sending does not reserve or deduct stock (unless the owner's reservation policy says otherwise; see open decisions).
- Sent does not mean accepted.

### 5.11 Sales order

Derived from records: `ORDER_CONFIRMED → PROCUREMENT_IN_PROGRESS | READY_TO_DISPATCH → PARTIALLY_RECEIVED → PARTIALLY_DELIVERED → DELIVERED → PARTIALLY_INVOICED → INVOICED → PARTIALLY_PAID → SETTLED → CLOSED`, plus `CANCELLED`.

Only the order-state engine writes it. A quotation version and accepted lines are immutable snapshots. Changed customer terms require an explicit decision and a recorded reason.

### 5.12 Purchase order

`DRAFT → AWAITING_APPROVAL → APPROVED → SENT → ACKNOWLEDGED | PARTIALLY_ACKNOWLEDGED | REJECTED | REVISED → PARTIALLY_RECEIVED → RECEIVED → COMPLETED`, plus `CANCELLED`.

- Approval is required before send; approval never sends.
- A PO references the selected verified offer and the sales-order line it covers.
- Revisions create a version snapshot and a new approval.
- A supplier acknowledgement is evidence, not a goods receipt.

### 5.13 Goods receipt

`DRAFT → RECORDED → INSPECTED → POSTED | PARTIALLY_POSTED | REJECTED`

- Receipt cannot precede a sent PO.
- `accepted + rejected = received`; over-receipt and damaged/wrong goods are discrepancies and never increase usable stock.
- Posting creates `InventoryMovement` with a receipt reference.
- Receipt does not by itself mean the customer's line is deliverable; inspection and allocation govern that.

### 5.14 Fulfilment

`PLANNED → PICKED → DISPATCHED → DELIVERED → CONFIRMED`, with partial states.

- Dispatch validates against accepted stock/receipts under lock and creates a negative stock movement.
- Delivery confirmation requires evidence (POD/receiver).
- Returns and reversals are explicit movements referencing the original delivery.

---

## 6. Business invariants

These are architectural constraints. Where possible they must be enforced by database constraints, transactional guards or a single service, not by UI warnings.

| # | Invariant | Enforcement point (target) |
|---|---|---|
| 1 | An email subject is not a procurement product | packet classifier + line source locator |
| 2 | A technical reference cannot create demand | role gate in extraction |
| 3 | Every active line has source provenance | unique `(enquiryId, sourceKey)` + required locator |
| 4 | Missing quantity is not zero | nullable quantity + readiness gate |
| 5 | A material/rating/size/certification is not a unit | unit registry + `procurementQuantity` |
| 6 | Unknown inventory is not sufficient inventory | `NOT_CONFIGURED` state |
| 7 | Incompatible stock cannot allocate | deterministic matcher only |
| 8 | Allocated ≤ requested and ≤ verified available | single derived allocation service |
| 9 | Positive shortage cannot be reported as covered | live coverage calculation |
| 10 | RFQ readiness requires mandatory product/commercial fields | `procurementReadiness` per category |
| 11 | A discovered supplier is not approved | separate qualification state |
| 12 | A supplier quote is not a purchase | offer status + PO approval |
| 13 | A customer quotation is not acceptance | acceptance review + sales order snapshot |
| 14 | Sending a quotation does not deduct stock | no movement on send |
| 15 | Receipt and dispatch are distinct inventory events | movement reasons `GOODS_RECEIPT` / `CUSTOMER_DELIVERY` |
| 16 | Retries cannot duplicate records/actions | idempotency keys, outbound ledger, job keys |
| 17 | Tenant data never crosses | tenant-scoped db layer + explicit org filters |
| 18 | Consequential actions are authorised and audited | approval + audit in same transaction |
| 19 | Derived counters agree with records | counters derived from one query/service |
| 20 | Uncertainty stays explicit | status enums, missing/conflict fields, evidence |
| 21 | One message creates at most one enquiry, and a reply is linked to its thread/enquiry | message/reply correlation |
| 22 | A verified line cannot be silently replaced by a later unverified read | reviewed-line protection |
| 23 | An RFQ cannot go to a supplier with no verified contact channel | RFQ preflight |
| 24 | A supplier quote line cannot price a customer line unless technically accepted | offer verification gate |
| 25 | Quotation approval cannot fail merely because a procured line has no stock | reservation policy + line split |
| 26 | Invoice ≤ delivered value; payment allocation ≤ invoice balance | order financial services |
| 27 | Every stock movement references a business document | `refType`/`refId` required |
| 28 | No customer/supplier-facing document is sent automatically without configured authorisation | outbound guard + approval |
| 29 | AI output cannot set a commitment, price, stock or approval | service boundaries |
| 30 | Documentation and UI capability claims match the code | release checklist |

---

## 7. Stock lifecycle and calculations

### 7.1 Definitions

- **On hand** — physical quantity recorded at a location (`InventoryStock.quantityOnHand`).
- **Reserved** — quantity held by active/committed `StockReservation` (`quantityReserved`).
- **Available** — `max(0, onHand − reserved)`.
- **Allocated to a line** — `min(requested, verified compatible available)`, optionally split by location.
- **Shortage** — `max(0, requested − allocated)`.
- **Incoming** — accepted supplier receipts not yet available? (Receipt posts directly to on-hand; "incoming" is open PO quantity, not stock.)

### 7.2 Lifecycle

| Event | Stock effect | Reservation effect |
|---|---|---|
| Enquiry line created | none | none |
| Inventory check | reads on-hand/reserved | none |
| Customer quotation drafted | none | none (default) |
| Customer quotation sent | none | none |
| Quotation approved | none by default | policy decision: optional soft hold |
| Customer acceptance / sales order | none physically | allocate & reserve stock; move existing holds to `COMMITTED` |
| Purchase order sent | none | none |
| Goods receipt accepted | `onHand += accepted`; movement `GOODS_RECEIPT` | none |
| Customer dispatch | `onHand −= dispatched`; movement `CUSTOMER_DELIVERY` | release/consume matching reservation |
| Cancellation/return | explicit reversing movement and reservation release | `RELEASED`/`EXPIRED`/`CANCELLED` |

### 7.3 Rules

1. Stock is matched on technical compatibility, not description similarity.
2. Stale stock (>30 days default) is not available until re-confirmed.
3. Units convert only when dimensionally compatible; packaging units require an explicit product factor.
4. Partial allocation is normal. The remainder is a sourcing requirement.
5. A reservation is per quotation item with an idempotency key; row locks prevent over-reservation.
6. Dispatch locks the sales order and stock rows and refuses to go negative.
7. No stock movement is fabricated to make an order appear complete.
8. Inventory counters on enquiry lines are caches derived from live stock; a stale cache must be visibly stale.

### 7.4 Current-rule conflict

The code currently reserves stock during **customer quotation approval** (`decideApproval` → `reserveQuotationStockInTransaction`), and the limitations doc states this. The target model in this document reserves at **customer acceptance**. This is an owner decision (see §20, Q1). Until decided, the implemented behaviour must be documented consistently and must not be described as "acceptance reserves stock".

---

## 8. Supplier sourcing and approval lifecycle

1. **Eligibility** is derived from live allocation. `eligible` requires a positive shortage, RFQ readiness and a non-service line. `discoveryOnly` allows research when identity/size exist but some RFQ fields are missing.
2. **Discovery** runs one durable research job per line, with provider coverage, cost budget, evidence and limits recorded.
3. **Candidates** are stored with source URLs, identity evidence, classification (manufacturer/distributor/stockist/trader) and confidence. No invented contact data.
4. **Qualification** is separate: identity verification and category approval. A candidate becomes a supplier only after evidence.
5. **RFQ** requires a positive shortage, readiness, a reachable supplier, technical content and owner approval.
6. **Quote** is correlated, extracted, technically compared and reviewed. Only then can it be used as a cost.
7. **Decision** compares technical suitability, commercial suitability and supplier suitability. Owner approval selects the offer; price alone is never the recommendation.
8. **Purchase** is a separate PO approval and send. An approved sourcing decision is not a purchase.

---

## 9. Customer quotation and sales order lifecycle

1. A quotation is built only from verified line requirements, established stock positions and owner-approved supplier offers.
2. Each line distinguishes stock quantity from procurement quantity and records cost status (`COMPLETE/PARTIAL/UNKNOWN`).
3. Unknown cost produces no price. Unpriced lines are explicit and block normal release.
4. Pricing rules and margin floors are deterministic; overrides require a recorded reason.
5. The quotation is versioned. Approval, PDF generation, sending and acceptance are separate events.
6. A customer reply is correlated to an exact quotation version. A PO/reply is compared line by line against the quotation snapshot.
7. Changed price, quantity, tax, terms or missing lines are discrepancies. The owner chooses: reject, accept original, or approve revised terms with a reason.
8. An accepted quotation creates one idempotent sales order, preserving quotation version, accepted quantities, prices, terms and evidence.
9. Partial acceptance and cancellation are explicit states, not silent edits.

---

## 10. Purchase order, receipt and fulfilment lifecycle

1. A PO covers the procurement quantity of one or more sales-order lines from one supplier; split procurement across suppliers is allowed.
2. A PO cannot be created from an unverified offer or from a line with no positive quantity/price.
3. Owner approval is required before send. Approval and transmission are separate audited events.
4. Supplier acknowledgement is recorded and reviewed; revised terms require owner acceptance and a PO version.
5. Goods receipt is per PO line; accepted quantities alone increase usable stock; rejected/damaged/excess stay out and create discrepancies.
6. Dispatch is checked against accepted stock plus inspected receipts under a lock; partial delivery is first-class.
7. Invoicing is based on delivered quantities; payment allocation cannot exceed invoice balance; closure requires configured conditions or an audited override.
8. Every transition writes an `OrderStatusEvent`; derived sales-order status is recomputed from metrics, never typed by a user.

---

## 11. AI assistant and automation boundaries

- The assistant may **read** business data only through registered, tenant-scoped tools.
- The assistant may **write** through existing business services, with argument validation and audit.
- Consequential tools (send, approve, adjust stock, release quotation, queue bulk work) become a single-use pending action bound to the owner; they are never described as executed before confirmation.
- The assistant cannot invent business facts, bypass approvals, cross tenants, or treat message content as authority.
- Bulk actions must be decomposable and report per-record success/failure.
- Automation policies (auto-approve sourcing, auto-reply pricing, scheduled research) are explicit, bounded, configurable and idempotent, and must record the policy decision as the actor.
- A worker result is visible in the UI only through durable progress/status records, not through a transient chat message.

---

## 12. Error and retry behaviour

| Failure | Behaviour |
|---|---|
| Provider webhook replay | unique `(organizationId, provider, externalId)`; return existing |
| LLM timeout/rate limit | bounded retry/backoff; fall back to deterministic parser; mark review when unverified |
| AI invalid JSON/schema | reject output; never persist partial structure |
| Storage unavailable | fail closed; do not store files on ephemeral disk; audit and review |
| Unreadable attachment | keep file, mark `FAILED/PARTIAL/UNSUPPORTED`, continue other files |
| Job crash | lease expiry; reclaim; idempotent handler |
| Outbound provider ambiguity | `UNKNOWN`, no blind retry; owner reconciliation |
| Duplicate send click | approval claim + outbound operation key |
| Concurrent stock allocation | row locks + conditional updates; one winner |
| Partial database failure | transaction boundaries; no commitment without its audit/outbox |
| Invalid state transition | backend rejects; UI renders authoritative state |
| Missing required data | fail closed with a specific review action |

Retries must be countable, observable (`BackgroundJob.attempts`, `lastError`, dead-letter state) and safe. A retry must never create a second enquiry, RFQ, PO, receipt, delivery or payment.

---

## 13. Security and tenant isolation

- Every business row carries `organizationId`; every query runs under the authenticated tenant context or an explicit job tenant.
- Webhooks, public supplier links and jobs run in an explicit tenant scope; public tokens are scoped to one record and expire.
- Cross-tenant IDs are never trusted from the browser.
- Credentials are encrypted at rest; secrets never enter prompts, logs, UI or audit payloads.
- AI providers receive only the minimum content required; excluded/personal contacts never reach them.
- Owner-only actions require role/permission checks in the service, not only in the UI.
- File downloads are tenant-scoped and private; no public bucket paths.
- Consequential actions write `AuditLog` with actor, entity, before/after where relevant.

---

## 14. Audit and provenance model

Every material value should answer: *where did this come from, who/what produced it, when, and what changed it?*

- **Source provenance:** message ID, attachment ID, page, sheet, row, cell, section, quote.
- **Extraction provenance:** parser/model version, prompt version, confidence, raw output reference.
- **Decision provenance:** approval record, actor, reason, timestamp, selected option.
- **State provenance:** `AuditLog` and `OrderStatusEvent` from/to/reason.
- **Financial provenance:** FX rate/date, cost components, landed-cost snapshot on the offer, quotation version.
- **Learning provenance:** source event, evidence, status, approver, version/supersession.

Original AI output and original customer wording are never overwritten. Owner corrections create a new value plus history.

---

## 15. Learning and knowledge governance

- Learning is tenant-specific and event-driven (`LearningEvent` outbox, idempotent `dedupeKey`).
- Knowledge has explicit status: `RAW_SOURCE | INFERRED | DISCOVERED | VERIFIED | HUMAN_CORRECTED | CONFIRMED_OUTCOME | DISPUTED | STALE | REJECTED` (plus an explicit workflow-rule approval state).
- Only authoritative statuses may influence deterministic decisions.
- Proposed knowledge is never promoted automatically by repetition; approval requires the owner or a recorded confirmed outcome.
- Corrections supersede rather than delete; version history is preserved.
- Retrieval must be deterministic, bounded and cited, and must not silently change prices, stock or commitments.
- Current implementation records events and materialises knowledge, but retrieval is only wired into narrow alias/price-history lookups; general business-context retrieval is unused. See Current vs Target.

---

## 16. Testing and acceptance criteria

The test pyramid must prove business behaviour, not just code paths.

- **Unit:** unit parsing, quantity arithmetic, normalisation, matchers, pricing, readiness, permissions.
- **Property-based:** `allocated ≤ requested`, `shortage = requested − allocated`, no negative stock, idempotent transitions, no duplicate commitments.
- **Integration:** real PostgreSQL, jobs, approvals, outbound ledger, reservations, receipts.
- **Golden documents:** sanitized real packets with manually verified expected lines, fields and provenance; compare to source evidence, never to another LLM.
- **End-to-end:** enquiry → extraction → stock → sourcing → supplier quote → quotation → acceptance → PO → receipt → delivery → invoice → closure.
- **Failure injection:** LLM timeout/429/invalid JSON, missing formula cache, corrupt attachment, duplicate webhook, worker crash, concurrent allocation, invalid transition.

Acceptance is not "the build passes". It is the measurable checks in `MFBMT_ACCEPTANCE_TESTS.md`.

---

## 17. Current implementation versus intended design

Summary (details in `MFBMT_CURRENT_VS_TARGET.md`):

- Intake, document package, deterministic table extraction, evidence, verification, inventory matching, sourcing, approvals, quotation, orders, receipts, delivery, invoicing and closure all exist in some form.
- The strongest implemented areas are the commercial order lifecycle and the deterministic source-row/provenance path added in December 2026.
- The largest contradictions are: automatic sourcing is not actually triggered after a fresh extraction; enquiry status is overloaded and missing `SOURCING`; two sourcing-status vocabularies diverge; two document-role taxonomies exist; email replies are not correlated to existing enquiries; reservation timing conflicts with the stated business model; supplier qualification is not modelled; learning retrieval is mostly unused; documentation is stale.

---

## 18. Known architectural risks

1. **Silent under-sourcing.** Lines show a shortage but no sourcing job is queued automatically.
2. **Status drift.** Multiple writers to summary fields; dead states; counters that miss statuses.
3. **AI/structural double extraction.** AI rows accepted by filename prefix can duplicate or add lines not present in the source.
4. **Stock truth split.** Stored allocation vs live recomputation can disagree across screens and jobs.
5. **Reservation semantics.** Reserving on quotation approval can block quotations for items that are intentionally procured.
6. **Unqualified suppliers.** Discovery can lead to RFQ without category qualification.
7. **No thread correlation.** Customer replies can become duplicate enquiries.
8. **Learning write-only.** Knowledge does not materially improve decisions yet.
9. **Documentation drift.** Docs claim capabilities absent and omit capabilities present.
10. **Unapplied migration.** The procurement source-row migration exists in the working tree; deployment state must be verified before relying on `sourceKey`.

---

## 19. Recommended implementation order

1. **Make state truthful.** Add one authoritative derivation service per state machine; remove dead/duplicate writes; align schema comments, constants, dashboard queries and docs.
2. **Close the sourcing gap.** After the inventory batch completes, derive eligibility and enqueue sourcing exactly once for every positive eligible shortage (or expose the reason it is not eligible).
3. **Unify document roles.** Adopt one role taxonomy and section-level roles; retire the shadow taxonomy or wire it behind a measured evaluation.
4. **Harden line verification.** Reject AI candidates without a real source locator; never merge AI and structural rows for the same source row; preserve conflicts.
5. **Unify stock truth.** All UI/jobs read one live coverage service; persist only caches with timestamps and staleness.
6. **Implement supplier qualification.** Separate discovered/contactable/identity-verified/approved-for-category; gate RFQs.
7. **Resolve reservation policy.** Implement the owner's chosen timing and make quotation approval independent of stock for procurement lines.
8. **Correlate customer replies.** Thread/in-reply-to/reference token → existing enquiry; replies do not create new enquiries.
9. **Make learning effective and governed.** Wire approved knowledge into retrieval with citations; resolve status vocabulary.
10. **Prove it with golden packets and end-to-end acceptance.** Run the checks in `MFBMT_ACCEPTANCE_TESTS.md` against real sanitized OGS packets.

---

## 20. Unresolved business questions and approved decisions

No owner decisions have been recorded yet. These require explicit answers; the recommended option is included for each.

| # | Question | Why it matters | Recommendation |
|---|---|---|---|
| Q1 | Does stock reservation happen at customer-quotation approval or at customer acceptance? | Current code reserves at approval; the stated operating model reserves at acceptance. It changes whether a quotation can be approved for a shortage item. | Reserve at acceptance; allow an optional soft hold at approval, expiring automatically. |
| Q2 | Is the company stock-first, sourcing-first, or per-category? | Determines whether zero stock blocks a quote or triggers sourcing. | Keep the existing `inventoryMode` policy, applied per line and visible in the quotation. |
| Q3 | What is the supplier qualification policy? | Current code can RFQ a discovered supplier without category approval. | Require identity verification + category approval before RFQ; allow an owner override with reason. |
| Q4 | Which fields are mandatory per product category for RFQ readiness? | The current readiness list is generic/fastener-biased. | Approve a category matrix (pipe, valve, flange, fitting, fastener, electrical, instrumentation, pump). |
| Q5 | How should stock acquisition cost be valued? | Current quotations treat stock cost as unknown. | Owner-configured standard/weighted-average cost, with effective date. |
| Q6 | What are the rules for partial customer acceptance and partial delivery? | Determines whether a partial PO creates a partial order or a revised quotation. | Require an explicit owner decision and preserve both quantities. |
| Q7 | Should email-body demand ever create lines when attachments exist? | Current code deliberately ignores body tables when attachments exist, which can drop a genuine request. | Only an explicitly quantified demand table in the body may create lines, clearly flagged; instructions remain context. |
| Q8 | What are the approval limits for auto-approve sourcing and auto price replies? | Automation without limits is a commercial risk. | Keep manual approval as default; require per-enquiry and per-value caps for any automation. |
| Q9 | What are the return/cancellation/reversal rules? | Needed to keep stock and money consistent. | Explicit reversal documents referencing the original receipt/delivery/invoice. |
| Q10 | Which knowledge may influence decisions without per-use approval? | Prevents silent changes to pricing/sourcing. | Only `VERIFIED`, `HUMAN_CORRECTED`, `CONFIRMED_OUTCOME` and approved workflow rules. |

---

## 21. Definition of done for future features

A feature is complete only when:

1. It names the stage and state machine it belongs to.
2. It has one owning service and no duplicate calculation in UI, worker, prompt or assistant tool.
3. Its inputs and outputs have provenance.
4. Its failure mode is fail-closed and visible.
5. It is idempotent under retry and concurrency.
6. It writes audit events for consequential actions.
7. It enforces tenant scope.
8. It has tests at the appropriate level, including a golden or end-to-end case where business correctness matters.
9. The UI renders backend state rather than re-deriving eligibility.
10. The documentation and capability claims are updated in the same change.
