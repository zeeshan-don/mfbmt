import type { Message, Prisma } from "@prisma/client";
import { z } from "zod";
import { sha256 } from "../crypto";
import { db } from "../db";
import { parseJson, stringifyJson } from "../json";
import { requireTenantId } from "../tenant";
import { bodyReadHasCommercialUse } from "./verifiedBodySupersession";

const scopeSchema = z.object({
  organizationId: z.string().min(1).max(100),
  enquiryId: z.string().min(1).max(100),
  messageId: z.string().min(1).max(100),
  bodySha256: z.string().regex(/^[a-f0-9]{64}$/),
  expectedRows: z.number().int().positive().max(100),
  expiresAt: z.string().datetime(),
}).strict();
export const EXACT_BODY_REPLAY_ACTION = "enquiry.exact_body_replay_consumed";
const rejected = "This exact re-read is not armed, changed, already used, or needs review. No records were altered.";
type Scope = z.infer<typeof scopeSchema>;
export type ExactBodyReplayConfirmation = { ownerId: string; snapshot: string };

export function rejectExactBodyReplay(): never { throw new Error(rejected); }

export function exactBodySourceFingerprint(message: Message) {
  return sha256(stringifyJson([message.id, message.enquiryId, message.body, message.bodyHash,
    message.bodyRetained, message.bodyTablesJson, message.subject, message.fromAddress, message.externalMessageId,
    message.receivedAt, message.rawMeta, message.channel, message.direction, message.classification,
    message.classificationConfidence, message.processingStatus]));
}

function configuredScope() {
  const result = scopeSchema.safeParse(parseJson<unknown>(process.env.ARGUS_EXACT_ENQUIRY_REPLAY, null));
  if (!result.success || Date.parse(result.data.expiresAt) <= Date.now()) return null;
  return result.data;
}

async function inspect(tx: Prisma.TransactionClient, scope: Scope, ownerId: string) {
  const [owner, enquiry, message, rows, attachments, policy, consumed] = await Promise.all([
    tx.user.findFirst({ where: { id: ownerId, role: "OWNER", isActive: true }, select: { id: true } }),
    tx.enquiry.findFirst({ where: { id: scope.enquiryId } }),
    tx.message.findFirst({ where: { id: scope.messageId, enquiryId: scope.enquiryId } }),
    tx.enquiryItem.findMany({ where: { enquiryId: scope.enquiryId, retiredAt: null }, orderBy: { id: "asc" } }),
    tx.attachment.count({ where: { OR: [{ enquiryId: scope.enquiryId }, { messageId: scope.messageId }] } }),
    tx.sourcingPolicy.findFirst({ select: { pausedAt: true } }),
    tx.auditLog.count({ where: { action: EXACT_BODY_REPLAY_ACTION, entityType: "Enquiry", entityId: scope.enquiryId } }),
  ]);
  if (!owner || !enquiry || !message || !policy?.pausedAt || consumed || attachments ||
      enquiry.channel !== "EMAIL" || enquiry.isDemo || enquiry.archivedAt ||
      !["NEEDS_REVIEW", "READY"].includes(enquiry.status) || enquiry.classification !== "RFQ" ||
      enquiry.classificationConfidence < 0.65 || message.classification !== "RFQ" ||
      message.channel !== "EMAIL" || message.direction !== "INBOUND" || !message.bodyRetained ||
      message.bodyTablesJson || !message.body || enquiry.rawText !== message.body ||
      message.bodyHash !== scope.bodySha256 || sha256(message.body) !== scope.bodySha256 ||
      !["PROCESSING", "PROCESSED", "NEEDS_REVIEW"].includes(message.processingStatus) ||
      rows.length !== scope.expectedRows) return null;
  const ids = rows.map(row => row.id);
  const activeJobs = await tx.backgroundJob.count({ where: {
    status: { in: ["QUEUED", "PROCESSING"] },
    OR: [scope.enquiryId, scope.messageId, ...ids].map(id => ({ payloadJson: { contains: id } })),
  } });
  const used = activeJobs || await tx.approval.count({ where: { enquiryId: scope.enquiryId } }) ||
    await tx.customerPriceReply.count({ where: { messageId: scope.messageId } }) ||
    await bodyReadHasCommercialUse(tx, scope.enquiryId, ids);
  if (used || rows.some(row => {
    const stored = parseJson<{ procurementEvidence?: { sourceDocumentId?: string } }>(row.extractedJson, {});
    const key = parseJson<unknown>(row.sourceKey, null);
    return row.specSource !== "EXTRACTED" || row.specConfirmedAt || row.approvedOfferId || row.matchedProductId ||
      row.sourcingStatus !== "NOT_STARTED" || row.quantityFromStock !== 0 ||
      !["PENDING","NEEDS_REVIEW","NEEDS_CLARIFICATION"].includes(row.reviewStatus) ||
      stored.procurementEvidence?.sourceDocumentId !== scope.messageId ||
      !Array.isArray(key) || key[0] !== scope.messageId || key[1] !== "body-schedule";
  })) return null;
  const sourceFingerprint = exactBodySourceFingerprint(message);
  return {
    scope,
    sourceFingerprint,
    snapshot: sha256(stringifyJson([scope, ownerId, enquiry.id, enquiry.updatedAt,
      enquiry.status, enquiry.contactId, enquiry.extractedJson,
      sourceFingerprint,
      rows.map(({ id, sourceKey, updatedAt, extractedJson, reviewStatus }) =>
        [id, sourceKey, updatedAt, extractedJson, reviewStatus])])),
    rowKeys: rows.map(row => row.sourceKey!),
    rowIds: ids,
  };
}

