# Worker execution modes

MFBMT has one durable PostgreSQL job queue (`BackgroundJob`) and one set of job
handlers (`src/lib/workflow/process.ts`). Two execution strategies can drain it.

## Scheduled mode (Vercel + cron-job.org)

Used when no always-on server is available.

1. Deploy the app. The endpoint is `POST /api/cron/process-jobs`.
2. Set `CRON_SECRET` in the Vercel project environment to a long random value.
   `WORKER_SECRET` also works as a bearer token.
3. Create a cron-job.org job:
   - URL: `https://YOUR-DOMAIN/api/cron/process-jobs`
   - Method: `POST`
   - Schedule: every 5 minutes
   - Headers:
     - `Authorization: Bearer <CRON_SECRET>`
     - `Content-Type: application/json`
   - Body: `{"trigger":"cron-job.org"}`
   - Enable failure notifications (email) so a stopped scheduler is visible.
4. Confirm health: `GET /api/health` reports `worker.mode: "scheduled"` and
   `worker: "healthy"` shortly after each run.

How a run works:

- The route authenticates, registers a drain with Next.js `after()` and returns
  `202 Accepted` immediately. The response only means "accepted".
- The drain plans recurring jobs, sweeps expired leases and processes up to
  `SCHEDULED_MAX_JOBS` (default 3) due jobs inside the function's own duration
  limit. It never interrupts a running job; if the platform kills the
  invocation, the job's lease expires and the next sweep requeues it.
- Each invocation uses its own job-owner id (`scheduled-<uuid>`), so overlapping
  runs cannot claim the same job. The liveness heartbeat is one stable row.

Tuning (environment variables):

| Variable | Default | Meaning |
| --- | --- | --- |
| `SCHEDULED_WORKER_STALE_MS` | `720000` (12 min) | How long a scheduled heartbeat stays healthy. |
| `SCHEDULED_DRAIN_BUDGET_MS` | `240000` (4 min) | Internal drain budget inside the function. |
| `SCHEDULED_MAX_JOBS` | `3` | Jobs claimed per invocation. |

The route declares `maxDuration = 300`. On Hobby with Fluid Compute that is the
ceiling; without Fluid Compute the platform limit is lower, so reduce
`SCHEDULED_DRAIN_BUDGET_MS` to match. The drain only checks the budget between
jobs, so it never leaves a handler running detached.

## Continuous mode (Docker worker / Oracle or any VM)

```bash
npm run worker
```

or build `Dockerfile.worker`. The worker polls every `WORKER_POLL_MS`, plans
recurring jobs once a minute, serves `/health` on `WORKER_HEALTH_PORT`, and
releases in-flight jobs on SIGTERM. `WORKER_STALE_MS` (default 120s) governs its
liveness, unchanged by scheduled mode.

## Do not run two schedulers

Both modes hit the same queue and are safe to overlap, but they duplicate
polling. If a QStash schedule was created with `npm run setup:qstash`, delete it
before enabling cron-job.org. Do not add a Vercel cron entry for this route.