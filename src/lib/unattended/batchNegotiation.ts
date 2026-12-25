import { parseIndustrialSpecJson } from "../catalog/industrialSpec";
import { companyQuantityOfferFence, quantityHoldReason, staleOfferReason } from "./company-quantity-offer-fence";
import { db } from "../db";
import { getMailboxConnection, isSplitMailboxMode } from "../email/mailboxes";
import { parseJson } from "../json";
import { procurementReadiness } from "../workflow/procurementReadiness";
import { sourcingNow } from "./clock";
import { isCompanyRoundMode, isOwnerApprovalWorkflow, negotiationPermission, type SourcingPolicyRecord } from "./policy";

import { procurementUnit } from "../catalog/procurementUnits";
import { solveDeliveredBasket, toMinor } from "./solver";
import type { SupplierReplyRow } from "./extract";
import { directlyRestatedQuoteScope } from "./native-quote-scope";

export type IndependentLineComparison = {
  enquiryItemId: string;
  lineNo: number;
  offerVersionId: string;
  sourceReplyId: string;
  requestedQuantity: number;
  unit: string;
  deliveredTotalAed: number;
  validUntil: string;
  deliveryDate: string | null;
};
type Gate = { ready: true } | { ready: false; reason: string; independentComparisons?: IndependentLineComparison[] };
type ReplyDecision = {
  processingStatus?: string;
  quotedLines?: number;
  ambiguousReasons?: string[];
  ignoredRows?: unknown[];
  mailboxAddress?: string | null;
  providerThreadId?: string | null;
  internetMessageId?: string | null;
  provider?: string | null;
};
type NegotiationDecision = { batchReplyMessageId?: string; batchOfferVersionIds?: string[] };

const batchInclude = {
  lines: {
    orderBy: { lineNo: "asc" as const },
    include: { allocations: true },
  },
};

async function loadBatch(id: string) {
  return db.sourcingBatch.findUnique({ where: { id }, include: batchInclude });
}
type Batch = NonNullable<Awaited<ReturnType<typeof loadBatch>>>;

const unresolvedDispatch = ["QUEUED", "SENDING", "FAILED_SAFE", "UNCERTAIN"];
const batchMailKinds = ["RFQ_INITIAL", "RFQ_AMENDMENT", "NEGOTIATION"];

function cutoffFor(batch: Batch, policy: SourcingPolicyRecord): Date {
  const hours = Math.min(168, Math.max(1, Number(policy.planningDeadlineHours) || 4));
  return new Date((batch.sentAt ?? batch.createdAt).getTime() + hours * 60 * 60_000);
}

function safeMessageId(value: string | null | undefined): string | null {
  const id = value?.trim();
  return id && /^<[^<>\s\x00-\x1f]{1,400}>$/.test(id) ? id : null;
}

async function eligibleSupplier(batch: Batch, recipient: string): Promise<boolean> {
  const supplier = await db.supplier.findUnique({
    where: { id: batch.supplierId },
    select: { email: true, status: true, doNotContact: true, bouncedAt: true },
  });
  if (!supplier || supplier.status !== "ACTIVE" || supplier.doNotContact || supplier.bouncedAt) return false;
  const target = recipient.trim().toLowerCase();
  if (!target || target !== batch.supplierEmail.trim().toLowerCase() || target !== supplier.email?.trim().toLowerCase()) return false;
  const exclusions = await db.excludedContact.findMany({ select: { identifier: true } });
  return !exclusions.some(({ identifier }) => identifier.trim().toLowerCase() === target);
}

async function latestReply(batchId: string) {
  return db.sourcingMessage.findFirst({
    where: { batchId, kind: "REPLY", status: "RECEIVED" },
    orderBy: [{ receivedAt: "desc" }, { id: "desc" }],
  });
}

