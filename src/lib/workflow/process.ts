import { governApplicationFailure, InvalidJobPayloadError, type ApplicationFailure } from "./applicationGovernor";
import { db } from "../db";
import { beginEmailExtraction, settleEmailExtraction } from "./emailExtractionStatus";
import { parseJson } from "../json";
import { claimJob, completeJob, failJob, heartbeatJob, releaseExpiredJobs, LEASE_MS, type JobScope } from "./jobs";
import { processInboundMessage, extractEnquiryById, checkEnquiryInventory } from "./enquiry";
import { ensureSourcingApproval } from "./approvals";
import { runSourcingForItem } from "../sourcing/engine";
import { resumeDeepResearchRun, runDeepResearchForItem } from "../sourcing/research/engine";
import { sendSupplierQuoteRequest, sendSupplierReminder } from "./supplierQuotes";
import { JOB_TYPES } from "../constants";
import { runWithTenant } from "../tenant";
import { recoverStaleOutboundClaims } from "../outbound/messages";
import { applyInventoryCheck } from "../inventory/check";
import { env } from "../env";
import { broadcastOrgRefresh } from "../realtime";
import { recordProgress, purgeProgressEvents, PROGRESS_STATES, type ProgressState } from "./progress";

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

function startedState(type: string): ProgressState {
  switch (type) {
    case JOB_TYPES.EXTRACT_ENQUIRY:
    case JOB_TYPES.REPROCESS_DOCUMENTS:
    case JOB_TYPES.INGEST_MESSAGE:
      return PROGRESS_STATES.EXTRACTING;
    case JOB_TYPES.CHECK_INVENTORY:
    case JOB_TYPES.CHECK_INVENTORY_BATCH:
      return PROGRESS_STATES.INVENTORY;
    case JOB_TYPES.RUN_SOURCING:
      return PROGRESS_STATES.SOURCING;
    case JOB_TYPES.RUN_DEEP_RESEARCH:
      return PROGRESS_STATES.RESEARCHING;
    default:
      return PROGRESS_STATES.RECEIVED;
  }
}

const STARTED_MESSAGES: Partial<Record<string, string>> = {
  [JOB_TYPES.EXTRACT_ENQUIRY]: "Reading the request and its documents",
  [JOB_TYPES.REPROCESS_DOCUMENTS]: "Re-reading the attached documents",
  [JOB_TYPES.INGEST_MESSAGE]: "Message received — reading it",
  [JOB_TYPES.CHECK_INVENTORY]: "Checking stock",
  [JOB_TYPES.CHECK_INVENTORY_BATCH]: "Checking stock for the extracted products",
  [JOB_TYPES.RUN_SOURCING]: "Searching suppliers",
  [JOB_TYPES.RUN_DEEP_RESEARCH]: "Researching suppliers in depth",
};

async function runCounterofferFollowup(payload: Record<string, string>): Promise<{ ok: boolean; message: string }> {
  const replyId = payload.replyId || null;
  let quoteId = payload.quoteId || null;
  let offerId = payload.offerId || null;

  if ((!quoteId || !offerId) && replyId) {
    const reply = await db.supplierEmailReply.findUnique({
      where: { id: replyId },
      select: { supplierQuoteId: true },
    }).catch(() => null);
    if (!quoteId) quoteId = reply?.supplierQuoteId ?? null;
  }
  if (!offerId && quoteId) {
    const quote = await db.supplierQuote.findUnique({
      where: { id: quoteId },
      include: { items: true },
    }).catch(() => null);
    const quoteItemId = quote?.items?.[0]?.id;
    if (quoteItemId) {
      const offer = await db.supplierOffer.findFirst({
        where: { quoteItemId },
        select: { id: true },
      }).catch(() => null);
      offerId = offer?.id ?? null;
    }
  }

  if (!quoteId || !offerId) throw new InvalidJobPayloadError("Missing quoteId or offerId for counteroffer follow-up.");
  const { afterSupplierOffer } = await import("../procurement/automation");
  await afterSupplierOffer({ offerId, quoteId, replyId });
  return { ok: true, message: "Counteroffer follow-up processed." };
}

