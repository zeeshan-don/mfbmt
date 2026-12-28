import { db } from "../db";
import { requireTenantId } from "../tenant";
import { enqueueJob } from "../workflow/jobs";
import { stringifyJson, parseJson } from "../json";
import { lockCommercialEnquiry } from "../commercial/enquiryLock";

/**
 * Audited owner recovery for a procurement case parked in MODEL_UNCERTAIN.
 *
 * A held case never resumes on its own (fail closed). When the hold followed a
 * send whose outcome was recorded as UNCERTAIN, only the owner may resolve it,
 * after checking the mailbox. This helper:
 *  - is owner-only and tenant-scoped (every read/write carries organizationId);
 *  - reconciles each still-UNCERTAIN outbound of the enquiry as CONFIRMED_NOT_SENT
 *    or CONFIRMED_SENT, but only with the owner's explicit mailbox verification;
 *  - CONFIRMED_NOT_SENT returns the SAME message to QUEUED/PENDING so the normal
 *    dispatcher can send it once (same operation key, same row: no duplicate draft);
 *  - CONFIRMED_SENT records the send and never requeues it;
 *  - refuses to release while any outbound/sourcing message of the enquiry is
 *    still unresolved (UNCERTAIN/UNKNOWN/SENDING);
 *  - releases only a MODEL_UNCERTAIN / MODEL_RECONCILIATION_REQUIRED hold and
 *    writes an immutable audit record with actor, reason, reconciled ids and the
 *    prior/new hold state.
 */

export type RecoveryResolution = "CONFIRMED_NOT_SENT" | "CONFIRMED_SENT";

export type RecoveryReconciliation = {
  outboundMessageId: string;
  resolution: RecoveryResolution;
  /** Required for CONFIRMED_SENT: the provider id observed in the Sent mailbox. */
  providerMessageId?: string | null;
  providerThreadId?: string | null;
};

export type OwnerRecoveryInput = {
  enquiryId: string;
  actor: { id: string; label: string; role: string };
  reason: string;
  /** Owner attests the mailbox (Sent folder) was checked for every listed message. */
  mailboxVerified: boolean;
  reconciliations?: RecoveryReconciliation[];
};

export type OwnerRecoveryResult =
  | { ok: true; released: boolean; reconciled: Array<{ outboundMessageId: string; sourcingMessageId: string | null; resolution: RecoveryResolution }>; jobId: string | null; priorHold: string; newState: string }
  | { ok: false; error: string; code: string };

const RELEASABLE_HOLDS = new Set(["MODEL_UNCERTAIN", "MODEL_RECONCILIATION_REQUIRED"]);
const caseKey = (enquiryId: string) => "procurement.case.v2:" + enquiryId;

type CaseMemory = Record<string, unknown> & { held?: boolean; last?: string; revision?: number; claim?: string; pending?: unknown };