async function proposalEvidence(batch: Batch, now: Date) {
  const reply = await latestReply(batch.id);
  if (!reply?.receivedAt || reply.recipient.trim().toLowerCase() !== batch.supplierEmail.trim().toLowerCase()) return null;
  const decision = parseJson<ReplyDecision>(reply.decisionJson, {});
  if (decision?.processingStatus !== "COMPLETE" || !decision.quotedLines || decision.ambiguousReasons?.length || decision.ignoredRows?.length) return null;
  if (await isSplitMailboxMode()) {
    const mailbox = await getMailboxConnection("PROCUREMENT");
    if (!mailbox || mailbox.status !== "CONNECTED" || mailbox.provider !== decision.provider || reply.mailboxRole !== "PROCUREMENT" ||
        mailbox.address.trim().toLowerCase() !== decision.mailboxAddress?.trim().toLowerCase()) return null;
  }
  const versions = await db.sourcingOfferVersion.findMany({
    where: {
      batchId: batch.id, supplierId: batch.supplierId, status: "VALID", eligible: true,
      responseStatus: "QUOTED", sourceReplyId: { not: null },
      receivedAt: reply.receivedAt, validityDate: { gt: now }, unitPrice: { gt: 0 },
    },
    select: { id: true, batchLineId: true, quantityAvailable: true, sourceReplyId: true, evidenceJson: true },
    orderBy: { id: "asc" },
  });
  const versionIds: string[] = [];
  const lineNumbers: number[] = [];
  for (const line of batch.lines) {
    if (line.status !== "QUOTED" || line.quantity <= 0 || line.allocations.length === 0) continue;
    const candidates = versions.filter((offer) => offer.batchLineId === line.id &&
      Number(offer.quantityAvailable ?? 0) >= line.quantity &&
      parseJson<{ replyMessageId?: string; sourceRef?: string }>(offer.evidenceJson, {}).replyMessageId === reply.id &&
      Boolean(parseJson<{ sourceRef?: string }>(offer.evidenceJson, {}).sourceRef));
    if (candidates.length === 0) continue;
    lineNumbers.push(line.lineNo);
    versionIds.push(...candidates.map(({ id }) => id));
  }
  if (lineNumbers.length === 0) return null;
  return {
    reply,
    lineNumbers,
    versionIds: versionIds.sort(),
    inReplyTo: safeMessageId(decision.internetMessageId),
    threadId: decision.provider === "GMAIL" ? decision.providerThreadId ?? null : null,
  };
}

async function latestNegotiation(batchId: string) {
  return db.sourcingMessage.findFirst({
    where: { batchId, kind: "NEGOTIATION" },
    orderBy: [{ round: "desc" }, { createdAt: "desc" }],
  });
}

function afterLastRequest(replyAt: Date, previous: Awaited<ReturnType<typeof latestNegotiation>>): boolean {
  return !previous || (previous.status === "SENT" && previous.sentAt != null && replyAt > previous.sentAt);
}

/** Validate again at the shared transport boundary so manual/retry callers cannot bypass group guards. */
export async function verifyBatchNegotiationDispatch(message: {
  batchId: string | null;
  mailboxRole: string | null;
  recipient: string;
  round: number;
  operationKey: string;
  decisionJson: string | null;
}, policy: SourcingPolicyRecord | null): Promise<
  {ok: true; threadId: string | null; inReplyTo: string | null; references: string | null} |
  {ok: false; reason: string}
