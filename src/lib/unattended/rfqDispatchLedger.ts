import { createHash, randomUUID } from "node:crypto";
import { currentTenant } from "../tenant";
import { Prisma } from "@prisma/client";
import { db } from "../db";
import { parseJson, stringifyJson } from "../json";
import type { ProviderOutcome } from "../outbound/messages";
import { isOutlookDailyQuotaRejection, OUTLOOK_DAILY_QUOTA_ERROR_PATTERN } from "../email/outlookSendError";
import { sourcingNow } from "./clock";
import { currentFrozenRoundProof, currentFrozenRoundRecipient } from "./roundShortlist";
import { applyAcceptedCompanyAmendment } from "./company-amendment-snapshot";
import { companyRfqLineHolds, legacyRfqCompanyHold } from "./companyRfqLineFence";
import { readCurrentRfqRequirements } from "./rfqCustomerTerms";
import { queuedRfqRequirementsMatch } from "./rfqRequirements";
import { currentGasketRfqSnapshots, type GasketRfqSelectionLine } from "./gasketRfqGuard";
import { gasketRfqPayloadMatches, readGasketRfqSnapshots } from "./gasketRfqPresentation";

type Rfq = NonNullable<Awaited<ReturnType<typeof db.sourcingMessage.findFirst>>>;
class LinkedRfqChanged extends Error {}

export function isRfqDispatchKind(kind: unknown): boolean {
  return kind === "RFQ_INITIAL" || kind === "RFQ_AMENDMENT";
}

function ledgerLink(message: Rfq) {
  return Prisma.sql`"id" = ${message.outboundMessageId} AND "organizationId" = ${message.organizationId}
    AND "operationKey" = ${message.operationKey} AND "channel" = 'EMAIL' AND "kind" = 'SUPPLIER_RFQ'
    AND "recipient" = ${message.recipient} AND "subject" IS NOT DISTINCT FROM ${message.subject}
    AND "body" = ${message.body}
    AND COALESCE("metadataJson"::jsonb->'attachmentStorage', '[]'::jsonb) = ${message.attachmentStorageJson}::jsonb
    AND COALESCE("metadataJson"::jsonb->'attachments', '[]'::jsonb) = ${message.attachmentsJson}::jsonb`;
}

function sourceLink(message: Rfq, status: string): Prisma.SourcingMessageWhereInput {
  return {
    id: message.id, organizationId: message.organizationId, outboundMessageId: message.outboundMessageId,
    operationKey: message.operationKey, enquiryId: message.enquiryId, threadId: message.threadId,
    batchId: message.batchId, kind: message.kind, status, decisionJson: message.decisionJson,
    recipient: message.recipient, subject: message.subject, body: message.body,
    attachmentStorageJson: message.attachmentStorageJson, attachmentsJson: message.attachmentsJson,
    mailboxRole: message.mailboxRole, senderAddress: message.senderAddress,
  };
}

async function linkedTransaction<T>(run: (tx: Prisma.TransactionClient) => Promise<T>, timeout?: number): Promise<T | null> {
  try { return await db.$transaction(run, timeout ? { timeout } : undefined); }
  catch (error) {
    if (error instanceof LinkedRfqChanged) return null;
    throw error;
  }
}

