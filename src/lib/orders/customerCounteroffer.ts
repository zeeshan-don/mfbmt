
import { db } from "../db";
import { requireTenantId } from "../tenant";
import { createQuotationDraft, sendApprovedQuotation } from "../workflow/quotations";
import { sendOutboundOnce, outboundOperationKey } from "../outbound/messages";
import { priceForMargin } from "../pricing/rules";
import { sendEmail } from "../email/send";
import { correlateCustomerReply } from "./customerAcceptance";
import { enqueueJob } from "../workflow/jobs";
import { JOB_TYPES } from "../constants";
import { governorEnabled } from "../ai/governor";
import { verifyOutboundDraft } from "../unattended/outboundGovernor";

function stripQuotedReply(body: string): string {
  let text = String(body ?? "").replace(/\r\n/g, "\n");
  const lines = text.split("\n");
  const cutIndex = lines.findIndex((line) => /^On .+ wrote:$/i.test(line.trim()));
  if (cutIndex >= 0) lines.splice(cutIndex);
  const unquoted = lines.filter((line) => !line.trim().startsWith(">"));
  text = unquoted.join("\n");
  const signatureIndex = text.indexOf("\n-- \n");
  if (signatureIndex >= 0) text = text.slice(0, signatureIndex);
  return text.trim();
}

function isAcceptanceReply(text: string): boolean {
  return /\b(accept(?:ed|ance)?|approved|proceed|purchase order|\bpo\b|we agree)\b/i.test(text);
}

function isCounterofferRequest(subject: string | null, body: string): boolean {
  const text = stripQuotedReply(body);
  if (isAcceptanceReply(text)) return false;
  return /\b(discount|revised (?:total|price|quote|quotation)|reduce|lower price|better price|counter|can you do|special price|best price)\b/i.test(text);
}

function parseRequestedPrice(subject: string | null, body: string, baseSelling: number): number | null {
  const text = stripQuotedReply(body)
    .replace(/QT-\d{4}-\d+/gi, " ")
    .replace(/QTN-[A-Za-z0-9-]+/gi, " ")
    .replace(/\b\d{1,2}[\/\-]\d{1,2}[\/\-]\d{2,4}\b/g, " ")
    .replace(/\b\d{4}-\d{2}-\d{2}\b/g, " ");

  const percentMatch = text.match(/(\d+(?:\.\d+)?)\s*%/);
  if (percentMatch) {
    const pct = Number(percentMatch[1]);
    if (Number.isFinite(pct) && pct >= 0 && pct < 100) {
      return Math.round(baseSelling * (1 - pct / 100) * 100) / 100;
    }
  }

  const amounts = new Set<number>();
  for (const match of text.matchAll(/(?:aed|usd|eur)\s*(\d[\d,]*(?:\.\d+)?)/gi)) {
    const value = Number(match[1].replace(/,/g, ""));
    if (Number.isFinite(value) && value > 0) amounts.add(Math.round(value * 100) / 100);
  }
  for (const match of text.matchAll(/(\d[\d,]*(?:\.\d+)?)\s*(?:aed|usd|eur)/gi)) {
    const value = Number(match[1].replace(/,/g, ""));
    if (Number.isFinite(value) && value > 0) amounts.add(Math.round(value * 100) / 100);
  }
  for (const match of text.matchAll(/(?:total|grand total|price)\D{0,20}(\d[\d,]*(?:\.\d+)?)/gi)) {
    const value = Number(match[1].replace(/,/g, ""));
    if (Number.isFinite(value) && value > 0) amounts.add(Math.round(value * 100) / 100);
  }

  if (amounts.size === 1) return [...amounts][0];
  return null;
}

