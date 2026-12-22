import type { EnquiryItem, Prisma } from "@prisma/client";
import { parseJson, stringifyJson } from "../json";

export const bodySupersessionIssue =
  "Verified source rows could not safely replace an earlier read. Existing items and commercial records were left unchanged.";

function isProvisionalBodyRead(row: EnquiryItem, messageId: string) {
  const prior = parseJson<{ messageId?: string; extractionQuality?: {source?: string}; procurementEvidence?: unknown }>(
    row.extractedJson, {},
  );
  const key = parseJson<unknown>(row.sourceKey, null);
  return row.specSource === "EXTRACTED" && !row.specConfirmedAt && !row.approvedOfferId &&
    ["PENDING", "NEEDS_REVIEW", "NEEDS_CLARIFICATION"].includes(row.reviewStatus) &&
    row.sourcingStatus === "NOT_STARTED" && row.quantityFromStock === 0 && !row.matchedProductId &&
    row.sourceRef === "Email body" && prior.messageId === messageId &&
    prior.extractionQuality?.source === "ai" && !prior.procurementEvidence &&
    Array.isArray(key) && key.length === 3 && key[0] === "legacy" && key[1] === row.sourceRef && typeof key[2] === "string";
}

/** This is called under the enquiry lock, in the same transaction as writing
 * the verified rows. Existing owner decisions and commercial work always win
 * over a new extraction, even when source cells can now be proven. */
export async function retireProvisionalBodyReads(
  tx: Prisma.TransactionClient, enquiryId: string, messageId: string, rows: EnquiryItem[],
) {
  if (!rows.length || rows.some(row => !isProvisionalBodyRead(row, messageId))) return false;
  const ids = rows.map(row => row.id);
  if (await bodyReadHasCommercialUse(tx, enquiryId, ids)) return false;

  const retired = await tx.enquiryItem.updateMany({
    where: { enquiryId, retiredAt: null, OR: rows.map(row => ({ id: row.id, updatedAt: row.updatedAt })) },
    data: { retiredAt: new Date() },
  });
  if (retired.count !== rows.length) throw new Error("An earlier extraction row changed during source reconciliation.");
  await tx.auditLog.create({ data: {
    action: "enquiry_items.provisional_body_read_superseded", actorLabel: "rule-parser", entityType: "Enquiry",
    entityId: enquiryId, metaJson: stringifyJson({ messageId, retiredItemIds: ids }),
  } });
  return true;
}

export async function bodyReadHasCommercialUse(tx: Prisma.TransactionClient, enquiryId: string, ids: string[]) {
  const enquiryItemId = { in: ids };
  const blocked = await Promise.all([
    tx.enquiryItem.count({ where: { id: enquiryItemId, OR: [
      { offers: { some: {} } }, { salesOrderLines: { some: {} } }, { searchSessions: { some: {} } },
      { supplierQuotes: { some: {} } }, { quotationItems: { some: {} } }, { researchRuns: { some: {} } },
      { specFieldHistories: { some: {} } },
    ] } }),
    tx.supplierQuoteItem.count({ where: { enquiryItemId } }),
    tx.stockReservation.count({ where: { enquiryItemId } }),
    tx.sourcingDiscoveryLine.count({ where: { enquiryId, enquiryItemId } }),
    tx.sourcingCandidateEvidence.count({ where: { enquiryId } }),
    tx.sourcingOutreachPlan.count({ where: { enquiryId } }),
    tx.supplierThread.count({ where: { enquiryId } }),
    tx.supplierThreadLine.count({ where: { enquiryItemId } }),
    tx.sourcingMessage.count({ where: { enquiryId } }),
    tx.sourcingOfferVersion.count({ where: { enquiryItemId } }),
    tx.sourcingAllocationLine.count({ where: { enquiryItemId } }),
    tx.sourcingDemand.count({ where: { enquiryItemId } }),
    tx.sourcingBatchLineAllocation.count({ where: { enquiryItemId } }),
    tx.supplierPriceHistory.count({ where: { enquiryItemId } }),
    tx.buyerOffer.count({ where: { enquiryId } }),
    tx.priceComparison.count({ where: { enquiryId } }),
    tx.customerQuotation.count({ where: { enquiryId } }),
    tx.salesOrder.count({ where: { enquiryId } }),
    tx.procurementEmailMessage.count({ where: { enquiryId } }),
    tx.outboundMessage.count({ where: { OR: [
      { relatedId: { in: [enquiryId, ...ids] } }, { metadataJson: { contains: enquiryId } },
    ] } }),
    tx.backgroundJob.count({ where: {
      type: { notIn: ["INGEST_MESSAGE", "EXTRACT_ENQUIRY", "CHECK_INVENTORY", "CHECK_INVENTORY_BATCH"] },
      OR: [{ payloadJson: { contains: enquiryId } }, ...ids.map(id => ({ payloadJson: { contains: id } }))],
    } }),
  ]);
  return blocked.some(Boolean);
}