/** Commit the exact reviewed sourcing row and the provider-call permit together. */
export async function claimLinkedRfqDispatch(message: Rfq, attachmentHashes?: readonly {sha256:string}[]): Promise<string | null> {
  if (!message.outboundMessageId || message.kind!=="RFQ_INITIAL" || message.batchId ||
      !["QUEUED", "FAILED_SAFE"].includes(message.status)) return null;
  const token = randomUUID();
  return linkedTransaction(async (tx) => {
    // Order an issued permit against a committed mode or pause change, not
    // against the policy snapshot read before an asynchronous model review.
    const mode = message.batchId ? "COMPANY_ROUNDS" : "LEGACY_ENQUIRY";
    const permission = await tx.$queryRaw<{allowed:number}[]>`SELECT 1 AS allowed
      FROM "SourcingPolicy" WHERE "organizationId" = ${message.organizationId}
        AND "sourcingMode" = ${mode} AND "outreachEnabled" = true AND "pausedAt" IS NULL AND "commercialWorkflow" = 'OWNER_APPROVAL'
      FOR SHARE`;
    if (permission.length !== 1) return null;
    const grant=parseJson<{responsesOutreachGrant?:string}>(message.decisionJson,{}).responsesOutreachGrant;
    if(!grant||!await (await import("../procurement/activeCaseOwnership")).isActiveV2Case(tx,message.organizationId,message.enquiryId)||await (await import("../procurement/outreachGrant")).currentOutreachGrant(tx,message.organizationId,message.enquiryId,message.kind,message.recipient,message.senderAddress)!==grant)return null;
    if(!await(await import("../procurement/nativeSupplierOperationGate")).verifyNativeRfqRecipient(tx,{org:message.organizationId,enquiryId:message.enquiryId,operation:message.id,grantId:grant,recipient:message.recipient,sender:message.senderAddress,subject:message.subject??"",body:message.body},"queued"))return null;
    if (!message.batchId && await legacyRfqOverlapsCompanySend(tx, message)) return null;
    if (message.batchId && !(await currentFrozenRoundProof(tx, { ...message, batchId: message.batchId }, sourcingNow()))) {
      const reason = "No supplier email was sent. The supplier evidence, exact address, source specs or net quantity no longer match this consolidated RFQ. Refresh sourcing and rebuild the draft.";
      await cancelCompanyRoundDraft(tx, { ...message, batchId: message.batchId }, reason, "rfqRoundEvidenceHold");
      return null;
    }
    if (message.batchId) {
      const hold = await legacyRfqCompanyHold(tx, { ...message, batchId: message.batchId });
      if (hold) {
        // Do not consume a retry or discard this mixed draft while a previous
        // outcome is uncertain. Once conclusively not sent, it may proceed
        // under current policy and the usual exact frozen proof.
        if (message.error !== hold) await tx.sourcingMessage.updateMany({
          where: sourceLink(message, message.status), data: { error: hold },
        });
        return null;
      }
    }
    if (!(await pinnedRfqBuyerRequirementsMatch(tx, message, attachmentHashes))) return null;
    const changed = await tx.$queryRaw<{id:string}[]>`UPDATE "OutboundMessage"
      SET status = 'SENDING', attempts = attempts + 1, "claimToken" = ${token},
          "claimedAt" = now(), "leaseExpiresAt" = now() + interval '90 seconds', "updatedAt" = now()
      WHERE ${ledgerLink(message)} AND (status = 'PENDING' OR
        (status = 'FAILED_SAFE' AND attempts < "maxAttempts"
          AND COALESCE("lastError", '') !~* ${OUTLOOK_DAILY_QUOTA_ERROR_PATTERN}
          AND ("nextAttemptAt" IS NULL OR "nextAttemptAt" <= now())))
      RETURNING id`;
    if (changed.length !== 1) return null;
    const source = await tx.sourcingMessage.updateMany({
      where: sourceLink(message, message.status), data: { status:"SENDING", error:null },
    });
    if (source.count !== 1) throw new LinkedRfqChanged();
    return token;
  }, 30000);
}

/** Re-read current retained buyer source under the same permit transaction.
 * Both the exact enquiry and linked email cannot change after this check
 * until the permit decision commits. Read only the actual basket members. */
