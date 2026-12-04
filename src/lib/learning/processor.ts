import { db } from "../db";
import { runWithTenant } from "../tenant";
import { processLearningEvent } from "./rules";

/**
 * Durable learning-event processing.
 *
 * Producers write a `LearningEvent` row in the same transaction as the business
 * change (a durable outbox). This module is the consumer: it claims a bounded
 * batch of recorded events, materialises knowledge through the deterministic
 * rules, and leaves anything that failed counted and retryable.
 *
 * Guarantees:
 *   * bounded work — a fixed batch size per call, ordered oldest-first;
 *   * idempotent — `processLearningEvent` skips anything not in RECORDED, so a
 *     replay never re-materialises or resets a processed event;
 *   * no silent loss — an event stays RECORDED until processed, and a failure is
 *     persisted with an attempt count so it is retried with backoff;
 *   * tenant-scoped — every read and write runs under one explicit tenant.
 */

/** Attempts before an event is left for an operator instead of retried. */
export const MAX_LEARNING_ATTEMPTS = 5;
/** Backoff before a failed event is retried. */
export const RETRY_BACKOFF_MS = 60_000;

export interface DrainResult {
  processed: number;
  skipped: number;
  failed: number;
  /** Recorded events still waiting after this batch. */
  remaining: number;
}

export async function drainLearningEvents({
  organizationId,
  limit = 25,
}: {
  organizationId: string;
  limit?: number;
}): Promise<DrainResult> {
  return runWithTenant({ organizationId, source: "internal" }, async () => {
    const retryBefore = new Date(Date.now() - RETRY_BACKOFF_MS);
    const batch = await db.learningEvent.findMany({
      where: {
        organizationId,
        OR: [
          { status: "RECORDED" },
          {
            status: "FAILED",
            attempts: { lt: MAX_LEARNING_ATTEMPTS },
            processedAt: { lt: retryBefore },
          },
        ],
      },
      orderBy: { createdAt: "asc" },
      take: limit,
      select: { id: true, status: true },
    });

    let processed = 0;
    let skipped = 0;
    let failed = 0;

    for (const event of batch) {
      const outcome = await processLearningEvent(event.id, {
        organizationId,
        tenantId: organizationId,
      });
      if (outcome === "processed") processed += 1;
      else if (outcome === "failed") failed += 1;
      else skipped += 1;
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

    return { processed, skipped, failed, remaining: recorded + retryable };
  });
}

/** How far behind learning is, for the dashboard and operational checks. */
export async function learningEventStats(organizationId: string) {
  return runWithTenant({ organizationId, source: "internal" }, async () => {
    const [rows, oldestPending] = await Promise.all([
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
    ]);

    const byStatus = Object.fromEntries(rows.map((row) => [row.status, row._count._all]));
    const pending = byStatus.RECORDED ?? 0;
    return {
      byStatus,
      pending,
      failed: byStatus.FAILED ?? 0,
      oldestPendingAt: oldestPending?.createdAt ?? null,
      lagMs: oldestPending ? Date.now() - oldestPending.createdAt.getTime() : 0,
    };
  });
}