> {
  const fail = (reason: string) => ({ ok: false as const, reason });
  if (!policy || !isCompanyRoundMode(policy) || !negotiationPermission(policy).allowed ||
      message.round < 1 || message.round > policy.maxNegotiationRounds || message.mailboxRole !== "PROCUREMENT" || !message.batchId) {
    return fail("This grouped negotiation no longer has standing Procurement permission.");
  }
  const batch = await loadBatch(message.batchId);
  const now = sourcingNow();
  if (!batch || batch.status !== "RESPONDING" || now >= cutoffFor(batch, policy) ||
      message.operationKey !== `batch-negotiation:${batch.id}:round:${message.round}` ||
      !await eligibleSupplier(batch, message.recipient)) {
    return fail("The consolidated request or approved supplier contact is no longer eligible.");
  }
  const evidence = await proposalEvidence(batch, now);
  const pinned = parseJson<NegotiationDecision>(message.decisionJson, {});
  const previous = await db.sourcingMessage.findFirst({
    where: { batchId: batch.id, kind: "NEGOTIATION", round: { lt: message.round } },
    orderBy: { round: "desc" },
  });
  if (!evidence?.reply.receivedAt || !afterLastRequest(evidence.reply.receivedAt, previous) ||
      evidence.reply.id !== pinned?.batchReplyMessageId ||
      JSON.stringify(evidence.versionIds) !== JSON.stringify(pinned?.batchOfferVersionIds)) {
    return fail("The verified supplier offer changed or expired before the negotiation could send.");
  }
  return { ok: true, threadId: evidence.threadId, inReplyTo: evidence.inReplyTo, references: evidence.inReplyTo };
}

async function enquiryBatches(enquiryId: string) {
  return db.sourcingBatch.findMany({
    where: { lines: { some: { allocations: { some: { enquiryId } } } } },
    include: batchInclude,
    orderBy: { id: "asc" },
  });
}

async function cancelUnsentNegotiation(
  message: NonNullable<Awaited<ReturnType<typeof latestNegotiation>>>,
): Promise<void> {
  // Never cancel a claimed, sent or possibly sent request. The outbound row
  // is claimed first by the sender, so win the same race before changing UI.
  if (!message.outboundMessageId || !["QUEUED", "FAILED_SAFE"].includes(message.status)) return;
  const reason = "This unsent grouped negotiation expired or no longer has standing permission.";
  await db.$transaction(async (tx) => {
    const result = await tx.outboundMessage.updateMany({
      where: { id: message.outboundMessageId!, status: { in: ["PENDING", "FAILED_SAFE"] } },
      data: { status: "CANCELLED", lastError: reason },
    });
    if (result.count !== 1) return;
    await tx.sourcingMessage.updateMany({
      where: { id: message.id, status: { in: ["QUEUED", "FAILED_SAFE"] } },
      data: { status: "CANCELLED", error: reason },
    });
  });
}

/** Scheduled after supplier replies have finished persisting; no dispatch occurs inside inbox ingestion. */
export async function processCompanyNegotiationsForEnquiry(enquiryId: string, policy: SourcingPolicyRecord): Promise<void> {
  if (!isCompanyRoundMode(policy) || policy.pausedAt) return;
  const allowed = negotiationPermission(policy).allowed;
  const now = sourcingNow();
  for (const batch of await enquiryBatches(enquiryId)) {
    const previous = await latestNegotiation(batch.id);
    if (!allowed || batch.status !== "RESPONDING" || now >= cutoffFor(batch, policy) ||
        (previous?.round ?? 0) > policy.maxNegotiationRounds) {
      if (previous) await cancelUnsentNegotiation(previous);
      continue;
    }
    const primaryEnquiryId = previous?.enquiryId ?? batch.lines.flatMap(({ allocations }) => allocations.map((row) => row.enquiryId)).sort()[0];
    if (!primaryEnquiryId) continue;
    const { enqueueUnattendedMessage, dispatchPendingForEnquiry } = await import("./planning");
    if (previous && unresolvedDispatch.includes(previous.status)) {
      await dispatchPendingForEnquiry(primaryEnquiryId, { batchId: batch.id });
      continue;
    }
    const round = (previous?.round ?? 0) + 1;
    if (round > policy.maxNegotiationRounds || !await eligibleSupplier(batch, batch.supplierEmail)) continue;
    const evidence = await proposalEvidence(batch, now);
    if (!evidence?.reply.receivedAt || !afterLastRequest(evidence.reply.receivedAt, previous)) continue;
    if (!/^[A-Z0-9_-]{6,100}$/i.test(batch.correlationToken)) continue;
    const operationKey = `batch-negotiation:${batch.id}:round:${round}`;
    const reference = `[ARGUS-RFQ:${batch.correlationToken}]`;
    const lineNumbers = evidence.lineNumbers.sort((a, b) => a - b);
    await enqueueUnattendedMessage({
      enquiryId: primaryEnquiryId, threadId: null, batchId: batch.id, kind: "NEGOTIATION", round,
      operationKey, recipient: batch.supplierEmail,
      subject: `Re: Consolidated RFQ ${reference}`,
      body: [
        "Thank you for your quotation.",
        `Could you confirm your best revised delivered pricing, stock, lead times and validity for your quoted lines ${lineNumbers.join(", ")}?`,
        `Please retain ${reference} in your reply and reference the original RFQ line numbers.`,
        "This is a request for revised terms, not an order or purchase commitment.",
      ].join("\n\n"),
      policyVersion: policy.version,
      decision: {
        batchReplyMessageId: evidence.reply.id, batchOfferVersionIds: evidence.versionIds,
        includedLines: lineNumbers, supplierOwnOfferOnly: true,
      },
    });
    await dispatchPendingForEnquiry(primaryEnquiryId, { batchId: batch.id });
  }
}