async function pinnedRfqBuyerRequirementsMatch(tx: Prisma.TransactionClient, message:Rfq, attachmentHashes?:readonly {sha256:string}[]) {
  const { organizationId, batchId, enquiryId } = message;
  const decision = parseJson<Record<string, unknown>>(message.decisionJson, {});
  const html = typeof decision.html === "string" ? decision.html : null;
  let ids = [enquiryId];
  let supplierId: string;
  const selected:GasketRfqSelectionLine[]=[];
  if (batchId) {
    const batch=await tx.sourcingBatch.findFirst({where:{organizationId,id:batchId},select:{supplierId:true,supplierEmail:true}});
    if(!batch || batch.supplierEmail.toLowerCase()!==message.recipient.toLowerCase()) return false;
    supplierId=batch.supplierId;
    const amended = Array.isArray(decision.amendedAllocationIds) ? decision.amendedAllocationIds : [];
    if (message.kind === "RFQ_AMENDMENT" && (!amended.length || new Set(amended).size !== amended.length ||
        amended.some(id => typeof id !== "string"))) return false;
    const allocations = await tx.sourcingBatchLineAllocation.findMany({
      where: { organizationId, batchLine: { organizationId, batchId },
        ...(message.kind === "RFQ_AMENDMENT" ? { id: { in: amended as string[] } } : { createdAt: { lte: message.createdAt } }) },
      select: { enquiryId: true,enquiryItemId:true,batchLine:{select:{lineNo:true}} },
    });
    if (!allocations.length || (message.kind === "RFQ_AMENDMENT" && allocations.length !== amended.length)) return false;
    ids = [...new Set(allocations.map(a => a.enquiryId))].sort();
    if (!ids.includes(enquiryId)) return false;
    const byLine=new Map<number,string[]>();
    for(const allocation of allocations){
      const lineNo=allocation.batchLine.lineNo, joined=byLine.get(lineNo)??[];
      joined.push(allocation.enquiryItemId); byLine.set(lineNo,joined);
    }
    selected.push(...[...byLine].map(([lineNo,enquiryItemIds])=>({lineNo,enquiryItemIds})));
  } else {
    if(!message.threadId) return false;
    const thread=await tx.supplierThread.findFirst({where:{id:message.threadId,organizationId,enquiryId},
      select:{supplierId:true,supplierEmail:true,lines:{where:{organizationId},
        select:{lineNo:true,enquiryItemId:true,createdAt:true}}}});
    if(!thread||thread.supplierEmail.toLowerCase()!==message.recipient.toLowerCase()) return false;
    supplierId=thread.supplierId;
    const additions=Array.isArray(decision.addedLineNos)?decision.addedLineNos:null;
    const active=thread.lines.filter(line=>additions?additions.includes(line.lineNo):line.createdAt<=message.createdAt);
    if(additions&&(new Set(additions).size!==additions.length||active.length!==additions.length)) return false;
    selected.push(...active.map(line=>({lineNo:line.lineNo,enquiryItemIds:[line.enquiryItemId]})));
  }
  const locked = await tx.$queryRaw<{id: string}[]>`SELECT id FROM "Enquiry"
    WHERE "organizationId" = ${organizationId} AND id IN (${Prisma.join(ids)})
    ORDER BY id FOR SHARE`;
  if (locked.length !== ids.length) return false;
  await tx.$queryRaw`SELECT id FROM "Message"
    WHERE "organizationId" = ${organizationId} AND "enquiryId" IN (${Prisma.join(ids)})
    ORDER BY id FOR SHARE`;
  if(!queuedRfqRequirementsMatch(message.body,html,await readCurrentRfqRequirements(tx,organizationId,ids))) return false;
  const frozen=readGasketRfqSnapshots(decision.gasketRfq);
  if(!frozen||!gasketRfqPayloadMatches(message.body,html,batchId?"company":"legacy",frozen)) return false;
  if((await currentGasketRfqSnapshots(tx,{organizationId,supplierId,recipient:message.recipient,lines:selected,
    now:sourcingNow(),frozen,lockedPermit:true}))===null) return false;
  if(frozen.length){
    const saved=parseJson<Array<{sha256?:string}>>(message.attachmentStorageJson,[]);
    const original=parseJson<Array<{sha256?:string}>>(message.attachmentsJson,[]);
    const xlsx=decision.gasketRfqXlsx;
    if(saved.length||original.length||xlsx!=null){
      if(!batchId||typeof xlsx!=="string"||saved.length!==1||original.length!==1||
          saved[0].sha256!==xlsx||original[0].sha256!==xlsx||attachmentHashes?.length!==1||
          attachmentHashes[0].sha256!==xlsx)return false;
    } else if(attachmentHashes?.length) return false;
  }
  return true;
}

