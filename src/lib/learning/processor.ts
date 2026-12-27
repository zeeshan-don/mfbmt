import { db } from "../db";
import { runWithTenant } from "../tenant";
import { processLearningEvent } from "./rules";
import {
  LEARNING_DRAIN_BATCH,
  LEARNING_LEASE_MS,
  MAX_LEARNING_ATTEMPTS,
  RETRY_BACKOFF_MS,
} from "./constants";
import { claimLearningEvent, requeueLearningEvent } from "./events";

/**
 * Durable learning-event consumer.
 *
 * Producers write a `LearningEvent` row in the same transaction as the business
 * change (a durable outbox). This module claims a bounded batch, materialises
 * knowledge through the deterministic rules, and leaves failures counted.
 *
 * Guarantees:
 *   * bounded work — fixed batch, oldest-first;
 *   * exactly one worker per event — a conditional `lockedUntil` update is the
 *     lock; a crashed worker's lease expires and the event is reclaimed;
 *   * truthful lifecycle — a malformed payload is quarantined, never "processed";
 *   * idempotent — terminal events are never claimed again;
 *   * tenant-scoped — every read and write runs under one explicit tenant.
 */

export { LEARNING_DRAIN_BATCH, LEARNING_LEASE_MS, MAX_LEARNING_ATTEMPTS, RETRY_BACKOFF_MS };

export interface DrainResult {
  /** Knowledge or evidence materialised. */
  processed: number;
  /** Valid event, intentionally no learning rule. */
  skipped: number;
  /** Transient failure, will retry after backoff. */
  failed: number;
  /** Permanent failure or retries exhausted. */
  quarantined: number;
  /** Claimed by another worker or already terminal. */
  busy: number;
  /** Events still outstanding after this pass. */
  remaining: number;
}

// Shared due predicate prevents idle scheduled jobs while retaining the
// exact expired-lease and failure-backoff eligibility of the actual drain.
function dueLearningWhere(organizationId:string,now:Date){
 return {organizationId,OR:[
  {status:"RECORDED",lockedUntil:null},
  {status:"RECORDED",lockedUntil:{lt:now}},
  {status:"FAILED",attempts:{lt:MAX_LEARNING_ATTEMPTS},processedAt:{lt:new Date(now.valueOf()-RETRY_BACKOFF_MS)},OR:[{lockedUntil:null},{lockedUntil:{lt:now}}]},
 ]};
}
export async function hasDueLearningEvents(organizationId:string,now=new Date()){
 return !!await db.learningEvent.findFirst({where:dueLearningWhere(organizationId,now),select:{id:true}});
}
export async function drainLearningEvents({
  organizationId,
  limit = LEARNING_DRAIN_BATCH,
}: {
  organizationId: string;
  limit?: number;
}): Promise<DrainResult> {
  return runWithTenant({ organizationId, source: "internal" }, async () => {
    const now = new Date();
    const candidates = await db.learningEvent.findMany({
      where:dueLearningWhere(organizationId,now),
      orderBy: { createdAt: "asc" },
      take: limit,
      select: { id: true },
    });

    const result: DrainResult = {
      processed: 0,
      skipped: 0,
      failed: 0,
      quarantined: 0,
      busy: 0,
      remaining: 0,
    };

    for (const candidate of candidates) {
      // The claim is the lock: a concurrent drain loses the conditional update
      // and simply skips the event in this pass.
      const claimed = await claimLearningEvent(candidate.id, LEARNING_LEASE_MS);
      if (!claimed) {
        result.busy += 1;
        continue;
      }

      const outcome = await processLearningEvent(candidate.id, {
        organizationId,
        tenantId: organizationId,
      });
      if (outcome === "processed") result.processed += 1;
      else if (outcome === "noop") result.skipped += 1;
      else if (outcome === "quarantined") result.quarantined += 1;
      else if (outcome === "failed") result.failed += 1;
      else result.busy += 1;
    }

    const [recorded, retryable] = await Promise.all([
      db.learningEvent.count({ where: { organizationId, status: "RECORDED" } }),
      db.learningEvent.count({
        where: {
          organizationId,
          status: "FAILED",
          attempts: { lt: MAX_LEARNING_ATTEMPTS },
        },
      }),
    ]);
    result.remaining = recorded + retryable;
    return result;
  });
}

