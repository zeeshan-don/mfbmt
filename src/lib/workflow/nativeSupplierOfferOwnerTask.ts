import { procurementUnit } from "../catalog/procurementUnits";
import { db } from "../db";
import { getMailboxConnection, isSplitMailboxMode } from "../email/mailboxes";
import { parseJson } from "../json";
import { sourcingNow } from "../unattended/clock";
import { companyQuantityOfferFence } from "../unattended/company-quantity-offer-fence";
import type { SupplierReplyRow } from "../unattended/extract";
import { directlyRestatedQuoteScope } from "../unattended/native-quote-scope";
import { procurementReadiness } from "./procurementReadiness";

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
  if (!policy?.outreachEnabled || policy.pausedAt || policy.sourcingMode !== "COMPANY_ROUNDS" ||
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
      batchId: { not: null }, matchStatus: { in: ["EXACT", "EQUIVALENT"] }, validityDate: { gt: now }, unitPrice: { gt: 0 } },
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
    if (!v?.sourceReplyId || !v.batchId || !v.batchLineId || !v.validityDate || !v.currency ||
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
    const batch = byBatch.get(v.batchId);
    const line = batch?.lines.find(l => l.id === v.batchLineId);
    if (!reply || !batch || !line || line.status !== "QUOTED" || batch.supplierId !== v.supplierId ||
        reply.supplierId !== v.supplierId || reply.receivedAt.getTime() !== v.receivedAt.getTime() ||
        reply.fromAddress.trim().toLowerCase() !== batch.supplierEmail.trim().toLowerCase() ||
        (split && (reply.provider !== mailbox?.provider || reply.mailboxRole !== "PROCUREMENT" ||
          reply.mailboxAddress?.trim().toLowerCase() !== mailbox?.address.trim().toLowerCase()))) continue;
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