/** A legacy draft may have been prepared before the mode switch. The claim
 * still refuses it if any included line now belongs to earlier company mail. */
async function legacyRfqOverlapsCompanySend(tx: Prisma.TransactionClient, message: Rfq) {
  if (!message.threadId) return true;
  const thread = await tx.supplierThread.findFirst({
    where: { id: message.threadId, organizationId: message.organizationId, enquiryId: message.enquiryId },
    select: { lines: { where: { organizationId: message.organizationId },
      select: { enquiryItemId: true, lineNo: true, createdAt: true } } },
  });
  if (!thread?.lines.length) return true;
  const decision = parseJson<Record<string, unknown> | null>(message.decisionJson, null);
  const added = Array.isArray(decision?.addedLineNos) ? decision.addedLineNos : null;
  const removed = Array.isArray(decision?.removedLineNos) ? decision.removedLineNos : [];
  const ids = thread.lines.filter((row) => (added ? added.includes(row.lineNo) : row.createdAt <= message.createdAt) ||
    removed.includes(row.lineNo)).map((row) => row.enquiryItemId);
  // A legacy historical snapshot that cannot identify its lines has no permit.
  if (!ids.length) return true;
  return (await companyRfqLineHolds(tx, message.organizationId, message.enquiryId, ids)).size > 0;
}

type Accepted = { at:Date; providerMessageId:string | null; providerThreadId:string | null };
async function recordAcceptedRfqEffects(tx: Prisma.TransactionClient, message: Rfq, evidence: Accepted) {
  const { at, providerMessageId, providerThreadId } = evidence;
  const tenant = {organizationId:message.organizationId};
  if (message.batchId) await tx.sourcingBatch.updateMany({
    where:{...tenant,id:message.batchId,status:{in:["DRAFT","QUEUED"]}},data:{status:"SENT",sentAt:at},
  });
  if (message.batchId && message.kind === "RFQ_AMENDMENT") {
    // This consumes only the exact accepted snapshot; current live demand
    // may already have moved on. A stale snapshot cannot undo acceptance.
    await applyAcceptedCompanyAmendment(tx, message);
  }
  if (!message.threadId) return;
  const thread = {...tenant,id:message.threadId,enquiryId:message.enquiryId};
  await tx.supplierThread.updateMany({where:{...thread,firstSentAt:null},data:{firstSentAt:at}});
  // A current amendment may advance the provider reference. Recovery of
  // an older accepted message must never replace a newer outbound or reply.
  const newer = await tx.sourcingMessage.findFirst({
    where:{...tenant,threadId:message.threadId,status:"SENT",id:{not:message.id},OR:[
      {sentAt:{gt:at}}, {sentAt:at,createdAt:{gt:message.createdAt}},
    ]},
    select:{id:true},
  });
  if (!newer) {
    await tx.supplierThread.updateMany({
      where:{...thread,status:{notIn:["CLOSED","DECLINED"]},OR:[
        {lastInboundAt:null},{lastInboundAt:{lte:at}},
      ]},
      data:{subject:message.subject,
        ...(providerMessageId ? {providerMessageId} : {}),...(providerThreadId ? {providerThreadId} : {})},
    });
    await tx.supplierThread.updateMany({
      where:{...thread,status:"OPEN",OR:[{lastInboundAt:null},{lastInboundAt:{lte:at}}]},
      data:{status:"AWAITING"},
    });
  }
  await tx.supplierQuote.updateMany({
    where:{...tenant,sourcingThreadId:message.threadId,status:{in:["REQUESTED","DRAFT"]}},
    data:{status:"SENT",sentAt:at,providerMessageId,providerThreadId},
  });
}

function sendEvent(tx: Prisma.TransactionClient, message: Rfq, suffix: string, detail: Record<string, unknown>) {
  return tx.sourcingEvent.create({
    data:{enquiryId:message.enquiryId,type:"message." + suffix,
      payloadJson:stringifyJson({messageId:message.id,operationKey:message.operationKey,...detail})},
  });
}

