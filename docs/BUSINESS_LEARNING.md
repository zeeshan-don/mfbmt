# Business Learning Engine

How MFBMT turns completed work into durable business knowledge — and what it
deliberately refuses to learn.

## Architecture in one picture

```
business write ──tx──> LearningEvent (outbox)      ← atomic, idempotent, append-only
                                  │
                     DRAIN_LEARNING job (retryable, bounded)
                                  │
                  deterministic rules  →  KnowledgeRecord (versioned, trust-ranked)
                                  │
                        retrieveBusinessContext (bounded, per enquiry)
                                  │
                          decideAutomation (policy)
```

* **The event log is the outbox.** Events are written inside the same transaction
  as the business change, so a crash cannot lose one and a learning failure
  cannot roll the business change back.
* **Materialisation is asynchronous and retryable.** `DRAIN_LEARNING` is a normal
  background job (database queue, lease, attempts) enqueued every five minutes per
  tenant. A failed event increments `attempts`, is retried after a 60 s backoff and
  stops after 5 attempts, staying visible as `FAILED`.
* **Knowledge is never overwritten.** Same identity + different value = a new
  version; the old row is kept and pointed at its successor.
* **No AI in the learning path.** Rules, retrieval and policy are deterministic.
  Retrieval issues zero AI calls.

## Event coverage matrix

Trust column: what a processed event can produce. "Event-only" means recorded and
visible on the dashboard, but intentionally not turned into knowledge.

| Event | Recorded by | Rule | Knowledge produced | Trust | Notes |
| --- | --- | --- | --- | --- | --- |
| `PRODUCT_CORRECTED` | `itemEdit.updateEnquiryItemValues` (in tx) | `applyProductCorrection` | `PRODUCT_ALIAS` (both directions), `PRODUCT_SPEC` per corrected field | `HUMAN_CORRECTED` | Original extraction kept in `EnquiryItem.extractedJson`; previous value kept in `originalValueJson`. |
| `SUPPLIER_DISCOVERED` | sourcing discovery (event producer), audit bridge | `applySupplierDiscovered` | `SUPPLIER_CAPABILITY` | `DISCOVERED` | Discovery is a candidate, never capability proof. |
| `SUPPLIER_QUOTED` | quotation receipt | `applySupplierQuoted` | `SUPPLIER_OBSERVATION` (`quoted`) | `RAW_SOURCE` | Proves a supplier quoted; not price, lead time or reliability. |
| `SUPPLIER_SELECTED` | `approvals` SOURCING approve (in tx) | `applySupplierSelected` | `SUPPLIER_OBSERVATION` (`selected`) | `HUMAN_CORRECTED` | A selection is not a delivery. |
| `SUPPLIER_REJECTED` | `approvals` SOURCING reject (in tx) | `applySupplierRejected` | `SUPPLIER_EXCLUDED` | `HUMAN_CORRECTED` | Exclusion blocks the supplier in the policy. |
| `DELIVERY_PROVED` | `delivery.recordProofOfDelivery` (in tx) | `applyDeliveryProved` | `SUPPLIER_OBSERVATION` (`delivered`) | `CONFIRMED_OUTCOME` | Only a recorded POD becomes an outcome; supplier attached only when the line has an approved offer. |
| `BUSINESS_PREFERENCE_UPDATED` | preference settings | `applyPreferenceUpdated` | `BUSINESS_PREFERENCE` | `VERIFIED` | Owner-stated, not inferred. |
| `ENQUIRY_RECEIVED` | intake | — | — | event-only | Volume/audit signal. |
| `PRODUCT_EXTRACTED` | extraction | — | — | event-only | The extraction itself is structural data, not learned knowledge. |
| `PRODUCT_MATCH_APPROVED` | matching review | — | — | event-only (candidate for `PRODUCT_EQUIVALENCE`) | Evidence exists but equivalence needs a corroborating rule before it drives automation. |
| `SUPPLIER_QUERIED` | RFQ send | — | — | event-only | Contact is not capability. |
| `QUOTATION_SENT_TO_CUSTOMER` | quotation send | — | — | event-only | Commercial action; no entity to learn. |
| `CUSTOMER_QUOTATION_ACCEPTED` / `REJECTED` | audit bridge | — | — | event-only | Acceptance is already the sales order. |
| `ORDER_CREATED` | audit bridge | — | — | event-only | An order is not fulfilment. |
| `ORDER_FULFILLED` | reserved | — | — | event-only | `DELIVERY_PROVED` is the authoritative outcome. |
| `WORKFLOW_RULE_APPROVED` | rule approval | — | — | event-only | The rule row itself is the knowledge. |
| `MANAGER_OVERRIDE` | approval override | — | — | event-only | Kept for audit; overrides are situational. |

Nothing else in the application is a learning producer. New producers must write
inside their transaction via `recordLearningEvent(input, tx)`.

## Trust model

`RAW_SOURCE < INFERRED < DISCOVERED < VERIFIED < HUMAN_CORRECTED < CONFIRMED_OUTCOME`

`DISPUTED`, `STALE`, `REJECTED` are terminal/attention states and are excluded from
retrieval. `INFERRED` is never authoritative: repetition does not promote a guess.
`AUTHORITATIVE_KNOWLEDGE_STATUSES` is what `retrieveBusinessContext` will read.

## Retrieval contract

Bounded by construction — 4–5 queries regardless of enquiry size:

1. aliases + spec corrections for the tenant (`PRODUCT_ALIAS`/`PRODUCT_SPEC`);
2. one batched category-hint lookup for lines without a category;
3. one supplier-evidence lookup, only for the supplier ids in scope;
4. one preferences lookup;
5. one approved-rules lookup;
6. (only with an `enquiryId`) one count of comparable recent enquiries.

Measured: 4 queries for 1, 10, 50 and 100 products; p50 ≈ 15 ms / p95 ≈ 23 ms with
2,000 knowledge records; 50 suppliers / 500 records in 4 queries. See
`tests/learning-performance.test.ts`.

## Operations

| Concern | Command / signal |
| --- | --- |
| Is learning behind? | Dashboard card "Awaiting processing", or `GET /api/learning` → `pipeline` |
| Force a drain | `POST /api/learning { "action": "drain" }` (owner only) |
| Background drain | `DRAIN_LEARNING` job, enqueued every 5 min per tenant |
| Stuck event | `LearningEvent.status = FAILED`, `lastError`, `attempts` |
| Apply migrations | `npx prisma migrate deploy` |

## Known limitations

* Delivery → supplier attachment requires an approved sourcing offer on the order
  line; dropship/manual orders do not produce supplier outcomes.
* Only the events in the matrix materialise knowledge. Others are intentionally
  event-only until corroborating evidence exists.
* The drain is per tenant and bounded per run; a large backlog drains over several
  passes rather than one unbounded batch.
* No cross-tenant aggregate learning (by design).
