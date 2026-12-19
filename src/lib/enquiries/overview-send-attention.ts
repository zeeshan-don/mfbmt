import { db } from "../db";
import { parseJson } from "../json";
import { legacyRfqAcceptedHold, legacyRfqInFlightHold } from "../unattended/companyRfqLineFence";
import { OUTLOOK_DAILY_QUOTA_ERROR_PATTERN } from "../email/outlookSendError";
import type { SupplierRecoveryAttention, SupplierSendAttention } from "./overview-attention";

/** Only load current RFQ outcomes and recorded line references. No mail body,
 * address, or raw transport error is returned to the workspace. */
export async function enquiryRfqSendAttention(organizationId: string, enquiryId: string) {
  return db.$queryRaw<SupplierSendAttention[]>`
    SELECT CASE
      WHEN m.status = 'SENT' AND m.kind = 'RFQ_AMENDMENT' AND m."batchId" IS NOT NULL
        AND m."decisionJson"::jsonb->>'companyAmendmentProjectionHold' = 'true'
        THEN CASE WHEN outbound.status IS DISTINCT FROM 'SENT'
          OR outbound."operationKey" IS DISTINCT FROM m."operationKey" OR outbound.recipient IS DISTINCT FROM m.recipient
          OR outbound.subject IS DISTINCT FROM m.subject OR outbound.body IS DISTINCT FROM m.body
          OR outbound."providerMessageId" IS DISTINCT FROM m."providerMessageId"
          OR (m."decisionJson"::jsonb->>'providerAcceptanceUnverified') = 'true'
          THEN 'AMENDMENT_RECEIPT_RECONCILE'
          WHEN m."decisionJson"::jsonb->>'providerSimulated' = 'true' OR COALESCE(m."providerMessageId", '') LIKE 'rec-%'
          THEN 'AMENDMENT_TEST_RECONCILE' ELSE 'AMENDMENT_SENT_RECONCILE' END
      WHEN m.status = 'SENT' THEN 'AUTO_SENT'
      WHEN m.status IN ('QUEUED','FAILED_SAFE') AND m."batchId" IS NOT NULL AND m.error = ${legacyRfqInFlightHold}
        THEN 'EARLIER_LEGACY_RFQ_UNCERTAIN'
      WHEN m.status IN ('QUEUED','FAILED_SAFE') AND m."batchId" IS NOT NULL AND m.error = ${legacyRfqAcceptedHold}
        THEN 'EARLIER_LEGACY_RFQ_ACCEPTED'
      WHEN m.status = 'FAILED_SAFE' AND outbound.status = 'FAILED_SAFE'
        AND COALESCE(outbound."lastError", '') ~* ${OUTLOOK_DAILY_QUOTA_ERROR_PATTERN}
        THEN 'OUTLOOK_DAILY_QUOTA'
      WHEN m.status IN ('QUEUED', 'FAILED_SAFE') AND m."decisionJson"::jsonb->>'rfqSourceReviewHold' = 'true'
        THEN 'GOVERNOR_HOLD'
      WHEN m.status IN ('QUEUED', 'FAILED_SAFE') AND m."decisionJson"::jsonb#>>'{outboundGovernor,result,ok}' = 'false'
        THEN CASE WHEN m."decisionJson"::jsonb#>>'{outboundGovernor,result,retryable}' = 'true'
          THEN 'GOVERNOR_RECHECK' ELSE 'GOVERNOR_HOLD' END
      WHEN m.status = 'FAILED_SAFE' AND COALESCE(m.error, '') ~* '(procurement mailbox|verified procurement Gmail mailbox|configured sender changed)'
        THEN 'MAILBOX'
      WHEN m.status = 'FAILED_SAFE' AND outbound.status = 'FAILED_SAFE'
        AND outbound.attempts < outbound."maxAttempts" AND outbound."nextAttemptAt" IS NOT NULL
        THEN 'RETRY_SCHEDULED'
      ELSE m.status END AS status,
      CASE WHEN m.kind = 'RFQ_INITIAL' AND m."batchId" IS NOT NULL THEN
        ARRAY(SELECT i."lineNo" FROM "SourcingBatchLineAllocation" a
          JOIN "SourcingBatchLine" b ON b.id = a."batchLineId" AND b."organizationId" = m."organizationId"
          JOIN "EnquiryItem" i ON i.id = a."enquiryItemId" AND i."organizationId" = m."organizationId"
          WHERE b."batchId" = m."batchId" AND a."organizationId" = m."organizationId"
            AND i."enquiryId" = ${enquiryId} AND a."enquiryId" = ${enquiryId}
            AND i."retiredAt" IS NULL AND a."createdAt" <= m."createdAt")
      WHEN m.kind = 'RFQ_AMENDMENT' AND m."batchId" IS NOT NULL THEN
        ARRAY(SELECT DISTINCT i."lineNo" FROM "SourcingBatchLineAllocation" a
          JOIN "SourcingBatchLine" b ON b.id = a."batchLineId" AND b."organizationId" = m."organizationId"
          JOIN "EnquiryItem" i ON i.id = a."enquiryItemId" AND i."organizationId" = m."organizationId"
          WHERE b."batchId" = m."batchId" AND a."organizationId" = m."organizationId"
            AND i."enquiryId" = ${enquiryId} AND a."enquiryId" = ${enquiryId} AND i."retiredAt" IS NULL
            AND m."decisionJson"::jsonb->'amendedAllocationIds' @> jsonb_build_array(a.id) ORDER BY i."lineNo")
      WHEN m.kind = 'RFQ_INITIAL' THEN
        ARRAY(SELECT l."lineNo" FROM "SupplierThreadLine" l
          JOIN "EnquiryItem" i ON i.id = l."enquiryItemId" AND i."organizationId" = m."organizationId"
          WHERE l."threadId" = m."threadId" AND l."organizationId" = m."organizationId"
            AND i."enquiryId" = ${enquiryId} AND i."retiredAt" IS NULL
            -- A legacy initial can be created through the amendment path before
            -- its thread lines exist. Use its exact snapshot when available.
            AND CASE
              WHEN jsonb_typeof(m."decisionJson"::jsonb->'addedLineNos') = 'array'
                AND m."decisionJson"::jsonb->'addedLineNos' <> '[]'::jsonb
                THEN m."decisionJson"::jsonb->'addedLineNos' @> jsonb_build_array(l."lineNo")
              ELSE l."createdAt" <= m."createdAt"
            END)
      WHEN m."batchId" IS NULL THEN
        ARRAY(SELECT i."lineNo" FROM "EnquiryItem" i
          WHERE i."organizationId" = m."organizationId" AND i."enquiryId" = ${enquiryId}
            AND i."retiredAt" IS NULL
            AND (m."decisionJson"::jsonb->'addedLineNos' @> jsonb_build_array(i."lineNo")
              OR (m.status <> 'SENT' AND m."decisionJson"::jsonb->'removedLineNos' @> jsonb_build_array(i."lineNo"))))
      ELSE ARRAY[]::integer[] END AS "lineNumbers"
    FROM "SourcingMessage" m
    LEFT JOIN "OutboundMessage" outbound ON outbound.id = m."outboundMessageId" AND outbound."organizationId" = m."organizationId"
    WHERE m."organizationId" = ${organizationId}
      AND (m."enquiryId" = ${enquiryId} OR (m."batchId" IS NOT NULL AND EXISTS (
        SELECT 1 FROM "SourcingBatchLineAllocation" a
        JOIN "SourcingBatchLine" b ON b.id = a."batchLineId" AND b."organizationId" = m."organizationId"
        WHERE b."batchId" = m."batchId" AND a."organizationId" = m."organizationId" AND a."enquiryId" = ${enquiryId}
          AND (m.kind <> 'RFQ_AMENDMENT' OR m."decisionJson"::jsonb->>'companyAmendmentProjectionHold' IS DISTINCT FROM 'true'
            OR m."decisionJson"::jsonb->'amendedAllocationIds' @> jsonb_build_array(a.id)))))
      AND m.kind IN ('RFQ_INITIAL', 'RFQ_AMENDMENT')
      AND (m.status IN ('FAILED_SAFE', 'UNCERTAIN')
        OR (m.status = 'QUEUED' AND (m."decisionJson"::jsonb#>>'{outboundGovernor,result,ok}' = 'false'
          OR m."decisionJson"::jsonb->>'rfqSourceReviewHold' = 'true'
          OR (m."batchId" IS NOT NULL AND m.error IN (${legacyRfqInFlightHold},${legacyRfqAcceptedHold}))))
        OR (m.status = 'SENT' AND m.kind = 'RFQ_AMENDMENT' AND m."batchId" IS NOT NULL
          AND m."decisionJson"::jsonb->>'companyAmendmentProjectionHold' = 'true')
        OR (m.status = 'SENT'
        AND m."decisionJson"::jsonb->>'permission' = 'automatic_within_policy'
        AND m."decisionJson"::jsonb->>'providerSimulated' IS DISTINCT FROM 'true'
        AND m."decisionJson"::jsonb->>'providerAcceptanceUnverified' IS DISTINCT FROM 'true'
        AND COALESCE(m."providerMessageId", '') NOT LIKE 'rec-%'))
    UNION ALL
    SELECT 'INITIAL_DRAFT_UNLINKED' AS status, ARRAY(
      SELECT DISTINCT i."lineNo" FROM "SourcingBatchLine" l
      JOIN "SourcingBatchLineAllocation" a ON a."batchLineId" = l.id AND a."organizationId" = l."organizationId"
      JOIN "EnquiryItem" i ON i.id = a."enquiryItemId" AND i."organizationId" = a."organizationId"
      WHERE l."batchId" = batch.id AND l."organizationId" = batch."organizationId"
        AND a."enquiryId" = ${enquiryId} AND i."enquiryId" = ${enquiryId} AND i."retiredAt" IS NULL
      ORDER BY i."lineNo"
    ) AS "lineNumbers"
    FROM "SourcingBatch" batch
    WHERE batch."organizationId" = ${organizationId} AND batch.status = 'DRAFT'
      AND EXISTS (
        SELECT 1 FROM "SourcingBatchLine" l JOIN "SourcingBatchLineAllocation" a
          ON a."batchLineId" = l.id AND a."organizationId" = l."organizationId"
         WHERE l."batchId" = batch.id AND l."organizationId" = batch."organizationId" AND a."enquiryId" = ${enquiryId}
      )
      AND EXISTS (
        SELECT 1 FROM "SourcingEvent" e WHERE e."organizationId" = batch."organizationId"
          AND e.type = 'batch.initial_draft_hold' AND e."payloadJson"::jsonb->>'batchId' = batch.id
      )
      AND NOT EXISTS (
        SELECT 1 FROM "SourcingMessage" m JOIN "OutboundMessage" o
          ON o.id = m."outboundMessageId" AND o."organizationId" = m."organizationId" AND o."operationKey" = m."operationKey"
         WHERE m."organizationId" = batch."organizationId" AND m."batchId" = batch.id AND m.kind = 'RFQ_INITIAL'
           AND m."operationKey" = batch."operationKey"
      )
  `;
}

