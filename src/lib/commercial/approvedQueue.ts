import { db } from "../db";
import {trialRoute,stageSubject} from "../email/controlledMailTrial";
import { mailboxRoleForApprovalType, mailboxSenderForRole } from "../email/mailboxes";
import { parseJson, stringifyJson } from "../json";
import { sourcingNow } from "../unattended/clock";
import { enqueueUnattendedMessage } from "../unattended/planning";
import { lockCommercialEnquiry } from "./enquiryLock";

const commercialKind = {
  CUSTOMER_QUOTE: { approvalType: "CUSTOMER_QUOTATION", outboundKind: "CUSTOMER_QUOTATION" },
  CUSTOMER_PO: { approvalType: "SUPPLIER_PO", outboundKind: "PURCHASE_ORDER" },
  CUSTOMER_INVOICE: { approvalType: "CUSTOMER_INVOICE", outboundKind: "CUSTOMER_INVOICE" },
} as const;
type Input = Omit<Parameters<typeof enqueueUnattendedMessage>[0], "kind"> & { kind: keyof typeof commercialKind };
type Binding = { organizationId: string; entityId: string; approvalId?: string | null; hash: string; approvedSender: string };
const address = (value: string | null | undefined) => (value ?? "").trim().toLowerCase();

/**
 * Op-key-preserving repair for a commercial message definitively cancelled
 * before any transport attempt. Every other existing operation is immutable.
 */
export async function enqueueReviewedCommercialMessage(input: Input, binding: Binding): Promise<void> {
  const { approvalType, outboundKind } = commercialKind[input.kind];
  const mailboxRole = mailboxRoleForApprovalType(approvalType);
  const senderAddress = await mailboxSenderForRole(mailboxRole);
  if(binding.organizationId.startsWith("argus-mailtrial-")){const r=trialRoute(binding.organizationId);if(!r)throw Error("Missing controlled commercial route");input={...input,subject:stageSubject(r,mailboxRole,senderAddress,input.recipient,input.subject)};}
  await db.$transaction(async (tx) => {
    await lockCommercialEnquiry(tx, input.enquiryId);
    const key = { organizationId: binding.organizationId, operationKey: input.operationKey };
    const message = await tx.sourcingMessage.findUnique({ where: { organizationId_operationKey: key } });
    if (!message) {
      await enqueueUnattendedMessage(input, { client: tx, senderAddress });
      return;
    }
    if (!binding.approvalId || input.decision.relatedId !== binding.entityId || !address(input.recipient) ||
        (senderAddress && address(senderAddress) !== address(binding.approvedSender)) ||
        !message.outboundMessageId || message.enquiryId !== input.enquiryId ||
        message.kind !== input.kind || message.threadId || message.batchId || message.sentAt ||
        message.providerMessageId || message.providerThreadId ||
        parseJson<{ relatedId?: string }>(message.decisionJson, {})?.relatedId !== binding.entityId ||
        !["CANCELLED", "QUEUED"].includes(message.status)) return;

    const approval = await tx.approval.findFirst({
      where: { organizationId: binding.organizationId, type: approvalType, entityId: binding.entityId },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    });
    if (!approval || approval.id !== binding.approvalId || approval.status !== "APPROVED" ||
        approval.invalidatedAt || approval.contentHash !== binding.hash ||
        (approval.expiresAt && approval.expiresAt.getTime() <= sourcingNow().getTime()) ||
        address(approval.boundRecipient) !== address(input.recipient) ||
        address(approval.boundSender) !== address(binding.approvedSender) ||
        approval.boundMailboxRole !== mailboxRole) return;

    const attachments = (input.attachments ?? []).map(({ filename, contentType, content }) => ({
      filename, contentType, size: content.length,
    }));
    const attachmentStorage = input.attachmentStorage ?? [];
    // An old source-only reset may already have left the SourcingMessage
    // QUEUED. In that case require the ledger itself to prove cancellation.
    const ledger = await tx.outboundMessage.updateMany({
      where: {
        id: message.outboundMessageId, ...key, kind: outboundKind, channel: "EMAIL",
        status: { in: message.status === "CANCELLED" ? ["CANCELLED", "PENDING"] : ["CANCELLED"] },
        attempts: 0, claimedAt: null, claimToken: null, leaseExpiresAt: null, nextAttemptAt: null,
        providerMessageId: null, providerThreadId: null, sentAt: null, reconciledAt: null,
      },
      data: {
        status: "PENDING", recipient: input.recipient, subject: input.subject, body: input.body, lastError: null,
        relatedType: input.relatedType ?? "Enquiry", relatedId: input.relatedId ?? input.enquiryId,
        metadataJson: stringifyJson({
          ...(input.metadata ?? {}), enquiryId: input.enquiryId, threadId: null, batchId: null,
          sourcingKind: input.kind, mailboxRole, senderAddress, attachmentStorage,
          html: input.html ?? null, attachments,
        }),
      },
    });
    if (ledger.count !== 1) return;
    const updated = await tx.sourcingMessage.updateMany({
      where: {
        id: message.id, ...key, enquiryId: input.enquiryId, status: message.status,
        outboundMessageId: message.outboundMessageId, updatedAt: message.updatedAt,
      },
      data: {
        status: "QUEUED", error: null, recipient: input.recipient, subject: input.subject, body: input.body,
        mailboxRole, senderAddress, round: input.round, policyVersion: input.policyVersion,
        attachmentsJson: stringifyJson(attachments), attachmentStorageJson: stringifyJson(attachmentStorage),
        decisionJson: stringifyJson({ ...input.decision, mailboxRole, ...(input.html ? { html: input.html } : {}) }),
      },
    });
    if (updated.count !== 1) throw new Error("The commercial message changed before it could be queued. Nothing was sent.");
  });
}