export async function ingestCustomerCounterofferReply(input: {
  provider: "GMAIL" | "MICROSOFT365" | "ZOHO_MAIL";
  externalMessageId: string;
  providerThreadId?: string | null;
  internetMessageId?: string | null;
  inReplyTo?: string | null;
  references?: string | null;
  from: string;
  fromName?: string | null;
  subject?: string | null;
  body: string;
  bodyHtml?: string | null;
  receivedAt?: Date;
  mailboxRole?: string | null;
  mailboxAddress?: string | null;
}): Promise<{ handled: boolean; duplicate?: boolean; quotationId?: string | null; reason?: string }> {
  const from = input.from.trim().toLowerCase();
  if (!from) return { handled: false, reason: "No sender address." };

  const existingReview = await db.customerAcceptanceReview.findFirst({
    where: { externalMessageId: input.externalMessageId },
    select: { id: true, quotationId: true, extractionJson: true, quotation:{select:{enquiryId:true}} },
  });
  if(existingReview?.quotation?.enquiryId&&await(await import("../procurement/ownership")).isResponsesOwned(existingReview.quotation.enquiryId))return {handled:false,reason:"Replay belongs to the recorded procurement owner."};
  let reviewState: { status?: string; revisedQuotationId?: string | null } = {};
  if (existingReview?.extractionJson) {
    try { reviewState = JSON.parse(existingReview.extractionJson); } catch { reviewState = {}; }
  }
  if (existingReview && reviewState.status === "REVISION_AWAITING_APPROVAL") {
    return { handled: true, duplicate: true, quotationId: reviewState.revisedQuotationId ?? existingReview.quotationId, reason: "Revised quotation is waiting for owner approval." };
  }
  if (existingReview && (reviewState.status === "CLARIFICATION_SENT" || reviewState.status === "REVISION_SENT")) {
    return { handled: true, duplicate: true, quotationId: existingReview.quotationId };
  }
  if (existingReview) {
    // This table is shared with accepted, incomplete and other PO receipts.
    // Polling those unchanged receipts must not start a counteroffer workflow.
    if (!["CLARIFICATION_PENDING","REVISION_PENDING","REVISION_CREATED"].includes(reviewState.status ?? "")) {
      return { handled: true, duplicate: true, quotationId: existingReview.quotationId };
    }
    const organizationId = await requireTenantId();
    await enqueueJob({
      type: JOB_TYPES.PROCESS_COUNTEROFFER,
      payload: { reviewId: existingReview.id, externalMessageId: input.externalMessageId },
      idempotencyKey: "process-counteroffer:" + organizationId + ":" + input.externalMessageId,
      maxAttempts: 5,
    }).catch(() => undefined);
    return { handled: true, duplicate: true, quotationId: existingReview.quotationId };
  }

  if (!isCounterofferRequest(input.subject ?? null, input.body)) {
    return { handled: false, reason: "Not a counteroffer request." };
  }

  const { extractCorrelationTokens } = await import("./tokens");
  const tokens = extractCorrelationTokens("QTN", `${input.subject ?? ""}\n${input.body}`);
  const candidates = await db.customerQuotation.findMany({
    where: {
      status: { in: ["APPROVED", "SENT"] },
      sentAt: { not: null },
      ...(tokens.length > 0
        ? { OR: [{ correlationToken: { in: tokens } }, { customerEmail: { equals: from, mode: "insensitive" } }] }
        : { customerEmail: { equals: from, mode: "insensitive" } }),
    },
    orderBy: { sentAt: "desc" },
    take: 40,
    select: {
      id: true,
      quoteNumber: true,
      version: true,
      customerEmail: true,
      sentTo: true,
      status: true,
      correlationToken: true,
      providerThreadId: true,
      providerMessageId: true,
      sentAt: true,
      enquiryId: true,
      subtotal: true,
      internalCostTotal: true,
      internalCostComplete: true,
      currency: true,
    },
  });
  if (candidates.length === 0) {
    return { handled: false, reason: "No open customer quotation matched this sender." };
  }

  const correlation = correlateCustomerReply(
    {
      fromAddress: from,
      subject: input.subject,
      bodyText: input.body,
      providerThreadId: input.providerThreadId,
      internetMessageId: input.internetMessageId,
      inReplyTo: input.inReplyTo,
      references: input.references,
    },
    candidates.map((candidate) => ({
      quotationId: candidate.id,
      quoteNumber: candidate.quoteNumber,
      version: candidate.version,
      customerEmail: candidate.customerEmail,
      sentTo: candidate.sentTo,
      status: candidate.status,
      correlationToken: candidate.correlationToken,
      providerThreadId: candidate.providerThreadId,
      providerMessageId: candidate.providerMessageId,
      sentAt: candidate.sentAt?.getTime() ?? null,
    })),
  );

  if (correlation.status !== "MATCHED" || !correlation.quotationId) {
    return { handled: false, reason: correlation.reasons[0] ?? "No strong quotation identifier." };
  }

  const quotation = candidates.find((candidate) => candidate.id === correlation.quotationId);
  if (!quotation) return { handled: false, reason: "Quotation disappeared before review." };
  // The polled native receipt must go to the single owner; never enqueue a second pricing/clarification sender.
  if(quotation.enquiryId&&await(await import("../procurement/ownership")).isResponsesOwned(quotation.enquiryId))return {handled:false,reason:"Current buyer reply belongs to the procurement processor."};

  const organizationId = await requireTenantId();
  const org = await db.organization.findUnique({ where: { id: organizationId } });
  const minMarginPct = org?.minMarginPct ?? 0;
  const floorPrice =
    quotation.internalCostComplete && quotation.internalCostTotal != null
      ? priceForMargin(Number(quotation.internalCostTotal), minMarginPct)
      : null;

  const requestedPrice = parseRequestedPrice(input.subject ?? null, input.body, Number(quotation.subtotal));
  if (requestedPrice == null) {
    const organizationId = await requireTenantId();
    const review = await db.customerAcceptanceReview.create({
      data: {
        quotationId: quotation.id,
        quotationVersion: quotation.version,
        customerId: null,
        source: "EMAIL",
        provider: input.provider,
        externalMessageId: input.externalMessageId,
        fromAddress: from,
        subject: input.subject?.slice(0, 300) ?? null,
        bodySummary: input.body.slice(0, 6000),
        extractionJson: JSON.stringify({ status: "CLARIFICATION_PENDING", requestedPrice: null, targetPrice: null }),
        comparisonJson: JSON.stringify({ status: "PENDING" }),
        mailboxRole: input.mailboxRole ?? null,
        mailboxAddress: input.mailboxAddress ?? null,
        receivedAt: input.receivedAt ?? new Date(),
      },
      select: { id: true },
    });
    await enqueueJob({
      type: JOB_TYPES.PROCESS_COUNTEROFFER,
      payload: { reviewId: review.id, externalMessageId: input.externalMessageId },
      idempotencyKey: "process-counteroffer:" + organizationId + ":" + input.externalMessageId,
      maxAttempts: 5,
    }).catch(() => undefined);
    return { handled: true, duplicate: false, quotationId: quotation.id };
  }

  const targetPrice = floorPrice != null && requestedPrice < floorPrice ? floorPrice : requestedPrice;

  const review = await db.customerAcceptanceReview.create({
    data: {
      quotationId: quotation.id,
      quotationVersion: quotation.version,
      customerId: null,
      source: "EMAIL",
      provider: input.provider,
      externalMessageId: input.externalMessageId,
      fromAddress: from,
      subject: input.subject?.slice(0, 300) ?? null,
      bodySummary: input.body.slice(0, 6000),
      extractionJson: JSON.stringify({ status: "REVISION_PENDING", requestedPrice, targetPrice, revisedQuotationId: null }),
      comparisonJson: JSON.stringify({ status: "PENDING" }),
      mailboxRole: input.mailboxRole ?? null,
      mailboxAddress: input.mailboxAddress ?? null,
      receivedAt: input.receivedAt ?? new Date(),
    },
    select: { id: true },
  });

  await enqueueJob({
    type: JOB_TYPES.PROCESS_COUNTEROFFER,
    payload: { reviewId: review.id, externalMessageId: input.externalMessageId },
    idempotencyKey: "process-counteroffer:" + organizationId + ":" + input.externalMessageId,
    maxAttempts: 5,
  }).catch(() => undefined);

  return { handled: true, duplicate: false, quotationId: quotation.id };
}


