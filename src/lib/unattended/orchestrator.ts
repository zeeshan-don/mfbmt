import { SUPPLIER_REMINDER_TERMS } from "./commercialWording";
import { randomUUID } from "node:crypto";
import { db, rawDb } from "../db";
import { requireTenantId } from "../tenant";
import { parseJson, stringifyJson } from "../json";
import { sourcingNow } from "./clock";
import { evaluateWorkspaceSourcingMode, getWorkspaceAutomationConfig } from "../automation/workspaceControls";
import { getSourcingPolicy, outreachPermission, followUpPermission, negotiationPermission, isCompanyRoundMode, isOwnerApprovalWorkflow, type SourcingPolicyRecord } from "./policy";
import { discoverEnquiryLines, ensureDiscoveryRecords } from "./discovery";
import {
  buildPlanPayload,
  createOrUpdateCollectionPlan,
  freezeOutreachPlan,
  queuePlanAmendments,
  awaitingEligibleSuppliers,
  dispatchPendingForEnquiry,
  enqueueUnattendedMessage,
} from "./planning";
import { queueClarificationsForEnquiry, startNegotiationRound } from "./replies";
import { chooseRfqPresentation, type RfqOptionalQuestion, type RfqPresentationSignals } from "./rfqPresentation";
import { currentCustomerQuoteCurrency, rfqCustomerTermSourceSelect } from "./rfqCustomerTerms";
import { computeAllocationCandidate, releaseAllocationPlan, checkReleasedPlanValidity } from "./allocation";
import {
  createAndSendCustomerQuotation,
  processAcceptanceReviewUnattended,
  ensurePurchaseOrdersForSalesOrder,
  resolveAutomationActorId,
} from "./resale";
import { deliverThroughTransport } from "./transport";
import { runRecordedOptionsDispatch, sourceOptionsRecordingEnabled } from "./sourceOptionsDispatch";
import { mailboxRoleForOutboundKind, mailboxSenderForRole } from "../email/mailboxes";
import { runCompanySourcingTick } from "./rounds";
import { sweepCompanyRfqDispatch, type CompanyDispatchSweep } from "./companyDispatchRecovery";
import { companyRfqAcceptedHold, companyRfqInFlightHold } from "./companyRfqLineFence";
import { companyEnquirySettlementReadiness, processCompanyNegotiationsForEnquiry, type IndependentLineComparison } from "./batchNegotiation";

// The model picks presentation only. Procurement facts and recipients never enter
// its prompt. This latency-bounded preflight is deliberately outside the
// commercial transaction; the formatter rebuilds every fact from locked data.
async function choosePresentationForNewRfq(
  enquiryId: string,
  change: RfqPresentationSignals["change"],
  lines: ReadonlyArray<{ description: string; toSource: number }>,
) {
  if (lines.length === 0) return null;
  try {
    const enquiry = await db.enquiry.findUnique({ where: { id: enquiryId }, select: { deliveryLocation: true, deliveryDate: true, ...rfqCustomerTermSourceSelect } });
    if (!enquiry) return null;
    const relevantQuestions: RfqOptionalQuestion[] = ["ALTERNATIVE_OFFER"];
    if (lines.some((line) => line.toSource > 1)) relevantQuestions.push("PARTIAL_SUPPLY");
    if (lines.some((line) => /\b(?:flg|flange|pipe|valve|fitting|tee|elbow|ASTM|ASME|API|VLV)\b/i.test(line.description))) {
      relevantQuestions.push("TECHNICAL_DATASHEET", "MILL_CERTIFICATE");
    }
    return await chooseRfqPresentation({
      lineCount: lines.length,
      change,
      hasDeliveryLocation: Boolean(enquiry.deliveryLocation?.trim()),
      hasDeliveryDate: Boolean(enquiry.deliveryDate),
      // Enquiry.currency defaults to AED even when the customer did not request it.
      hasCurrency: Boolean(currentCustomerQuoteCurrency(enquiry)),
      relevantQuestions,
    });
  } catch {
    return null; // The protected formatter still produces a truthful RFQ.
  }
}

async function choosePresentationForFrozenAdditions(enquiryId: string) {
  try {
    const [payload, threads] = await Promise.all([
      buildPlanPayload(enquiryId),
      db.supplierThread.findMany({
        where: { enquiryId },
        select: { supplierId: true, lines: { where: { state: { not: "REMOVED" } }, select: { enquiryItemId: true } } },
      }),
    ]);
    const active = new Map(threads.map((thread) => [thread.supplierId, new Set(thread.lines.map((line) => line.enquiryItemId))]));
    const additions = new Set(payload.suppliers.flatMap((supplier) => supplier.lines
      .filter((line) => !active.get(supplier.supplierId)?.has(line.enquiryItemId))
      .map((line) => line.enquiryItemId)));
    // No model call when every selected supplier already has the latest lines.
    return await choosePresentationForNewRfq(enquiryId, "AMENDMENT", payload.lines.filter((line) => additions.has(line.enquiryItemId) && line.toSource > 0));
  } catch {
    return null;
  }
}

export type UnattendedRunSummary = {
  policyMode: true;
  enquiryId: string;
  clock: string;
  discovery: {
    discovered: number;
    stockCovered: number;
    clarify: number;
    hardCap: number;
    qualifiedLines: number;
  };
  plan: { version: number | null; status: string | null; frozen: boolean };
  messages: {
    initialQueuedOrSent: number;
    amendments: number;
    clarifications: number;
    negotiations: number;
    reminders: number;
    recordedOptions?: Awaited<ReturnType<typeof runRecordedOptionsDispatch>>;
  };
  allocation: {
    planId: string | null;
    version: number | null;
    status: string | null;
    standardTotal: number | null;
    fasterTotal: number | null;
    firstComparableTotal: number | null;
    quotedReduction: number | null;
    realizedSavings: number | null;
    coverageComplete: boolean | null;
    released: boolean;
    releaseReason?: string;
  };
  customerQuote?: {
    attempted: boolean;
    quotationId?: string;
    quoteNumber?: string;
    messageStatus?: string | null;
    reason?: string;
  };
  purchaseOrders?: Array<{ id: string; poNumber: string; supplierName: string; status: string; messageStatus: string | null }>;
  acceptanceReviewsProcessed: Array<{ reviewId: string; ok: boolean; reason?: string; salesOrderId?: string }>;
  /** Internal read-only comparisons; not allocations, customer prices or approvals. */
  independentComparisons?: IndependentLineComparison[];
  blockedReason?: string;
};

