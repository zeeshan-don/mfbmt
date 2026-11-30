/**
 * Scheduling architecture.
 *
 * Two execution strategies share one durable PostgreSQL queue and one set of job
 * handlers. Choose one per environment; running both is safe (claims are atomic)
 * but doubles the polling traffic, so do not enable both without a reason.
 *
 *  - Continuous mode: `npm run worker` (`src/worker.ts`, Dockerfile.worker) on a
 *    server or VM. It polls the queue and plans recurring work once a minute.
 *  - Scheduled mode: an external scheduler (cron-job.org) POSTs
 *    `/api/cron/process-jobs` every five minutes. The route authenticates,
 *    registers a bounded drain with Next.js `after()` and returns 202 at once.
 *
 * Both call `ensureRecurringJobs()` from `src/lib/workflow/recurring.ts`, so the
 * same mailbox sync, watch renewal, supplier-request purge and operational jobs
 * are planned either way.
 *
 * There is deliberately NO scheduled email-sync endpoint. Tenant-scoped mailbox
 * sync cannot be invoked from a tenant-less scheduler: doing so would run one
 * tenant's sync with another tenant's context (or no context at all).
 *
 * `QSTASH_SCHEDULES` describes the optional QStash watchdog. It targets the
 * same path as cron-job.org, so if the QStash schedule was ever created with
 * `npm run setup:qstash`, remove it before enabling the external scheduler —
 * otherwise every five minutes would drain twice.
 */

export type QStashSchedule = {
  scheduleId: string;
  path: string;
  cron: string;
};

export const QSTASH_SCHEDULES: QStashSchedule[] = [
  {
    scheduleId: "mfbmt-process-jobs",
    path: "/api/cron/process-jobs",
    cron: "*/5 * * * *",
  },
];

export const EMAIL_SYNC_SCHEDULE_REMOVED = true;