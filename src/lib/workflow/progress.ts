import { db } from "../db";
import { getTenantId } from "../tenant";
import { stringifyJson } from "../json";

/**
 * Durable processing progress.
 *
 * Every row is a checkpoint that another process (or the same customer's browser
 * half an hour later) can replay. Progress is deliberately stored in PostgreSQL:
 * a realtime provider is optional in this deployment, and a lost push must never
 * mean lost progress. `id` is monotonic, so `after` cursors are gap-free and a
 * duplicate delivery is simply dropped by the client.
 */

export const PROGRESS_STATES = {
  RECEIVED: "RECEIVED",
  EXTRACTING: "EXTRACTING",
  INVENTORY: "INVENTORY",
  SOURCING: "SOURCING",
  RESEARCHING: "RESEARCHING",
  OFFERS: "OFFERS",
  REVIEW: "REVIEW",
  AWAITING_APPROVAL: "AWAITING_APPROVAL",
  DONE: "DONE",
  FAILED: "FAILED",
} as const;

export type ProgressState = (typeof PROGRESS_STATES)[keyof typeof PROGRESS_STATES];

export type ProgressInput = {
  state: ProgressState;
  message: string;
  jobId?: string | null;
  enquiryId?: string | null;
  detail?: Record<string, unknown>;
};

export type ProgressEvent = {
  id: string;
  state: string;
  message: string;
  detail: Record<string, unknown>;
  jobId: string | null;
  enquiryId: string | null;
  createdAt: Date;
};

/** Progress must never break the work it describes. */
export async function recordProgress(input: ProgressInput): Promise<void> {
  const organizationId = getTenantId();
  if (!organizationId) return;
  try {
    await db.jobProgressEvent.create({
      data: {
        organizationId,
        jobId: input.jobId ?? null,
        enquiryId: input.enquiryId ?? null,
        state: input.state,
        message: input.message.slice(0, 500),
        detailJson: stringifyJson(input.detail ?? {}),
      },
    });
  } catch (error) {
    console.error("[progress] could not record event", error instanceof Error ? error.message : "unknown");
  }
}

function toEvent(row: {
  id: bigint;
  state: string;
  message: string;
  detailJson: string;
  jobId: string | null;
  enquiryId: string | null;
  createdAt: Date;
}): ProgressEvent {
  let detail: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(row.detailJson || "{}");
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) detail = parsed as Record<string, unknown>;
  } catch {
    detail = {};
  }
  return {
    id: row.id.toString(),
    state: row.state,
    message: row.message,
    detail,
    jobId: row.jobId,
    enquiryId: row.enquiryId,
    createdAt: row.createdAt,
  };
}

/**
 * Events for one tenant, optionally narrowed to one enquiry, strictly after the
 * caller's cursor. Bounded so a reconnecting client cannot ask for everything.
 */
export async function listProgressEvents(options: {
  organizationId: string;
  enquiryId?: string | null;
  after?: string | null;
  limit?: number;
}): Promise<ProgressEvent[]> {
  let afterId = 0n;
  if (options.after && /^\d+$/.test(options.after)) afterId = BigInt(options.after);
  const limit = Math.max(1, Math.min(options.limit ?? 100, 200));
  const rows = await db.jobProgressEvent.findMany({
    where: {
      organizationId: options.organizationId,
      ...(options.enquiryId ? { enquiryId: options.enquiryId } : {}),
      ...(afterId > 0n ? { id: { gt: afterId } } : {}),
    },
    orderBy: { id: "asc" },
    take: limit,
  });
  return rows.map(toEvent);
}

/** Newest events for display, oldest first so the UI can append them directly. */
export async function recentProgressForEnquiry(
  organizationId: string,
  enquiryId: string,
  limit = 12,
): Promise<ProgressEvent[]> {
  const rows = await db.jobProgressEvent.findMany({
    where: { organizationId, enquiryId },
    orderBy: { id: "desc" },
    take: Math.max(1, Math.min(limit, 50)),
  });
  return rows.map(toEvent).reverse();
}

/**
 * Retention for the progress ledger. Called by the existing PURGE_EXPIRED job so
 * no new scheduler is introduced.
 */
export async function purgeProgressEvents(olderThan: Date): Promise<number> {
  const result = await db.jobProgressEvent.deleteMany({ where: { createdAt: { lt: olderThan } } });
  return result.count;
}
