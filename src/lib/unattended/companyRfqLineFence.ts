import { Prisma } from "@prisma/client";
import { parseJson } from "../json";

export const companyRfqInFlightHold = "This line has an earlier company RFQ with an unconfirmed send. Reconcile that send before any new RFQ.";
export const companyRfqAcceptedHold = "This line was already included in an accepted company RFQ. Handle any quantity change on that RFQ; Argus won't guess the uncovered balance.";

type Coverage = { enquiryItemId: string; allocationId: string; kind: string; decisionJson: string; uncertain: boolean };

/** Company RFQs have no legacy SupplierThread and a grouped batch can span
 * several enquiries. Follow the frozen allocation, never the primary enquiry
 * on the message, an item description, or a reused line number.
 */
export async function companyRfqLineHolds(
  client: Prisma.TransactionClient, organizationId: string, enquiryId: string, itemIds: readonly string[],
): Promise<Map<string, string>> {
  const holds = new Map<string, string>();
  if (!itemIds.length) return holds;
  const rows = await client.$queryRaw<Coverage[]>`
    SELECT a."enquiryItemId", a.id AS "allocationId", m.kind, m."decisionJson",
      (m.status IN ('SENDING','UNKNOWN','UNCERTAIN') OR
        COALESCE(o.status IN ('SENDING','UNKNOWN'), false)) AS uncertain
    FROM "SourcingBatchLineAllocation" a
    JOIN "SourcingBatchLine" l ON l.id = a."batchLineId" AND l."organizationId" = a."organizationId"
    JOIN "SourcingBatch" b ON b.id = l."batchId" AND b."organizationId" = a."organizationId"
    JOIN "SourcingMessage" m ON m."batchId" = b.id AND m."organizationId" = a."organizationId"
      AND ((m.kind = 'RFQ_INITIAL' AND m."operationKey" = b."operationKey") OR m.kind = 'RFQ_AMENDMENT')
    LEFT JOIN "OutboundMessage" o ON o.id = m."outboundMessageId" AND o."organizationId" = a."organizationId"
      AND o."operationKey" = m."operationKey" AND o.kind = 'SUPPLIER_RFQ' AND o.channel = 'EMAIL'
    WHERE a."organizationId" = ${organizationId} AND a."enquiryId" = ${enquiryId}
      AND a."enquiryItemId" IN (${Prisma.join(itemIds)})
      AND (m.status IN ('SENDING','UNKNOWN','UNCERTAIN','SENT') OR o.status IN ('SENDING','UNKNOWN','SENT'))
  `;
  for (const row of rows) {
    if (row.kind === "RFQ_AMENDMENT") {
      const ids = parseJson<{amendedAllocationIds?: unknown}>(row.decisionJson, {})?.amendedAllocationIds;
      // Historical rows without a trustworthy amendment manifest conservatively
      // retain only this batch's exact allocation footprint, not the whole enquiry.
      if (Array.isArray(ids) && ids.length > 0 && ids.every((id) => typeof id === "string" && id.trim()) &&
          !ids.includes(row.allocationId)) continue;
    }
    if (row.uncertain || !holds.has(row.enquiryItemId)) {
      holds.set(row.enquiryItemId, row.uncertain ? companyRfqInFlightHold : companyRfqAcceptedHold);
    }
  }
  return holds;
}

export const legacyRfqInFlightHold = "This draft overlaps an earlier per-enquiry RFQ with an unconfirmed send. Reconcile the earlier send before sending again.";
export const legacyRfqAcceptedHold = "This draft overlaps an accepted per-enquiry RFQ. Handle any remaining quantity on that request; Argus won't repeat it.";

type LegacyCoverage = { enquiryItemId: string; lineCreatedAt: Date; messageCreatedAt: Date; decisionJson: string; uncertain: boolean };

/** Recheck the original item IDs of this company's queued RFQ. A prior
 * per-enquiry thread refers to the item without a company batch relation. */
export async function legacyRfqCompanyHold(
  client: Prisma.TransactionClient, company: {organizationId: string; batchId: string; kind: string; decisionJson: string},
): Promise<string | null> {
  const amendmentIds = parseJson<{amendedAllocationIds?: unknown}>(company.decisionJson, {})?.amendedAllocationIds;
  const targetAllocations = company.kind === "RFQ_AMENDMENT" && validStringIds(amendmentIds)
    ? Prisma.sql`AND a.id IN (${Prisma.join(amendmentIds)})` : Prisma.empty;
  const rows = await client.$queryRaw<LegacyCoverage[]>`
    WITH footprint AS (
      SELECT DISTINCT a."enquiryItemId", a."enquiryId"
      FROM "SourcingBatchLineAllocation" a
      JOIN "SourcingBatchLine" b ON b.id = a."batchLineId" AND b."organizationId" = a."organizationId"
      WHERE a."organizationId" = ${company.organizationId} AND b."batchId" = ${company.batchId} ${targetAllocations}
    )
    SELECT f."enquiryItemId", l."createdAt" AS "lineCreatedAt", m."createdAt" AS "messageCreatedAt", m."decisionJson",
      (m.status IN ('SENDING','UNKNOWN','UNCERTAIN') OR
        COALESCE(o.status IN ('SENDING','UNKNOWN'), false)) AS uncertain
    FROM footprint f
    JOIN "SupplierThreadLine" l ON l."enquiryItemId" = f."enquiryItemId" AND l."organizationId" = ${company.organizationId}
    JOIN "SupplierThread" t ON t.id = l."threadId" AND t."organizationId" = l."organizationId" AND t."enquiryId" = f."enquiryId"
    JOIN "SourcingMessage" m ON m."threadId" = t.id AND m."enquiryId" = f."enquiryId" AND m."organizationId" = t."organizationId"
      AND m."batchId" IS NULL AND m.kind IN ('RFQ_INITIAL','RFQ_AMENDMENT')
    LEFT JOIN "OutboundMessage" o ON o.id = m."outboundMessageId" AND o."organizationId" = m."organizationId"
      AND o."operationKey" = m."operationKey" AND o.kind = 'SUPPLIER_RFQ' AND o.channel = 'EMAIL'
    WHERE m.status IN ('SENDING','UNKNOWN','UNCERTAIN','SENT') OR o.status IN ('SENDING','UNKNOWN','SENT')
  `;
  let reason: string | null = null;
  for (const row of rows) {
    const snapshot = parseJson<{rfqLineSnapshot?: unknown}>(row.decisionJson, {})?.rfqLineSnapshot;
    if (Array.isArray(snapshot) && (snapshot.length === 0 || validStringIds(snapshot.map((line) => line?.enquiryItemId)))) {
      if (!snapshot.some((line) => line.enquiryItemId === row.enquiryItemId)) continue;
    // Historical messages may not know their exact line snapshot. Restrict
    // them to original item IDs already on their own enquiry's thread.
    } else if (row.lineCreatedAt > row.messageCreatedAt) continue;
    if (row.uncertain) return legacyRfqInFlightHold;
    reason = legacyRfqAcceptedHold;
  }
  return reason;
}

function validStringIds(value: unknown): value is string[] {
  return Array.isArray(value) && value.length > 0 && value.every((id) => typeof id === "string" && id.trim());
}