export interface LearningPipelineStats {
  byStatus: Record<string, number>;
  pending: number;
  retrying: number;
  processed: number;
  noop: number;
  quarantined: number;
  failed: number;
  /** Rows currently held by a worker (lease not expired). */
  inFlight: number;
  /** Total retries burned across failed/quarantined events. */
  totalAttempts: number;
  oldestPendingAt: Date | null;
  lagMs: number;
  lastProcessedAt: Date | null;
  lastFailureAt: Date | null;
  /** Events processed in the last hour, for throughput. */
  processedLastHour: number;
}

/** Backlog and lifecycle metrics for the dashboard and operations. */
export async function learningEventStats(organizationId: string): Promise<LearningPipelineStats> {
  return runWithTenant({ organizationId, source: "internal" }, async () => {
    const hourAgo = new Date(Date.now() - 60 * 60 * 1000);

    const [rows, oldestPending, lastProcessed, lastFailure, processedLastHour, attempts, inFlight] =
      await Promise.all([
        db.learningEvent.groupBy({
          by: ["status"],
          where: { organizationId },
          _count: { _all: true },
        }),
        db.learningEvent.findFirst({
          where: { organizationId, status: "RECORDED" },
          orderBy: { createdAt: "asc" },
          select: { createdAt: true },
        }),
        db.learningEvent.findFirst({
          where: { organizationId, status: "PROCESSED" },
          orderBy: { processedAt: "desc" },
          select: { processedAt: true },
        }),
        db.learningEvent.findFirst({
          where: { organizationId, status: { in: ["FAILED", "QUARANTINED"] } },
          orderBy: { processedAt: "desc" },
          select: { processedAt: true },
        }),
        db.learningEvent.count({
          where: { organizationId, status: "PROCESSED", processedAt: { gte: hourAgo } },
        }),
        db.learningEvent.aggregate({
          where: { organizationId, attempts: { gt: 0 } },
          _sum: { attempts: true },
        }),
        db.learningEvent.count({
          where: { organizationId, lockedUntil: { gt: new Date() } },
        }),
      ]);

    const byStatus = Object.fromEntries(rows.map((row) => [row.status, row._count._all]));
    return {
      byStatus,
      pending: byStatus.RECORDED ?? 0,
      retrying: (byStatus.FAILED ?? 0) > 0 ? (byStatus.FAILED ?? 0) : 0,
      processed: byStatus.PROCESSED ?? 0,
      noop: byStatus.SKIPPED ?? 0,
      quarantined: byStatus.QUARANTINED ?? 0,
      failed: byStatus.FAILED ?? 0,
      inFlight,
      totalAttempts: attempts._sum.attempts ?? 0,
      oldestPendingAt: oldestPending?.createdAt ?? null,
      lagMs: oldestPending ? Date.now() - oldestPending.createdAt.getTime() : 0,
      lastProcessedAt: lastProcessed?.processedAt ?? null,
      lastFailureAt: lastFailure?.processedAt ?? null,
      processedLastHour,
    };
  });
}

/**
 * Operator action: re-queue a failed or quarantined event after the cause was
 * fixed. Processing remains idempotent, so knowledge is not duplicated.
 */
export async function retryLearningEvent({
  organizationId,
  eventId,
  actorLabel,
}: {
  organizationId: string;
  eventId: string;
  actorLabel: string;
}): Promise<boolean> {
  return runWithTenant({ organizationId, source: "internal" }, () =>
    requeueLearningEvent(eventId, actorLabel),
  );
}
