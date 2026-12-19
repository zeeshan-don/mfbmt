import { Prisma } from "@prisma/client";
import { db, rawDb } from "../db";
import { requireTenantId } from "../tenant";
import { OUTLOOK_DAILY_QUOTA_ERROR_PATTERN } from "../email/outlookSendError";
import { dispatchPendingForEnquiry } from "./planning";

type Candidate = { id:string; enquiryId:string; batchId:string; status:string; updatedAt:Date; recovery:boolean };
const maxRecoveries = 12;
const maxDispatches = 24;

export type CompanyDispatchSweep = { checked:number; attempted:number; sent:number; uncertain:number; errors:number; heldUnlinkedDrafts:number };

export async function sweepCompanyRfqDispatch(input: {allowOutbound:boolean; batchId?:string}): Promise<CompanyDispatchSweep> {
  const organizationId = await requireTenantId();
  const targetBatch = input.batchId ? Prisma.sql`AND m."batchId" = ${input.batchId}` : Prisma.empty;
  // Never claim or replace an UNKNOWN operation. The recovery branch reflects
  // the exact linked ledger only, independently of round or policy state.
  const rows = await rawDb.$queryRaw<Candidate[]>`
    WITH candidates AS (
      SELECT m.id, m."enquiryId", m."batchId", m.status, m."updatedAt",
        (o.status IN ('SENT','UNKNOWN','CANCELLED') OR
         (o.status = 'FAILED_SAFE' AND m.status = 'SENDING') OR
         (o.status = 'SENDING' AND o."leaseExpiresAt" <= now())) AS recovery,
        (m.status IN ('QUEUED','FAILED_SAFE') AND (
          o.status = 'PENDING' OR
          (o.status = 'FAILED_SAFE' AND o.attempts < o."maxAttempts"
            AND COALESCE(o."lastError",'') !~* ${OUTLOOK_DAILY_QUOTA_ERROR_PATTERN}
            AND (o."nextAttemptAt" IS NULL OR o."nextAttemptAt" <= now()))
          ) AND (
          (m.kind = 'RFQ_INITIAL' AND m."operationKey" = b."operationKey" AND b.status IN ('DRAFT','QUEUED')) OR
          (m.kind = 'RFQ_AMENDMENT' AND b.status IN ('SENT','RESPONDING'))
        )) AS sendable
      FROM "SourcingMessage" m
      JOIN "SourcingBatch" b ON b.id = m."batchId" AND b."organizationId" = m."organizationId"
      JOIN "OutboundMessage" o ON o.id = m."outboundMessageId" AND o."organizationId" = m."organizationId"
        AND o."operationKey" = m."operationKey" AND o.kind = 'SUPPLIER_RFQ' AND o.channel = 'EMAIL'
      WHERE m."organizationId" = ${organizationId} ${targetBatch}
        AND m.kind IN ('RFQ_INITIAL','RFQ_AMENDMENT') AND m.status IN ('QUEUED','FAILED_SAFE','SENDING')
        AND m."decisionJson"::jsonb->>'companyRound' = 'true'
    ), repairs AS (
      SELECT id,"enquiryId","batchId",status,"updatedAt",recovery FROM candidates WHERE recovery
      ORDER BY "updatedAt", id LIMIT ${maxRecoveries}
    ), sendable AS (
      SELECT id,"enquiryId","batchId",status,"updatedAt",recovery FROM candidates
      WHERE ${input.allowOutbound} AND sendable AND NOT recovery ORDER BY "updatedAt", id LIMIT ${maxDispatches}
    )
    SELECT * FROM repairs UNION ALL SELECT * FROM sendable
  `;
  const totals:CompanyDispatchSweep = {checked:0,attempted:0,sent:0,uncertain:0,errors:0,heldUnlinkedDrafts:0};
  if (!input.batchId) {
    try { totals.heldUnlinkedDrafts = await recordUnlinkedLegacyDrafts(organizationId); }
    catch { totals.errors += 1; }
  }
  for (const row of rows) {
    totals.checked += 1;
    try {
      const result = await dispatchPendingForEnquiry(row.enquiryId, {
        batchId:row.batchId, exactRfqMessageIds:[row.id], recoveryOnly:row.recovery || !input.allowOutbound,
        requireCompanyMode:true,
      });
      totals.attempted += result.attempted;
      totals.sent += result.sent;
      totals.uncertain += result.uncertain;
      if (!result.attempted) await rotateRecoveryCandidate(organizationId,row);
    } catch {
      // Don't let one stale batch, transient service failure or UX blocker
      // starve later work. The original operation remains authoritative.
      totals.errors += 1;
      await rotateRecoveryCandidate(organizationId,row).catch(()=>undefined);
    }
  }
  return totals;
}