export async function finalizeLinkedRfqDispatch(
  message:Rfq, token:string, outcome:ProviderOutcome,
  prepared:{ attachmentHashes:unknown; threadId:string | null; inReplyTo:string | null },
): Promise<boolean> {
  if (!message.outboundMessageId || !isRfqDispatchKind(message.kind)) return false;
  return (await linkedTransaction(async (tx) => {
    const at = outcome.outcome === "SENT" ? sourcingNow() : null;
    // Both columns are TIMESTAMP (without timezone). A Date bound in raw
    // SQL is a timestamptz and would shift to the database session's timezone.
    // Match Prisma's UTC storage for the linked row instead of weakening the
    // exact receipt equality used by release, recovery and supplier review.
    const acceptedUtc = at?.toISOString() ?? null;
    const error = outcome.outcome === "SENT" ? null : outcome.error;
    const providerMessageId = outcome.outcome === "SENT" ? outcome.providerMessageId ?? null : null;
    const providerThreadId = outcome.outcome === "SENT" ? outcome.providerThreadId ?? null : null;
    const delay = outcome.outcome === "FAILED_SAFE" && Number.isFinite(outcome.retryAfterMs)
      ? Math.max(0, Math.min(60_000, outcome.retryAfterMs!)) : 0;
    const retryAt = outcome.outcome === "FAILED_SAFE" && !isOutlookDailyQuotaRejection(error)
      ? new Date(sourcingNow().getTime() + delay) : null;
    const changed = await tx.$queryRaw<{id:string}[]>`UPDATE "OutboundMessage"
      SET status = ${outcome.outcome}, "providerMessageId" = ${providerMessageId},
          "providerThreadId" = ${providerThreadId}, "sentAt" = CAST(${acceptedUtc} AS timestamp), "lastError" = ${error},
          "nextAttemptAt" = ${retryAt}, "claimToken" = NULL, "leaseExpiresAt" = NULL, "updatedAt" = now()
      WHERE ${ledgerLink(message)} AND status = 'SENDING' AND "claimToken" = ${token} RETURNING id`;
    if (changed.length !== 1) return false;
    const saved = await tx.sourcingMessage.updateMany({
      where:sourceLink(message, "SENDING"),
      data:outcome.outcome === "SENT" && at ? {
        status:"SENT", sentAt:at, providerMessageId, providerThreadId, error:null,
        decisionJson:stringifyJson({
          ...parseJson<Record<string, unknown>>(message.decisionJson, {}),
          providerDetail:outcome.detail ?? null, providerSimulated:outcome.simulated === true,
          sentAt:at.toISOString(), attachmentHashes:prepared.attachmentHashes,
          threadIdUsed:prepared.threadId, inReplyToUsed:prepared.inReplyTo,
        }),
      } : {status:outcome.outcome === "FAILED_SAFE" ? "FAILED_SAFE" : "UNCERTAIN",error},
    });
    // Roll back the ledger write if the linked sourcing CAS failed.
    if (saved.count !== 1) throw new LinkedRfqChanged();
    if (at) {
      await recordAcceptedRfqEffects(tx,message,{at,providerMessageId,providerThreadId});
      await sendEvent(tx,message,"sent",{kind:message.kind,threadId:message.threadId,providerMessageId});
    } else {
      await sendEvent(tx,message,outcome.outcome === "FAILED_SAFE" ? "failed_safe" : "uncertain",{error});
    }
    return true;
  })) ?? false;
}

export async function rfqDispatchRecoveryCandidates(messages: readonly Rfq[]): Promise<Set<string>> {
  const linked = messages.filter((m) => isRfqDispatchKind(m.kind) && m.outboundMessageId);
  if (!linked.length) return new Set();
  const rows = await db.outboundMessage.findMany({
    where:{id:{in:linked.map((m)=>m.outboundMessageId!)},OR:[
      {status:{in:["SENT","UNKNOWN","CANCELLED"]}},
      {status:"SENDING",leaseExpiresAt:{lte:new Date()}},
      {status:"FAILED_SAFE",id:{in:linked.filter((m)=>m.status === "SENDING").map((m)=>m.outboundMessageId!)}},
    ]},
    select:{id:true},
  });
  return new Set(rows.map(({id})=>id));
}