function loadPolicy(row: NonNullable<Awaited<ReturnType<typeof db.sourcingPolicy.findFirst>>>): SourcingPolicyRecord {
  return {
    ...row,
    maxOrderValueAed: row.maxOrderValueAed == null ? null : Number(row.maxOrderValueAed),
    maxEnquiryExposureAed: row.maxEnquiryExposureAed == null ? null : Number(row.maxEnquiryExposureAed),
  } as unknown as SourcingPolicyRecord;
}

async function allSourcingLinesHaveResponse(enquiryId: string): Promise<boolean> {
  const plan = await db.sourcingOutreachPlan.findFirst({ where: { enquiryId }, orderBy: { version: "desc" } });
  if (!plan) return false;
  const payload = parseJson<{ lines?: Array<{ enquiryItemId: string; toSource: number }> }>(plan.planJson, {});
  const sourcingItems = (payload.lines ?? []).filter((line) => line.toSource > 0).map((line) => line.enquiryItemId);
  if (sourcingItems.length === 0) return true;
  const discovery = await db.sourcingDiscoveryLine.findMany({ where: { enquiryId } });
  const actionable = discovery.filter(
    (row) => parseJson<{ action?: string }>(row.resultJson, {}).action === "DISCOVER",
  );
  const actionableItems = actionable.map((row) => row.enquiryItemId);
  const threads = await db.supplierThread.findMany({ where: { enquiryId }, include: { lines: true } });
  for (const itemId of actionableItems) {
    const participating = threads.filter((thread) =>
      thread.lines.some((line) => line.enquiryItemId === itemId && line.state === "ACTIVE"),
    );
    if (participating.length === 0) return false;
    for (const thread of participating) {
      const latest = await db.sourcingOfferVersion.findFirst({
        where: { threadId: thread.id, enquiryItemId: itemId, status: "VALID" },
        orderBy: { version: "desc" },
      });
      if (!latest || !["QUOTED", "DECLINED", "NO_BID"].includes(latest.responseStatus)) {
        return false;
      }
    }
  }
  return true;
}

export function canPrepareReleasedCustomerDraft(input: { ownerApproval: boolean; paused: boolean; coverageComplete: boolean; negotiationPending: boolean }): boolean {
  return input.ownerApproval && !input.paused && input.coverageComplete && !input.negotiationPending;
}

async function maybeAdvanceNegotiation(
  enquiryId: string,
  policy: SourcingPolicyRecord,
): Promise<{ created: number; round: number }> {
  const permission = negotiationPermission(policy);
  if (!permission.allowed) return { created: 0, round: 0 };
  const threads = await db.supplierThread.findMany({ where: { enquiryId }, include: { lines: true } });
  const activeThreads = threads.filter((thread) => thread.lines.some((line) => line.state === "ACTIVE"));
  if (activeThreads.length === 0) return { created: 0, round: 0 };
  const negotiations = await db.sourcingMessage.findMany({
    where: { enquiryId, kind: "NEGOTIATION" },
    orderBy: [{ round: "asc" }, { createdAt: "asc" }],
  });
  const maxRound = negotiations.reduce((max, message) => Math.max(max, message.round), 0);
  if (maxRound >= policy.maxNegotiationRounds) return { created: 0, round: maxRound };

  // Wait until every participating supplier has given a usable response for
  // every active line (or declined it). Otherwise a clarification, not a
  // negotiation, is the correct next step.
  if (!(await allSourcingLinesHaveResponse(enquiryId))) return { created: 0, round: maxRound };
  if (maxRound === 0) {
    const started = await startNegotiationRound(enquiryId, { round: 1 });
    if (started.createdMessages > 0) await dispatchPendingForEnquiry(enquiryId);
    return { created: started.createdMessages, round: started.round || 1 };
  }
  // Further round only after every supplier contacted in the previous round
  // has replied (a new offer version or inbound reply after the send).
  const lastRoundMessages = negotiations.filter((message) => message.round === maxRound);
  for (const message of lastRoundMessages) {
    if (message.status !== "SENT") return { created: 0, round: maxRound };
    if (!message.threadId) continue;
    const repliedMessage = await db.sourcingMessage.findFirst({
      where: {
        threadId: message.threadId,
        kind: "REPLY",
        status: "RECEIVED",
        receivedAt: { gt: message.sentAt ?? message.createdAt },
      },
      select: { id: true },
    });
    const repliedVersion = await db.sourcingOfferVersion.findFirst({
      where: {
        threadId: message.threadId,
        receivedAt: { gt: message.sentAt ?? message.createdAt },
      },
      select: { id: true },
    });
    if (!repliedMessage && !repliedVersion) return { created: 0, round: maxRound };
  }
  const started = await startNegotiationRound(enquiryId, { round: maxRound + 1 });
  if (started.createdMessages > 0) await dispatchPendingForEnquiry(enquiryId);
  return { created: started.createdMessages, round: started.round || maxRound + 1 };
}

