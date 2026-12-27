import { governApplicationFailure, InvalidJobPayloadError, type ApplicationFailure } from "./applicationGovernor";
import { db } from "../db";
import { parkedHistoricalWork } from "../procurement/retiredWorkflow";
import { parseJson } from "../json";
import { claimJob, completeJob, failJob, heartbeatJob, releaseExpiredJobs, LEASE_MS, type JobScope } from "./jobs";
import { processInboundMessage } from "./enquiry";
import { JOB_TYPES } from "../constants";
import { runWithTenant } from "../tenant";
import { recoverStaleOutboundClaims } from "../outbound/messages";
import { applyInventoryCheck } from "../inventory/check";
import { env } from "../env";
import { broadcastOrgRefresh } from "../realtime";
import { recordProgress, purgeProgressEvents, PROGRESS_STATES } from "./progress";

/**
 * Executes one job. Handlers are idempotent: a retried job must not duplicate
 * enquiries, searches, offers or outbound messages.
 *
 * Long handlers run with a heartbeat so their lease is renewed; if the lease is
 * lost the result is discarded rather than written over a reclaimed job.
 */
/** The enquiry a job is about, so progress lands on the page the owner is watching. */
async function enquiryIdForJob(payload: Record<string, string>): Promise<string | null> {
  if (payload.enquiryId) return payload.enquiryId;
  if (!payload.enquiryItemId) return null;
  const item = await db.enquiryItem
    .findUnique({ where: { id: payload.enquiryItemId }, select: { enquiryId: true } })
    .catch(() => null);
  return item?.enquiryId ?? null;
}

const CASE_WAKES: ReadonlySet<string> = new Set([JOB_TYPES.EXTRACT_ENQUIRY, JOB_TYPES.PROCUREMENT_AGENT_BUYER, JOB_TYPES.PROCUREMENT_AGENT_REPLY]);
const KNOWN_JOB_TYPES: ReadonlySet<string> = new Set(Object.values(JOB_TYPES));

export async function processJob(jobId: string, workerId: string): Promise<{ ok: boolean; message: string; failure?: ApplicationFailure; parked?: boolean }> {
  const job = await db.backgroundJob.findUnique({ where: { id: jobId } });
  if (!job) return { ok: false, message: "Job not found" };
  const payload = parseJson<Record<string, string>>(job.payloadJson, {});

  // The production queue has one procurement decision-maker. A source, a
  // historical V1 record, a quote ID, or a job name cannot elect another.
  if (CASE_WAKES.has(job.type)) {
    if (!payload.enquiryId) throw new InvalidJobPayloadError("Missing enquiryId");
    const result = await (await import("../procurement/caseRuntime")).runAgentFirstCase({
      enquiryId: payload.enquiryId, jobId: job.id, workerId, attempt: job.attempts,
    }, job.type);
    return result ?? parkedHistoricalWork();
  }
  switch (job.type) {
    case JOB_TYPES.PROCUREMENT_STOCK_RECHECK: {
      if (!payload.enquiryId || !payload.version || !/^\d+$/.test(payload.round ?? "")) throw new InvalidJobPayloadError("Missing scoped warehouse recheck");
      // This timer is only a source/lease/version-bound deterministic read
      // originally scheduled by the V2 planner, never an archived V1 continuation.
      const owner=await (await import("../procurement/activeCaseOwnership")).isActiveV2Case(db,job.organizationId,payload.enquiryId);
      if (!owner) return parkedHistoricalWork();
      return (await import("../procurement/responsesAgent")).runProcurementStockRecheck({enquiryId:payload.enquiryId,jobId:job.id,workerId,attempt:job.attempts},payload.version,Number(payload.round),payload.cursor??"");
    }
    case JOB_TYPES.INGEST_MESSAGE: {
      if (!payload.messageId) throw new InvalidJobPayloadError("Missing messageId");
      const result = await processInboundMessage(payload.messageId);
      return { ok: true, message: `Message handled: ${result.outcome}` };
    }
    case JOB_TYPES.SYNC_EMAIL: {
      const { syncEmailIntake } = await import("../email/sync");
      const result = await syncEmailIntake({
        trigger: (payload.trigger as "poll" | "push" | "manual" | "initial") ?? "poll",
      });
      return { ok: result.ok, message: result.detail };
    }
    case JOB_TYPES.RENEW_EMAIL_WATCH: {
      const { renewEmailSubscriptions } = await import("../email/sync");
      const result = await renewEmailSubscriptions();
      return { ok: result.ok, message: result.detail };
    }
    case JOB_TYPES.OPS_CHECK: {
      const { runOpsCheck } = await import("../ops-monitor");
      const result = await runOpsCheck();
      return { ok: true, message: `Operational checks complete${result.alerted.length ? ` (${result.alerted.join(", ")})` : ""}` };
    }
    case JOB_TYPES.OPS_DIGEST: {
      const { sendDailyDigest } = await import("../ops-monitor");
      const result = await sendDailyDigest();
      return { ok: true, message: result.sent ? "Daily digest sent" : "Daily digest already sent" };
    }
    case JOB_TYPES.DRAIN_LEARNING: {
      // The durable consumer for the learning-event outbox. Bounded per run; the
      // job is re-enqueued on the recurring schedule, so a backlog drains over
      // several passes instead of one unbounded batch.
      const { drainLearningEvents } = await import("../learning/processor");
      const result = await drainLearningEvents({
        organizationId: job.organizationId,
        limit: payload.limit ? Number(payload.limit) : 25,
      });
      return {
        ok: true,
        message: `Learning: ${result.processed} processed, ${result.failed} failed, ${result.remaining} remaining.`,
      };
    }
    case JOB_TYPES.PURGE_EXPIRED: {
      const now = new Date();
      // Source retention housekeeping does not advance or expire a historical commercial record.
      // Progress is a short-lived audit trail, not permanent storage.
      const purged = await purgeProgressEvents(new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000));
      await db.whatsAppPriceMessage.deleteMany({
        where: { occurredAt: { lt: new Date(now.getTime() - 183 * 24 * 60 * 60 * 1_000) } },
      });
             await db.searchCache.deleteMany({ where: { expiresAt: { lt: now } } });
       return { ok: true, message: `Removed ${purged} old progress event(s).` };
     }
    default:
      // No guessing intent from a quoteId, offerId or replyId. A known old
      // operation is parked durably by the same lease; an unknown kind cannot act.
      if (KNOWN_JOB_TYPES.has(job.type) || payload.quoteId || payload.replyId || payload.offerId)
        return parkedHistoricalWork();
      throw new InvalidJobPayloadError("Unrecognized job type");
  }
}

