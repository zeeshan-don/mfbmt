import { applicationJobRetryBlock, isApplicationDeliveryHold } from "./applicationGovernor";
import {grantReplyResume,unknownReplyMessage,correctionHeldMessage,correctionInterruptedMessage} from "../procurement/replyTurnFence";
import { Prisma } from "@prisma/client";
import { db } from "../db";
import { rawDb } from "../db-base";
import { parseJson, stringifyJson } from "../json";
import { env } from "../env";
import { JOB_STATUS, JOB_TYPES } from "../constants";
import { getTenantId, requireTenantId } from "../tenant";

export type JobType = (typeof JOB_TYPES)[keyof typeof JOB_TYPES];

export type JobScope = { organizationId: string; types: readonly [JobType, ...JobType[]] };

// Queue timestamps are Prisma DateTimes stored as UTC in PostgreSQL timestamps
// without a time zone. Keep SQL comparisons and writes on that same clock,
// rather than implicitly converting CURRENT_TIMESTAMP through the session zone.
const queueUtcNow = Prisma.sql`(CURRENT_TIMESTAMP AT TIME ZONE 'UTC')`;

function jobScopeFilter(scope?: JobScope): Prisma.Sql {
  if (!scope) return Prisma.empty;
  return Prisma.sql`AND "organizationId" = ${scope.organizationId} AND "type" IN (${Prisma.join(scope.types)})`;
}

/**
 * Durable job queue with leases.
 *
 * Every job belongs to an organization. The worker claims work across tenants
 * through the unscoped client, then executes it inside the owning tenant's
 * context so every query, integration lookup and audit entry is scoped.
 *
 * A job is claimed atomically (SELECT … FOR UPDATE SKIP LOCKED), receives a
 * lease, and must renew that lease while it runs. Every terminal transition is
 * a compare-and-set on (id, status, lockedBy, unexpired lease), so a worker
 * whose lease lapsed can never overwrite a job that another worker reclaimed.
 */

export const LEASE_MS = () => Math.max(60_000, env.WORKER_STALE_MS);

/**
 * Default claim priority per job type. Higher runs first.
 *
 * The point is responsiveness, not throughput: work the owner is waiting on
 * (an outbound supplier email, an acknowledgement, a quotation build) must not
 * sit behind a hundred deep-research jobs.
 */
export const JOB_PRIORITY: Record<string, number> = {
  SEND_SUPPLIER_RFQ: 90,
  WHATSAPP_PRICE_REPLY: 75,
  SUPPLIER_REMINDER: 85,
  BUILD_QUOTATION: 80,
  INGEST_MESSAGE: 70,
  EXTRACT_ENQUIRY: 65,
  EXTRACT_SUPPLIER_REPLY: 60,
  REPROCESS_DOCUMENTS: 55,
  CHECK_INVENTORY: 50,
  CHECK_INVENTORY_BATCH: 45,
  SYNC_EMAIL: 40,
  RENEW_EMAIL_WATCH: 35,
  OPS_CHECK: 30,
  OPS_DIGEST: 30,
  RUN_SOURCING: 20,
  RUN_DEEP_RESEARCH: 10,
  PURGE_EXPIRED: 0,
};

export function defaultJobPriority(type: string): number {
  return JOB_PRIORITY[type] ?? 30;
}

export async function enqueueJob(input: {
  type: JobType;
  payload: Record<string, unknown>;
  idempotencyKey: string;
  runAfter?: Date;
  maxAttempts?: number;
  /** Overrides the per-type default priority. */
  priority?: number;
}, client: Pick<Prisma.TransactionClient, "backgroundJob"> = db): Promise<{ id: string; created: boolean }> {
  const organizationId = await requireTenantId();
  // ON CONFLICT DO NOTHING on (organizationId, idempotencyKey) is the only
  // duplicate path. Any connection/write failure still throws instead of
  // looking like an existing job.
  const inserted = await client.backgroundJob.createMany({
    data: [
      {
        organizationId,
        type: input.type,
        payloadJson: stringifyJson(input.payload),
        idempotencyKey: input.idempotencyKey,
        runAfter: input.runAfter ?? new Date(),
        maxAttempts: input.maxAttempts ?? 4,
        priority: input.priority ?? defaultJobPriority(input.type),
      },
    ],
    skipDuplicates: true,
  });
  const job = await client.backgroundJob.findUnique({
    where: { organizationId_idempotencyKey: { organizationId, idempotencyKey: input.idempotencyKey } },
  });
  if (!job) throw new Error("Could not enqueue the background job.");
  return { id: job.id, created: inserted.count > 0 };
}