// Preserve the same settled-rank window for a full release and for the
// diagnostic comparison. Restricting the latter to a dedicated single-line
// batch ensures it cannot ignore another line sharing an RFQ, quantity or cost.
async function batchSettlementBlock(batch: Batch, enquiryId: string, now: Date, policy: SourcingPolicyRecord): Promise<string | null> {
  const messages = await db.sourcingMessage.findMany({
    where: { batchId: batch.id, kind: { in: batchMailKinds } },
    select: { kind: true, status: true },
  });
  if (messages.some(({ status }) => unresolvedDispatch.includes(status))) {
    return "A consolidated RFQ or negotiation is still pending, failed, or unreconciled.";
  }
  const reply = await latestReply(batch.id);
  if (reply) {
    const decision = parseJson<ReplyDecision>(reply.decisionJson, {});
    if (decision?.processingStatus !== "COMPLETE" || decision.ambiguousReasons?.length || decision.ignoredRows?.length) {
      return "A consolidated supplier reply requires review before release.";
    }
  }
  if (["CLOSED", "CANCELLED"].includes(batch.status) || now >= cutoffFor(batch, policy)) return null;
  const last = await latestNegotiation(batch.id);
  if (last?.status === "SENT" && (!reply?.receivedAt || !last.sentAt || reply.receivedAt <= last.sentAt)) {
    return "A supplier is still within the configured negotiation response window.";
  }
  if (batch.lines.some((line) => line.allocations.some((row) => row.enquiryId === enquiryId) &&
      !["QUOTED", "DECLINED"].includes(line.status))) {
    return "The configured response window is still open for an unresolved RFQ line.";
  }
  if (negotiationPermission(policy).allowed && (last?.round ?? 0) < policy.maxNegotiationRounds &&
      await eligibleSupplier(batch, batch.supplierEmail)) {
    const evidence = await proposalEvidence(batch, now);
    if (evidence?.reply.receivedAt && afterLastRequest(evidence.reply.receivedAt, last)) {
      return "Verified supplier terms are eligible for one more negotiation round.";
    }
  }
  return null;
}

type PartialCandidate = {
  id: string;
  lineNo: number;
  description: string;
  quantity: number | null;
  unit: string | null;
  stockIsStale: boolean;
  quantityFromStock: number;
};