export async function queueRemindersForEnquiry(enquiryId: string): Promise<number> {
  const policyRow = await db.sourcingPolicy.findFirst();
  if (!policyRow) return 0;
  const policy = loadPolicy(policyRow);
  const permission = followUpPermission(policy);
  if (!permission.allowed) return 0;
  const now = sourcingNow();
  const threads = await db.supplierThread.findMany({
    where: { enquiryId, status: { in: ["AWAITING", "OPEN"] } },
  });
  const enquiry = await db.enquiry.findUnique({ where: { id: enquiryId }, select: { publicRef: true } });
  let created = 0;
  for (const thread of threads) {
    if (!thread.firstSentAt) continue;
    const reminderCount = await db.sourcingMessage.count({
      where: { threadId: thread.id, kind: "REMINDER", status: { in: ["QUEUED", "SENT"] } },
    });
    if (reminderCount >= 2) continue;
    const lastActivity = thread.lastInboundAt ?? thread.firstSentAt;
    if (now.getTime() - lastActivity.getTime() < 24 * 60 * 60 * 1000) continue;
    const lastReminder = await db.sourcingMessage.findFirst({
      where: { threadId: thread.id, kind: "REMINDER" },
      orderBy: { createdAt: "desc" },
    });
    if (lastReminder?.sentAt && now.getTime() - lastReminder.sentAt.getTime() < 24 * 60 * 60 * 1000) continue;
    const operationKey = `reminder:${thread.id}:${reminderCount + 1}`;
    const subject = `Reminder RFQ ${enquiry?.publicRef ?? ""} — [ARGUS-RFQ:${thread.correlationToken}]`;
    const body = [
      "Dear Supplier,",
      "",
      `Our RFQ ${enquiry?.publicRef ?? ""} is still awaiting your quotation. ${SUPPLIER_REMINDER_TERMS}`,
      "",
      `Please keep the reference [ARGUS-RFQ:${thread.correlationToken}] in the subject.`,
      "",
      "Regards,",
      "Procurement",
    ].join("\n");
    const enqueued = await enqueueUnattendedMessage({
      enquiryId,
      threadId: thread.id,
      kind: "REMINDER",
      round: reminderCount + 1,
      operationKey,
      recipient: thread.supplierEmail,
      subject,
      body,
      policyVersion: policy.version,
      decision: {
        permission: "automatic_within_policy",
        policyVersion: policy.version,
        simulatedClock: now.toISOString(),
        reminderNumber: reminderCount + 1,
      },
      metadata: { supplierId: thread.supplierId, reminderNumber: reminderCount + 1 },
    });
    if (enqueued.created) {
      created += 1;
      await db.supplierQuote.updateMany({
        where: { sourcingThreadId: thread.id },
        data: { reminderCount: { increment: 1 }, reminderSentAt: now },
      });
    }
  }
  if (created > 0) await dispatchPendingForEnquiry(enquiryId);
  return created;
}

async function advanceCompanyAllocationAndQuote(input: {
  enquiryId: string;
  actorId: string | null;
  actorLabel: string;
  policy: SourcingPolicyRecord;
  autoRelease?: boolean;
  summary: UnattendedRunSummary;
}) {
  const { enquiryId, actorId, actorLabel, policy, summary } = input;
  if (policy.pausedAt || !outreachPermission(policy).allowed) {
    summary.blockedReason = policy.pausedAt ? "Sourcing automation is paused." : outreachPermission(policy).reason;
    return;
  }
  const latest = await db.sourcingAllocationPlan.findFirst({ where: { enquiryId }, orderBy: { version: "desc" } });
  // A replacement after release still needs an explicit owner re-approval.
  if (latest?.status === "RELEASED") await checkReleasedPlanValidity(enquiryId);
  const computed = await computeAllocationCandidate(enquiryId);
  const coverageComplete = parseJson<{ complete?: boolean }>(computed.plan.coverageJson, {}).complete === true;
  summary.allocation = {
    planId: computed.plan.id,
    version: computed.plan.version,
    status: computed.plan.status,
    standardTotal: computed.summary.standardTotal,
    fasterTotal: computed.summary.fasterTotal,
    firstComparableTotal: computed.summary.firstComparableTotal,
    quotedReduction: computed.summary.quotedReduction,
    realizedSavings: computed.summary.realizedSavings,
    coverageComplete,
    released: computed.plan.status === "RELEASED",
  };
  if (computed.plan.status === "CANDIDATE") {
    const previouslyInvalidated = await db.sourcingAllocationPlan.count({ where: { enquiryId, status: "INVALIDATED" } });
    if (!coverageComplete) {
      summary.allocation.releaseReason = "Allocation plan is incomplete; unresolved lines remain.";
    } else if (previouslyInvalidated > 0 || input.autoRelease === false) {
      summary.allocation.releaseReason = "An owner must release this allocation before preparing the customer quotation.";
    } else {
      const release = await releaseAllocationPlan({ enquiryId, actorId, actorLabel });
      summary.allocation.released = release.released;
      summary.allocation.status = release.released ? "RELEASED" : computed.plan.status;
      summary.allocation.releaseReason = release.reason;
    }
  }
  if (!summary.allocation.released || !policy.resaleMode || !policy.customerQuotingEnabled) return;
  // Company-round settlement prepares a bound draft; only an owner may send it.
  if (!isOwnerApprovalWorkflow(policy) || !actorId) {
    summary.customerQuote = {
      attempted: false,
      reason: "An active owner and the owner-approval workflow are required to prepare this company-round quotation.",
    };
    return;
  }
  const quote = await createAndSendCustomerQuotation({ enquiryId, actorId, actorLabel });
  summary.customerQuote = {
    attempted: true,
    quotationId: quote.quotationId,
    quoteNumber: quote.quoteNumber,
    messageStatus: quote.messageStatus,
    reason: quote.reason,
  };
}