export async function previewExactBodyReplay(organizationId: string, enquiryId: string, ownerId: string) {
  const scope = configuredScope();
  if (!scope || scope.enquiryId !== enquiryId || scope.organizationId !== organizationId ||
      organizationId !== await requireTenantId()) return null;
  const state = await inspect(db, scope, ownerId);
  return state ? { snapshot: state.snapshot, expectedRows: scope.expectedRows } : null;
}

export async function assertExactBodyReplay(enquiryId: string, confirmation: ExactBodyReplayConfirmation,
  client?: Prisma.TransactionClient) {
  const scope = configuredScope();
  if (!scope || scope.enquiryId !== enquiryId || scope.organizationId !== await requireTenantId() ||
      !/^[a-f0-9]{64}$/.test(confirmation.snapshot)) rejectExactBodyReplay();
  if (client) {
    // Same lock order as ordinary extraction. Child rows and the immutable source
    // are locked before recomputing the approval; paused policy cannot be flipped
    // until this transaction commits. An unarmed or stale scope cannot write.
    await client.$queryRaw`SELECT id FROM "Enquiry" WHERE id=${scope.enquiryId}
      AND "organizationId"=${scope.organizationId} FOR UPDATE`;
    await client.$queryRaw`SELECT id FROM "Message" WHERE id=${scope.messageId} AND "enquiryId"=${scope.enquiryId}
      AND "organizationId"=${scope.organizationId} FOR UPDATE`;
    await client.$queryRaw`SELECT id FROM "EnquiryItem" WHERE "enquiryId"=${scope.enquiryId}
      AND "organizationId"=${scope.organizationId} AND "retiredAt" IS NULL ORDER BY id FOR UPDATE`;
    await client.$queryRaw`SELECT id FROM "SourcingPolicy"
      WHERE "organizationId"=${scope.organizationId} AND "pausedAt" IS NOT NULL FOR SHARE`;
  }
  if (Date.parse(scope.expiresAt) <= Date.now()) rejectExactBodyReplay();
  const live = await inspect(client ?? db, scope, confirmation.ownerId);
  if (!live || live.snapshot !== confirmation.snapshot) rejectExactBodyReplay();
  return live;
}