/**
 * Recovers jobs whose worker died. The per-job `maxAttempts` is authoritative;
 * there is no second hard-coded retry count. Exhausted jobs are dead-lettered.
 * This is a system-wide sweep, so it intentionally uses the unscoped client.
 */
export async function releaseExpiredJobs(scope?: JobScope): Promise<{ requeued: number; failed: number }> {
  const requeued = await rawDb.$executeRaw`
    UPDATE "BackgroundJob"
       SET status = 'QUEUED',
           "lockedAt" = NULL,
           "lockedBy" = NULL,
           "leaseExpiresAt" = NULL,
           "heartbeatAt" = NULL,
           progress = 'Recovered after the previous worker stopped'
     WHERE status = 'PROCESSING'
       ${jobScopeFilter(scope)}
       AND attempts < "maxAttempts"
       AND COALESCE("leaseExpiresAt", "lockedAt" + make_interval(secs => ${Math.round(LEASE_MS() / 1000)})) < ${queueUtcNow}
  `;
  const failed = await rawDb.$executeRaw`
    UPDATE "BackgroundJob"
       SET status = 'FAILED',
           "deadLetteredAt" = ${queueUtcNow},
           "lastError" = COALESCE("lastError", 'The worker stopped before this job finished.'),
           "lockedAt" = NULL,
           "lockedBy" = NULL,
           "leaseExpiresAt" = NULL,
           "heartbeatAt" = NULL,
           progress = 'Stopped before this job finished — needs a manual retry'
     WHERE status = 'PROCESSING'
       ${jobScopeFilter(scope)}
       AND attempts >= "maxAttempts"
       AND COALESCE("leaseExpiresAt", "lockedAt" + make_interval(secs => ${Math.round(LEASE_MS() / 1000)})) < ${queueUtcNow}
  `;
  return { requeued: Number(requeued), failed: Number(failed) };
}

export type ClaimedJob = {
  id: string;
  organizationId: string;
  type: string;
  payloadJson: string;
  attempts: number;
  maxAttempts: number;
  lockedBy: string;
};

/**
 * Atomically claims the next due job across all organizations.
 *
 * Ordering is `priority DESC`, then the tenant's oldest due job, then FIFO, so
 * interactive work wins and one company's flood cannot starve another. Two
 * fair-share gates stop a single tenant from occupying the worker: a tenant
 * total and a tighter tenant research ceiling.
 */