/** Runs a handler with a lease heartbeat until it settles. */
async function withHeartbeat<T>(jobId: string, workerId: string, run: () => Promise<T>): Promise<T> {
  const interval = Math.max(5_000, Math.min(LEASE_MS() / 3, 30_000));
  const timer = setInterval(() => {
    void heartbeatJob(jobId, workerId).catch(() => undefined);
  }, interval);
  if (typeof timer === "object" && "unref" in timer) timer.unref();
  try {
    return await run();
  } finally {
    clearInterval(timer);
  }
}

export type JobRunOutcome = "completed" | "parked" | "retry" | "failed" | "lost" | "none";

export type JobRunResult = {
  /** True when a job was claimed and handled (successfully or not). */
  ran: boolean;
  jobId: string | null;
  outcome: JobRunOutcome;
};

export async function runNextJob(workerId: string, scope?: JobScope, excludeResearch = false): Promise<JobRunResult> {
  await releaseExpiredJobs(scope);
  // A worker can die after claiming an outbound message but before recording a
  // provider outcome. Sweep those expired SENDING leases into UNKNOWN here so
  // both the long-running worker and the QStash watchdog make them visible for
  // human reconciliation instead of leaving them stuck forever.
  if (!scope) await recoverStaleOutboundClaims();
  let job = await claimJob(workerId, scope, excludeResearch);
  // Bounded one-time recovery of verified unprocessed HTML-layout intake, on an
  // otherwise idle queue. Never repeat an already effected procurement case.
  if(!job&&await (await import("../procurement/neutralLayoutRecovery")).recoverNeutralLayoutCases(scope))job=await claimJob(workerId,scope,excludeResearch);
  if(!job&&await (await import("../procurement/attachmentNeutralRecovery")).recoverAttachmentNeutralCases(scope))job=await claimJob(workerId,scope,excludeResearch);
  if(!job&&!excludeResearch&&await (await import("../procurement/preliminaryPublicWaitingRecovery")).recoverPreliminaryPublicWaitingCases(scope))job=await claimJob(workerId,scope,excludeResearch);
  if(!job&&!excludeResearch)await (await import("../procurement/preliminaryPendingDispatchRecovery")).resumePreliminaryPendingDispatch(scope);
  if (!job) return { ran: false, jobId: null, outcome: "none" };
  let outcome: JobRunOutcome = "completed";
  const payload = parseJson<Record<string, string>>(job.payloadJson, {});
  const enquiryId = await enquiryIdForJob(payload).catch(() => null);
  try {
    // Execute inside the owning tenant so every lookup, integration credential
    // and audit entry is scoped to that company.
    const result = await withHeartbeat(job.id, workerId, () =>
      runWithTenant({ organizationId: job.organizationId, source: "job" }, () => processJob(job.id, workerId)),
    );
    if (result.parked) {
      const settled=await completeJob(job.id, workerId, result.message, true);
      outcome=settled?"parked":"lost";
      if(settled) await runWithTenant({organizationId:job.organizationId,source:"job"},()=>recordProgress({state:PROGRESS_STATES.REVIEW,message:result.message,jobId:job.id,enquiryId,detail:{type:job.type,retiredExecutor:true}}));
    } else if (result.ok) {
      const completed = await completeJob(job.id, workerId, result.message);
      if (!completed) {
        outcome = "lost";
        console.warn(`[worker] lost the lease for job ${job.id}; result was not written.`);
      } else {
        await recordProgress({
          state: PROGRESS_STATES.DONE,
          message: result.message,
          jobId: job.id,
          enquiryId,
          detail: { type: job.type },
        });
        await runWithTenant({ organizationId: job.organizationId, source: "job" }, () =>
          import("../assistant/notify")
            .then(({ notifyAssistantJobWatchers }) =>
              notifyAssistantJobWatchers({ jobId: job.id, status: "COMPLETED", message: result.message }),
            )
            .catch(() => 0),
        );
      }
    } else {
      const failure = result.failure ?? governApplicationFailure(job.type, result.message);
      const failed = await failJob(job.id, workerId, failure.message, { stopRetry: !failure.retry, retryAfterMs: failure.retryAfterMs });
      outcome = failed === "lost" ? "lost" : failed === "failed" ? "failed" : "retry";
      if (failed === "lost") console.warn(`[worker] lost the lease for job ${job.id}; failure was not recorded.`);
      if (outcome === "failed") {
        await recordProgress({
          state: PROGRESS_STATES.FAILED,
          message: failure.message,
          jobId: job.id,
          enquiryId,
          detail: { type: job.type, governorReason: failure.kind },
        });
        await runWithTenant({ organizationId: job.organizationId, source: "job" }, () =>
          import("../assistant/notify")
            .then(({ notifyAssistantJobWatchers }) =>
              notifyAssistantJobWatchers({ jobId: job.id, status: "FAILED", message: failure.message }),
            )
            .catch(() => 0),
        );
      }
    }
  } catch (error) {
    const failure = governApplicationFailure(job.type, error);
    const failed = await failJob(job.id, workerId, failure.message, { stopRetry: !failure.retry });
    outcome = failed === "lost" ? "lost" : failed === "failed" ? "failed" : "retry";
    if (failed === "lost") console.warn(`[worker] lost the lease for job ${job.id} while handling an error.`);
    if (outcome === "failed") {
      await recordProgress({
        state: PROGRESS_STATES.FAILED,
        message: failure.message,
        jobId: job.id,
        enquiryId,
        detail: { type: job.type, governorReason: failure.kind },
      });
      await runWithTenant({ organizationId: job.organizationId, source: "job" }, () =>
        import("../assistant/notify")
          .then(({ notifyAssistantJobWatchers }) =>
            notifyAssistantJobWatchers({
              jobId: job.id,
              status: "FAILED",
              message: failure.message,
            }),
          )
          .catch(() => 0),
      );
    }
  }
  // Any job can change data the UI is showing. Tell the owning company's open
  // tabs to re-render, regardless of whether this attempt succeeded or failed.
  await broadcastOrgRefresh(job.organizationId, "job");
  return { ran: true, jobId: job.id, outcome };
}

/**
 * Checks inventory for multiple enquiry items in parallel with a controlled
 * concurrency ceiling. Each item is independent, so they can run concurrently,
 * but unbounded parallelism would saturate the database connection pool.
 */
export async function checkInventoryBatch(itemIds: string[]): Promise<{ checked: number; failed: number }> {
  if (itemIds.length === 0) return { checked: 0, failed: 0 };
  const concurrency = Math.max(1, Math.min(env.INVENTORY_BATCH_CONCURRENCY ?? 5, 20));
  let checked = 0;
  let failed = 0;
  const results = new Array<{ ok: boolean }>(itemIds.length);
  for (let i = 0; i < itemIds.length; i += concurrency) {
    const chunk = itemIds.slice(i, i + concurrency);
    const promises = chunk.map(async (itemId, idx) => {
      const slot = i + idx;
      try {
        await applyInventoryCheck(itemId);
        results[slot] = { ok: true };
      } catch (error) {
        results[slot] = { ok: false };
        console.error(`[inventory-batch] failed to check item ${itemId}:`, error instanceof Error ? error.message : error);
      }
    });
    await Promise.all(promises);
  }
  for (const r of results) {
    if (r.ok) checked += 1;
    else failed += 1;
  }
  return { checked, failed };
}