import { rawDb } from "../db-base";

export async function processCustomerCounterofferReview(input: {
  reviewId?: string | null;
  externalMessageId?: string | null;
}): Promise<{ ok: boolean; duplicate?: boolean; quotationId?: string | null; reason?: string; error?: string }> {
  const organizationId = await requireTenantId();
  const review = await db.customerAcceptanceReview.findFirst({
    where: input.reviewId ? { id: input.reviewId } : { externalMessageId: input.externalMessageId ?? "" },
    select: { id: true, quotationId: true, externalMessageId: true, provider: true, fromAddress: true, subject: true, bodySummary: true, extractionJson: true },
  });
  if (!review) return { ok: false, error: "Counteroffer review not found." };

  let state: { status?: string; requestedPrice?: number | null; targetPrice?: number | null; revisedQuotationId?: string | null } = {};
  try { state = JSON.parse(review.extractionJson ?? "{}"); } catch { state = {}; }
  const status = state.status ?? "";

  if (status === "REVISION_AWAITING_APPROVAL") {
    return { ok: true, duplicate: true, quotationId: state.revisedQuotationId ?? review.quotationId, reason: "Revised quotation is waiting for owner approval." };
  }
  if (status === "CLARIFICATION_SENT" || status === "REVISION_SENT") {
    return { ok: true, duplicate: true, quotationId: review.quotationId };
  }
  if (status === "CLARIFICATION_UNCERTAIN" || status === "REVISION_UNCERTAIN") {
    return { ok: true, duplicate: true, quotationId: review.quotationId, reason: "Awaiting reconciliation." };
  }

  const quotation = await db.customerQuotation.findUnique({
    where: { id: review.quotationId },
    include: { items: true },
  });
  if (!quotation) return { ok: false, error: "Original quotation not found." };

  if (status === "CLARIFICATION_PENDING") {
    const verifiedBuyer = quotation.customerEmail ?? review.fromAddress ?? "";
    const operationKey = outboundOperationKey([
      "customer-counteroffer-clarification",
      organizationId,
      review.provider ?? "MICROSOFT365",
      review.externalMessageId ?? "",
    ]);
    const subject = `Re: Quotation ${quotation.quoteNumber}`;
    const body = "Thank you for your reply. Please confirm the requested discount or revised total so we can prepare an updated quotation.";
    if (governorEnabled()) {
      const decision = await verifyOutboundDraft({
        enquiryId: quotation.enquiryId, kind: "CUSTOMER_COUNTEROFFER_CLARIFICATION", subject, body, html: null, attachmentHashes: [],
        evidence: review.bodySummary ? { documentNumber: quotation.quoteNumber, buyerSubject: review.subject, buyerReply: stripQuotedReply(review.bodySummary) } : null,
      });
      if (!decision.ok) {
        await db.customerAcceptanceReview.updateMany({
          where: { id: review.id, extractionJson: review.extractionJson },
          data: { comparisonJson: JSON.stringify({ status: "GOVERNOR_HOLD", reason: decision.reason }) },
        });
        return { ok: false, error: decision.reason, quotationId: quotation.id };
      }
    }
    const sendResult = await sendOutboundOnce(
      {
        operationKey,
        kind: "CUSTOMER_COUNTEROFFER_CLARIFICATION",
        channel: "EMAIL",
        recipient: verifiedBuyer,
        subject,
        body,
        relatedType: "CustomerQuotation",
        relatedId: quotation.id,
        metadata: { providerThreadId: quotation.providerThreadId, internetMessageId: quotation.providerMessageId },
      },
      async () => {
        const email = await sendEmail({
          to: verifiedBuyer,
          subject,
          text: body,
          threadId: quotation.providerThreadId ?? undefined,
          inReplyTo: quotation.providerMessageId ?? undefined,
          references: undefined,
          mailboxRole: "SALES",
        });
        if (email.ok) {
          return {
            outcome: "SENT",
            providerMessageId: email.providerIds?.messageId ?? null,
            providerThreadId: email.providerIds?.threadId ?? quotation.providerThreadId ?? null,
            detail: "Clarification sent.",
          };
        }
        if (email.uncertain) return { outcome: "UNKNOWN", error: email.error };
        return { outcome: "FAILED_SAFE", error: email.error };
      },
    );
    if (sendResult.status === "SENT" || sendResult.status === "ALREADY_SENT") {
      await db.customerAcceptanceReview.updateMany({
        where: { id: review.id },
        data: { extractionJson: JSON.stringify({ ...state, status: "CLARIFICATION_SENT" }) },
      });
      return { ok: true, duplicate: false, quotationId: quotation.id };
    }
    if (sendResult.status === "UNCERTAIN") {
      await db.customerAcceptanceReview.updateMany({
        where: { id: review.id },
        data: { extractionJson: JSON.stringify({ ...state, status: "CLARIFICATION_UNCERTAIN" }) },
      });
      return { ok: true, quotationId: quotation.id, reason: "Clarification outcome uncertain; reconcile before resend." };
    }
    await db.customerAcceptanceReview.updateMany({
      where: { id: review.id },
      data: { extractionJson: JSON.stringify({ ...state, status: "CLARIFICATION_PENDING" }) },
    });
    return { ok: false, error: sendResult.detail, quotationId: quotation.id };
  }

  if (status === "REVISION_PENDING" || status === "REVISION_CREATED") {
    const { commercialWorkflowMode } = await import("../commercial/approvalBinding");
    const requiresOwnerApproval = (await commercialWorkflowMode(organizationId)) === "OWNER_APPROVAL";
    const org = await db.organization.findUnique({ where: { id: organizationId } });
    const targetPrice = Number(state.targetPrice ?? quotation.subtotal);
    const requestedPrice = Number(state.requestedPrice ?? targetPrice);
    const floorPrice = quotation.internalCostComplete && quotation.internalCostTotal != null
      ? null
      : null;

    let revisedId = state.revisedQuotationId ?? null;
    if (!revisedId) {
      const systemUser = await db.user.findFirst({ where: { organizationId, role: "OWNER" }, select: { id: true } });
      const systemUserId = systemUser?.id ?? "SYSTEM";

      const created = await createQuotationDraft({
        enquiryId: quotation.enquiryId,
        userId: systemUserId,
        actorLabel: "System",
        notes:
          targetPrice === (floorPrice ?? targetPrice) && requestedPrice < targetPrice
            ? "Compliant alternative offered at the permitted pricing floor."
            : "Revised quotation following customer counteroffer.",
      });
      if (!created.ok) return { ok: false, error: created.error };

      const revised = await db.customerQuotation.findUnique({
        where: { id: created.quotationId },
        include: { items: true },
      });
      if (!revised || revised.items.length === 0) return { ok: false, error: "Revised quotation could not be loaded." };

      const baseSubtotal = Number(revised.subtotal);
      const factor = baseSubtotal > 0 ? targetPrice / baseSubtotal : 1;
      for (const item of revised.items) {
        const newUnit = Math.round(Number(item.unitPrice ?? 0) * factor * 100) / 100;
        const newTotal = Math.round(newUnit * item.quantity * 100) / 100;
        await db.customerQuotationItem.update({
          where: { id: item.id },
          data: { unitPrice: newUnit, lineTotal: newTotal, priceStatus: "PRICED" },
        });
      }
      const newSubtotal = Math.round(targetPrice * 100) / 100;
      const taxAmount = org?.taxEnabled ? Math.round(newSubtotal * ((org.taxRatePct ?? 0) / 100) * 100) / 100 : 0;
      const newTotal = Math.round((newSubtotal + taxAmount) * 100) / 100;
      await db.customerQuotation.update({
        where: { id: revised.id },
        data: {
          subtotal: newSubtotal,
          taxAmount,
          total: newTotal,
          status: requiresOwnerApproval ? "AWAITING_APPROVAL" : "APPROVED",
          marginExceptionReason: null,
        },
      });

      revisedId = revised.id;
      await db.customerAcceptanceReview.updateMany({
        where: { id: review.id },
        data: { extractionJson: JSON.stringify({ ...state, status: "REVISION_CREATED", revisedQuotationId: revisedId }) },
      });
    }

    const revised = await db.customerQuotation.findUnique({ where: { id: revisedId! }, include: { items: true } });
    if (!revised) return { ok: false, error: "Revised quotation could not be loaded." };

    if (requiresOwnerApproval) {
      if (revised.status === "SENT" || revised.sentAt) {
        await db.customerAcceptanceReview.updateMany({
          where: { id: review.id },
          data: { extractionJson: JSON.stringify({ ...state, status: "REVISION_SENT", revisedQuotationId: revised.id }) },
        });
        return { ok: true, duplicate: true, quotationId: revised.id };
      }
      if (revised.status === "VOID") {
        return { ok: true, quotationId: revised.id, reason: "The revised quotation was voided. No message was sent." };
      }
      if (state.revisedQuotationId) {
        const priorSend = await rawDb.outboundMessage.findFirst({
          where: {
            organizationId,
            operationKey: outboundOperationKey(["customer-quotation", revised.id, `v${revised.version}`, "EMAIL"]),
            status: { in: ["SENDING", "UNKNOWN", "SENT"] },
          },
          select: { status: true },
        });
        if (priorSend) {
          await db.customerAcceptanceReview.updateMany({
            where: { id: review.id },
            data: { extractionJson: JSON.stringify({ ...state, status: "REVISION_UNCERTAIN", revisedQuotationId: revised.id }) },
          });
          return { ok: true, quotationId: revised.id, reason: "An earlier revision send must be reconciled before any resend." };
        }
      }
      const decisionWhere = { type: "CUSTOMER_QUOTATION", entityId: revised.id };
      const alreadyApproved = revised.status === "APPROVED" && await db.approval.findFirst({
        where: { ...decisionWhere, status: "APPROVED", contentHash: { not: null }, invalidatedAt: null },
        select: { id: true },
      });
      if (!alreadyApproved) {
        // Retire the generic placeholder made by createQuotationDraft. Rebinding
        // an unbound PENDING row marks it invalidated, so require a fresh row
        // tied to the final repriced PDF, mailbox and recipient.
        await db.$transaction(async (tx) => {
          await tx.approval.updateMany({
            where: {
              ...decisionWhere,
              OR: [
                { status: "PENDING", OR: [{ contentHash: null }, { invalidatedAt: { not: null } }] },
                { status: "APPROVED", contentHash: null },
              ],
            },
            data: {
              status: "CANCELLED",
              invalidatedAt: new Date(),
              invalidatedReason: "A counteroffer revision requires a fresh approval for its exact document.",
            },
          });
          await tx.customerQuotation.updateMany({
            where: { id: revised.id, status: { in: ["DRAFT", "APPROVED"] }, sentAt: null },
            data: { status: "AWAITING_APPROVAL", approvedAt: null, approvedById: null },
          });
        });
        const { bindQuotationApproval } = await import("../commercial/sendFlow");
        const bound = await bindQuotationApproval(revised.id);
        if (!bound.ok || !bound.approvalId) {
          return { ok: false, quotationId: revised.id, error: bound.error ?? "Could not create the revised quotation approval." };
        }
      }
      // This is completed job work. Duplicate delivery must not retry a send
      // or reopen an approval while the owner has the next action.
      await db.customerAcceptanceReview.updateMany({
        where: { id: review.id },
        data: { extractionJson: JSON.stringify({ ...state, status: "REVISION_AWAITING_APPROVAL", revisedQuotationId: revised.id }) },
      });
      return { ok: true, duplicate: Boolean(alreadyApproved), quotationId: revised.id, reason: "Revised quotation is waiting for owner approval." };
    }

    const systemUser = await db.user.findFirst({ where: { organizationId, role: "OWNER" }, select: { id: true } });
    const systemUserId = systemUser?.id ?? "SYSTEM";
    const sendResult = await sendApprovedQuotation({
      quotationId: revised.id,
      channel: "EMAIL",
      to: quotation.customerEmail ?? review.fromAddress ?? undefined,
      userId: systemUserId,
      actorLabel: "System",
    });

    if (sendResult.ok) {
      await db.customerAcceptanceReview.updateMany({
        where: { id: review.id },
        data: { extractionJson: JSON.stringify({ ...state, status: "REVISION_SENT", revisedQuotationId: revisedId }) },
      });
      return { ok: true, duplicate: false, quotationId: revised.id };
    }

    const outboundKey = outboundOperationKey([
      "customer-quotation",
      revised.id,
      `v${revised.version}`,
      "EMAIL",
    ]);
    const outboundRow = await rawDb.outboundMessage.findFirst({
      where: { organizationId, operationKey: outboundKey },
      select: { status: true },
    });
    if (outboundRow?.status === "UNKNOWN") {
      await db.customerAcceptanceReview.updateMany({
        where: { id: review.id },
        data: { extractionJson: JSON.stringify({ ...state, status: "REVISION_UNCERTAIN", revisedQuotationId: revisedId }) },
      });
      return { ok: true, quotationId: revised.id, reason: "Revised quotation outcome uncertain; reconcile before resend." };
    }

    await db.customerAcceptanceReview.updateMany({
      where: { id: review.id },
      data: { extractionJson: JSON.stringify({ ...state, status: "REVISION_PENDING", revisedQuotationId: revisedId }) },
    });
    return { ok: false, error: sendResult.error, quotationId: revised.id };
  }

  return { ok: false, error: "Unsupported counteroffer state: " + status };
}

export const handleCustomerCounteroffer = ingestCustomerCounterofferReply;
export const processCustomerCounteroffer = ingestCustomerCounterofferReply;
export const processCustomerCounterofferReply = ingestCustomerCounterofferReply;