export async function claimJob(workerId: string, scope?: JobScope, excludeResearch = false): Promise<ClaimedJob | null> {
  const leaseSeconds = Math.round(LEASE_MS() / 1000);
  const tenantLimit = Math.max(1, env.JOB_TENANT_CONCURRENCY);
  const researchLimit = Math.max(1, Math.min(env.JOB_TENANT_RESEARCH_CONCURRENCY, tenantLimit));
  // Serialize the count-and-claim statement across lanes. The advisory lock is
  // released when the claim commits, before any job starts running.
  const rows = await rawDb.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(73109, 1)`;
    return tx.$queryRaw<Array<{ id: string }>>`
    UPDATE "BackgroundJob"
       SET status = 'PROCESSING',
           "lockedBy" = ${workerId},
           "lockedAt" = ${queueUtcNow},
           "heartbeatAt" = ${queueUtcNow},
           "leaseExpiresAt" = ${queueUtcNow} + make_interval(secs => ${leaseSeconds}),
           attempts = attempts + 1
     WHERE id = (
       SELECT j.id FROM "BackgroundJob" j
        WHERE j.status = 'QUEUED' AND j."runAfter" <= ${queueUtcNow} AND j.attempts < j."maxAttempts"
          ${scope ? Prisma.sql`AND j."organizationId" = ${scope.organizationId} AND j."type" IN (${Prisma.join(scope.types)})` : Prisma.empty}
          ${excludeResearch ? Prisma.sql`AND j.type NOT IN ('RUN_DEEP_RESEARCH', 'RUN_SOURCING')` : Prisma.empty}
          AND (
            SELECT count(*) FROM "BackgroundJob" busy
             WHERE busy."organizationId" = j."organizationId" AND busy.status = 'PROCESSING'
          ) < ${tenantLimit}
          AND (
            j.type NOT IN ('RUN_DEEP_RESEARCH', 'RUN_SOURCING')
            OR (
              SELECT count(*) FROM "BackgroundJob" research
               WHERE research."organizationId" = j."organizationId"
                 AND research.status = 'PROCESSING'
                 AND research.type IN ('RUN_DEEP_RESEARCH', 'RUN_SOURCING')
            ) < ${researchLimit}
          )
        ORDER BY j.priority DESC,
          (
            SELECT min(head."createdAt") FROM "BackgroundJob" head
             WHERE head."organizationId" = j."organizationId"
               AND head.status = 'QUEUED' AND head."runAfter" <= ${queueUtcNow}
          ) ASC,
          j."runAfter" ASC, j."createdAt" ASC
        FOR UPDATE SKIP LOCKED
        LIMIT 1
     )
     RETURNING id
    `;
  });
  const id = rows[0]?.id;
  if (!id) return null;
  const job = await rawDb.backgroundJob.findUnique({ where: { id } });
  if (!job) return null;
  return {
    id: job.id,
    organizationId: job.organizationId,
    type: job.type,
    payloadJson: job.payloadJson,
    attempts: job.attempts,
    maxAttempts: job.maxAttempts,
    lockedBy: workerId,
  };
}

/** Extends the lease. Returns false when this worker no longer owns the job. */
export async function heartbeatJob(jobId: string, workerId: string): Promise<boolean> {
  const leaseSeconds = Math.round(LEASE_MS() / 1000);
  const result = await rawDb.$executeRaw`
    UPDATE "BackgroundJob"
       SET "heartbeatAt" = ${queueUtcNow},
           "leaseExpiresAt" = ${queueUtcNow} + make_interval(secs => ${leaseSeconds})
     WHERE id = ${jobId}
       AND status = 'PROCESSING'
       AND "lockedBy" = ${workerId}
       AND ("leaseExpiresAt" IS NULL OR "leaseExpiresAt" > ${queueUtcNow})
  `;
  return Number(result) > 0;
}

/** Marks the job complete only if this worker still owns an unexpired lease. */
export async function completeJob(jobId: string, workerId: string, progress?: string, parked = false): Promise<boolean> {
  const result = await rawDb.backgroundJob.updateMany({
    where: {
      id: jobId,
      status: JOB_STATUS.PROCESSING,
      lockedBy: workerId,
      OR: [{ leaseExpiresAt: null }, { leaseExpiresAt: { gt: new Date() } }],
    },
    data: {
      status: parked ? JOB_STATUS.PARKED : JOB_STATUS.COMPLETED,
      progress: progress ?? "Done",
      lockedAt: null,
      lockedBy: null,
      leaseExpiresAt: null,
      heartbeatAt: null,
      lastError: null,
    },
  });
  return result.count > 0;
}

/**
 * Records a failure in one conditional statement. A stale worker (expired lease,
 * or a job already reclaimed by someone else) returns `"lost"` and mutates
 * nothing, so the new owner's state is preserved.
 */
export async function failJob(jobId: string, workerId: string, error: string, options: { stopRetry?: boolean; retryAfterMs?: number } = {}): Promise<"retry" | "failed" | "lost"> {
  const stopRetry = options.stopRetry === true;
  const providerDelaySeconds=typeof options.retryAfterMs==="number"&&Number.isFinite(options.retryAfterMs)?Math.max(0,Math.min(900,Math.ceil(options.retryAfterMs/1000))):0;
  const operatorProgress = isApplicationDeliveryHold(error) ? "Delivery unconfirmed - reconcile outbound record" : "Stopped - needs review";
  const rows = await rawDb.$queryRaw<Array<{ status: string }>>`
    UPDATE "BackgroundJob"
       SET status = CASE WHEN ${stopRetry} OR attempts >= "maxAttempts" THEN 'FAILED' ELSE 'QUEUED' END,
           "lastError" = ${error.slice(0, 900)},
           "runAfter" = CASE
             WHEN ${stopRetry} OR attempts >= "maxAttempts" THEN "runAfter"
             ELSE ${queueUtcNow} + make_interval(secs => GREATEST(${providerDelaySeconds}, LEAST(900, (20 * power(2, GREATEST(attempts - 1, 0)))::int)))
           END,
           "lockedAt" = NULL,
           "lockedBy" = NULL,
           "leaseExpiresAt" = NULL,
           "heartbeatAt" = NULL,
           "deadLetteredAt" = CASE WHEN ${stopRetry} OR attempts >= "maxAttempts" THEN ${queueUtcNow} ELSE NULL END,
           progress = CASE
             WHEN ${stopRetry} OR attempts >= "maxAttempts" THEN 'Failed — needs manual retry'
             ELSE 'Will retry (attempt ' || (attempts + 1)::text || ')'
           END
     WHERE id = ${jobId}
       AND status = 'PROCESSING'
       AND "lockedBy" = ${workerId}
       AND ("leaseExpiresAt" IS NULL OR "leaseExpiresAt" > ${queueUtcNow})
     RETURNING status
  `;
  const status = rows[0]?.status;
  if (!status) return "lost";
  return status === JOB_STATUS.FAILED ? "failed" : "retry";
}

/**
 * Releases every job still owned by a worker that is shutting down. Used after
 * the graceful-drain deadline. The same conditional lease rules apply, so a job
 * already reclaimed by another worker is never touched.
 */
export async function releaseJobsForWorker(workerId: string): Promise<number> {
  const rows = await rawDb.$queryRaw<Array<{ id: string }>>`
    UPDATE "BackgroundJob"
       SET status = CASE WHEN attempts >= "maxAttempts" THEN 'FAILED' ELSE 'QUEUED' END,
           "lastError" = COALESCE("lastError", 'Worker shut down before this job finished.'),
           "deadLetteredAt" = CASE WHEN attempts >= "maxAttempts" THEN ${queueUtcNow} ELSE NULL END,
           "lockedAt" = NULL,
           "lockedBy" = NULL,
           "leaseExpiresAt" = NULL,
           "heartbeatAt" = NULL,
           progress = CASE WHEN attempts >= "maxAttempts" THEN 'Failed — needs manual retry' ELSE 'Released by a graceful worker shutdown' END
     WHERE "lockedBy" = ${workerId}
       AND status = 'PROCESSING'
     RETURNING id
  `;
  return rows.length;
}

/** Owner-initiated retry of a dead-lettered job within the owner's company. */
export async function retryJob(jobId: string, actor: string) {
  const organizationId = await requireTenantId();
  const job = await db.backgroundJob.findFirst({ where: { id: jobId, organizationId } });
  if (!job) throw new Error("Job not found");
  if (job.status === JOB_STATUS.PROCESSING) throw new Error("This job is currently running.");
  if (job.status === JOB_STATUS.COMPLETED) throw new Error("This job already completed; there is nothing to retry.");
  if (job.status === JOB_STATUS.CANCELLED) throw new Error("This job was cancelled. Queue a new job instead.");
  if (job.status !== JOB_STATUS.FAILED) throw new Error("Only a failed job can be retried.");
  if(job.type===JOB_TYPES.PROCUREMENT_AGENT_REPLY&&(job.lastError===correctionHeldMessage||job.lastError===correctionInterruptedMessage))throw Error(job.lastError);
  const explicitReplyResume=job.type===JOB_TYPES.PROCUREMENT_AGENT_REPLY&&job.lastError===unknownReplyMessage;
  const retryBlock = applicationJobRetryBlock(job.lastError);
  if (retryBlock) throw new Error(retryBlock);
  await db.$transaction(async tx=>{
  const result = await tx.backgroundJob.updateMany({
    where: { id: jobId, organizationId, status: JOB_STATUS.FAILED, lastError: job.lastError },
    data: {
      status: JOB_STATUS.QUEUED,
      attempts: 0,
      runAfter: new Date(),
      lastError: null,
      lockedAt: null,
      lockedBy: null,
      leaseExpiresAt: null,
      heartbeatAt: null,
      deadLetteredAt: null,
      progress: `Retried by ${actor}`,
    },
  });
  if (result.count === 0) throw new Error("The job changed while it was being retried. Reload and try again.");
  if(explicitReplyResume) await grantReplyResume(tx,organizationId,job);
  });
}

export async function cancelJob(jobId: string) {
  const organizationId = await requireTenantId();
  await db.backgroundJob.updateMany({
    where: { id: jobId, organizationId, status: { in: [JOB_STATUS.QUEUED, JOB_STATUS.FAILED] } },
    data: {
      status: JOB_STATUS.CANCELLED,
      lockedAt: null,
      lockedBy: null,
      leaseExpiresAt: null,
      heartbeatAt: null,
      progress: "Cancelled",
    },
  });
}

export async function queueStats() {
  const [queued, processing, failed, completed, cancelled, parked] = await Promise.all([
    db.backgroundJob.count({ where: { status: JOB_STATUS.QUEUED } }),
    db.backgroundJob.count({ where: { status: JOB_STATUS.PROCESSING } }),
    db.backgroundJob.count({ where: { status: JOB_STATUS.FAILED } }),
    db.backgroundJob.count({ where: { status: JOB_STATUS.COMPLETED } }),
    db.backgroundJob.count({ where: { status: JOB_STATUS.CANCELLED } }),
    db.backgroundJob.count({ where: { status: JOB_STATUS.PARKED } }),
  ]);
  return { queued, processing, failed, completed, cancelled, parked };
}

export async function recentJobs(limit = 40) {
  return db.backgroundJob.findMany({ orderBy: { createdAt: "desc" }, take: limit });
}

// ── Worker liveness ─────────────────────────────────────────────────────────

/** Written by the worker on every poll and while a job runs. */
export async function recordWorkerHeartbeat(workerId: string, meta: Record<string, unknown> = {}) {
  const now = new Date();
  await rawDb.workerHeartbeat.upsert({
    where: { workerId },
    update: { lastSeenAt: now, metaJson: stringifyJson(meta) },
    create: {
      workerId,
      processName: process.env.pm_id ? `pm2:${process.env.pm_id}` : `pid:${process.pid}`,
      lastSeenAt: now,
      metaJson: stringifyJson(meta),
    },
  });
}

export type WorkerMode = "continuous" | "scheduled";

export type WorkerLiveness = {
  status: "HEALTHY" | "STALE" | "UNKNOWN";
  lastSeenAt: Date | null;
  staleAfterMs: number;
  workersSeen: number;
  /** Which execution strategy last checked in. Null when the registry is empty. */
  mode: WorkerMode | null;
};

function heartbeatMode(metaJson: string): WorkerMode {
  const meta = parseJson<Record<string, unknown>>(metaJson, {});
  return meta.mode === "scheduled" ? "scheduled" : "continuous";
}

/** Reads the durable metadata a worker wrote with its heartbeat. */
export async function workerHeartbeatMeta(workerId: string): Promise<Record<string, unknown>> {
  const row = await rawDb.workerHeartbeat.findUnique({ where: { workerId } });
  return parseJson<Record<string, unknown>>(row?.metaJson, {});
}

/**
 * Liveness comes from the worker registry, never from `BackgroundJob.heartbeatAt`
 * (which is cleared when a job completes). An empty registry is UNKNOWN, not healthy.
 *
 * A heartbeat may declare its execution mode. A scheduled drain runs every few
 * minutes, so it is judged against SCHEDULED_WORKER_STALE_MS instead of the
 * continuous worker's polling window; otherwise a healthy scheduler would be
 * reported dead between runs. `staleAfterMs` remains the continuous threshold
 * (and the explicit override used by callers and tests).
 */
export async function workerLiveness(staleAfterMs = env.WORKER_STALE_MS): Promise<WorkerLiveness> {
  const rows = await rawDb.workerHeartbeat.findMany({ orderBy: { lastSeenAt: "desc" }, take: 100 });
  if (rows.length === 0) return { status: "UNKNOWN", lastSeenAt: null, staleAfterMs, workersSeen: 0, mode: null };

  const now = Date.now();
  const thresholdFor = (metaJson: string) =>
    heartbeatMode(metaJson) === "scheduled" ? env.SCHEDULED_WORKER_STALE_MS : staleAfterMs;
  const fresh = rows.filter((row) => now - row.lastSeenAt.getTime() <= thresholdFor(row.metaJson));

  // Prefer a live continuous worker for display: it is the primary processor
  // when both strategies are configured.
  const active =
    fresh.find((row) => heartbeatMode(row.metaJson) === "continuous") ?? fresh[0] ?? rows[0];

  return {
    status: fresh.length > 0 ? "HEALTHY" : "STALE",
    lastSeenAt: active.lastSeenAt,
    staleAfterMs: thresholdFor(active.metaJson),
    workersSeen: fresh.length,
    mode: heartbeatMode(active.metaJson),
  };
}

/**
 * Next fire time for a `*\/N * * * *` cron, aligned to UTC minute boundaries
 * (which is how Vercel and QStash schedule). Always in the future, so a page
 * rendered just after a run shows the following one rather than "now".
 */
export function nextCronRunAt(now: Date, everyMinutes: number): Date {
  const interval = Math.max(1, Math.min(Math.floor(everyMinutes) || 1, 60));
  const next = new Date(now.getTime());
  next.setUTCSeconds(0, 0);
  next.setUTCMinutes(next.getUTCMinutes() + 1);
  // At most `interval` steps, so an interval that does not divide 60 still ends.
  for (let step = 0; step < 60 && next.getUTCMinutes() % interval !== 0; step += 1) {
    next.setUTCMinutes(next.getUTCMinutes() + 1);
  }
  return next;
}

export type WorkerSchedule = {
  mode: WorkerMode | null;
  status: WorkerLiveness["status"];
  lastSeenAt: Date | null;
  /** Null for a continuous worker: it polls instead of waiting for a schedule. */
  nextRunAt: Date | null;
  /** Set only in scheduled mode. */
  intervalMinutes: number | null;
  /** Set only in continuous mode, from the worker's own heartbeat metadata. */
  pollMs: number | null;
};

/**
 * What the UI needs to explain the worker's cadence: when it last ran, and when
 * the next run is due. A continuous worker has no next run, so its poll interval
 * is reported instead.
 */
export async function workerSchedule(now: Date = new Date()): Promise<WorkerSchedule> {
  const liveness = await workerLiveness();
  const intervalMinutes = Math.max(1, Math.min(Math.floor(env.SCHEDULED_INTERVAL_MINUTES) || 1, 60));

  if (liveness.mode === "continuous") {
    const row = await rawDb.workerHeartbeat
      .findFirst({ orderBy: { lastSeenAt: "desc" }, select: { metaJson: true } })
      .catch(() => null);
    const pollMs = Number(parseJson<Record<string, unknown>>(row?.metaJson, {}).pollMs) || null;
    return {
      mode: "continuous",
      status: liveness.status,
      lastSeenAt: liveness.lastSeenAt,
      nextRunAt: null,
      intervalMinutes: null,
      pollMs,
    };
  }

  // Scheduled mode, and the empty-registry case: the deployment still runs on
  // the cron, so the next fire time is meaningful even before the first run.
  return {
    mode: liveness.mode ?? "scheduled",
    status: liveness.status,
    lastSeenAt: liveness.lastSeenAt,
    nextRunAt: nextCronRunAt(now, intervalMinutes),
    intervalMinutes,
    pollMs: null,
  };
}

/** Tenants with queued work, used by the worker's recurring-job planner. */
export async function activeTenantIds(): Promise<string[]> {
  const organizations = await rawDb.organization.findMany({
    where: { status: "ACTIVE" },
    select: { id: true },
    orderBy: { createdAt: "asc" },
  });
  return organizations.map((organization) => organization.id);
}

export function hasTenantContext(): boolean {
  return Boolean(getTenantId());
}