// Isolated, read-only preparation; never returns a released allocation, creates
// an approval, reserves inventory, or promotes the incomplete enquiry.
async function independentCompanyComparisons(
  enquiryId: string, candidates: PartialCandidate[], policy: SourcingPolicyRecord, now: Date,
): Promise<IndependentLineComparison[]> {
  if (!candidates.length || !isOwnerApprovalWorkflow(policy) || !policy.outreachEnabled) return [];
  const fence = await companyQuantityOfferFence(enquiryId);
  if (fence.blocked) return [];
  const split = await isSplitMailboxMode();
  const procurement = split ? await getMailboxConnection("PROCUREMENT") : null;
  if (split && (!procurement || procurement.status !== "CONNECTED")) return [];
  const enquiry = await db.enquiry.findUnique({ where: { id: enquiryId }, select: { deliveryDate: true } });
  const batches = await enquiryBatches(enquiryId);
  const byBatch = new Map(batches.filter(({ status, lines }) =>
    ["SENT", "RESPONDING", "CLOSED"].includes(status) && lines.length === 1 &&
    lines[0].allocations.length === 1 && lines[0].allocations[0].enquiryId === enquiryId
  ).map((batch) => [batch.id, batch]));
  if (!byBatch.size) return [];
  const offers = await db.sourcingOfferVersion.findMany({
    where: { enquiryId, enquiryItemId: { in: candidates.map(({ id }) => id) }, batchId: { in: [...byBatch.keys()] },
      status: "VALID", eligible: true, responseStatus: "QUOTED", validityDate: { gt: now },
      sourceReplyId: { not: null }, unitPrice: { gt: 0 }, matchStatus: { in: ["EXACT", "EQUIVALENT"] },
      priceBasis: "DELIVERED", currency: "AED", freightPerShipment: null },
  });
  const replies = await db.supplierEmailReply.findMany({
    where: { matchingStatus: "MATCHED", id: { in: offers.flatMap(o => o.sourceReplyId ? [o.sourceReplyId] : []) } },
    select: { id: true, supplierId: true, fromAddress: true, provider: true, mailboxRole: true,
      mailboxAddress: true, correlationJson: true, extractedJson: true, externalMessageId: true },
  });
  const byReply = new Map(replies.map((reply) => [reply.id, reply]));
  const out: IndependentLineComparison[] = [];
  for (const item of candidates) {
    const qty = item.quantity;
    const unit = procurementUnit(item.unit);
    // Mixed stock and a shared basket's costs cannot be independently priced.
    if (qty == null || qty <= 0 || !unit || item.stockIsStale || item.quantityFromStock !== 0) continue;
    const accepted = [];
    for (const offer of offers) {
      if (offer.enquiryItemId !== item.id || fence.reject.has(offer.id) || !offer.batchId || !offer.sourceReplyId ||
          !offer.validityDate || offer.leadTimeDays == null || offer.quantityAvailable == null) continue;
      const batch = byBatch.get(offer.batchId);
      const line = batch?.lines[0];
      const reply = byReply.get(offer.sourceReplyId);
      if (!batch || !line || !reply || line.id !== offer.batchLineId || line.status !== "QUOTED" ||
          line.quantity !== qty || line.allocations[0].enquiryItemId !== item.id || line.allocations[0].quantity !== qty ||
          procurementUnit(line.unit) !== unit || reply.supplierId !== offer.supplierId ||
          offer.supplierId !== batch.supplierId || reply.fromAddress.trim().toLowerCase() !== batch.supplierEmail.trim().toLowerCase() ||
          (split && (reply.provider !== procurement?.provider || reply.mailboxRole !== "PROCUREMENT" ||
            reply.mailboxAddress?.trim().toLowerCase() !== procurement?.address.trim().toLowerCase()))) continue;
      const binding = parseJson<{ senderVerified?: boolean; batchId?: string; correlationToken?: string }>(reply.correlationJson, {});
      const evidence = parseJson<{ sourceRef?: string; replyMessageId?: string; provider?: string; externalMessageId?: string; batchId?: string; batchLineId?: string }>(offer.evidenceJson, {});
      if (!binding.senderVerified || binding.batchId !== batch.id || binding.correlationToken !== batch.correlationToken ||
          evidence.batchId !== batch.id || evidence.batchLineId !== line.id || !evidence.sourceRef?.trim() ||
          evidence.sourceRef === "No row" || !evidence.replyMessageId ||
          evidence.provider !== reply.provider || evidence.externalMessageId !== reply.externalMessageId) continue;
      const original = parseJson<{ rows?: SupplierReplyRow[] }>(reply.extractedJson, {}).rows;
      const rows = Array.isArray(original) ? original.filter((row) => row?.sourceRef === evidence.sourceRef) : [];
      const [row] = rows;
      const basis = row?.quoteBasisEvidence;
      // A quoted volume with an explicit unit is not an availability number
      // or an implied unit, and it must agree with the original batch demand.
      if (rows.length !== 1 || row.unitPrice !== Number(offer.unitPrice) || row.priceBasis !== "DELIVERED" ||
          !basis?.quoted || basis.contradictory || basis.quoted.quantity !== qty || basis.quoted.unit !== unit) continue;
      const latest = await latestReply(batch.id);
      if (latest?.id !== evidence.replyMessageId ||
          !directlyRestatedQuoteScope(item.description, line.description, row, latest.body) ||
          await batchSettlementBlock(batch, enquiryId, now, policy)) continue;
      if (!await eligibleSupplier(batch, batch.supplierEmail)) continue;
      accepted.push(offer);
    }
    if (!accepted.length) continue;
    const delivery = enquiry?.deliveryDate;
    const requiredDate = delivery ? new Date(Date.UTC(delivery.getUTCFullYear(), delivery.getUTCMonth(), delivery.getUTCDate(), 23, 59, 59)) : null;
    const solved = solveDeliveredBasket({
      lines: [{ enquiryItemId: item.id, lineNo: item.lineNo, quantity: qty, currency: "AED", mandatoryBrand: (item as { brand?: string | null }).brand?.trim() || parseIndustrialSpecJson((item as { industrialSpecJson?: string | null }).industrialSpecJson)?.attributes.manufacturer?.trim() || null }],
      offers: accepted.map(offer => ({
        id: offer.id, enquiryItemId: item.id, supplierId: offer.supplierId, supplierName: offer.supplierName,
        eligible: true, matchStatus: offer.matchStatus, priceBasis: offer.priceBasis, currency: "AED",
        unitPriceMinor: toMinor(offer.unitPrice), quantityAvailable: offer.quantityAvailable, moq: offer.moq,
        packSize: offer.packSize, validityDate: offer.validityDate, leadTimeDays: offer.leadTimeDays,
      })),
      policy: { currency: "AED", allowSplitFulfilment: false, allowSurplusPurchases: false, requiredDate },
      now,
    });
    if (!solved.feasible || solved.lines.length !== 1 || solved.totalMinor == null || solved.totalMinor <= 0) continue;
    const picked = accepted.find(offer => offer.id === solved.lines[0].offerId);
    const deliveredTotalAed = solved.totalMinor / 100;
    if (!picked?.sourceReplyId || !picked.validityDate ||
        (policy.maxOrderValueAed != null && deliveredTotalAed > policy.maxOrderValueAed) ||
        (policy.maxEnquiryExposureAed != null && deliveredTotalAed > policy.maxEnquiryExposureAed)) continue;
    out.push({ enquiryItemId: item.id, lineNo: item.lineNo, offerVersionId: picked.id, sourceReplyId: picked.sourceReplyId,
      requestedQuantity: qty, unit, deliveredTotalAed, validUntil: picked.validityDate.toISOString(),
      deliveryDate: solved.lines[0].deliveryDate });
  }
  return out;
}