const uncertainMessage = "Delivery was not confirmed; reconcile before resending.";

/** Repair exact legacy split writes or expire a dead attempt, without sending. */
export async function recoverLinkedRfqDispatch(message: Rfq): Promise<"SENT"|"FAILED_SAFE"|"UNCERTAIN"|"CANCELLED"|null> {
  if (!message.outboundMessageId || !isRfqDispatchKind(message.kind) ||
      !["QUEUED","FAILED_SAFE","SENDING"].includes(message.status)) return null;
  return linkedTransaction(async (tx) => {
    const rows = await tx.$queryRaw<Array<{
      status:string; expired:boolean; lastError:string|null; sentAt:Date|null; reconciledAt:Date|null;
      providerMessageId:string|null; providerThreadId:string|null;
    }>>`SELECT status, ("leaseExpiresAt" <= now()) AS expired, "lastError","sentAt","providerMessageId",
      "providerThreadId","reconciledAt" FROM "OutboundMessage" WHERE ${ledgerLink(message)} FOR UPDATE`;
    const ledger = rows[0];
    if (!ledger) return null;
    if (ledger.status === "SENDING" && ledger.expired) {
      await tx.$executeRaw`UPDATE "OutboundMessage" SET status = 'UNKNOWN', "lastError" = ${uncertainMessage},
        "claimToken" = NULL, "leaseExpiresAt" = NULL, "updatedAt" = now()
        WHERE ${ledgerLink(message)} AND status = 'SENDING' AND "leaseExpiresAt" <= now()`;
      ledger.status = "UNKNOWN";
    }
    if (!["UNKNOWN","SENT","CANCELLED","FAILED_SAFE"].includes(ledger.status)) return null;
    if (ledger.status === "FAILED_SAFE" && message.status !== "SENDING") return null;
    const status = ledger.status === "UNKNOWN" ? "UNCERTAIN" : ledger.status as "SENT"|"CANCELLED"|"FAILED_SAFE";
    const error = status === "UNCERTAIN" ? uncertainMessage : status === "SENT" ? null :
      ledger.lastError ?? "The earlier send was not completed.";
    const sentAt = status === "SENT" ? ledger.sentAt ?? ledger.reconciledAt : null;
    const recovered = await tx.sourcingMessage.updateMany({
      where:sourceLink(message,message.status),
      data:status === "SENT" ? {
        status,error,sentAt,providerMessageId:ledger.providerMessageId,providerThreadId:ledger.providerThreadId,
        decisionJson:stringifyJson({
          ...parseJson<Record<string,unknown>>(message.decisionJson,{}), ledgerRecovery:true,
          providerAcceptanceUnverified:!ledger.providerMessageId || Boolean(ledger.reconciledAt),
          ...(ledger.providerMessageId?.startsWith("rec-") ? {providerSimulated:true} : {}),
        }),
      } : {status,error},
    });
    if (recovered.count !== 1) throw new LinkedRfqChanged();
    if (status === "SENT" && sentAt) await recordAcceptedRfqEffects(tx,message,{
      at:sentAt,providerMessageId:ledger.providerMessageId,providerThreadId:ledger.providerThreadId,
    });
    await sendEvent(tx,message,status === "UNCERTAIN" ? "uncertain" : "ledger_recovered",{status,reason:"linked_outbound_ledger"});
    return status;
  });
}