async function rotateRecoveryCandidate(organizationId:string, row:Candidate) {
  // Change only scheduling order, and only if this exact row was not
  // advanced or claimed by another scheduler in the meantime.
  await db.sourcingMessage.updateMany({
    where:{id:row.id,organizationId,status:row.status,updatedAt:row.updatedAt},
    data:{updatedAt:new Date()},
  });
}

const orphanType = "batch.initial_draft_hold";

/** Legacy DRAFTs created before atomic activation never prove permission to
 * rebuild a missing message. Keep them frozen and surface one durable hold. */
async function recordUnlinkedLegacyDrafts(organizationId:string): Promise<number> {
  const candidates = await rawDb.$queryRaw<{id:string}[]>`
    SELECT b.id FROM "SourcingBatch" b
     WHERE b."organizationId" = ${organizationId} AND b.status = 'DRAFT'
       AND NOT EXISTS (
         SELECT 1 FROM "SourcingMessage" m
         JOIN "OutboundMessage" o ON o.id = m."outboundMessageId"
          AND o."organizationId" = m."organizationId" AND o."operationKey" = m."operationKey"
         WHERE m."organizationId" = b."organizationId" AND m."batchId" = b.id
           AND m."operationKey" = b."operationKey" AND m.kind = 'RFQ_INITIAL'
       )
       AND NOT EXISTS (
         SELECT 1 FROM "SourcingEvent" e WHERE e."organizationId" = b."organizationId"
           AND e.type = ${orphanType} AND e."payloadJson"::jsonb->>'batchId' = b.id
       )
     ORDER BY b."createdAt", b.id LIMIT ${maxRecoveries}`;
  let recorded = 0;
  for (const {id} of candidates) {
    if (await db.$transaction(async (tx) => {
      const locked = await tx.$queryRaw<{id:string; operationKey:string}[]>`SELECT id,"operationKey"
        FROM "SourcingBatch" WHERE id = ${id} AND "organizationId" = ${organizationId}
          AND status = 'DRAFT' FOR UPDATE`;
      if (!locked[0]) return false;
      const prior = await tx.$queryRaw<{id:string}[]>`SELECT id FROM "SourcingEvent"
        WHERE "organizationId" = ${organizationId} AND type = ${orphanType}
          AND "payloadJson"::jsonb->>'batchId' = ${id} LIMIT 1`;
      if (prior.length) return false;
      const linked = await tx.$queryRaw<{id:string}[]>`SELECT m.id FROM "SourcingMessage" m
        JOIN "OutboundMessage" o ON o.id = m."outboundMessageId"
          AND o."organizationId" = m."organizationId" AND o."operationKey" = m."operationKey"
        WHERE m."organizationId" = ${organizationId} AND m."batchId" = ${id}
          AND m."operationKey" = ${locked[0].operationKey} AND m.kind = 'RFQ_INITIAL' LIMIT 1`;
      if (linked.length) return false;
      const origins = await tx.$queryRaw<{enquiryId:string}[]>`SELECT a."enquiryId" FROM "SourcingBatchLineAllocation" a
        JOIN "SourcingBatchLine" l ON l.id = a."batchLineId" AND l."organizationId" = a."organizationId"
        WHERE a."organizationId" = ${organizationId} AND l."batchId" = ${id} ORDER BY a."enquiryId" LIMIT 1`;
      await tx.sourcingEvent.create({data:{
        organizationId,enquiryId:origins[0]?.enquiryId ?? null,type:orphanType,
        payloadJson:JSON.stringify({batchId:id,reason:"INITIAL_DRAFT_UNLINKED",
          detail:"A frozen supplier draft has no linked send record. Argus held it without rebuilding or emailing it."}),
      }});
      return true;
    })) recorded += 1;
  }
  return recorded;
}