export async function latestOverviewJob(organizationId: string, enquiryId: string) {
  const row = await db.jobProgressEvent.findFirst({
    where: { organizationId, enquiryId },
    orderBy: { id: "desc" },
    select: { state: true, detailJson: true },
  });
  if (!row || row.state !== "FAILED") return null;
  const type = parseJson<{ type?: string | null }>(row.detailJson, {})?.type ?? null;
  return { state: row.state, type };
}

/** Read only fixed recovery outcome codes, never a model proposal, URL or seller. */
export async function enquirySupplierRecoveryAttention(organizationId: string, enquiryId: string) {
  return db.$queryRaw<SupplierRecoveryAttention[]>`
    SELECT DISTINCT ON (i.id) i."lineNo",
      e."evidenceJson"::jsonb->>'status' AS status,
      e."evidenceJson"::jsonb->>'recoveryOutcome' AS outcome
    FROM "SourcingCandidateEvidence" e
    JOIN "EnquiryItem" i ON i.id = e."enquiryItemId" AND i."organizationId" = e."organizationId" AND i."enquiryId" = e."enquiryId"
    WHERE e."organizationId" = ${organizationId} AND e."enquiryId" = ${enquiryId}
      AND e."supplierId" IS NULL AND e."supplierName" = 'sourcing-governor'
      AND i."retiredAt" IS NULL AND e."evidenceJson"::jsonb->>'governor' = 'true'
    ORDER BY i.id, e."createdAt" DESC, e.id DESC
  `;
}