export async function processJob(jobId: string, workerId: string): Promise<{ ok: boolean; message: string; failure?: ApplicationFailure }> {
  const job = await db.backgroundJob.findUnique({ where: { id: jobId } });
  if (!job) return { ok: false, message: "Job not found" };
  const payload = parseJson<Record<string, string>>(job.payloadJson, {});

  if(["REPROCESS_DOCUMENTS","CHECK_INVENTORY","CHECK_INVENTORY_BATCH","RUN_SOURCING","RUN_DEEP_RESEARCH","SEND_SUPPLIER_RFQ","RETRY_OPTION_DISCOVERY","SOURCING_ENQUIRY","REVIEW_PROCUREMENT"].includes(job.type)){
    const ownerId=await enquiryIdForJob(payload);
    if(ownerId&&await (await import("../procurement/ownership")).isResponsesOwned(ownerId))return {ok:true,message:"Responses procurement owns this enquiry; no legacy action was executed."};
  }

  // One durable checkpoint when work starts. Failures here never affect the job.
  if (!job.type.startsWith("OPS_")) {
    const enquiryId = await enquiryIdForJob(payload);
    const message = STARTED_MESSAGES[job.type];
    if (message) {
      await recordProgress({
        state: startedState(job.type),
        message,
        jobId: job.id,
        enquiryId,
      });
    }
  }

  if(payload.enquiryId&&([JOB_TYPES.EXTRACT_ENQUIRY,JOB_TYPES.PROCUREMENT_AGENT_REPLY,JOB_TYPES.PROCUREMENT_AGENT_BUYER,JOB_TYPES.PROCUREMENT_STOCK_RECHECK] as string[]).includes(job.type)){
    const elected=await (await import("../procurement/caseRuntime")).runAgentFirstCase({enquiryId:payload.enquiryId,jobId:job.id,workerId,attempt:job.attempts},job.type);
    if(elected)return elected;
  }
  switch (job.type) {
    case JOB_TYPES.PROCUREMENT_STOCK_RECHECK: {
      if(!payload.enquiryId||!payload.version||!/^\d+$/.test(payload.round??""))throw new InvalidJobPayloadError("Missing scoped warehouse recheck");
      return (await import("../procurement/responsesAgent")).runProcurementStockRecheck({enquiryId:payload.enquiryId,jobId:job.id,workerId,attempt:job.attempts},payload.version,Number(payload.round),payload.cursor??"");
    }
    case JOB_TYPES.PROCUREMENT_AGENT_BUYER: {
      if(!payload.eventId||!payload.enquiryId)throw new InvalidJobPayloadError("Missing current buyer event");
      return (await import("../procurement/buyerEvent")).runResponsesBuyer({enquiryId:payload.enquiryId,eventId:payload.eventId,jobId:job.id,workerId,attempt:job.attempts});
    }
    case JOB_TYPES.PROCUREMENT_AGENT_REPLY: {
      if(!payload.eventId||!payload.enquiryId)throw new InvalidJobPayloadError("Missing Procurement reply event");
      return (await import("../procurement/responsesReply")).runResponsesReply({enquiryId:payload.enquiryId,eventId:payload.eventId,jobId:job.id,workerId,attempt:job.attempts});
    }
    case JOB_TYPES.INGEST_MESSAGE: {
      if (!payload.messageId) throw new InvalidJobPayloadError("Missing messageId");
      const result = await processInboundMessage(payload.messageId);
      return { ok: true, message: `Message handled: ${result.outcome}` };
    }
    case JOB_TYPES.EXTRACT_ENQUIRY: {
      if (!payload.enquiryId) throw new InvalidJobPayloadError("Missing enquiryId");
      const agentResult=await (await import("../procurement/responsesAgent")).runResponsesExtraction({enquiryId:payload.enquiryId,jobId:job.id,workerId,attempt:job.attempts});
      if(agentResult) return agentResult;
      const fence = job.status === "PROCESSING" && job.lockedBy === workerId
        ? await beginEmailExtraction({ jobId: job.id, organizationId: job.organizationId,
          enquiryId: payload.enquiryId, workerId, attempt: job.attempts })
        : null;
      const result = await extractEnquiryById(payload.enquiryId, {
        forceDocumentProcessing: String(payload.forceDocumentProcessing) === "true",
        onTerminalEmailExtraction: fence ? requiresReview => settleEmailExtraction(fence, requiresReview) : undefined,
      });
      return {
        ok: true,
        message: `${result.items} product line${result.items === 1 ? "" : "s"} extracted${
          result.requiresReview ? " (review needed)" : ""
        }`,
      };
    }
    case JOB_TYPES.REPROCESS_DOCUMENTS: {
      if (payload.enquiryId) {
        const result = await extractEnquiryById(payload.enquiryId, { forceDocumentProcessing: true });
        return {
          ok: true,
          message: `Documents re-read; ${result.items} product line${result.items === 1 ? "" : "s"} retained`,
        };
      }
      if (payload.supplierReplyId) {
        const reply = await db.supplierEmailReply.findUnique({
          where: { id: payload.supplierReplyId },
          include: { attachments: true },
        });
        if (!reply) throw new Error("Supplier reply not found");
        const { processDocumentPackage } = await import("../intake/documentPackage");
        await processDocumentPackage({
          key: `supplier-reply:${reply.id}`,
          supplierReplyId: reply.id,
          force: true,
          attachments: reply.attachments.map((attachment) => ({
            id: attachment.id,
            filename: attachment.filename,
            mimeType: attachment.mimeType,
            storagePath: attachment.storagePath,
            sha256: attachment.sha256,
            sizeBytes: attachment.sizeBytes,
          })),
        });
        const { enrichSupplierReplyAi } = await import("./supplierReply");
        const ai = await enrichSupplierReplyAi(reply.id);
        return {
          ok: true,
          message: `Supplier documents re-read; AI pass ${ai.status.toLowerCase()}`,
        };
      }
      throw new InvalidJobPayloadError("Missing enquiryId or supplierReplyId");
    }
    case JOB_TYPES.CHECK_INVENTORY: {
      if (!payload.enquiryId) throw new InvalidJobPayloadError("Missing enquiryId");
      const count = await checkEnquiryInventory(payload.enquiryId);
      return { ok: true, message: `Stock checked for ${count} line${count === 1 ? "" : "s"}` };
    }
    case JOB_TYPES.CHECK_INVENTORY_BATCH: {
      if (!payload.enquiryId || !payload.itemIds || !Array.isArray(payload.itemIds)) {
        throw new InvalidJobPayloadError("Missing enquiryId or itemIds");
      }
      const result = await checkInventoryBatch(payload.itemIds);
      return {
        ok: true,
        message: `Inventory checked for ${result.checked} item${result.checked === 1 ? "" : "s"}; ${result.failed} failed`,
      };
    }
    case JOB_TYPES.RUN_SOURCING: {
      if (!payload.enquiryItemId) throw new InvalidJobPayloadError("Missing enquiryItemId");
      const result = await runSourcingForItem(payload.enquiryItemId, { discoveryOnly: String(payload.discoveryOnly) === "true" });
      if (result.offers > 0) {
        await ensureSourcingApproval(payload.enquiryItemId);
      }
      // Resume any durable independent-check requests that were waiting for
      // sourcing to finish. This makes the check survive worker restarts and
      // delayed sourcing. Do not overwrite a failed sourcing run with a
      // no-supplier review. A qualification failure here must propagate so the
      // scheduled worker retries the whole job instead of silently dropping
      // the pending request.
      if (result.status !== "FAILED") {
        const { resumePendingIndependentChecks } = await import("../procurement/automation");
        await resumePendingIndependentChecks({ enquiryItemId: payload.enquiryItemId });
      }
      return { ok: result.status !== "FAILED", message: result.message };
    }
    case JOB_TYPES.RUN_DEEP_RESEARCH: {
      const result = payload.runId
        ? await resumeDeepResearchRun(payload.runId, {})
        : payload.enquiryItemId
          ? await runDeepResearchForItem(payload.enquiryItemId, {
              maxRounds: payload.maxRounds ? Number(payload.maxRounds) : undefined,
              maxQueries: payload.maxQueries ? Number(payload.maxQueries) : undefined,
              maxUrls: payload.maxUrls ? Number(payload.maxUrls) : undefined,
              maxPagesPerDomain: payload.maxPagesPerDomain ? Number(payload.maxPagesPerDomain) : undefined,
              maxConcurrentPages: payload.maxConcurrentPages ? Number(payload.maxConcurrentPages) : undefined,
              budgetAed:
                payload.budgetAed != null && payload.budgetAed !== "" ? Number(payload.budgetAed) : undefined,
            })
          : (() => {
              throw new InvalidJobPayloadError("Missing enquiryItemId");
            })();
      if (result.alreadyRunning) {
        // Never report success for a job that did no work. A retry can resume a
        // stale run; a live one must be left to its current worker.
        return { ok: false, message: `${result.message} The existing run was left untouched.` };
      }
      return {
        ok: result.status !== "FAILED",
        message: `${result.message} Queries: ${result.queries}; pages: ${result.pages}.`,
      };
    }
    case JOB_TYPES.SEND_SUPPLIER_RFQ: {
      if (!payload.supplierQuoteId) throw new InvalidJobPayloadError("Missing supplierQuoteId");
      const result = await sendSupplierQuoteRequest(payload.supplierQuoteId);
      if (result.disposition === "POLICY_BLOCKED") {
        return { ok: false, message: result.detail, failure: { kind: "POLICY_BLOCKED", retry: false, message: result.detail } };
      }
      return { ok: result.ok, message: result.detail };
    }
    case JOB_TYPES.WHATSAPP_PRICE_REPLY: {
      if (!payload.replyId) throw new InvalidJobPayloadError("Missing replyId");
      const { sendCustomerPriceReply } = await import("../pricing/customerPriceReply");
      const result = await sendCustomerPriceReply(payload.replyId, null);
      // A withheld or uncertain reply belongs in the owner review list.
      return { ok: true, message: result.detail };
    }
    case JOB_TYPES.REVIEW_WHATSAPP_PRICE_HISTORY: {
      if (!payload.priceMessageId) throw new InvalidJobPayloadError("Missing priceMessageId");
      const { reviewWhatsAppPriceMessage } = await import("../pricing/whatsAppHistory");
      const reviewed = await reviewWhatsAppPriceMessage(payload.priceMessageId);
      return { ok: true, message: reviewed ? "Historical prices reviewed" : "No historical price review completed" };
    }
    case JOB_TYPES.SUPPLIER_REMINDER: {
      if (!payload.supplierQuoteId) throw new InvalidJobPayloadError("Missing supplierQuoteId");
      const result = await sendSupplierReminder(payload.supplierQuoteId);
      return { ok: result.ok, message: result.detail };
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
    case JOB_TYPES.EXTRACT_SUPPLIER_REPLY: {
      if (!payload.replyId) throw new InvalidJobPayloadError("Missing replyId");
      const { enrichSupplierReplyAi } = await import("./supplierReply");
      const result = await enrichSupplierReplyAi(payload.replyId);
      return {
        ok: true,
        message:
          result.status === "OK"
            ? "Supplier reply re-read by AI"
            : `AI reading pass unavailable: ${result.status}`,
      };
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
      const expired = await db.supplierQuote.updateMany({
        where: { status: { in: ["REQUESTED", "AWAITING_APPROVAL", "SENT"] }, expiresAt: { lt: now } },
        data: { status: "EXPIRED" },
      });
      // Progress is a short-lived audit trail, not permanent storage.
      const purged = await purgeProgressEvents(new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000));
      await db.whatsAppPriceMessage.deleteMany({
        where: { occurredAt: { lt: new Date(now.getTime() - 183 * 24 * 60 * 60 * 1_000) } },
      });
             await db.searchCache.deleteMany({ where: { expiresAt: { lt: now } } });
       return { ok: true, message: `Expired ${expired.count} supplier request(s); removed ${purged} old progress event(s).` };
     }
    case JOB_TYPES.REVIEW_PROCUREMENT: {
      if (!payload.enquiryId) throw new InvalidJobPayloadError("Missing enquiryId");
      const { orchestrateProcurementReview } = await import("../procurement/review");
      const result = await orchestrateProcurementReview(payload.enquiryId);
      return { ok: true, message: `Procurement review: ${result.status}, ${result.comparisons ?? 0} comparison(s)` };
    }
    case JOB_TYPES.RETRY_OPTION_DISCOVERY: {
      const {retryOptionDiscovery}=await import("../unattended/optionDiscoveryRecovery");
      return {ok:true,message:await retryOptionDiscovery(job.organizationId,job.idempotencyKey,payload)};
    }
    case JOB_TYPES.SOURCING_ENQUIRY: {
      if (!payload.enquiryId) throw new InvalidJobPayloadError("Missing enquiryId");
      const { runUnattendedForEnquiry } = await import("../unattended/orchestrator");
      const policy = await db.sourcingPolicy.count();
      if (policy === 0) return { ok: true, message: "No unattended sourcing policy; legacy flow applies." };
      const result = await runUnattendedForEnquiry(payload.enquiryId);
      return {
        ok: true,
        message: `Unattended sourcing: plan ${result.plan.status ?? "pending"}, allocation ${result.allocation.status ?? "pending"}${
          result.allocation.releaseReason ? ` (${result.allocation.releaseReason})` : ""
        }`,
      };
    }
    case JOB_TYPES.SOURCING_TICK: {
      const { runUnattendedTick } = await import("../unattended/orchestrator");
      const policy = await db.sourcingPolicy.count();
      if (policy === 0) return { ok: true, message: "No unattended sourcing policy; nothing to tick." };
      const result = await runUnattendedTick();
      return {
        ok: true,
        message: `Unattended sourcing tick: ${result.enquiries} enquiry(ies) checked; digest ${
          result.digest ? `${result.digest.status} (${result.digest.localDate})` : "not due"
        }.`,
      };
    }
    case JOB_TYPES.PROCESS_COUNTEROFFER: {
      const payloadRecord = payload as Record<string, string>;
      if (payloadRecord.reviewId || payloadRecord.externalMessageId) {
        const { processCustomerCounterofferReview } = await import("../orders/customerCounteroffer");
        const result = await processCustomerCounterofferReview({
          reviewId: payloadRecord.reviewId ?? null,
          externalMessageId: payloadRecord.externalMessageId ?? null,
        });
        if (!result.ok) throw new Error(result.error ?? "Counteroffer processing failed.");
        return { ok: true, message: result.duplicate ? "Counteroffer already handled." : "Counteroffer processed." };
      }
      return await runCounterofferFollowup(payload);
    }
    case JOB_TYPES.COUNTEROFFER_FOLLOWUP:
    case JOB_TYPES.PROCESS_SUPPLIER_COUNTEROFFER:
    case JOB_TYPES.SUPPLIER_COUNTEROFFER:
    case JOB_TYPES.INITIATE_COUNTEROFFER:
    case JOB_TYPES.COUNTEROFFER: {
      return runCounterofferFollowup(payload);
    }
    default:
      if (payload.quoteId || payload.replyId || payload.offerId) {
        try {
          return await runCounterofferFollowup(payload);
        } catch (error) {
          // Keep unknown job types failing normally when the payload is not a
          // counteroffer follow-up.
          if (!(error instanceof Error) || !/counteroffer|quote|reply|offer/i.test(error.message)) {
            throw error;
          }
        }
      }
      return { ok: false, message: `Unknown job type ${job.type}` };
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

export type JobRunOutcome = "completed" | "retry" | "failed" | "lost" | "none";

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
  const job = await claimJob(workerId, scope, excludeResearch);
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
    if (result.ok) {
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
      const failed = await failJob(job.id, workerId, failure.message, { stopRetry: !failure.retry });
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
  if (outcome === "failed" && payload.enquiryItemId &&
      (job.type === JOB_TYPES.RUN_SOURCING || job.type === JOB_TYPES.RUN_DEEP_RESEARCH)) {
    await runWithTenant({ organizationId: job.organizationId, source: "job" }, () =>
      db.enquiryItem.updateMany({
        where: { id: payload.enquiryItemId, sourcingStatus: { in: ["QUEUED", "SEARCHING"] } },
        data: { sourcingStatus: "FAILED" },
      })).catch(() => undefined);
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