export async function reconcileLinkedRfqAfterOperatorCheck(
  message:Rfq, resolution:"CONFIRMED_SENT"|"CONFIRMED_NOT_SENT",
): Promise<boolean> {
  if (!message.outboundMessageId || message.status !== "UNCERTAIN" || !isRfqDispatchKind(message.kind)) return false;
  const status = resolution === "CONFIRMED_SENT" ? "SENT" : "CANCELLED";
  const at = sourcingNow();
  const error = status === "SENT" ? null : "Operator confirmed the provider did not send this message.";
  return (await linkedTransaction(async (tx)=>{
    const changed = await tx.$queryRaw<{id:string}[]>`UPDATE "OutboundMessage"
      SET status = ${status}, "reconciledAt" = now(), "lastError" = ${error},
          "sentAt" = ${status === "SENT" ? at : null}, "updatedAt" = now()
      WHERE ${ledgerLink(message)} AND status = 'UNKNOWN' RETURNING id`;
    if (changed.length !== 1) return false;
    const updated = await tx.sourcingMessage.updateMany({
      where:sourceLink(message,"UNCERTAIN"),
      data:{status,error,...(status === "SENT" ? {
        sentAt:at, decisionJson:stringifyJson({
          ...parseJson<Record<string,unknown>>(message.decisionJson,{}),providerAcceptanceUnverified:true,
        }),
      } : {})},
    });
    if (updated.count !== 1) throw new LinkedRfqChanged();
    return true;
  })) ?? false;
}

export async function requeueLinkedRfqAfterOwnerRetry(message: Rfq, actorId?:string): Promise<boolean> {
  const tenant=await currentTenant();
  if(!tenant||tenant.organizationId!==message.organizationId||!actorId||
    !(tenant.source==="session"&&tenant.userId===actorId||tenant.source==="test"&&process.env.NODE_ENV==="test"&&process.env.ARGUS_TRANSPORT==="recording"&&process.env.NODE_OPTIONS?.includes("integration-net-fence")))return false;
  if (!message.outboundMessageId || message.status !== "FAILED_SAFE" || message.kind!=="RFQ_INITIAL" || message.batchId ||
    message.sentAt||message.providerMessageId||message.providerThreadId) return false;
  return (await linkedTransaction(async (tx)=>{
    await tx.$queryRaw`SELECT "id" FROM "Organization" WHERE "id"=${message.organizationId} FOR UPDATE`;
    if(!await tx.user.findFirst({where:{id:actorId,organizationId:message.organizationId,role:"OWNER",isActive:true},select:{id:true}}))return false;
    const policy=await tx.sourcingPolicy.findFirst({where:{organizationId:message.organizationId},select:{pausedAt:true,outreachEnabled:true,commercialWorkflow:true,sourcingMode:true}});
    if(!policy?.outreachEnabled||policy.pausedAt||policy.commercialWorkflow!=="OWNER_APPROVAL"||policy.sourcingMode!=="LEGACY_ENQUIRY")return false;
    const grant=parseJson<{responsesOutreachGrant?:string}>(message.decisionJson,{}).responsesOutreachGrant;
    if(!grant||!await (await import("../procurement/activeCaseOwnership")).isActiveV2Case(tx,message.organizationId,message.enquiryId)||await (await import("../procurement/outreachGrant")).currentOutreachGrant(tx,message.organizationId,message.enquiryId,message.kind,message.recipient,message.senderAddress)!==grant)return false;
    // Never clear or consume a durable provider-call reservation a second time.
    const priorClaim="procurement.verified-outreach.claim.v1:"+createHash("sha256").update(JSON.stringify(message.id)).digest("hex");
    if(await tx.appSetting.findFirst({where:{organizationId:message.organizationId,key:priorClaim},select:{key:true}}))return false;
    const changed = await tx.$queryRaw<{id:string}[]>`UPDATE "OutboundMessage"
      SET status = 'PENDING', "nextAttemptAt" = now(), "lastError" = NULL, "updatedAt" = now()
      WHERE ${ledgerLink(message)} AND status = 'FAILED_SAFE' AND attempts > 0 AND attempts < "maxAttempts"
        AND "lastError" IS NOT NULL AND "claimToken" IS NULL AND "leaseExpiresAt" IS NULL
        AND "sentAt" IS NULL AND "providerMessageId" IS NULL AND "providerThreadId" IS NULL RETURNING id`;
    if (changed.length !== 1) return false;
    const updated = await tx.sourcingMessage.updateMany({
      where:sourceLink(message,"FAILED_SAFE"),data:{status:"QUEUED",error:null},
    });
    if (updated.count !== 1) throw new LinkedRfqChanged();
    return true;
  })) ?? false;
}

