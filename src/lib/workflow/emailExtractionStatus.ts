import { db } from "../db";

type ExtractionLease = {
  jobId: string;
  organizationId: string;
  enquiryId: string;
  workerId: string;
  attempt: number;
};

type EmailExtractionFence = ExtractionLease & { messageId: string; version: string };

export async function beginEmailExtraction(lease: ExtractionLease): Promise<EmailExtractionFence | null> {
  // PostgreSQL's row version gives each extraction a fresh fence without changing the
  // customer's message or provider metadata. A newer run or an explicit review
  // changes the tuple; an older result then cannot settle it.
  const [message] = await db.$queryRaw<{ id: string; version: string }[]>`
    WITH owned_job AS (
      SELECT "id" FROM "BackgroundJob"
      WHERE "id" = ${lease.jobId} AND "organizationId" = ${lease.organizationId}
        AND "type" = 'EXTRACT_ENQUIRY' AND "status" = 'PROCESSING'
        AND "lockedBy" = ${lease.workerId} AND "attempts" = ${lease.attempt}
        AND "leaseExpiresAt" > (clock_timestamp() AT TIME ZONE 'UTC')
      FOR UPDATE
    )
    UPDATE "Message" m SET "processingStatus" = 'PROCESSING'
    FROM owned_job, "Enquiry" e
    WHERE e."id" = ${lease.enquiryId} AND e."organizationId" = ${lease.organizationId}
      AND e."channel" = 'EMAIL'
      AND m."enquiryId" = e."id" AND m."organizationId" = e."organizationId"
      AND m."channel" = 'EMAIL' AND m."direction" = 'INBOUND'
      AND m."processingStatus" = 'PROCESSING'
    RETURNING m."id", m.xmin::text AS version
  `;
  return message ? { ...lease, messageId: message.id, version: message.version } : null;
}

export async function settleEmailExtraction(fence: EmailExtractionFence, requiresReview: boolean): Promise<void> {
  // Both fences are required: a live lease for this exact attempt, and the
  // original linked inbound message still at the version this attempt recorded.
  await db.$executeRaw`
    WITH owned_job AS (
      SELECT "id" FROM "BackgroundJob"
      WHERE "id" = ${fence.jobId} AND "organizationId" = ${fence.organizationId}
        AND "type" = 'EXTRACT_ENQUIRY' AND "status" = 'PROCESSING'
        AND "lockedBy" = ${fence.workerId} AND "attempts" = ${fence.attempt}
        AND "leaseExpiresAt" > (clock_timestamp() AT TIME ZONE 'UTC')
      FOR UPDATE
    )
    UPDATE "Message" m SET "processingStatus" = ${requiresReview ? "NEEDS_REVIEW" : "PROCESSED"}
    FROM owned_job
    WHERE m."id" = ${fence.messageId} AND m."organizationId" = ${fence.organizationId}
      AND m."enquiryId" = ${fence.enquiryId} AND m."channel" = 'EMAIL' AND m."direction" = 'INBOUND'
      AND m."processingStatus" = 'PROCESSING' AND m.xmin::text = ${fence.version}
  `;
}
