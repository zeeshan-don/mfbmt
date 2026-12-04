import type { Prisma } from "@prisma/client";
import { db } from "../db";
import { getTenantId, runWithTenant } from "../tenant";
import { MAX_LEARNING_ATTEMPTS } from "./constants";
import type { LearningEventType } from "./types";

/** Deterministic identifiers that let us replay or retry an event safely. */
function dedupeKey(
  type: LearningEventType,
  tenantId: string,
  parts: (string | undefined)[],
): string {
  // Stable ordering so the key does not depend on array iteration.
  const refs = parts.filter((p): p is string => Boolean(p)).sort();
  return `${type}|${tenantId}|${refs.join(";")}`;
}

export interface RecordLearningEventInput {
  type: LearningEventType;
  sourceEnquiryId?: string;
  sourceEnquiryItemId?: string;
  sourceEventId?: string;
  supplierId?: string;
  actorLabel?: string;
  /** Extra discriminators that make otherwise identical events distinct. */
  refs?: string[];
  payloadJson?: Record<string, unknown>;
  /** Explicit, server-derived tenant. Falls back to the ambient context. */
  organizationId?: string;
}

/**
 * Record a learning event durably and idempotently. If an identical event
 * was already recorded for this tenant + dedupe key, the existing row is
 * returned and nothing is duplicated.
 *
 * Pass `tx` to write the event inside the caller's transaction. This is the
 * durable-outbox pattern: the event row commits atomically with the business
 * change it describes, so a crash between the write and the event cannot lose
 * it. Materialisation then happens asynchronously (and retryably) in
 * `drainLearningEvents`.
 */
export async function recordLearningEvent(
  {
    type,
    sourceEnquiryId,
    sourceEnquiryItemId,
    sourceEventId,
    supplierId,
    actorLabel = "system",
    refs = [],
    payloadJson = {},
    organizationId,
  }: RecordLearningEventInput,
  tx?: Prisma.TransactionClient,
): Promise<{ id: string; dedupeKey: string }> {
  const tenantId = organizationId ?? getTenantId();
  if (!tenantId) {
    throw new Error(
      "recordLearningEvent requires a tenant. Wrap the caller in `runWithTenant` or pass `organizationId`.",
    );
  }

  const key = dedupeKey(type, tenantId, [
    sourceEnquiryId,
    sourceEnquiryItemId,
    sourceEventId,
    supplierId,
    ...refs,
  ]);

  const client = tx ?? db;
  const write = () =>
    client.learningEvent.upsert({
      where: { organizationId_dedupeKey: { organizationId: tenantId, dedupeKey: key } },
      // An idempotent replay must never move a PROCESSED event back to
      // RECORDED, so the existing row is left untouched.
      update: {},
      create: {
        organizationId: tenantId,
        type,
        dedupeKey: key,
        sourceEventId: sourceEventId ?? null,
        enquiryId: sourceEnquiryId ?? null,
        enquiryItemId: sourceEnquiryItemId ?? null,
        supplierId: supplierId ?? null,
        actorLabel,
        payloadJson: JSON.stringify(payloadJson),
        status: "RECORDED",
      },
      select: { id: true, dedupeKey: true },
    });

  // A transaction client is already tenant-scoped by its caller.
  if (tx) return write();

  return organizationId
    ? runWithTenant({ organizationId, source: "internal" }, write)
    : write();
}

/** Terminal states: a replay must never re-materialise or reset these. */
export const TERMINAL_LEARNING_STATUSES = ["PROCESSED", "SKIPPED", "QUARANTINED"] as const;

export async function markLearningEventProcessed(id: string): Promise<void> {
  await db.learningEvent.update({
    where: { id },
    data: {
      status: "PROCESSED",
      processedAt: new Date(),
      lockedUntil: null,
      lastError: null,
      statusReason: null,
    },
  });
}

/** A valid event with no applicable learning rule. Success, not failure. */
export async function markLearningEventSkipped(id: string, reason: string): Promise<void> {
  await db.learningEvent.update({
    where: { id },
    data: {
      status: "SKIPPED",
      processedAt: new Date(),
      lockedUntil: null,
      statusReason: reason.slice(0, 500),
      lastError: null,
    },
  });
}

export async function markLearningEventFailed(id: string, error: string): Promise<void> {
  // The attempt count is persisted so a transient failure is retried with
  // backoff by `drainLearningEvents`, and a permanently broken rule stops after
  // a capped number of attempts instead of looping forever.
  await db.learningEvent.update({
    where: { id },
    data: {
      status: "FAILED",
      processedAt: new Date(),
      lockedUntil: null,
      lastError: error.slice(0, 2000),
      statusReason: null,
      attempts: { increment: 1 },
    },
  });
}

/**
 * Permanent failure: the payload can never succeed as written. Quarantined
 * events are never retried automatically; an operator inspects or repairs the
 * payload and re-queues it explicitly.
 */
export async function markLearningEventQuarantined(id: string, reason: string): Promise<void> {
  await db.learningEvent.update({
    where: { id },
    data: {
      status: "QUARANTINED",
      processedAt: new Date(),
      lockedUntil: null,
      lastError: reason.slice(0, 2000),
      statusReason: reason.slice(0, 500),
    },
  });
}

/**
 * Claim an event for one worker. The conditional update is the lock: two
 * concurrent drains race on the same row and exactly one wins. A lease that is
 * never released (worker crash) expires and the event becomes claimable again.
 */
export async function claimLearningEvent(id: string, leaseMs: number): Promise<boolean> {
  const now = new Date();
  const result = await db.learningEvent.updateMany({
    where: {
      id,
      status: { in: ["RECORDED", "FAILED"] },
      attempts: { lt: MAX_LEARNING_ATTEMPTS },
      OR: [{ lockedUntil: null }, { lockedUntil: { lt: now } }],
    },
    data: { lockedUntil: new Date(now.getTime() + leaseMs) },
  });
  return result.count === 1;
}

/**
 * Operator action: return a failed or quarantined event to the queue after the
 * cause has been fixed. Idempotent materialisation means a replay cannot create
 * duplicate knowledge.
 */
export async function requeueLearningEvent(id: string, actorLabel: string): Promise<boolean> {
  const result = await db.learningEvent.updateMany({
    where: { id, status: { in: ["FAILED", "QUARANTINED"] } },
    data: {
      status: "RECORDED",
      attempts: 0,
      lastError: null,
      statusReason: `Re-queued by ${actorLabel}`,
      lockedUntil: null,
      processedAt: null,
    },
  });
  return result.count === 1;
}

/** Paginated recent events for one tenant, for the learning dashboard. */
export async function listLearningEvents({
  organizationId,
  limit = 40,
  cursor,
}: {
  organizationId: string;
  limit?: number;
  cursor?: string;
}) {
  return runWithTenant({ organizationId, source: "internal" }, () =>
    db.learningEvent.findMany({
      where: { organizationId },
      take: limit + 1,
      cursor: cursor ? { id: cursor } : undefined,
      orderBy: { createdAt: "desc" },
      select: {
        id: true,
        type: true,
        status: true,
        attempts: true,
        statusReason: true,
        lastError: true,
        enquiryId: true,
        enquiryItemId: true,
        supplierId: true,
        actorLabel: true,
        payloadJson: true,
        createdAt: true,
        processedAt: true,
      },
    }),
  );
}