/** Same ledger-to-sourcing lock order as claim. Never changes accepted or UNKNOWN rows. */
async function cancelExactLinkedDraft(tx: Prisma.TransactionClient, message: Rfq, reason: string, decisionJson: string): Promise<boolean> {
  const changed = await tx.$queryRaw<{id:string}[]>`UPDATE "OutboundMessage"
    SET status = 'CANCELLED', "lastError" = ${reason}, "nextAttemptAt" = NULL, "updatedAt" = now()
    WHERE ${ledgerLink(message)} AND status IN ('PENDING','FAILED_SAFE') RETURNING id`;
  if (changed.length !== 1) return false;
  const updated = await tx.sourcingMessage.updateMany({
    where: sourceLink(message, message.status), data: { status: "CANCELLED", error: reason, decisionJson },
  });
  if (updated.count !== 1) throw new LinkedRfqChanged();
  return true;
}

async function cancelCompanyRoundDraft(tx: Prisma.TransactionClient, message: Rfq & { batchId: string },
  reason: string, reasonKey: "rfqRoundEvidenceHold" | "rfqRoundRecipientHold"): Promise<boolean> {
  const stopped = await cancelExactLinkedDraft(tx, message, reason, stringifyJson({
    ...parseJson<Record<string, unknown>>(message.decisionJson, {}), [reasonKey]: true,
  }));
  if (stopped && message.kind === "RFQ_INITIAL") {
    const tenant = { organizationId: message.organizationId };
    const cancelled = await tx.sourcingBatch.updateMany({
      where: { ...tenant, id: message.batchId, status: { in: ["DRAFT","QUEUED"] }, sentAt: null },
      data: { status: "CANCELLED" },
    });
    // Keep demand allocated if it was also quoted to another eligible recipient.
    if (cancelled.count === 1) {
      // Serialize release of demands shared by two concurrently cancelled batches.
      const demandIds = await tx.$queryRaw<{id: string}[]>`SELECT d.id FROM "SourcingDemand" d
        WHERE d."organizationId" = ${message.organizationId} AND d.status = 'BATCHED' AND EXISTS (
          SELECT 1 FROM "SourcingBatchLineAllocation" a
          JOIN "SourcingBatchLine" l ON l.id = a."batchLineId" AND l."organizationId" = a."organizationId"
          WHERE a."demandId" = d.id AND a."organizationId" = d."organizationId" AND l."batchId" = ${message.batchId}
        ) ORDER BY d.id FOR UPDATE`;
      await tx.sourcingDemand.updateMany({
        where: { ...tenant, id: { in: demandIds.map(d => d.id) }, status: "BATCHED", allocations: {
          none: { ...tenant, batchLine: { ...tenant, batch: { ...tenant, status: { notIn: ["CANCELLED","CLOSED"] } } } },
        } },
        data: { status: "UNRESOLVED" },
      });
    }
  }
  return stopped;
}

/** Recheck definitively invalid canonical recipient then cancel only untouched mail. */
export async function cancelIneligibleCompanyRfqBeforeClaim(message: Rfq, reason: string): Promise<boolean> {
  if (!message.outboundMessageId || !message.batchId || !isRfqDispatchKind(message.kind) ||
      !["QUEUED","FAILED_SAFE"].includes(message.status)) return false;
  const current = { ...message, batchId: message.batchId };
  return (await linkedTransaction(async tx =>
    !(await currentFrozenRoundRecipient(tx, current)) && await cancelCompanyRoundDraft(tx, current, reason, "rfqRoundRecipientHold")
  )) ?? false;
}

/** A preflight failure can cancel only the exact unclaimed draft. */
export async function cancelLinkedRfqBeforeClaim(message: Rfq, reason: string, decisionJson = message.decisionJson): Promise<boolean> {
  if (!message.outboundMessageId || !isRfqDispatchKind(message.kind) ||
      !["QUEUED","FAILED_SAFE"].includes(message.status)) return false;
  return (await linkedTransaction(tx => cancelExactLinkedDraft(tx, message, reason, decisionJson))) ?? false;
}
