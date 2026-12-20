import type { SourcingOfferVersion, SupplierEmailReply, SupplierOffer } from "@prisma/client";
import { procurementUnit } from "../catalog/procurementUnits";
import { db } from "../db";
import { getMailboxConnection, isSplitMailboxMode } from "../email/mailboxes";
import { parseJson } from "../json";
import { sourcingNow } from "../unattended/clock";
import { companyQuantityOfferFence } from "../unattended/company-quantity-offer-fence";
import type { SupplierReplyRow } from "../unattended/extract";
import { directlyRestatedQuoteScope } from "../unattended/native-quote-scope";
import { procurementReadiness } from "./procurementReadiness";

async function nativeThreadQuoteMatches(input: {
  organizationId: string;
  version: SourcingOfferVersion;
  offer: SupplierOffer;
  reply: SupplierEmailReply;
  item: { description: string; quantity: number | null; unit: string | null };
}) {
  const { organizationId, version: v, offer, reply, item } = input;
  const unit = procurementUnit(item.unit);
  const thread = await db.supplierThread.findFirst({
    where: { organizationId, id: v.threadId, enquiryId: v.enquiryId, supplierId: v.supplierId },
    include: { lines: { where: { state: "ACTIVE", enquiryItemId: v.enquiryItemId } } },
  });
  const line = thread?.lines[0];
  if (!unit || !line || !thread?.firstSentAt || !["RESPONDED", "NEGOTIATING", "CLOSED"].includes(thread.status) ||
      thread.lines.length !== 1 || procurementUnit(line.unit) !== unit || line.requestedQty <= 0 ||
      line.requestedQty !== item.quantity || v.quantityAvailable == null || v.quantityAvailable < line.requestedQty ||
      v.batchId || v.batchLineId || reply.supplierId !== thread.supplierId ||
      reply.fromAddress.trim().toLowerCase() !== thread.supplierEmail.trim().toLowerCase() ||
      reply.receivedAt.getTime() !== v.receivedAt.getTime() || reply.receivedAt <= thread.firstSentAt) return false;
  const binding = parseJson<{ senderVerified?: boolean; threadId?: string; enquiryId?: string;
    correlationToken?: string; method?: string }>(reply.correlationJson, {});
  const evidence = parseJson<{ sourceRef?: string; replyMessageId?: string; externalMessageId?: string;
    ambiguousReasons?: unknown[] }>(v.evidenceJson, {});
  const mirror = parseJson<{ sourcingOfferVersionId?: string; sourceRef?: string; replyId?: string }>(offer.evidenceJson, {});
  if (binding.senderVerified !== true || binding.threadId !== thread.id || binding.enquiryId !== v.enquiryId ||
      binding.correlationToken !== thread.correlationToken ||
      !["IN_REPLY_TO", "PROVIDER_THREAD", "CORRELATION_TOKEN"].includes(binding.method ?? "") ||
      !evidence.sourceRef?.trim() || evidence.sourceRef === "No row" || !evidence.replyMessageId ||
      evidence.externalMessageId !== reply.externalMessageId || evidence.ambiguousReasons?.length ||
      mirror.sourcingOfferVersionId !== v.id || mirror.sourceRef !== evidence.sourceRef || mirror.replyId !== reply.id) return false;

  const requests = await db.sourcingMessage.findMany({
    where: { organizationId, enquiryId: v.enquiryId, threadId: thread.id,
      kind: { in: ["RFQ_INITIAL", "RFQ_AMENDMENT"] }, status: { not: "CANCELLED" } },
    orderBy: { createdAt: "asc" },
  });
  // Partial/mixed stock and any amended or provisional sent quantity are not
  // inferred from legacy mirrors. Native release has separate safeguards.
  const [request] = requests;
  if (requests.length !== 1 || request.kind !== "RFQ_INITIAL" || request.status !== "SENT" ||
      !request.outboundMessageId || !request.sentAt || request.sentAt >= reply.receivedAt ||
      request.recipient.trim().toLowerCase() !== thread.supplierEmail.trim().toLowerCase()) return false;
  const receipt = await db.outboundMessage.findFirst({
    where: { organizationId, id: request.outboundMessageId, status: "SENT", operationKey: request.operationKey, kind: "SUPPLIER_RFQ" },
    select: { recipient: true, sentAt: true, providerMessageId: true },
  });
  if (!receipt?.sentAt || receipt.sentAt.getTime() !== request.sentAt.getTime() ||
      receipt.recipient.trim().toLowerCase() !== thread.supplierEmail.trim().toLowerCase() ||
      receipt.providerMessageId !== request.providerMessageId) return false;
  type Snapshot = { enquiryItemId?: string; lineNo?: number; description?: string; unit?: string;
    quantity?: number; toSource?: number; fromStock?: number; provisionalQuoteFields?: unknown[] };
  const snapshots = parseJson<{ rfqLineSnapshot?: Snapshot[] }>(request.decisionJson, {}).rfqLineSnapshot;
  const rows = Array.isArray(snapshots) ? snapshots.filter(row => row?.enquiryItemId === v.enquiryItemId) : [];
  const [frozen] = rows;
  if (rows.length !== 1 || frozen.lineNo !== line.lineNo || !frozen.description || procurementUnit(frozen.unit) !== unit ||
      frozen.provisionalQuoteFields?.length || frozen.fromStock !== 0 ||
      frozen.quantity !== item.quantity || frozen.toSource !== line.requestedQty) return false;

  const current = await db.sourcingMessage.findFirst({
    where: { organizationId, enquiryId: v.enquiryId, threadId: thread.id, kind: "REPLY", status: "RECEIVED" },
    orderBy: [{ receivedAt: "desc" }, { id: "desc" }],
  });
  if (current?.id !== evidence.replyMessageId || current.recipient.trim().toLowerCase() !== reply.fromAddress.trim().toLowerCase() ||
      current.operationKey !== "reply:" + reply.provider + ":" + reply.externalMessageId) return false;
  const decision = parseJson<{ processingStatus?: string; ambiguous?: boolean; senderVerified?: boolean;
    ambiguousReasons?: unknown[]; externalMessageId?: string; provider?: string }>(current.decisionJson, {});
  if (decision.processingStatus !== "COMPLETE" || decision.ambiguous || decision.ambiguousReasons?.length ||
      decision.senderVerified !== true || decision.externalMessageId !== reply.externalMessageId || decision.provider !== reply.provider) return false;
  const original = parseJson<{ rows?: SupplierReplyRow[]; currency?: string | null }>(reply.extractedJson, {});
  const sourceRows = Array.isArray(original.rows) ? original.rows.filter(row => row?.sourceRef === evidence.sourceRef) : [];
  const [row] = sourceRows;
  if (sourceRows.length !== 1 || row.lineNo !== line.lineNo ||
      !directlyRestatedQuoteScope(item.description, frozen.description, row, current.body) ||
      row.unitPrice !== Number(v.unitPrice) || (row.currency ?? original.currency) !== v.currency ||
      row.priceBasis !== v.priceBasis || row.leadTimeDays !== v.leadTimeDays || row.quoteBasisEvidence?.contradictory) return false;
  const basis = row.quoteBasisEvidence;
  return basis?.quoted ? basis.quoted.quantity === line.requestedQty && basis.quoted.unit === unit
    : Boolean(basis?.stated.some(q => q.quantity === line.requestedQty && q.unit === unit));
}

