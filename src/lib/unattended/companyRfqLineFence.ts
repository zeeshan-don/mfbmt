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
