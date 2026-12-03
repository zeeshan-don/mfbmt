import { randomUUID } from "node:crypto";
import { env } from "../env";
import { ensureRecurringJobs } from "./recurring";
import { recordWorkerHeartbeat, releaseExpiredJobs, workerHeartbeatMeta, type JobScope } from "./jobs";
import { runNextJob } from "./process";

/**
 * Scheduled execution mode.
 *
 * An external scheduler (cron-job.org) calls `/api/cron/process-jobs` every five
 * minutes. The route authenticates, registers this drain with Next.js `after()`
 * and returns 202 immediately; the drain then runs inside the same function
 * invocation, bounded by the function's own duration limit — never beyond it.
 *
 * The drain is not a second queue implementation. It reuses `runNextJob()`, so
 * claiming, leases, retries, dead-lettering and ownership checks are identical
 * to the continuous worker.
 */

/** Stable heartbeat identity. Per-invocation job ownership uses `newScheduledInvocationId()`. */
export const SCHEDULED_WORKER_ID = env.SCHEDULED_WORKER_ID;

/** Unique job-owner identity for one drain, so overlapping invocations never share ownership. */
export function newScheduledInvocationId(): string {
  return `scheduled-${randomUUID()}`;
}

export type ScheduledRunStats = {
  invocationId: string;
  startedAt: string;
  finishedAt: string;
  claimed: number;
  completed: number;
  retried: number;
  deadLettered: number;
  lostLease: number;
  recovered: number;
  budgetReached: boolean;
  recurringPlanned: boolean;
  error: string | null;
};

export type DrainOptions = {
  invocationId: string;
  /** A manual Preview drain processes only the selected tenant and job types. */
  scope?: JobScope;
  /** Internal processing budget. Clamped to SCHEDULED_DRAIN_BUDGET_MS. */
  budgetMs?: number;
  /** Maximum jobs claimed by this invocation. Clamped to SCHEDULED_MAX_JOBS. */
  maxJobs?: number;
  /** Injected in tests so the budget boundary is deterministic. */
  now?: () => number;
  /** Injected in tests to avoid planning real recurring work. */
  recurring?: (now: number) => Promise<void>;
};

function safeMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  // Never persist payloads, tokens or connection strings in a run record.
  return message.replace(/(postgres(ql)?:\/\/)\S+/gi, "$1[redacted]").slice(0, 300);
}

/**
 * Plans recurring work, recovers abandoned leases and drains due jobs in bounded
 * batches.
 *
 * A job that is still running when the budget runs out is never interrupted:
 * the budget is only checked between jobs. If the platform kills the invocation,
 * the job's lease expires and the existing recovery sweep requeues it.
 */
export async function drainScheduledWork(options: DrainOptions): Promise<ScheduledRunStats> {
  const now = options.now ?? Date.now;
  const startedAt = new Date(now());
  const budgetMs = Math.max(1_000, Math.min(options.budgetMs ?? env.SCHEDULED_DRAIN_BUDGET_MS, env.SCHEDULED_DRAIN_BUDGET_MS));
  const maxJobs = Math.max(1, Math.min(options.maxJobs ?? env.SCHEDULED_MAX_JOBS, 50));
  const deadline = startedAt.getTime() + budgetMs;
  const plan = options.recurring ?? ensureRecurringJobs;

  let claimed = 0;
  let completed = 0;
  let retried = 0;
  let deadLettered = 0;
  let lostLease = 0;
  let recovered = 0;
  let budgetReached = false;
  let recurringPlanned = false;
  let error: string | null = null;

  await recordWorkerHeartbeat(SCHEDULED_WORKER_ID, {
    mode: "scheduled",
    status: "running",
    invocationId: options.invocationId,
    startedAt: startedAt.toISOString(),
  }).catch(() => undefined);

  try {
    if (!options.scope) {
      try {
        await plan(now());
        recurringPlanned = true;
      } catch (planError) {
        error = safeMessage(planError);
        console.error(`[scheduled] recurring planning failed for ${options.invocationId}: ${error}`);
      }
    }

    // One explicit sweep so the run records what it recovered; `runNextJob`
    // performs the same idempotent sweep before every claim.
    try {
      const sweep = await releaseExpiredJobs(options.scope);
      recovered = sweep.requeued + sweep.failed;
    } catch (sweepError) {
      error = safeMessage(sweepError);
      console.error(`[scheduled] lease recovery failed for ${options.invocationId}: ${error}`);
    }

    while (claimed < maxJobs) {
      if (now() >= deadline) {
        budgetReached = true;
        break;
      }
      const result = await runNextJob(options.invocationId, options.scope);
      if (!result.ran) break;
      claimed += 1;
      if (result.outcome === "completed") completed += 1;
      else if (result.outcome === "retry") retried += 1;
      else if (result.outcome === "failed") deadLettered += 1;
      else if (result.outcome === "lost") lostLease += 1;
    }
  } catch (runError) {
    error = safeMessage(runError);
    console.error(`[scheduled] drain failed for ${options.invocationId}: ${error}`);
  }

  const stats: ScheduledRunStats = {
    invocationId: options.invocationId,
    startedAt: startedAt.toISOString(),
    finishedAt: new Date(now()).toISOString(),
    claimed,
    completed,
    retried,
    deadLettered,
    lostLease,
    recovered,
    budgetReached,
    recurringPlanned,
    error,
  };

  const previous = await workerHeartbeatMeta(SCHEDULED_WORKER_ID).catch(() => ({}) as Record<string, unknown>);
  await recordWorkerHeartbeat(SCHEDULED_WORKER_ID, {
    mode: "scheduled",
    status: error ? "error" : "idle",
    invocationId: options.invocationId,
    budget: { budgetMs, maxJobs },
    lastRun: stats,
    lastSuccessfulRunAt: error ? previous.lastSuccessfulRunAt : stats.finishedAt,
  }).catch(() => undefined);

  return stats;
}
