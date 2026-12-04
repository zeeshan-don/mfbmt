# Durable processing, progress and the AI gateway

This documents the processing layer that runs behind the enquiry UI. It is the
implementation map for three concerns that used to be implicit: how work is
prioritised, how progress reaches the owner, and how a model is chosen.

## 1. Queue: priority and per-tenant fair share

The queue is still PostgreSQL (`BackgroundJob`) with atomic
`SELECT … FOR UPDATE SKIP LOCKED` claiming and leases. Two additions:

- **Priority.** `enqueueJob()` stamps a per-type default (`JOB_PRIORITY` in
  `src/lib/workflow/jobs.ts`): interactive work such as `SEND_SUPPLIER_RFQ` (90)
  and `EXTRACT_ENQUIRY` (65) outranks bulk `RUN_SOURCING` (20) and
  `RUN_DEEP_RESEARCH` (10). Callers may override with `priority`.
- **Fair share.** `claimJob()` refuses a job when its tenant already holds
  `JOB_TENANT_CONCURRENCY` processing jobs, and separately caps
  `RUN_SOURCING`/`RUN_DEEP_RESEARCH` at `JOB_TENANT_RESEARCH_CONCURRENCY`. The
  claim order is `priority DESC`, then the tenant's oldest due job, then FIFO, so
  a single company flooding the queue cannot starve another tenant.

`docs/WORKER_MODES.md` still describes the worker modes and their timing.

## 2. Progress: durable events plus SSE

`JobProgressEvent` (`src/lib/workflow/progress.ts`) stores one row per
checkpoint: monotonic `id`, tenant, job, enquiry, machine `state`, human message
and a small JSON detail. The worker writes a start event for the job, a done
event on success and a failed event on a dead letter.

`GET /api/progress?enquiryId=…` streams those rows as Server-Sent Events. The
client sends `Last-Event-ID` (or `after=`) and receives everything after it, so a
reconnect is gap-free and duplicate-tolerant. The stream emits a keep-alive
comment every 15s and closes after 10 minutes; a disconnected browser cannot stop
processing because processing never depended on the connection.

Progress is retained for 7 days and purged by the existing `PURGE_EXPIRED` job.
The enquiry page renders the most recent checkpoints server-side, so useful
information appears before AI work finishes.

## 3. AI gateway: capability routing

`src/lib/ai/gateway.ts` is the only place that chooses a model. Callers ask for a
capability:

| Capability | Default model | Used for |
|---|---|---|
| `routine` | `AI_MODEL_ROUTINE` → `AI_MODEL` | classification, routine extraction |
| `vision` | `AI_VISION_MODEL` → routine | image/scanned-document reads |
| `reasoning` | `AI_MODEL_REASONING` → `AI_MODEL` | ambiguous specification reasoning |
| `escalation` | `AI_MODEL_ESCALATION` → reasoning → `AI_MODEL` | contradictory or low-confidence decisions |

Behaviour:

- The same Zod schema is passed to every model in the fallback chain, so a
  fallback can never change the output shape or business interpretation.
- A per-model circuit breaker opens after `AI_BREAKER_FAILURE_THRESHOLD`
  consecutive transient failures and allows one probe after `AI_BREAKER_RESET_MS`.
- Only transient failures (transport, timeout, 408/425/429/5xx) fall back.
  Schema-invalid output, an exhausted budget and an unconfigured provider do not,
  so a bad answer never triggers an unbounded retry loop.
- Telemetry (capability, model, tokens, latency, retry count, fallback reason,
  trace id) is written to `AiUsage`. `gatewaySnapshot()` exposes a process-local
  routing summary for the internal ops view.

Wired call sites today: inbound classification and text extraction (both
`routine`). Vision transcription keeps its existing model selection and alternate
Gemini model handling, which is already tested against the real provider.

## 4. Known limits

- The fair-share gate is advisory under extreme load: two workers may both pass
  the count check in the same instant, because the limit is evaluated per claim,
  not held as a distributed semaphore. In practice the overshoot is bounded by
  the number of workers.
- `gatewaySnapshot()` is process-local; a multi-instance deployment needs the
  `AiUsage` rows for fleet-wide routing statistics.
- No new queue or workflow engine was introduced. The existing database queue,
  leases, retries, backoff, dead-lettering and cron drain already satisfy the
  requirements measured here.