/**
 * Omit a manual verification task only for a current legacy mirror that the
 * native company workflow can carry itself. This is a read-only presentation
 * predicate: it never changes an offer's verification state or purchase rights.
 */
export async function nativeSupplierOfferOwnerTaskExclusions(
  organizationId: string, ids: readonly string[],
): Promise<Set<string>> {
  const omitted = new Set<string>();
  if (!ids.length) return omitted;
  const policy = await db.sourcingPolicy.findUnique({ where: { organizationId },
    select: { sourcingMode: true, commercialWorkflow: true, pausedAt: true, outreachEnabled: true } });
  const company = policy?.sourcingMode === "COMPANY_ROUNDS";
  if (!policy?.outreachEnabled || policy.pausedAt || (!company && policy.sourcingMode !== "LEGACY_ENQUIRY") ||
      policy.commercialWorkflow !== "OWNER_APPROVAL") return omitted;
  const split = await isSplitMailboxMode();
  const mailbox = split ? await getMailboxConnection("PROCUREMENT") : null;
  if (split && (!mailbox || mailbox.status !== "CONNECTED")) return omitted;
  const now = sourcingNow();
  const mirrors = await db.supplierOffer.findMany({
    where: { organizationId, id: { in: [...ids] }, status: "QUOTE_RECEIVED", verificationStatus: "UNVERIFIED",
      isEligible: true, sourceType: "SUPPLIER_QUOTE", sourcingOfferVersionId: { not: null },
      enquiryItem: { retiredAt: null }, validityDate: { gt: now } },
    include: { enquiryItem: { select: { enquiryId: true, organizationId: true, description: true, unit: true, quantity: true, category: true, reviewStatus: true, missingFields: true, extractedJson: true, sourceRef: true, fastenerSpecJson: true, industrialSpecJson: true } } },
  });
  const versions = await db.sourcingOfferVersion.findMany({
    where: { organizationId, id: { in: mirrors.flatMap(o => o.sourcingOfferVersionId ? [o.sourcingOfferVersionId] : []) },
      status: "VALID", eligible: true, responseStatus: "QUOTED", sourceReplyId: { not: null },
      batchId: company ? { not: null } : null, matchStatus: { in: ["EXACT", "EQUIVALENT"] }, validityDate: { gt: now }, unitPrice: { gt: 0 } },
  });
  const byId = new Map(versions.map((o) => [o.id, o]));
  const replies = await db.supplierEmailReply.findMany({ where: { organizationId, matchingStatus: "MATCHED",
    id: { in: versions.flatMap(v => v.sourceReplyId ? [v.sourceReplyId] : []) } } });
  const byReply = new Map(replies.map((r) => [r.id, r]));
  const batches = await db.sourcingBatch.findMany({ where: { organizationId,
    id: { in: versions.flatMap(v => v.batchId ? [v.batchId] : []) }, status: { in: ["SENT", "RESPONDING", "CLOSED"] } },
    include: { lines: { include: { allocations: true } } } });
  const byBatch = new Map(batches.map((b) => [b.id, b]));
  const fences = new Map<string, Awaited<ReturnType<typeof companyQuantityOfferFence>>>();
  for (const offer of mirrors) {
    const v = offer.sourcingOfferVersionId ? byId.get(offer.sourcingOfferVersionId) : undefined;
    if (!v?.sourceReplyId || !v.validityDate || !v.currency ||
        !/^[A-Z]{3}$/.test(v.currency) || v.leadTimeDays == null || !Number.isFinite(v.leadTimeDays) || v.leadTimeDays < 0 ||
        v.quantityAvailable == null || !Number.isFinite(v.quantityAvailable) || v.quantityAvailable <= 0 ||
        (v.priceBasis !== "DELIVERED" && !(v.priceBasis === "EX_WORKS" && Number(v.freightPerShipment) > 0))) continue;
    const item = offer.enquiryItem;
    const unit = procurementUnit(item.unit);
    const rowReview = parseJson<{ rowReview?: { flags?: unknown[] } }>(item.extractedJson, {}).rowReview;
    if (!procurementReadiness(item).canRequest || !(item.reviewStatus === "CONFIRMED" ||
        (item.reviewStatus === "PENDING" && item.sourceRef?.trim() && !rowReview?.flags?.length))) continue;
    if (!unit || item.quantity == null || item.quantity <= 0 || item.organizationId !== organizationId ||
        item.enquiryId !== v.enquiryId || offer.enquiryItemId !== v.enquiryItemId || offer.supplierId !== v.supplierId ||
        offer.version !== v.version || offer.matchStatus !== v.matchStatus || offer.currency !== v.currency ||
        offer.unitPrice !== Number(v.unitPrice) || offer.quantityAvailable !== v.quantityAvailable || offer.moq !== v.moq ||
        offer.leadTimeDays !== v.leadTimeDays || offer.validityDate?.getTime() !== v.validityDate.getTime() ||
        offer.quoteRef !== v.sourceReplyId || offer.quotedAt?.getTime() !== v.receivedAt.getTime() ||
        offer.shippingCost !== (v.freightPerShipment == null ? null : Number(v.freightPerShipment))) continue;
    const reply = byReply.get(v.sourceReplyId);
    if (!reply || (split && (reply.provider !== mailbox?.provider || reply.mailboxRole !== "PROCUREMENT" ||
        reply.mailboxAddress?.trim().toLowerCase() !== mailbox?.address.trim().toLowerCase()))) continue;
    if (!company) {
      if (await nativeThreadQuoteMatches({ organizationId, version: v, offer, reply, item })) omitted.add(offer.id);
      continue;
    }
    if (!v.batchId || !v.batchLineId) continue;
    const batch = byBatch.get(v.batchId);
    const line = batch?.lines.find(l => l.id === v.batchLineId);
    if (!reply || !batch || !line || line.status !== "QUOTED" || batch.supplierId !== v.supplierId ||
        reply.supplierId !== v.supplierId || reply.receivedAt.getTime() !== v.receivedAt.getTime() ||
        reply.fromAddress.trim().toLowerCase() !== batch.supplierEmail.trim().toLowerCase() ||
        reply.organizationId !== organizationId) continue;
    const allocations = line.allocations.filter(a => a.enquiryItemId === v.enquiryItemId && a.enquiryId === v.enquiryId);
    if (allocations.length !== 1 || allocations[0].quantity <= 0 || allocations[0].quantity > item.quantity ||
        procurementUnit(line.unit) !== unit || v.quantityAvailable < line.quantity ||
        Math.abs(line.allocations.reduce((n, a) => n + a.quantity, 0) - line.quantity) > 1e-8) continue;
    const mirrorEvidence = parseJson<{ sourcingOfferVersionId?: string; batchId?: string; batchLineId?: string; sourceRef?: string }>(offer.evidenceJson, {});
    const evidence = parseJson<{ batchId?: string; batchLineId?: string; sourceRef?: string; replyMessageId?: string; provider?: string; externalMessageId?: string }>(v.evidenceJson, {});
    const binding = parseJson<{ senderVerified?: boolean; batchId?: string; correlationToken?: string }>(reply.correlationJson, {});
    if (!evidence.replyMessageId || !evidence.sourceRef?.trim() || evidence.sourceRef === "No row" ||
        evidence.provider !== reply.provider || evidence.externalMessageId !== reply.externalMessageId ||
        evidence.batchId !== batch.id || evidence.batchLineId !== line.id || mirrorEvidence.sourcingOfferVersionId !== v.id ||
        mirrorEvidence.batchId !== batch.id || mirrorEvidence.batchLineId !== line.id || mirrorEvidence.sourceRef !== evidence.sourceRef ||
        binding.senderVerified !== true || binding.batchId !== batch.id || binding.correlationToken !== batch.correlationToken) continue;
    const original = parseJson<{ rows?: SupplierReplyRow[]; currency?: string | null }>(reply.extractedJson, {});
    const rows = Array.isArray(original.rows) ? original.rows.filter(row => row?.sourceRef === evidence.sourceRef) : [];
    const [row] = rows;
    if (rows.length !== 1 || row.unitPrice !== Number(v.unitPrice) || (row.currency ?? original.currency) !== v.currency ||
        row.priceBasis !== v.priceBasis || row.leadTimeDays !== v.leadTimeDays || row.quoteBasisEvidence?.contradictory) continue;
    const quoted = row.quoteBasisEvidence?.quoted;
    // For a genuine current initial grouped quote, a source row can state the
    // exact quantity directly; a capacity field alone never qualifies.
    const explicitRowQuantity = row.quoteBasisEvidence?.stated.some(q => q.quantity === line.quantity && q.unit === unit);
    if (quoted ? quoted.quantity !== line.quantity || quoted.unit !== unit : !explicitRowQuantity) continue;
    const current = await db.sourcingMessage.findFirst({
      where: { organizationId, batchId: batch.id, kind: "REPLY", status: "RECEIVED" },
      orderBy: [{ receivedAt: "desc" }, { id: "desc" }], select: { id: true, decisionJson: true, body: true },
    });
    if (current?.id !== evidence.replyMessageId || !directlyRestatedQuoteScope(item.description, line.description, row, current.body)) continue;
    const decision = parseJson<{ processingStatus?: string; ambiguousReasons?: unknown[]; ignoredRows?: unknown[] }>(current.decisionJson, {});
    if (decision.processingStatus !== "COMPLETE" || decision.ambiguousReasons?.length || decision.ignoredRows?.length) continue;
    let fence = fences.get(v.enquiryId);
    if (!fence) {
      fence = await companyQuantityOfferFence(v.enquiryId);
      fences.set(v.enquiryId, fence);
    }
    if (!fence.blocked && !fence.reject.has(v.id)) omitted.add(offer.id);
  }
  return omitted;
}