# Business Learning Engine

How MFBMT turns completed work into durable business knowledge — and what it
deliberately refuses to learn.

## Architecture in one picture

```
business write ──tx──> LearningEvent (outbox)      ← atomic, idempotent, append-only
                                  │
                     DRAIN_LEARNING job (retryable, bounded)
                                  │
                     claim (lease, 120 s)  →  deterministic rules
                                  │
              ┌───────────────────┼───────────────────┐
              │                   │                   │
          processed             noop            failed | quarantined
     (PROCESSED)          (SKIPPED)        (FAILED → retry)   (QUARANTINED)
```

* **The event log is the outbox.** Events are written inside the same transaction
  as the business change, so a crash cannot lose one and a learning failure
  cannot roll the business change back. Producers never swallow the write: if the
  event cannot be persisted, the business change does not commit.
* **Materialisation is asynchronous and retryable.** `DRAIN_LEARNING` is a normal
  background job (database queue, lease, attempts) enqueued every five minutes per
  tenant. A failed event increments `attempts`, is retried after a 60 s backoff and
  stops after 5 attempts, staying visible as `FAILED` (and quarantined once the
  budget is exhausted).
* **Exactly one worker at a time.** The conditional `lockedUntil` update *is* the
  lock. A crashed worker's lease expires and the event is reclaimed; a second
  worker in the same pass sees it busy and leaves it alone.
* **The terminal states are explicit and never reset by a replay:**

  | Status | Meaning | Retried automatically? |
  | --- | --- | --- |
  | `RECORDED` | Written, not yet claimed | yes |
  | `PROCESSED` | Knowledge/evidence materialised | no |
  | `SKIPPED` | Valid event with no learning rule, or no change | no |
  | `FAILED` | Transient failure, attempt budget remains | yes, after 60 s |
  | `QUARANTINED` | Malformed payload, unsupported version/type, missing provenance, or retries exhausted | no — operator action |

  Terminal rows (`PROCESSED`/`SKIPPED`/`QUARANTINED`) never re-materialise, so a
  replay is a no-op even after the operator re-queues it.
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

### Correcting a spec value

`PRODUCT_CORRECTED` carries the before-value for every field in its payload
(`oldMaterial`, `oldGrade`, …). The consumer uses that before-state rather than
the current row, because the event commits with the correction — the row already
shows the new value. Without this, a correction that only changes `material` was
recorded and then dismissed as a no-op.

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
| Is learning behind? | Dashboard "Pipeline health" card, or `GET /api/learning` → `pipeline` |
| Backlog | `pipeline.pending` (RECORDED), `retrying` (FAILED), `inFlight` (leased), `oldestPendingAt`, `lagMs`, `processedLastHour` |
| Force a drain | `POST /api/learning { "action": "drain" }` (owner only); optional `limit` (default 25) |
| Retry one event after fixing the cause | `POST /api/learning { "action": "retry", "id": "<eventId>" }` |
| Background drain | `DRAIN_LEARNING` job, enqueued every 5 min per tenant |
| Why did this stop? | `statusReason` (no rule / quarantined) and `lastError` (transient) — distinct on purpose |
| Inspect the log | `listLearningEvents` / dashboard event table, with Tries and Reason columns |
| Stuck event | `LearningEvent.status = FAILED` with `attempts`, `lockedUntil`, `lastError` |
| Apply migrations | `npx prisma migrate deploy` |

### Re-queue and repair

Quarantined and failed events can be re-queued only through an explicit operator
action (`retryLearningEvent` / `POST /api/learning` `retry`). The event keeps its
id, so idempotency still protects the data: a re-queued event that has already
materialised nothing new writes nothing twice. A payload that cannot be repaired
should be quarantined again rather than looped.

Applying a migration to a remote database is a production change: stage it with
`DATABASE_URL=<staging-url> npx prisma migrate deploy`, verify
`migrate status`, then run it against production with explicit authorisation.

### Reconciliation (not implemented)

There is **no** scheduled reconciliation job that re-scans business rows and
compares them with materialised knowledge. Recovery is therefore per event: the
outbox guarantees a business change is never committed without its event, and the
event is retried or re-queued by an operator. If a whole batch of events was lost
by a data-level operation outside this pipeline, re-processing must be driven from
the source rows (a new migration/tool), not by the learning pipeline.

## Known limitations

* Delivery → supplier attachment requires an approved sourcing offer on the order
  line; dropship/manual orders do not produce supplier outcomes.
* Only the events in the matrix materialise knowledge. Others are intentionally
  event-only until corroborating evidence exists.
* The drain is per tenant and bounded per run (25 events); a large backlog drains
  over several passes rather than one unbounded batch.
* No cross-tenant aggregate learning (by design).
* Recovery is per event and operator-driven. There is no automated reconciliation
  against source rows (see "Reconciliation (not implemented)").