/** Commercial release gate; app solver still decides whether quantities/terms are usable. */
export async function companyEnquirySettlementReadiness(enquiryId: string, policy: SourcingPolicyRecord): Promise<Gate> {
  const fail = (reason: string): Gate => ({ ready: false, reason });
  if (!isCompanyRoundMode(policy) || policy.pausedAt) return fail("Company sourcing is not active.");
  const now = sourcingNow();
  const items = await db.enquiryItem.findMany({
    where: { enquiryId, retiredAt: null },
    select: {
      id: true, lineNo: true, description: true, category: true, quantity: true, unit: true, missingFields: true,
      quantityFromStock: true, stockIsStale: true, reviewStatus: true, sourceRef: true,
      extractedJson: true, fastenerSpecJson: true, industrialSpecJson: true,
    },
  });
  const preparedLine = (line: typeof items[number]) => {
    if (!procurementReadiness(line).canRequest) return false;
    if (line.reviewStatus === "CONFIRMED") return true;
    if (line.reviewStatus !== "PENDING" || !isOwnerApprovalWorkflow(policy) || !line.sourceRef?.trim()) return false;
    const extraction = parseJson<{ rowReview?: { flags?: string[] } }>(line.extractedJson, {});
    return !extraction?.rowReview?.flags?.length;
  };
  const prepared = items.filter(preparedLine);
  if (items.length === 0 || prepared.length !== items.length) {
    const comparison = await independentCompanyComparisons(enquiryId, prepared, policy, now);
    return { ready: false,
      reason: "The enquiry has unresolved lines. Complete-enquiry settlement is not available.",
      ...(comparison.length ? { independentComparisons: comparison } : {}) };
  }
  const fence = await companyQuantityOfferFence(enquiryId);
  if (fence.blocked) return fail(quantityHoldReason);
  const sourcedItems = items.filter((item) => item.stockIsStale || Number(item.quantityFromStock) < Number(item.quantity));
  if (sourcedItems.length === 0) return { ready: true };
  const batches = await enquiryBatches(enquiryId);
  if (!batches.length) return fail("Supplier outreach has not produced a consolidated request.");
  const validOffers = await db.sourcingOfferVersion.findMany({
    where: {
      enquiryId, enquiryItemId: { in: sourcedItems.map(({ id }) => id) },
      batchId: { in: batches.filter(({ status }) => ["RESPONDING", "SENT", "CLOSED"].includes(status)).map(({ id }) => id) },
      status: "VALID", eligible: true, responseStatus: "QUOTED", validityDate: { gt: now },
      sourceReplyId: { not: null }, unitPrice: { gt: 0 },
    },
    select: { id: true, enquiryItemId: true, sourceReplyId: true, evidenceJson: true },
  });
  const evidencedItems = new Set<string>();
  const split = await isSplitMailboxMode();
  const procurement = split ? await getMailboxConnection("PROCUREMENT") : null;
  if (split && (!procurement || procurement.status !== "CONNECTED")) {
    return fail("Procurement must be connected to verify supplier terms before release.");
  }
  const verifiedReplies = await db.supplierEmailReply.findMany({
    where: {
      id: { in: validOffers.flatMap(({ sourceReplyId }) => sourceReplyId ? [sourceReplyId] : []) },
      matchingStatus: "MATCHED",
    },
    select: { id: true, provider: true, mailboxRole: true, mailboxAddress: true },
  });
  const reviewedReplyIds = new Set(verifiedReplies.filter((row) => !split ||
    (row.provider === procurement?.provider && row.mailboxRole === "PROCUREMENT" &&
      row.mailboxAddress?.trim().toLowerCase() === procurement?.address.trim().toLowerCase()))
    .map(({ id }) => id));
  for (const offer of validOffers) {
    if (!fence.reject.has(offer.id) && offer.sourceReplyId && reviewedReplyIds.has(offer.sourceReplyId) &&
        parseJson<{ sourceRef?: string }>(offer.evidenceJson, {}).sourceRef) evidencedItems.add(offer.enquiryItemId);
  }
  if (sourcedItems.some(({ id }) => !evidencedItems.has(id))) {
    return fail(fence.reject.size ? staleOfferReason : "One or more active lines still lack a current verified supplier quote.");
  }
  for (const batch of batches) {
    const reason = await batchSettlementBlock(batch, enquiryId, now, policy);
    if (reason) return fail(reason);
  }
    return { ready: true };
}