export async function runUnattendedForEnquiry(
  enquiryId: string,
  options: { autoRelease?: boolean } = {},
): Promise<UnattendedRunSummary> {
  if(await (await import("../procurement/ownership")).isResponsesOwned(enquiryId)){
    return {policyMode:true,enquiryId,clock:sourcingNow().toISOString(),discovery:{discovered:0,stockCovered:0,clarify:0,hardCap:0,qualifiedLines:0},plan:{version:null,status:null,frozen:false},messages:{initialQueuedOrSent:0,amendments:0,clarifications:0,negotiations:0,reminders:0},allocation:{planId:null,version:null,status:null,standardTotal:null,fasterTotal:null,firstComparableTotal:null,quotedReduction:null,realizedSavings:null,coverageComplete:null,released:false},acceptanceReviewsProcessed:[],blockedReason:"This enquiry is owned by the Responses procurement worker. No legacy dispatch."};
  }
  const policyRow = await db.sourcingPolicy.findFirst();
  if (!policyRow) throw new Error("Sourcing policy is not configured.");
  const policy = loadPolicy(policyRow);
  const now = sourcingNow();
  const workspaceControls = await getWorkspaceAutomationConfig(policy.organizationId);
  const sourcingDecision = evaluateWorkspaceSourcingMode(workspaceControls);
  if (!sourcingDecision.allowed) {
    return {
      policyMode: true,
      enquiryId,
      clock: now.toISOString(),
      discovery: { discovered: 0, stockCovered: 0, clarify: 0, hardCap: 0, qualifiedLines: 0 },
      plan: { version: null, status: null, frozen: false },
      messages: { initialQueuedOrSent: 0, amendments: 0, clarifications: 0, negotiations: 0, reminders: 0 },
      allocation: {
        planId: null,
        version: null,
        status: null,
        standardTotal: null,
        fasterTotal: null,
        firstComparableTotal: null,
        quotedReduction: null,
        realizedSavings: null,
        coverageComplete: null,
        released: false,
      },
      acceptanceReviewsProcessed: [],
      blockedReason: sourcingDecision.reason,
    };
  }
  const actorId = await resolveAutomationActorId(policy);
  const actorLabel = policy.updatedById ? `unattended-sourcing (policy v${policy.version})` : "unattended-sourcing (system)";

  // 1. Discovery and stock coverage.
  await ensureDiscoveryRecords(enquiryId);
  const discovered = await discoverEnquiryLines(enquiryId);
  const summary: UnattendedRunSummary = {
    policyMode: true,
    enquiryId,
    clock: now.toISOString(),
    discovery: {
      discovered: discovered.lines.filter((line) => line.action === "DISCOVER").length,
      stockCovered: discovered.lines.filter((line) => line.action === "NONE").length,
      clarify: discovered.lines.filter((line) => line.action === "CLARIFY").length,
      hardCap: discovered.unprocessed.length,
      qualifiedLines: discovered.lines.filter((line) => line.action === "DISCOVER" && line.qualified.length > 0).length,
    },
    plan: { version: null, status: null, frozen: false },
    messages: { initialQueuedOrSent: 0, amendments: 0, clarifications: 0, negotiations: 0, reminders: 0 },
    allocation: {
      planId: null,
      version: null,
      status: null,
      standardTotal: null,
      fasterTotal: null,
      firstComparableTotal: null,
      quotedReduction: null,
      realizedSavings: null,
      coverageComplete: null,
      released: false,
    },
    acceptanceReviewsProcessed: [],
  };

  if (sourceOptionsRecordingEnabled()) summary.messages.recordedOptions = await runRecordedOptionsDispatch(enquiryId);

  // 2. Planning window, freeze and grouped RFQ dispatch.
  // Company-wide scheduled rounds replace per-enquiry RFQ dispatch. Discovery
  // and verified customer acceptance processing continue between rounds.
  if (isCompanyRoundMode(policy)) {
    if (!policy.pausedAt) {
      await processCompanyNegotiationsForEnquiry(enquiryId, policy);
      const readiness = await companyEnquirySettlementReadiness(enquiryId, policy);
      if (readiness.ready) {
        await advanceCompanyAllocationAndQuote({ enquiryId, actorId, actorLabel, policy, autoRelease: options.autoRelease, summary });
      } else {
        summary.blockedReason = readiness.reason;
        if (readiness.independentComparisons?.length) summary.independentComparisons = readiness.independentComparisons;
      }
    } else {
      summary.blockedReason = "Sourcing automation is paused.";
    }
    const quotations = await db.customerQuotation.findMany({
      where: { enquiryId },
      select: { id: true },
    });
    const reviews = await db.customerAcceptanceReview.findMany({
      where: { quotationId: { in: quotations.map((row) => row.id) }, status: "PENDING" },
      orderBy: { createdAt: "asc" },
    });
    if (reviews.length > 0 && actorId) {
      const allPos: NonNullable<UnattendedRunSummary["purchaseOrders"]> = [];
      for (const review of reviews) {
        const processed = await processAcceptanceReviewUnattended({ reviewId: review.id, actorId, actorLabel });
        summary.acceptanceReviewsProcessed.push({
          reviewId: review.id,
          ok: processed.ok,
          reason: processed.reason,
          salesOrderId: processed.salesOrderId,
        });
        if (processed.purchaseOrders) allPos.push(...processed.purchaseOrders);
      }
      if (allPos.length > 0) {
        const unique = new Map(allPos.map((po) => [po.id, po]));
        summary.purchaseOrders = [...unique.values()].sort((a, b) => a.poNumber.localeCompare(b.poNumber));
      }
    }
    return summary;
  }
  const latestPlan = await db.sourcingOutreachPlan.findFirst({
    where: { enquiryId },
    orderBy: { version: "desc" },
  });
  if (!latestPlan || latestPlan.status === "COLLECTING") {
    const { plan: collection, payload } = await createOrUpdateCollectionPlan(enquiryId);
    const due = collection.freezeAt != null && collection.freezeAt.getTime() <= now.getTime();
    const hasSourcingLines = payload.lines.some((line) => line.toSource > 0);
    const pendingDiscovery = await db.sourcingDiscoveryLine.count({ where: { enquiryId, status: "PENDING" } });
    const discoveryFinished = pendingDiscovery === 0 && discovered.unprocessed.length === 0;
    const canFreeze =
      due ||
      (discoveryFinished &&
        (hasSourcingLines || payload.lines.every((line) => line.toSource === 0)) &&
        (payload.suppliers.length > 0 || !hasSourcingLines) &&
        (await db.sourcingDiscoveryLine.count({ where: { enquiryId, status: "PENDING" } })) === 0);
    const waitingForSuppliers = awaitingEligibleSuppliers(summary.discovery.discovered, payload.unprocessed.length, payload.suppliers.length);
    const carriesCompanyHold = payload.uncovered.find(({ reason }) => reason === companyRfqInFlightHold) ??
      payload.uncovered.find(({ reason }) => reason === companyRfqAcceptedHold);
    if (carriesCompanyHold) summary.blockedReason = carriesCompanyHold.reason;
    else if (waitingForSuppliers) summary.blockedReason = "No eligible supplier yet. Outreach remains open for more evidence.";
    if (canFreeze && !waitingForSuppliers) {
      const presentation = !policy.pausedAt && outreachPermission(policy).allowed
        ? await choosePresentationForNewRfq(enquiryId, "INITIAL", payload.lines.filter((line) => line.toSource > 0 && line.supplierIds.length > 0))
        : null;
      const frozen = await freezeOutreachPlan(enquiryId, presentation);
      summary.messages.initialQueuedOrSent = frozen.createdMessages;
      const dispatched = await dispatchPendingForEnquiry(enquiryId);
      if (dispatched.uncertain > 0) {
        summary.blockedReason = `${dispatched.uncertain} message(s) have an uncertain provider outcome and require reconciliation.`;
      }
    }
  } else if (latestPlan.status === "FROZEN") {
    const presentation = !policy.pausedAt && outreachPermission(policy).allowed && discovered.lines.some((line) => line.qualified.length > 0)
      ? await choosePresentationForFrozenAdditions(enquiryId)
      : null;
    const amendments = await queuePlanAmendments(enquiryId, presentation);
    summary.messages.amendments = amendments.createdMessages;
    if (amendments.createdMessages > 0) {
      const dispatched = await dispatchPendingForEnquiry(enquiryId);
      if (dispatched.uncertain > 0) {
        summary.blockedReason = `${dispatched.uncertain} message(s) have an uncertain provider outcome and require reconciliation.`;
      }
    } else {
      // Retry safe failures / deliver any still-queued initial messages.
      await dispatchPendingForEnquiry(enquiryId);
    }
  }

  // 3. Clarifications for missing or ambiguous lines (tracked separately).
  const clarifications = await queueClarificationsForEnquiry(enquiryId);
  if (clarifications.createdMessages > 0) {
    summary.messages.clarifications = clarifications.createdMessages;
    await dispatchPendingForEnquiry(enquiryId);
  }

  // 4. Reminders only when follow-up permission is on and time has advanced.
  summary.messages.reminders = await queueRemindersForEnquiry(enquiryId);

  // 5. Negotiation round when all responses are usable.
  const negotiation = await maybeAdvanceNegotiation(enquiryId, policy);
  summary.messages.negotiations = negotiation.created;

  const currentPlan = await db.sourcingOutreachPlan.findFirst({ where: { enquiryId }, orderBy: { version: "desc" } });
  summary.plan = {
    version: currentPlan?.version ?? null,
    status: currentPlan?.status ?? null,
    frozen: currentPlan?.status === "FROZEN",
  };

  // 6. Candidate allocation once responses exist (or all lines are stock).
  // While a negotiation round is waiting for supplier replies, keep the
  // previous outcome: releasing a candidate now would lock in pre-negotiation
  // prices and every negotiation reply would invalidate it.
  const negotiationMessagesSent = await db.sourcingMessage.count({
    where: { enquiryId, kind: "NEGOTIATION", status: "SENT" },
  });
  const negotiationThreadsPending = await db.supplierThread.count({
    where: { enquiryId, status: "NEGOTIATING" },
  });
  const negotiationAwaitingReplies = negotiationMessagesSent > 0 && negotiationThreadsPending > 0;
  const hasResponses = await allSourcingLinesHaveResponse(enquiryId);
  const planCoverageIsStockOnly =
    currentPlan?.status === "FROZEN" &&
    parseJson<{ lines?: Array<{ toSource: number }> }>(currentPlan.planJson, {}).lines?.every((line) => line.toSource === 0);
  let allocationSummary: UnattendedRunSummary["allocation"] | null = null;
  if (currentPlan?.status === "FROZEN" && (hasResponses || planCoverageIsStockOnly) && !negotiationAwaitingReplies) {
    // If a released plan is stale, mark it invalidated first so the new
    // candidate requires an explicit re-approval instead of auto-release.
    const latestAllocation = await db.sourcingAllocationPlan.findFirst({
      where: { enquiryId },
      orderBy: { version: "desc" },
    });
    if (latestAllocation?.status === "RELEASED") {
      await checkReleasedPlanValidity(enquiryId);
    }
    const computed = await computeAllocationCandidate(enquiryId);
    const coverage = parseJson<{ complete?: boolean }>(computed.plan.coverageJson, {});
    allocationSummary = {
      planId: computed.plan.id,
      version: computed.plan.version,
      status: computed.plan.status,
      standardTotal: computed.summary.standardTotal,
      fasterTotal: computed.summary.fasterTotal,
      firstComparableTotal: computed.summary.firstComparableTotal,
      quotedReduction: computed.summary.quotedReduction,
      realizedSavings: computed.summary.realizedSavings,
      coverageComplete: coverage.complete === true,
      released: computed.plan.status === "RELEASED",
    };

    const invalidatedCount = await db.sourcingAllocationPlan.count({
      where: { enquiryId, status: "INVALIDATED" },
    });
    const autoReleaseAllowed = options.autoRelease !== false && !policy.pausedAt && outreachPermission(policy).allowed;
    if (
      computed.plan.status === "CANDIDATE" &&
      coverage.complete === true &&
      autoReleaseAllowed &&
      invalidatedCount === 0
    ) {
      const release = await releaseAllocationPlan({ enquiryId, actorId, actorLabel });
      allocationSummary.released = release.released;
      allocationSummary.status = release.released ? "RELEASED" : computed.plan.status;
      if (!release.released) {
        allocationSummary.releaseReason = release.reason;
        allocationSummary.status = "CANDIDATE";
      }
    } else if (computed.plan.status === "CANDIDATE" && invalidatedCount > 0) {
      allocationSummary.releaseReason =
        "A previously released plan was invalidated by new evidence, stock or policy change; owner re-approval is required.";
    } else if (computed.plan.status === "CANDIDATE" && coverage.complete !== true) {
      allocationSummary.releaseReason = "Allocation plan is incomplete; unresolved lines remain.";
    } else if (computed.plan.status === "CANDIDATE" && !autoReleaseAllowed) {
      allocationSummary.releaseReason = policy.pausedAt ? "Sourcing automation is paused." : outreachPermission(policy).reason;
    }
  } else if (allocationSummary == null) {
    const latestAllocation = await db.sourcingAllocationPlan.findFirst({
      where: { enquiryId },
      orderBy: { version: "desc" },
    });
    if (latestAllocation) {
      allocationSummary = {
        planId: latestAllocation.id,
        version: latestAllocation.version,
        status: latestAllocation.status,
        standardTotal: latestAllocation.standardTotal == null ? null : Number(latestAllocation.standardTotal),
        fasterTotal: latestAllocation.fasterTotal == null ? null : Number(latestAllocation.fasterTotal),
        firstComparableTotal:
          latestAllocation.firstComparableTotal == null ? null : Number(latestAllocation.firstComparableTotal),
        quotedReduction: Number(latestAllocation.quotedReduction ?? 0),
        realizedSavings: Number(latestAllocation.realizedSavings ?? 0),
        coverageComplete: parseJson<{ complete?: boolean }>(latestAllocation.coverageJson, {}).complete === true,
        released: latestAllocation.status === "RELEASED",
      };
    }
  }
  if (allocationSummary) {
    const freshAllocation = await db.sourcingAllocationPlan.findUnique({ where: { id: allocationSummary.planId! } });
    if (freshAllocation) {
      allocationSummary.status = freshAllocation.status;
      allocationSummary.standardTotal = freshAllocation.standardTotal == null ? null : Number(freshAllocation.standardTotal);
      allocationSummary.realizedSavings = Number(freshAllocation.realizedSavings ?? 0);
    }
    summary.allocation = allocationSummary;
  }

  // 7. Resale flow: customer quotation, verified acceptance, purchase orders.
  const releasedPlan = await db.sourcingAllocationPlan.findFirst({
    where: { enquiryId, status: "RELEASED" },
    orderBy: { version: "desc" },
  });
  const resaleReady = Boolean(releasedPlan && policy.resaleMode && policy.customerQuotingEnabled);
  const ownerDraftReady = releasedPlan != null && canPrepareReleasedCustomerDraft({
    ownerApproval: isOwnerApprovalWorkflow(policy),
    paused: Boolean(policy.pausedAt),
    coverageComplete: parseJson<{ complete?: boolean }>(releasedPlan.coverageJson, {}).complete === true,
    negotiationPending: negotiationThreadsPending > 0 || negotiation.created > 0,
  });
  const prepareCustomerQuote = isOwnerApprovalWorkflow(policy) ? ownerDraftReady : resaleReady;
  if (prepareCustomerQuote && releasedPlan) {
    if (!actorId) {
      summary.customerQuote = {
        attempted: true,
        reason: "No active owner user is available to prepare the customer quotation.",
      };
    } else {
      const quote = await createAndSendCustomerQuotation({ enquiryId, actorId, actorLabel });
      summary.customerQuote = {
        attempted: true,
        quotationId: quote.quotationId,
        quoteNumber: quote.quoteNumber,
        messageStatus: quote.messageStatus,
        reason: quote.reason,
      };
      // Draft-only permission never enables acceptance or purchase processing.
    }
  }
  if (resaleReady && releasedPlan && actorId) {
    // Process pending acceptance reviews for this enquiry's quotations.
    const quotations = await db.customerQuotation.findMany({
      where: { enquiryId },
      select: { id: true },
    });
    const reviews = await db.customerAcceptanceReview.findMany({
      where: { quotationId: { in: quotations.map((row) => row.id) }, status: "PENDING" },
      orderBy: { createdAt: "asc" },
    });
    const allPos: NonNullable<UnattendedRunSummary["purchaseOrders"]> = [];
    for (const review of reviews) {
      const processed = await processAcceptanceReviewUnattended({ reviewId: review.id, actorId, actorLabel });
      summary.acceptanceReviewsProcessed.push({
        reviewId: review.id,
        ok: processed.ok,
        reason: processed.reason,
        salesOrderId: processed.salesOrderId,
      });
      if (processed.purchaseOrders) allPos.push(...processed.purchaseOrders);
    }
    if (allPos.length > 0) {
      const unique = new Map(allPos.map((po) => [po.id, po]));
      summary.purchaseOrders = [...unique.values()].sort((a, b) => a.poNumber.localeCompare(b.poNumber));
    }
    // Re-read the allocation plan after PO creation for realized savings.
    const after = await db.sourcingAllocationPlan.findUnique({ where: { id: releasedPlan.id } });
    if (after) {
      summary.allocation.realizedSavings = Number(after.realizedSavings ?? 0);
      summary.allocation.status = after.status;
      if (after.status === "INVALIDATED") summary.allocation.released = false;
    }
  }

  // Blocked reasons from permissions/caps should be visible in the summary.
  if (!summary.blockedReason) {
    if (summary.allocation.releaseReason) summary.blockedReason = summary.allocation.releaseReason;
    else if (summary.customerQuote?.reason) summary.blockedReason = summary.customerQuote.reason;
    else if (summary.acceptanceReviewsProcessed.some((entry) => !entry.ok)) {
      summary.blockedReason = summary.acceptanceReviewsProcessed.find((entry) => !entry.ok)?.reason;
    }
  }
  return summary;
}