export async function recoverModelUncertainCase(input: OwnerRecoveryInput): Promise<OwnerRecoveryResult> {
  const organizationId = await requireTenantId();
  if (input.actor.role !== "OWNER") return { ok: false, code: "OWNER_REQUIRED", error: "Only the organization owner can release a held case." };
  const reason = (input.reason ?? "").trim();
  if (reason.length < 3 || reason.length > 900) return { ok: false, code: "REASON_REQUIRED", error: "A reason of 3 to 900 characters is required." };
  const reconciliations = input.reconciliations ?? [];
  if (reconciliations.length && !input.mailboxVerified) return { ok: false, code: "MAILBOX_VERIFICATION_REQUIRED", error: "Confirm the mailbox was checked before reconciling a send." };
  if (new Set(reconciliations.map((r) => r.outboundMessageId)).size !== reconciliations.length) return { ok: false, code: "DUPLICATE_RECONCILIATION", error: "Each outbound message may be reconciled once." };
  for (const r of reconciliations) {
    if (!["CONFIRMED_NOT_SENT", "CONFIRMED_SENT"].includes(r.resolution)) return { ok: false, code: "INVALID_RESOLUTION", error: "Resolution must be CONFIRMED_NOT_SENT or CONFIRMED_SENT." };
    if (r.resolution === "CONFIRMED_SENT" && !/^[A-Za-z0-9_+=-]{1,512}$/.test(r.providerMessageId ?? "")) return { ok: false, code: "PROVIDER_ID_REQUIRED", error: "CONFIRMED_SENT requires the provider message id seen in the Sent mailbox." };
  }

  const enquiry = await db.enquiry.findFirst({ where: { id: input.enquiryId, organizationId }, select: { id: true } });
  if (!enquiry) return { ok: false, code: "NOT_FOUND", error: "Enquiry not found in this organization." };

  type Outcome = OwnerRecoveryResult;
  const outcome = await db.$transaction(async (tx): Promise<Outcome> => {
    await lockCommercialEnquiry(tx, input.enquiryId);
    const row = await tx.appSetting.findUnique({ where: { organizationId_key: { organizationId, key: caseKey(input.enquiryId) } }, select: { value: true } });
    const memory = parseJson<CaseMemory | null>(row?.value ?? null, null);
    if (!memory) return { ok: false, code: "NOT_AGENT_CASE", error: "This enquiry is not an agent-first case." };
    // Check all listed messages before any reconciliation write. The generic
    // owner recovery cannot turn an uncertain native supplier purchase into a
    // commitment or release it for another send on an attestation alone.
    if(reconciliations.length){
      const ids=reconciliations.map(r=>r.outboundMessageId),nativePurchase=await tx.outboundMessage.findFirst({where:{organizationId,id:{in:ids},operationKey:{startsWith:"supplier-po:"}},select:{id:true}}),linked=await tx.sourcingMessage.findFirst({where:{organizationId,enquiryId:input.enquiryId,outboundMessageId:{in:ids},kind:"CUSTOMER_PO"},select:{id:true}});
      if(nativePurchase||linked)return {ok:false,code:"EXACT_PURCHASE_RECEIPT_REQUIRED",error:"The exact provider receipt for the uncertain supplier purchase is required. No commitment was marked sent or released for retry."};
    }
    const priorHold = memory.held ? String(memory.last ?? "HELD") : "NOT_HELD";
    if (!memory.held || !RELEASABLE_HOLDS.has(priorHold)) return { ok: false, code: "NOT_MODEL_UNCERTAIN", error: "Only a case held as MODEL_UNCERTAIN can be released here (current: " + priorHold + ")." };

    const reconciled: Array<{ outboundMessageId: string; sourcingMessageId: string | null; resolution: RecoveryResolution }> = [];
    for (const r of reconciliations) {
      const out = await tx.outboundMessage.findFirst({ where: { id: r.outboundMessageId, organizationId } });
      if (!out) return { ok: false, code: "OUTBOUND_NOT_FOUND", error: "Outbound message not found in this organization." };
      const sm = await tx.sourcingMessage.findFirst({ where: { organizationId, enquiryId: input.enquiryId, outboundMessageId: out.id } });
      if (!sm && !(out.relatedType === "Enquiry" && out.relatedId === input.enquiryId)) return { ok: false, code: "OUTBOUND_SCOPE", error: "Outbound message does not belong to this enquiry." };
      if (out.status !== "UNKNOWN" || (sm && sm.status !== "UNCERTAIN")) return { ok: false, code: "NOT_UNCERTAIN", error: "Only an unresolved UNKNOWN/UNCERTAIN send can be reconciled (outbound " + out.status + (sm ? ", message " + sm.status : "") + ")." };
      if (r.resolution === "CONFIRMED_NOT_SENT") {
        if (out.providerMessageId || sm?.providerMessageId) return { ok: false, code: "PROVIDER_ID_PRESENT", error: "The ledger already holds a provider id; it cannot be reconciled as not sent." };
        const changed = await tx.outboundMessage.updateMany({ where: { id: out.id, organizationId, status: "UNKNOWN" }, data: { status: "PENDING", attempts: 0, reconciledAt: new Date(), claimToken: null, leaseExpiresAt: null, nextAttemptAt: null, lastError: "Owner confirmed not sent: " + reason } });
        if (changed.count !== 1) return { ok: false, code: "CHANGED", error: "The outbound message changed during reconciliation." };
        if (sm) {
          const m = await tx.sourcingMessage.updateMany({ where: { id: sm.id, organizationId, status: "UNCERTAIN" }, data: { status: "QUEUED", error: null } });
          if (m.count !== 1) throw new Error("RECOVERY_MESSAGE_CHANGED");
        }
      } else {
        const changed = await tx.outboundMessage.updateMany({ where: { id: out.id, organizationId, status: "UNKNOWN" }, data: { status: "SENT", providerMessageId: r.providerMessageId!, ...(r.providerThreadId ? { providerThreadId: r.providerThreadId } : {}), sentAt: new Date(), reconciledAt: new Date(), claimToken: null, leaseExpiresAt: null, lastError: null } });
        if (changed.count !== 1) return { ok: false, code: "CHANGED", error: "The outbound message changed during reconciliation." };
        if (sm) {
          const m = await tx.sourcingMessage.updateMany({ where: { id: sm.id, organizationId, status: "UNCERTAIN" }, data: { status: "SENT", sentAt: new Date(), error: null, providerMessageId: r.providerMessageId!, ...(r.providerThreadId ? { providerThreadId: r.providerThreadId } : {}) } });
          if (m.count !== 1) throw new Error("RECOVERY_MESSAGE_CHANGED");
        }
      }
      if (sm) await tx.sourcingEvent.create({ data: { organizationId, enquiryId: input.enquiryId, type: "message.reconciled", payloadJson: stringifyJson({ messageId: sm.id, outboundMessageId: out.id, resolution: r.resolution, actor: input.actor.label, via: "owner_case_recovery" }) } });
      reconciled.push({ outboundMessageId: out.id, sourcingMessageId: sm?.id ?? null, resolution: r.resolution });
    }

    // Refuse release while anything for this enquiry is still unresolved.
    const unresolvedMessages = await tx.sourcingMessage.findMany({ where: { organizationId, enquiryId: input.enquiryId, status: { in: ["UNCERTAIN", "UNKNOWN", "SENDING", "UNKNOWN_DELIVERY"] } }, select: { id: true, outboundMessageId: true } });
    const linkedOutbound = (await tx.sourcingMessage.findMany({ where: { organizationId, enquiryId: input.enquiryId, outboundMessageId: { not: null } }, select: { outboundMessageId: true } })).map((x) => x.outboundMessageId!);
    const unresolvedOutbound = await tx.outboundMessage.findMany({ where: { organizationId, status: { in: ["UNKNOWN", "SENDING"] }, OR: [{ id: { in: linkedOutbound } }, { relatedType: "Enquiry", relatedId: input.enquiryId }] }, select: { id: true } });
    if (unresolvedMessages.length || unresolvedOutbound.length) {
      if (reconciled.length) throw new RecoveryRefused("UNRESOLVED_SENDS", "Release refused: unresolved sends remain for this enquiry (" + [...unresolvedMessages.map((m) => m.id), ...unresolvedOutbound.map((o) => o.id)].join(", ") + ").");
      return { ok: false, code: "UNRESOLVED_SENDS", error: "Release refused: unresolved sends remain for this enquiry (" + [...unresolvedMessages.map((m) => m.id), ...unresolvedOutbound.map((o) => o.id)].join(", ") + ")." };
    }

    const next: CaseMemory = { ...memory };
    delete next.held;
    delete next.claim;
    delete next.pending;
    delete next.restore;
    next.last = "OWNER_RECOVERED";
    next.revision = (Number.isSafeInteger(memory.revision) ? (memory.revision as number) : 0) + 1;
    await tx.appSetting.update({ where: { organizationId_key: { organizationId, key: caseKey(input.enquiryId) } }, data: { value: JSON.stringify(next) } });
    const job = await enqueueJob({ type: "EXTRACT_ENQUIRY", payload: { enquiryId: input.enquiryId }, idempotencyKey: "case-owner-recovery:" + input.enquiryId + ":" + next.revision, runAfter: new Date() }, tx);
    await tx.sourcingEvent.create({ data: { organizationId, enquiryId: input.enquiryId, type: "PROC_CASE_OWNER_RECOVERY", payloadJson: stringifyJson({ actor: input.actor.label, priorHold, newState: next.last, revision: next.revision, reconciled, jobId: job.id }) } });
    const actorUser = await tx.user.findFirst({ where: { id: input.actor.id, organizationId }, select: { id: true } });
    await tx.auditLog.create({ data: { organizationId, actorId: actorUser?.id ?? null, actorLabel: input.actor.label, action: "procurement.case.owner_recovery", entityType: "Enquiry", entityId: input.enquiryId, metaJson: stringifyJson({ reason, actorId: input.actor.id, mailboxVerified: input.mailboxVerified, priorHold, priorRevision: memory.revision ?? null, priorPendingStage: (memory.pending as { stage?: string } | undefined)?.stage ?? null, newState: next.last, newHeld: false, revision: next.revision, reconciled, resumeJobId: job.id, at: new Date().toISOString() }) } });
    return { ok: true, released: true, reconciled, jobId: job.id, priorHold, newState: next.last };
  }).catch((e: unknown) => {
    if (e instanceof RecoveryRefused) return { ok: false, code: e.code, error: e.message } as Outcome;
    throw e;
  });
  return outcome;
}

class RecoveryRefused extends Error {
  constructor(public code: string, message: string) { super(message); }
}