export async function runUnattendedTick(): Promise<{
  enquiries: number;
  summaries: Array<{ enquiryId: string; allocationStatus: string | null; blockedReason?: string }>;
  digest: { id: string; status: string; localDate: string; created: boolean } | null;
  companyRound?: unknown;
  companyRecovery?: CompanyDispatchSweep;
}> {
  const policy = await getSourcingPolicy();
  if (!policy) return { enquiries: 0, summaries: [], digest: null };
  const companyMode = isCompanyRoundMode(policy);
  let companyRound: unknown = null;
  if (companyMode) {
    companyRound = await runCompanySourcingTick();
  }
  const enquiryIds = new Set<string>();
  const [discovery, plans, threads, events] = await Promise.all([
    db.sourcingDiscoveryLine.findMany({ select: { enquiryId: true } }),
    db.sourcingOutreachPlan.findMany({ select: { enquiryId: true } }),
    db.supplierThread.findMany({ select: { enquiryId: true } }),
    db.sourcingEvent.findMany({ where: { enquiryId: { not: null } }, select: { enquiryId: true } }),
  ]);
  for (const row of [...discovery, ...plans, ...threads, ...events]) {
    if (row.enquiryId) enquiryIds.add(row.enquiryId);
  }
  // Include enquiries with pending acceptance reviews even if no plan row is scoped.
  const reviews = await db.customerAcceptanceReview.findMany({
    where: { status: "PENDING" },
    include: { quotation: { select: { enquiryId: true } } },
  });
  for (const review of reviews) {
    if (review.quotation?.enquiryId) enquiryIds.add(review.quotation.enquiryId);
  }

  // Freeze the already eligible direct enquiry list, then reconcile exact
  // company ledgers without contacting any provider. Unreconciled or accepted
  // company lines also have a separate fence at planning and permit issuance.
  const companyRecovery = companyMode ? null : await sweepCompanyRfqDispatch({allowOutbound:false}).catch(() => ({
    checked:0,attempted:0,sent:0,uncertain:0,errors:1,heldUnlinkedDrafts:0,
  }));
  const summaries: Array<{ enquiryId: string; allocationStatus: string | null; blockedReason?: string }> = [];
  for (const enquiryId of enquiryIds) {
    try {
      const result = await runUnattendedForEnquiry(enquiryId);
      summaries.push({
        enquiryId,
        allocationStatus: result.allocation.status,
        blockedReason: result.blockedReason,
      });
    } catch (error) {
      summaries.push({
        enquiryId,
        allocationStatus: null,
        blockedReason: error instanceof Error ? error.message.slice(0, 300) : "Unknown error",
      });
    }
  }
  const digest = await sendDailyDigestIfDue();
  return {
    enquiries: summaries.length,
    summaries,
    digest: digest ? { id: digest.id, status: digest.status, localDate: digest.localDate, created: digest.created } : null,
    ...(companyRound ? { companyRound } : {}),
    ...(companyRecovery && (companyRecovery.checked || companyRecovery.errors || companyRecovery.heldUnlinkedDrafts)
      ? { companyRecovery } : {}),
  };
}

export async function sendDailyDigestIfDue(options: { force?: boolean } = {}): Promise<{
  id: string;
  status: string;
  localDate: string;
  created: boolean;
} | null> {
  const policy = await getSourcingPolicy();
  if (!policy) return null;
  const now = sourcingNow();
  if (!options.force && now.getUTCHours() < 7) return null;
  const organizationId = await requireTenantId();
  const owner = await db.user.findFirst({
    where: { role: "OWNER", isActive: true },
    orderBy: { createdAt: "asc" },
    select: { email: true, name: true },
  });
  const org = await db.organization.findUnique({ where: { id: organizationId }, select: { email: true, name: true } });
  const recipient = (owner?.email ?? org?.email ?? "").trim().toLowerCase();
  if (!recipient) return null;
  const localDate = now.toISOString().slice(0, 10);
  const existing = await db.sourcingDigest.findUnique({
    where: { organizationId_recipient_localDate: { organizationId, recipient, localDate } },
  });
  if (existing) return { id: existing.id, status: existing.status, localDate: existing.localDate, created: false };

  const dayStart = new Date(`${localDate}T00:00:00.000Z`);
  const dayEnd = new Date(dayStart.getTime() + 24 * 60 * 60 * 1000);
  const [
    enquiries,
    rfqsSent,
    replies,
    quotesSent,
    posSent,
    uncertain,
    pendingReviews,
    plans,
    blockedEvents,
    manualReminders,
  ] = await Promise.all([
    db.enquiry.count({ where: { createdAt: { gte: dayStart, lt: dayEnd } } }),
    db.sourcingMessage.count({ where: { kind: { in: ["RFQ_INITIAL", "RFQ_AMENDMENT"] }, status: "SENT", sentAt: { gte: dayStart, lt: dayEnd } } }),
    db.sourcingMessage.count({ where: { kind: "REPLY", status: "RECEIVED", receivedAt: { gte: dayStart, lt: dayEnd } } }),
    db.sourcingMessage.count({ where: { kind: "CUSTOMER_QUOTE", status: "SENT", sentAt: { gte: dayStart, lt: dayEnd } } }),
    db.sourcingMessage.count({ where: { kind: "CUSTOMER_PO", status: "SENT", sentAt: { gte: dayStart, lt: dayEnd } } }),
    db.sourcingMessage.count({ where: { status: "UNCERTAIN" } }),
    db.customerAcceptanceReview.count({ where: { status: "PENDING" } }),
    db.sourcingAllocationPlan.findMany({ where: { status: "RELEASED" }, select: { realizedSavings: true, quotedReduction: true } }),
    db.sourcingEvent.count({ where: { type: { endsWith: ".blocked" }, createdAt: { gte: dayStart, lt: dayEnd } } }),
    db.sourcingMessage.count({ where: { status: "FAILED_SAFE" } }),
  ]);
  const quotedReduction = plans.reduce((sum, plan) => sum + Number(plan.quotedReduction ?? 0), 0);
  const realizedSavings = plans.reduce((sum, plan) => sum + Number(plan.realizedSavings ?? 0), 0);
  const payload = {
    localDate,
    simulatedClock: now.toISOString(),
    recipient,
    counts: {
      newEnquiries: enquiries,
      supplierRfqsSent: rfqsSent,
      supplierRepliesReceived: replies,
      customerQuotesSent: quotesSent,
      purchaseOrdersSent: posSent,
      uncertainMessages: uncertain,
      pendingAcceptanceReviews: pendingReviews,
      blockedEvents,
      failedSafeMessages: manualReminders,
    },
    savings: { quotedReduction, realizedSavings },
  };
  const digest = await db.sourcingDigest.create({
    data: {
      recipient,
      localDate,
      status: "QUEUED",
      payloadJson: stringifyJson(payload),
    },
  });
  const subject = `Argus daily sourcing digest — ${localDate}`;
  const body = [
    `Daily sourcing digest for ${org?.name ?? "your organization"} — ${localDate} (simulated clock ${now.toISOString()}).`,
    "",
    `New enquiries: ${enquiries}`,
    `Supplier RFQs sent: ${rfqsSent}`,
    `Supplier replies received: ${replies}`,
    `Customer quotations sent: ${quotesSent}`,
    `Purchase orders sent: ${posSent}`,
    `Uncertain messages requiring reconciliation: ${uncertain}`,
    `Pending customer acceptance reviews: ${pendingReviews}`,
    `Blocked actions recorded today: ${blockedEvents}`,
    `Failed-safe messages awaiting retry review: ${manualReminders}`,
    `Quoted reduction on released plans: AED ${quotedReduction.toFixed(2)}`,
    `Realized savings on released plans with purchase evidence: AED ${realizedSavings.toFixed(2)}`,
    "",
    "Open Argus for the detailed sourcing result. This digest contains no supplier or customer secrets.",
  ].join("\n");
  const operationKey = `digest:${organizationId}:${recipient}:${localDate}`;
  const outboundId = randomUUID();
  await rawDb.$executeRaw`
    INSERT INTO "OutboundMessage"
      ("id", "organizationId", "operationKey", "kind", "channel", "recipient", "subject", "body",
       "status", "attempts", "maxAttempts", "metadataJson", "relatedType", "relatedId", "createdAt", "updatedAt")
    VALUES
      (${outboundId}, ${organizationId}, ${operationKey}, 'NOTIFICATION', 'EMAIL', ${recipient}, ${subject}, ${body},
       'PENDING', 0, 4, ${stringifyJson({ digestId: digest.id, localDate })}, 'SourcingDigest', ${digest.id}, now(), now())
    ON CONFLICT ("organizationId", "operationKey") DO NOTHING
  `;
  const rows = await rawDb.$queryRaw<Array<{ id: string }>>`
    SELECT id FROM "OutboundMessage" WHERE "organizationId" = ${organizationId} AND "operationKey" = ${operationKey} LIMIT 1
  `;
  const resolvedOutboundId = rows[0]?.id ?? outboundId;
  await db.sourcingDigest.update({ where: { id: digest.id }, data: { outboundMessageId: resolvedOutboundId } });
  const claimToken = randomUUID();
  const lease = new Date(Date.now() + 90_000);
  const claimed = await rawDb.$queryRaw<Array<{ id: string }>>`
    UPDATE "OutboundMessage"
       SET status = 'SENDING', attempts = attempts + 1, "claimToken" = ${claimToken}, "claimedAt" = now(),
           "leaseExpiresAt" = ${lease}, "updatedAt" = now()
     WHERE id = ${resolvedOutboundId} AND status = 'PENDING'
     RETURNING id
  `;
  if (claimed.length === 0) {
    const current = await db.sourcingDigest.findUnique({ where: { id: digest.id } });
    return { id: digest.id, status: current?.status ?? digest.status, localDate, created: false };
  }
  let outcome;
  try {
    const digestRole = mailboxRoleForOutboundKind("NOTIFICATION");
    outcome = await deliverThroughTransport({
      to: recipient,
      subject,
      text: body,
      kind: "NOTIFICATION",
      mailboxRole: digestRole,
      from: await mailboxSenderForRole(digestRole),
    });
  } catch (error) {
    outcome = { outcome: "UNKNOWN" as const, error: error instanceof Error ? error.message : "Digest transport failed." };
  }
  const sentAt = sourcingNow();
  if (outcome.outcome === "SENT") {
    await rawDb.$executeRaw`
      UPDATE "OutboundMessage"
         SET status = 'SENT', "providerMessageId" = ${outcome.providerMessageId ?? null},
             "providerThreadId" = ${outcome.providerThreadId ?? null}, "sentAt" = ${sentAt},
             "claimToken" = NULL, "leaseExpiresAt" = NULL, "lastError" = NULL, "updatedAt" = now()
       WHERE id = ${resolvedOutboundId}
    `;
    await db.sourcingDigest.update({ where: { id: digest.id }, data: { status: "SENT", sentAt } });
    return { id: digest.id, status: "SENT", localDate, created: true };
  }
  const status = outcome.outcome === "UNKNOWN" ? "UNCERTAIN" : "FAILED_SAFE";
  await rawDb.$executeRaw`
    UPDATE "OutboundMessage"
       SET status = ${outcome.outcome === "UNKNOWN" ? "UNKNOWN" : "FAILED_SAFE"},
           "lastError" = ${outcome.error ?? "Digest send failed."}, "claimToken" = NULL,
           "leaseExpiresAt" = NULL, "updatedAt" = now()
     WHERE id = ${resolvedOutboundId}
  `;
  await db.sourcingDigest.update({ where: { id: digest.id }, data: { status } });
  return { id: digest.id, status, localDate, created: true };
}

export async function runUnattendedOnceForEnquiry(enquiryId: string): Promise<UnattendedRunSummary> {
  return runUnattendedForEnquiry(enquiryId);
}

export { processAcceptanceReviewUnattended, ensurePurchaseOrdersForSalesOrder };
