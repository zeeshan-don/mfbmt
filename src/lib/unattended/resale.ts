import { db } from "../db";
import { writeAudit } from "../audit";
import { parseJson, stringifyJson } from "../json";
import { getCurrentOrganization } from "../organization";
import { createQuotationDraft, generateAndStoreQuotationPdf, marginFloorProblem } from "../workflow/quotations";
import { purchaseOrderBody, createSupplierPurchaseOrders, approveSupplierPurchaseOrder } from "../orders/purchaseOrders";
import { convertAcceptanceReview, reviewComparison, reviewPurchaseOrder, acceptanceReviewById } from "../orders/customerAcceptance";
import { correlationReference, correlationTokenFor } from "../orders/tokens";
import { sourcingNow } from "./clock";
import { getSourcingPolicy, customerQuotingPermission, purchasingPermission, isOwnerApprovalWorkflow, type SourcingPolicyRecord } from "./policy";
import { bindQuotationApproval, bindPurchaseOrderApproval } from "../commercial/sendFlow";
import { enqueueUnattendedMessage, dispatchPendingForEnquiry } from "./planning";
import { checkReleasedPlanValidity, invalidatePlan } from "./allocation";

function round2(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

function addEvent(enquiryId: string | null, type: string, payload: Record<string, unknown>): Promise<unknown> {
  return db.sourcingEvent
    .create({
      data: {
        enquiryId,
        type,
        payloadJson: stringifyJson(payload),
      },
    })
    .catch(() => undefined);
}

async function policyRow(): Promise<SourcingPolicyRecord | null> {
  return getSourcingPolicy();
}

export async function resolveAutomationActorId(policy: SourcingPolicyRecord | null): Promise<string | null> {
  if (policy?.updatedById) {
    const user = await db.user.findUnique({ where: { id: policy.updatedById }, select: { id: true } });
    if (user) return user.id;
  }
  const owner = await db.user.findFirst({
    where: { role: { in: ["OWNER", "ADMIN"] }, isActive: true },
    orderBy: { createdAt: "asc" },
    select: { id: true },
  });
  return owner?.id ?? null;
}

function deliveryDateLabel(date: Date | null): string {
  if (!date) return "required date";
  return date.toLocaleDateString("en-GB", { weekday: "long", day: "2-digit", month: "short", year: "numeric", timeZone: "UTC" });
}

type FasterSolverLine = { enquiryItemId: string; lineTotalMinor: number; unitPriceMinor?: number; purchaseQty?: number };

/**
 * Recalculate the faster-delivery alternative line by line. The incremental
 * delivery charge is allocated to the affected products, and each line keeps
 * its own applicable pricing rule (category / customer tier / global).
 */
async function fasterQuotationTotals(input: {
  enquiryId: string;
  plan: { id: string; standardTotal: unknown; fasterTotal: unknown; solverJson: string; currency: string };
  quotationItems: Array<{ id: string; description: string; quantity: number; costPrice: number | null; unitPrice: number | null }>;
  rules: Array<{ id: string; scope: string; category: string | null; customerTier?: string | null; type: string; value: number; priority: number; isActive: boolean; createdAt?: Date }>;
  customerTier: string;
  taxRatePct: number;
  minMarginPct: number;
}): Promise<{ subtotal: number; taxAmount: number; total: number; fasterCostTotal: number } | null> {
  const { sellingPriceFromCost, resolvePricingRule } = await import("../pricing/rules");
  const standardTotal = Number(input.plan.standardTotal);
  const fasterTotal = Number(input.plan.fasterTotal);
  if (!Number.isFinite(standardTotal) || !Number.isFinite(fasterTotal) || input.quotationItems.length === 0) return null;
  const solver = parseJson<{ faster?: { lines?: FasterSolverLine[] } | null }>(input.plan.solverJson, {});
  const fasterLines = solver.faster?.lines ?? [];
  if (fasterLines.length === 0) return null;

  const [planLines, items] = await Promise.all([
    db.sourcingAllocationLine.findMany({ where: { planId: input.plan.id }, select: { enquiryItemId: true, unitPrice: true, purchaseQty: true } }),
    db.enquiryItem.findMany({ where: { enquiryId: input.enquiryId }, select: { id: true, description: true, category: true, quantity: true } }),
  ]);
  const categoryByItem = new Map(items.map((item) => [item.id, item.category]));
  const itemIdByKey = new Map<string, string>();
  for (const item of items) {
    itemIdByKey.set(`${item.description.trim().toLowerCase()}|${item.quantity}`, item.id);
  }
  const standardLineByItem = new Map<string, number>();
  for (const line of planLines) {
    standardLineByItem.set(line.enquiryItemId, Number(line.unitPrice ?? 0) * Number(line.purchaseQty ?? 0));
  }
  const fasterLineByItem = new Map<string, number>();
  for (const line of fasterLines) {
    fasterLineByItem.set(line.enquiryItemId, line.lineTotalMinor / 100);
  }

  // Match quotation items to sourcing lines. Same description + quantity wins,
  // otherwise fall back to the stable procurement order.
  const matchedItemIds: Array<string | null> = input.quotationItems.map((line, index) => {
    const byKey = itemIdByKey.get(`${line.description.trim().toLowerCase()}|${line.quantity}`);
    if (byKey) return byKey;
    const byOrder = planLines[index]?.enquiryItemId;
    return byOrder ?? items[index]?.id ?? null;
  });

  const sumStandardLines = matchedItemIds.reduce((sum, id) => sum + (id ? standardLineByItem.get(id) ?? 0 : 0), 0);
  const sumFasterLines = matchedItemIds.reduce((sum, id) => sum + (id ? fasterLineByItem.get(id) ?? 0 : 0), 0);
  const residual = fasterTotal - standardTotal - (sumFasterLines - sumStandardLines);
  const residualBase = sumFasterLines > 0 ? sumFasterLines : 1;

  let subtotal = 0;
  let computedCost = 0;
  for (let index = 0; index < input.quotationItems.length; index += 1) {
    const line = input.quotationItems[index];
    const itemId = matchedItemIds[index];
    const baseCost = line.costPrice;
    if (baseCost == null || !Number.isFinite(baseCost) || line.quantity <= 0) return null;
    const stdLine = itemId ? standardLineByItem.get(itemId) ?? baseCost * line.quantity : baseCost * line.quantity;
    const fastLine = itemId ? fasterLineByItem.get(itemId) ?? stdLine : stdLine;
    const residualShare = residual * (stdLine / residualBase);
    const incremental = (fastLine - stdLine + residualShare) / line.quantity;
    const fasterUnitCost = round2(baseCost + incremental);
    const category = itemId ? categoryByItem.get(itemId) ?? null : null;
    const rule = resolvePricingRule(input.rules, category, input.customerTier);
    const price = sellingPriceFromCost(fasterUnitCost, rule, null, input.minMarginPct);
    if (price == null || price <= 0) return null;
    subtotal += round2(price * line.quantity);
    computedCost += fasterUnitCost * line.quantity;
  }
  subtotal = round2(subtotal);
  const taxAmount = round2(subtotal * (input.taxRatePct / 100));
  return { subtotal, taxAmount, total: round2(subtotal + taxAmount), fasterCostTotal: round2(computedCost) };
}


/**
 * Create (or reuse) the customer-safe quotation for the released sourcing
 * result, auto-approve it under the standing customer-quoting permission,
 * generate its PDF and enqueue the customer email through the durable outbox.
 */
export async function createAndSendCustomerQuotation(input: {
  enquiryId: string;
  actorId: string;
  actorLabel: string;
}): Promise<{
  ok: boolean;
  quotationId?: string;
  quoteNumber?: string;
  pdfPath?: string | null;
  messageStatus?: string | null;
  reason?: string;
  unpricedLines?: string[];
}> {
  const policy = await policyRow();
  const ownerWorkflow = isOwnerApprovalWorkflow(policy);
  const permission = ownerWorkflow
    ? { allowed: Boolean(policy && !policy.pausedAt), reason: policy?.pausedAt ? "Sourcing automation is paused." : undefined }
    : customerQuotingPermission(policy);
  if (!policy || !permission.allowed) {
    await addEvent(input.enquiryId, "customer_quote.blocked", { reason: permission.reason, policyVersion: policy?.version ?? null });
    return { ok: false, reason: permission.reason ?? "Customer quoting is not permitted." };
  }
  const plan = await db.sourcingAllocationPlan.findFirst({
    where: { enquiryId: input.enquiryId, status: "RELEASED" },
    orderBy: { version: "desc" },
  });
  if (!plan) {
    const reason = "No released sourcing allocation plan exists.";
    await addEvent(input.enquiryId, "customer_quote.blocked", { reason });
    return { ok: false, reason };
  }
  const validity = await checkReleasedPlanValidity(input.enquiryId);
  if (!validity.valid) {
    const reason = `No current released plan: ${validity.reason ?? "unverified"}`;
    await addEvent(input.enquiryId, "customer_quote.blocked", { reason, planId: plan.id });
    return { ok: false, reason };
  }

  const existingQuotations = await db.customerQuotation.findMany({
    where: { enquiryId: input.enquiryId },
    orderBy: { version: "desc" },
    include: { items: true },
  });
  const existing = existingQuotations.find((quotation) => ["APPROVED", "SENT"].includes(quotation.status)) ?? null;
  if (ownerWorkflow && existing) {
    // A scheduler tick is never an owner's Send click. In particular, leave a
    // separately approved draft approved but unsent until explicit dispatch.
    return {
      ok: true,
      quotationId: existing.id,
      quoteNumber: existing.quoteNumber,
      pdfPath: existing.pdfPath,
      messageStatus: existing.status,
      reason: existing.status === "APPROVED" ? "The owner must explicitly send the approved quotation." : undefined,
    };
  }
  if (ownerWorkflow) {
    const draft = existingQuotations.find((quote) => ["DRAFT", "AWAITING_APPROVAL"].includes(quote.status));
    if (draft && draft.internalCostComplete && draft.items.length > 0 && draft.items.every(
      line => !line.costIncomplete && line.priceStatus === "PRICED" && line.unitPrice != null && line.unitPrice > 0)) {
      const currentIds = await db.enquiryItem.findMany({ where: { enquiryId: input.enquiryId, retiredAt: null, reviewStatus: { not: "REJECTED" } }, select: { id: true } });
      const draftIds = new Set(draft.items.map(line => line.enquiryItemId));
      if (currentIds.length !== draft.items.length || currentIds.some(line => !draftIds.has(line.id))) {
        return { ok: false, reason: "The final draft does not cover every current product." };
      }
      const activeBinding = await db.approval.findFirst({
        where: {
          entityId: draft.id,
          type: "CUSTOMER_QUOTATION",
          status: "PENDING",
          contentHash: { not: null },
          invalidatedAt: null,
          OR: [{ expiresAt: null }, { expiresAt: { gt: sourcingNow() } }],
        },
        select: { id: true },
      });
      if (activeBinding) {
        return {
          ok: true, quotationId: draft.id, quoteNumber: draft.quoteNumber, pdfPath: draft.pdfPath,
          messageStatus: "AWAITING_APPROVAL", reason: "Owner approval is required before this quotation is sent.",
        };
      }
    }
  }
  let quotation = existing;
  if (!quotation) {
    const draft = await createQuotationDraft({
      enquiryId: input.enquiryId,
      userId: input.actorId,
      actorLabel: input.actorLabel,
      notes: null,
      paymentTerms: null,
      deliveryTerms: null,
      deliveryAddress: null,
      requireCompleteCommercialPricing: ownerWorkflow,
    });
    if (!draft.ok) {
      await addEvent(input.enquiryId, "customer_quote.blocked", { reason: draft.error, planId: plan.id });
      return { ok: false, reason: draft.error };
    }
    quotation = await db.customerQuotation.findUnique({ where: { id: draft.quotationId }, include: { items: true } });
    if (!quotation) return { ok: false, reason: "Quotation draft could not be loaded." };
    if (draft.unpriced.length > 0 && !ownerWorkflow) {
      const reason = `${draft.unpriced.length} line(s) could not be priced from a complete cost and an active pricing rule.`;
      await addEvent(input.enquiryId, "customer_quote.blocked", {
        reason,
        planId: plan.id,
        quotationId: quotation.id,
        unpriced: draft.unpriced,
      });
      return { ok: false, quotationId: quotation.id, quoteNumber: quotation.quoteNumber, reason, unpricedLines: draft.unpriced };
    }

    // Optional faster alternative with its own selling price. The incremental
    // delivery charge is allocated to the affected products and recalculated
    // line by line with each line's applicable pricing rule. Customer-safe text
    // only; internal cost figures never enter the quotation.
    if (plan.fasterTotal != null && plan.standardTotal != null && quotation.items.length > 0) {
      const org = await getCurrentOrganization();
      const rules = await db.pricingRule.findMany();
      const enquiry = await db.enquiry.findUnique({ where: { id: input.enquiryId }, select: { customerId: true } });
      const customer = enquiry?.customerId ? await db.customer.findUnique({ where: { id: enquiry.customerId }, select: { tier: true } }) : null;
      const taxRatePct = org?.taxEnabled ? org.taxRatePct ?? 0 : 0;
      if (quotation.internalCostComplete && quotation.internalCostTotal != null) {
        const faster = await fasterQuotationTotals({
          enquiryId: input.enquiryId,
          plan,
          quotationItems: quotation.items,
          rules,
          customerTier: customer?.tier ?? "STANDARD",
          taxRatePct,
          minMarginPct: org?.minMarginPct ?? 0,
        });
        if (faster && faster.total > 0) {
          const noteLine = `Optional faster alternative (delivery ${deliveryDateLabel(plan.fasterDeadline)}): ${quotation.currency} ${faster.total.toFixed(2)} total including tax. Valid on the same terms and validity as this quotation.`;
          const notes = [quotation.notes, noteLine].filter(Boolean).join("\n");
          await db.customerQuotation.update({ where: { id: quotation.id }, data: { notes } });
          quotation = { ...quotation, notes };
        }
      }
    }

    const org = await getCurrentOrganization();
    const floorProblem = marginFloorProblem({
      quotation,
      minMarginPct: org?.minMarginPct ?? 0,
      exceptionReason: quotation.marginExceptionReason,
    });
    if (floorProblem && !ownerWorkflow) {
      await addEvent(input.enquiryId, "customer_quote.blocked", { reason: floorProblem, planId: plan.id, quotationId: quotation.id });
      return { ok: false, quotationId: quotation.id, quoteNumber: quotation.quoteNumber, reason: floorProblem };
    }

    if (ownerWorkflow) {
      // Owner-controlled commercial workflow: prepare the draft and bind the
      // approval to the exact document, recipient and financial values. No
      // standing permission may auto-approve or send it.
      const orgRow = await getCurrentOrganization();
      const bound = await bindQuotationApproval(quotation.id);
      if (!bound.ok) {
        await addEvent(input.enquiryId, "customer_quote.blocked", { reason: bound.error, quotationId: quotation.id });
        return { ok: false, quotationId: quotation.id, quoteNumber: quotation.quoteNumber, reason: bound.error };
      }
      const approval = await db.approval.findUnique({ where: { id: bound.approvalId! }, select: { payloadJson: true } });
      if (approval) {
        await db.sourcingEvent.create({
          data: {
            enquiryId: input.enquiryId,
            type: "customer_quote.awaiting_approval",
            payloadJson: approval.payloadJson,
          },
        }).catch(() => undefined);
      }
      await writeAudit({
        action: "quotation.draft_prepared_for_owner",
        entityType: "CustomerQuotation",
        entityId: quotation.id,
        actorLabel: input.actorLabel,
        meta: { policyVersion: policy.version, planId: plan.id, quoteNumber: quotation.quoteNumber },
      });
      void orgRow;
      return {
        ok: true,
        quotationId: quotation.id,
        quoteNumber: quotation.quoteNumber,
        pdfPath: null,
        messageStatus: "AWAITING_APPROVAL",
        reason: "Owner approval is required before this quotation is sent.",
      };
    }

    const correlationToken = quotation.correlationToken ?? correlationTokenFor("QTN", quotation.id);
    await db.$transaction(async (tx) => {
      await tx.customerQuotation.update({
        where: { id: quotation!.id },
        data: { status: "APPROVED", approvedAt: sourcingNow(), approvedById: input.actorId, correlationToken },
      });
      await tx.approval.updateMany({
        where: { type: "CUSTOMER_QUOTATION", entityId: quotation!.id, status: "PENDING" },
        data: {
          status: "APPROVED",
          decidedById: input.actorId,
          decidedAt: sourcingNow(),
          reason: `Standing customer quoting permission (policy v${policy.version}).`,
        },
      });
    });
    quotation = { ...quotation, status: "APPROVED", approvedAt: sourcingNow(), correlationToken };
    await writeAudit({
      action: "quotation.auto_approved",
      entityType: "CustomerQuotation",
      entityId: quotation.id,
      actorId: input.actorId,
      actorLabel: input.actorLabel,
      meta: { policyVersion: policy.version, planId: plan.id, quoteNumber: quotation.quoteNumber },
    });
  }
  if (!quotation) return { ok: false, reason: "Quotation could not be loaded." };

  if (!quotation.pdfPath) {
    const generated = await generateAndStoreQuotationPdf(quotation.id);
    if (!generated.ok) {
      const reason = generated.error ?? "The quotation PDF could not be created.";
      await addEvent(input.enquiryId, "customer_quote.blocked", { reason, quotationId: quotation.id });
      return { ok: false, quotationId: quotation.id, quoteNumber: quotation.quoteNumber, reason };
    }
  }
  const refreshed = await db.customerQuotation.findUniqueOrThrow({ where: { id: quotation.id } });
  const token = refreshed.correlationToken ?? correlationTokenFor("QTN", refreshed.id);
  if (!refreshed.correlationToken) {
    await db.customerQuotation.update({ where: { id: refreshed.id }, data: { correlationToken: token } });
  }
  const reference = correlationReference("QTN", token);
  const recipient = (refreshed.customerEmail ?? "").trim();
  if (!recipient) {
    await addEvent(input.enquiryId, "customer_quote.blocked", { reason: "Quotation has no customer email.", quotationId: quotation.id });
    return { ok: false, quotationId: quotation.id, quoteNumber: refreshed.quoteNumber, reason: "Quotation has no customer email." };
  }
  const operationKey = `customer-quote:${refreshed.id}:v${refreshed.version}`;
  const existingMessage = await db.sourcingMessage.findUnique({
    where: { organizationId_operationKey: { organizationId: refreshed.organizationId, operationKey } },
  });
  const subject = `Quotation ${refreshed.quoteNumber} [${reference}]`;
  const body = [
    `Dear ${refreshed.customerName},`,
    "",
    `Please find our quotation ${refreshed.quoteNumber} attached.`,
    `Total: ${refreshed.currency} ${refreshed.total.toFixed(2)}`,
    `Reference: ${reference}`,
    refreshed.notes ? `\n${refreshed.notes}` : "",
    "",
    "Thank you,",
  ]
    .filter((line) => line !== "")
    .join("\n");
  if (!existingMessage) {
    await enqueueUnattendedMessage({
      enquiryId: input.enquiryId,
      threadId: null,
      kind: "CUSTOMER_QUOTE",
      round: refreshed.version,
      operationKey,
      recipient,
      subject,
      body,
      policyVersion: policy.version,
      decision: {
        relatedId: refreshed.id,
        correlationToken: token,
        planId: plan.id,
        version: refreshed.version,
        permission: "standing_customer_quoting_permission",
        policyVersion: policy.version,
        pdfPath: refreshed.pdfPath,
        simulatedClock: sourcingNow().toISOString(),
      },
      metadata: {
        quotationId: refreshed.id,
        quoteNumber: refreshed.quoteNumber,
        pdfPath: refreshed.pdfPath,
        correlationToken: token,
      },
    });
    await addEvent(input.enquiryId, "customer_quote.queued", {
      quotationId: refreshed.id,
      quoteNumber: refreshed.quoteNumber,
      version: refreshed.version,
      pdfPath: refreshed.pdfPath,
      planId: plan.id,
    });
  }
  await dispatchPendingForEnquiry(input.enquiryId);
  const message = await db.sourcingMessage.findUnique({
    where: { organizationId_operationKey: { organizationId: refreshed.organizationId, operationKey } },
  });
  return {
    ok: true,
    quotationId: refreshed.id,
    quoteNumber: refreshed.quoteNumber,
    pdfPath: refreshed.pdfPath,
    messageStatus: message?.status ?? null,
  };
}


/**
 * Convert a verified, exact-match customer acceptance review under standing
 * purchasing permission. Changed terms, duplicate acceptances, expired
 * quotations and invalidated plans are blocked without any order or PO.
 */
export async function processAcceptanceReviewUnattended(input: {
  reviewId: string;
  actorId: string;
  actorLabel: string;
}): Promise<{
  ok: boolean;
  salesOrderId?: string;
  orderNumber?: string;
  duplicate?: boolean;
  reason?: string;
  purchaseOrders?: Array<{ id: string; poNumber: string; supplierName: string; status: string; messageStatus: string | null }>;
}> {
  const policy = await policyRow();
  const ownerWorkflow = isOwnerApprovalWorkflow(policy);
  const permission = ownerWorkflow
    ? { allowed: Boolean(policy && !policy.pausedAt), reason: policy?.pausedAt ? "Sourcing automation is paused." : undefined }
    : purchasingPermission(policy);
  const review = await acceptanceReviewById(input.reviewId);
  if (!review) return { ok: false, reason: "Customer acceptance review not found." };
  const quotation = await db.customerQuotation.findUnique({ where: { id: review.quotationId }, include: { items: true } });
  const enquiryId = quotation?.enquiryId ?? null;
  if (!policy || !permission.allowed) {
    await addEvent(enquiryId, "customer_acceptance.blocked", { reviewId: review.id, reason: permission.reason });
    return { ok: false, reason: permission.reason ?? "Purchasing permission is disabled." };
  }
  if (review.status === "CONVERTED" && review.salesOrderId) {
    // Idempotent replay: ensure POs exist for the already accepted order.
    const pos = await ensurePurchaseOrdersForSalesOrder(review.salesOrderId, input);
    return { ok: true, salesOrderId: review.salesOrderId, orderNumber: review.salesOrder?.orderNumber ?? "", duplicate: true, purchaseOrders: pos };
  }
  if (review.status !== "PENDING") {
    return { ok: false, reason: `Acceptance review is ${review.status}.` };
  }
  if (!quotation) return { ok: false, reason: "Quotation not found." };
  if (!["APPROVED", "SENT"].includes(quotation.status) || !quotation.sentAt) {
    await addEvent(enquiryId, "customer_acceptance.blocked", { reviewId: review.id, reason: "Quotation was not sent." });
    return { ok: false, reason: "The quotation was not issued to the customer." };
  }
  if (quotation.validityDate && quotation.validityDate.getTime() < sourcingNow().getTime()) {
    const reason = "The quotation validity date has passed; a fresh quotation is required.";
    await addEvent(enquiryId, "customer_acceptance.blocked", { reviewId: review.id, reason });
    return { ok: false, reason };
  }
  const comparison = reviewComparison(review);
  if (!comparison.isPurchaseOrder) {
    const reason = "Customer reply is not a verifiable purchase order acceptance.";
    await addEvent(enquiryId, "customer_acceptance.blocked", { reviewId: review.id, reason });
    return { ok: false, reason };
  }
  if (comparison.blocking.length > 0 || comparison.warnings.length > 0) {
    const reason = `Customer acceptance differs from the issued quotation in ${comparison.blocking.length + comparison.warnings.length} place(s); manual review is required.`;
    await addEvent(enquiryId, "customer_acceptance.blocked", {
      reviewId: review.id,
      reason,
      blocking: comparison.blocking.map((entry) => ({ code: entry.code, field: entry.field, message: entry.message })),
      warnings: comparison.warnings.map((entry) => ({ code: entry.code, field: entry.field, message: entry.message })),
    });
    return { ok: false, reason };
  }
  const extraction = reviewPurchaseOrder(review);
  if (!extraction) return { ok: false, reason: "Customer purchase order could not be parsed." };
  const existingOrder = await db.salesOrder.findFirst({
    where: { quotationId: quotation.id, status: { not: "CANCELLED" } },
    select: { id: true, orderNumber: true },
  });
  if (existingOrder) {
    const reason = `Quotation already has sales order ${existingOrder.orderNumber}; duplicate acceptance is blocked.`;
    await addEvent(enquiryId, "customer_acceptance.blocked", { reviewId: review.id, reason, salesOrderId: existingOrder.id });
    return { ok: false, reason };
  }
  const validity = await checkReleasedPlanValidity(quotation.enquiryId);
  if (validity.invalidated) {
    const reason = `Released plan was invalidated before acceptance: ${validity.reason}`;
    await addEvent(enquiryId, "customer_acceptance.blocked", { reviewId: review.id, reason });
    return { ok: false, reason };
  }
  const converted = await convertAcceptanceReview({
    reviewId: review.id,
    decision: "ACCEPT_ORIGINAL",
    prepareCustomerConfirmation: ownerWorkflow,
    reason: `Standing purchasing permission (policy v${policy.version}); exact match to issued quotation ${quotation.quoteNumber} v${quotation.version}.`,
    userId: input.actorId,
    actorLabel: input.actorLabel,
  });
  if (!converted.ok) {
    await addEvent(enquiryId, "customer_acceptance.blocked", { reviewId: review.id, reason: converted.error });
    return { ok: false, reason: converted.error };
  }
  await addEvent(enquiryId, "customer_acceptance.converted", {
    reviewId: review.id,
    salesOrderId: converted.salesOrderId,
    orderNumber: converted.orderNumber,
    quotationId: quotation.id,
    quotationVersion: quotation.version,
    policyVersion: policy.version,
    actorLabel: input.actorLabel,
  });
  const pos = await ensurePurchaseOrdersForSalesOrder(converted.salesOrderId, input);
  return {
    ok: true,
    salesOrderId: converted.salesOrderId,
    orderNumber: converted.orderNumber,
    duplicate: converted.duplicate,
    purchaseOrders: pos,
  };
}

export async function ensurePurchaseOrdersForSalesOrder(
  salesOrderId: string,
  actor: { actorId: string; actorLabel: string },
): Promise<Array<{ id: string; poNumber: string; supplierName: string; status: string; messageStatus: string | null }>> {
  const policy = await policyRow();
  const ownerWorkflow = isOwnerApprovalWorkflow(policy);
  const permission = ownerWorkflow
    ? { allowed: Boolean(policy && !policy.pausedAt), reason: policy?.pausedAt ? "Sourcing automation is paused." : undefined }
    : purchasingPermission(policy);
  const order = await db.salesOrder.findUnique({
    where: { id: salesOrderId },
    include: { lines: true, quotation: true },
  });
  if (!order) throw new Error("Sales order not found.");
  const enquiryId = order.enquiryId ?? order.quotation.enquiryId;
  if (!policy || !permission.allowed) {
    await addEvent(enquiryId, "purchase_order.blocked", { salesOrderId, reason: permission.reason });
    return [];
  }
  // Verified customer acceptance must exist for this exact quotation version.
  const review = await db.customerAcceptanceReview.findFirst({
    where: { quotationId: order.quotationId, salesOrderId: order.id, status: "CONVERTED" },
  });
  if (!review) {
    await addEvent(enquiryId, "purchase_order.blocked", { salesOrderId, reason: "No verified customer acceptance is linked to this sales order." });
    return [];
  }
  if (order.quotationVersion !== order.quotation.version || !["APPROVED", "SENT"].includes(order.quotation.status)) {
    await addEvent(enquiryId, "purchase_order.blocked", { salesOrderId, reason: "Sales order does not match the current issued quotation version." });
    return [];
  }
  if (order.status === "CANCELLED" || order.status === "CLOSED") {
    await addEvent(enquiryId, "purchase_order.blocked", { salesOrderId, reason: `Sales order is ${order.status}.` });
    return [];
  }
  const plan = await db.sourcingAllocationPlan.findFirst({
    where: { enquiryId, status: "RELEASED" },
    orderBy: { version: "desc" },
  });
  if (!plan) {
    await addEvent(enquiryId, "purchase_order.blocked", { salesOrderId, reason: "No released allocation plan." });
    return [];
  }
  const validity = await checkReleasedPlanValidity(enquiryId);
  if (validity.invalidated) {
    await addEvent(enquiryId, "purchase_order.blocked", { salesOrderId, planId: plan.id, reason: validity.reason });
    return [];
  }
  const planLines = await db.sourcingAllocationLine.findMany({
    where: { planId: plan.id, status: "AWARDED" },
    orderBy: { lineNo: "asc" },
  });
  const selections: Array<{
    salesOrderLineId: string;
    supplierOfferId: string;
    quantity: number;
    unitPrice: number;
  }> = [];
  const supplierByOffer = new Map<string, string>();
  for (const line of planLines) {
    if (!line.supplierId || !line.offerVersionId || line.unitPrice == null) continue;
    const salesLine = order.lines.find((entry) => entry.enquiryItemId === line.enquiryItemId);
    if (!salesLine) {
      await addEvent(enquiryId, "purchase_order.blocked", { salesOrderId, reason: `Line ${line.lineNo} is missing from the sales order.` });
      return [];
    }
    const offer = await db.supplierOffer.findFirst({
      where: { sourcingOfferVersionId: line.offerVersionId },
      orderBy: { createdAt: "desc" },
    });
    if (!offer) {
      await addEvent(enquiryId, "purchase_order.blocked", { salesOrderId, reason: `No verified supplier offer exists for line ${line.lineNo}.` });
      return [];
    }
    // Check offer validity against the sourcing clock and exact technical match.
    const offerVersion = await db.sourcingOfferVersion.findUnique({ where: { id: line.offerVersionId } });
    if (!offerVersion || !offerVersion.eligible || offerVersion.status !== "VALID") {
      await addEvent(enquiryId, "purchase_order.blocked", { salesOrderId, reason: `Offer for line ${line.lineNo} is no longer valid.` });
      return [];
    }
    if (offerVersion.validityDate && offerVersion.validityDate.getTime() < sourcingNow().getTime()) {
      await addEvent(enquiryId, "purchase_order.blocked", { salesOrderId, reason: `Offer for line ${line.lineNo} has expired.` });
      return [];
    }
    if (!["EXACT", "EQUIVALENT"].includes(offerVersion.matchStatus)) {
      await addEvent(enquiryId, "purchase_order.blocked", { salesOrderId, reason: `Offer for line ${line.lineNo} is not an exact or approved equivalent match.` });
      return [];
    }
    supplierByOffer.set(offer.id, line.supplierId);
    selections.push({
      salesOrderLineId: salesLine.id,
      supplierOfferId: offer.id,
      quantity: line.purchaseQty,
      unitPrice: Number(line.unitPrice),
    });
  }
  if (selections.length === 0) return [];

  const baseKey = `unattended-po:${plan.id}:${order.id}:${order.quotationId}:v${order.quotation.version}`;
  // Exposure checks before any PO is written. POs already created by this exact
  // plan/acceptance are excluded so replay remains idempotent.
  const existingPos = await db.purchaseOrder.findMany({
    where: { organizationId: order.organizationId, status: { notIn: ["CANCELLED", "REJECTED"] } },
    include: { supplier: { select: { name: true } } },
  });
  const priorForThisKey = existingPos.filter((po) => po.idempotencyKey.startsWith(`${baseKey}:`));
  const otherPos = existingPos.filter((po) => !po.idempotencyKey.startsWith(`${baseKey}:`));
  const newGroups = new Map<string, { supplierId: string; total: number; lines: typeof selections }>();
  for (const selection of selections) {
    const supplierId = supplierByOffer.get(selection.supplierOfferId);
    if (!supplierId) continue;
    const group = newGroups.get(supplierId) ?? { supplierId, total: 0, lines: [] };
    group.total += selection.quantity * selection.unitPrice;
    group.lines.push(selection);
    newGroups.set(supplierId, group);
  }
  const existingExposure = otherPos.reduce((sum, po) => sum + Number(po.total), 0);
  const newExposure = [...newGroups.values()].reduce((sum, group) => sum + group.total, 0);
  if (policy.maxEnquiryExposureAed != null && existingExposure + newExposure > policy.maxEnquiryExposureAed) {
    const reason = `Aggregate purchase exposure ${(existingExposure + newExposure).toFixed(2)} AED exceeds configured maximum ${policy.maxEnquiryExposureAed.toFixed(2)} AED.`;
    await addEvent(enquiryId, "purchase_order.blocked", { salesOrderId, reason, planId: plan.id });
    return [];
  }
  for (const group of newGroups.values()) {
    if (policy.maxOrderValueAed != null && group.total > policy.maxOrderValueAed) {
      const reason = `Supplier order total ${group.total.toFixed(2)} AED exceeds configured maximum order value ${policy.maxOrderValueAed.toFixed(2)} AED.`;
      await addEvent(enquiryId, "purchase_order.blocked", { salesOrderId, reason, planId: plan.id, supplierId: group.supplierId });
      return [];
    }
    const supplierPoCount = otherPos.filter((po) => po.supplierId === group.supplierId).length;
    if (supplierPoCount + 1 > policy.maxOrdersPerSupplier) {
      const reason = `Supplier already has ${supplierPoCount} purchase order(s); the configured limit is ${policy.maxOrdersPerSupplier}.`;
      await addEvent(enquiryId, "purchase_order.blocked", { salesOrderId, reason, planId: plan.id, supplierId: group.supplierId });
      return [];
    }
  }

  // Standing purchasing permission plus verified customer acceptance verifies
  // the selected offers for this order. Nothing is marked verified earlier.
  for (const selection of selections) {
    await db.supplierOffer.updateMany({
      where: { id: selection.supplierOfferId, verificationStatus: { not: "VERIFIED" } },
      data: { verificationStatus: "VERIFIED", status: "PRICE_CONFIRMED" },
    });
  }

  const created = await createSupplierPurchaseOrders({
    salesOrderId: order.id,
    selections,
    userId: actor.actorId,
    actorLabel: actor.actorLabel,
    idempotencyKey: baseKey,
    internalNotes: `Unattended purchasing under policy v${policy.version}; verified customer acceptance ${review.id}.`,
  });
  if (!created.ok) {
    await addEvent(enquiryId, "purchase_order.blocked", { salesOrderId, reason: created.error, planId: plan.id });
    return [];
  }
  const output: Array<{ id: string; poNumber: string; supplierName: string; status: string; messageStatus: string | null }> = [];
  const org = await db.organization.findUnique({ where: { id: order.organizationId } });
  for (const poRef of created.purchaseOrders) {
    let po = await db.purchaseOrder.findUnique({ where: { id: poRef.id }, include: { lines: true, supplier: true, salesOrder: true } });
    if (!po) continue;
    if (ownerWorkflow) {
      // Prepare supplier purchase draft and bind it to the exact PO. It is not
      // approved or sent until the owner explicitly approves this document.
      const bound = await bindPurchaseOrderApproval(po.id);
      if (!bound.ok) {
        await addEvent(enquiryId, "purchase_order.blocked", { purchaseOrderId: po.id, reason: bound.error });
      }
      const approval = bound.ok && bound.approvalId
        ? await db.approval.findUnique({ where: { id: bound.approvalId }, select: { payloadJson: true } })
        : null;
      if (approval) {
        await db.sourcingEvent.create({
          data: {
            enquiryId,
            type: "purchase_order.awaiting_approval",
            payloadJson: approval.payloadJson,
          },
        }).catch(() => undefined);
      }
      output.push({ id: po.id, poNumber: po.poNumber, supplierName: po.supplier.name, status: po.status, messageStatus: bound.ok ? "AWAITING_APPROVAL" : null });
      continue;
    }
    if (po.status === "AWAITING_APPROVAL") {
      const approved = await approveSupplierPurchaseOrder({
        purchaseOrderId: po.id,
        userId: actor.actorId,
        actorLabel: actor.actorLabel,
        reason: `Standing purchasing permission (policy v${policy.version}) with verified customer acceptance ${review.id}.`,
      });
      if (!approved.ok) {
        await addEvent(enquiryId, "purchase_order.blocked", { purchaseOrderId: po.id, reason: approved.error });
        continue;
      }
      po = await db.purchaseOrder.findUnique({ where: { id: po.id }, include: { lines: true, supplier: true, salesOrder: true } });
      if (!po) continue;
    }
    if (!["APPROVED", "SENT"].includes(po.status)) {
      output.push({ id: po.id, poNumber: po.poNumber, supplierName: po.supplier.name, status: po.status, messageStatus: null });
      continue;
    }
    const token = po.correlationToken ?? correlationTokenFor("PO", po.id);
    if (!po.correlationToken) await db.purchaseOrder.update({ where: { id: po.id }, data: { correlationToken: token } });
    const reference = correlationReference("PO", token);
    const operationKey = `supplier-po:${po.id}`;
    const existingMessage = await db.sourcingMessage.findUnique({
      where: { organizationId_operationKey: { organizationId: po.organizationId, operationKey } },
    });
    const recipient = (po.supplier.email ?? "").trim();
    if (!recipient) {
      await addEvent(enquiryId, "purchase_order.blocked", { purchaseOrderId: po.id, reason: "Supplier has no email address." });
      output.push({ id: po.id, poNumber: po.poNumber, supplierName: po.supplier.name, status: po.status, messageStatus: null });
      continue;
    }
    const subject = `Purchase Order ${po.poNumber} [${reference}]`;
    const body = purchaseOrderBody({
      organizationName: org?.name ?? "Procurement",
      poNumber: po.poNumber,
      supplierName: po.supplier.name,
      salesOrderNumber: po.salesOrder.orderNumber,
      currency: po.currency,
      deliveryLocation: po.deliveryLocation,
      expectedDeliveryDate: po.expectedDeliveryDate,
      paymentTerms: po.paymentTerms,
      lines: po.lines.map((line) => ({
        description: line.description,
        specs: line.specs,
        quantity: Number(line.quantity),
        unit: line.unit,
        unitPrice: Number(line.unitPrice),
        lineTotal: Number(line.lineTotal),
      })),
      subtotal: Number(po.subtotal),
      taxAmount: Number(po.taxAmount),
      total: Number(po.total),
      supplierNotes: po.supplierNotes,
      reference,
    });
    if (!existingMessage) {
      await enqueueUnattendedMessage({
        enquiryId,
        threadId: null,
        kind: "CUSTOMER_PO",
        round: 1,
        operationKey,
        recipient,
        subject,
        body,
        policyVersion: policy.version,
        decision: {
          relatedId: po.id,
          correlationToken: token,
          planId: plan.id,
          salesOrderId: order.id,
          customerAcceptanceReviewId: review.id,
          permission: "standing_purchasing_permission",
          policyVersion: policy.version,
          simulatedClock: sourcingNow().toISOString(),
        },
        metadata: {
          purchaseOrderId: po.id,
          poNumber: po.poNumber,
          supplierId: po.supplierId,
          correlationToken: token,
        },
      });
      await addEvent(enquiryId, "purchase_order.queued", {
        purchaseOrderId: po.id,
        poNumber: po.poNumber,
        supplierId: po.supplierId,
        planId: plan.id,
      });
    }
  }
  await dispatchPendingForEnquiry(enquiryId);
  const refreshedPos = await db.purchaseOrder.findMany({
    where: { id: { in: created.purchaseOrders.map((entry) => entry.id) } },
    include: { supplier: { select: { name: true } } },
    orderBy: { poNumber: "asc" },
  });
  for (const po of refreshedPos) {
    const message = await db.sourcingMessage.findUnique({
      where: { organizationId_operationKey: { organizationId: po.organizationId, operationKey: `supplier-po:${po.id}` } },
    });
    output.push({
      id: po.id,
      poNumber: po.poNumber,
      supplierName: po.supplier.name,
      status: po.status,
      messageStatus: message?.status ?? null,
    });
  }
  // Realized savings are recognized only after purchase evidence exists.
  const awardedForPlan = await db.sourcingAllocationLine.count({ where: { planId: plan.id, status: "AWARDED" } });
  const poCoverage = await db.purchaseOrderLine.count({
    where: {
      purchaseOrder: { salesOrderId: order.id, status: { notIn: ["CANCELLED", "REJECTED"] } },
    },
  });
  if (awardedForPlan > 0 && poCoverage >= awardedForPlan && plan.firstComparableTotal != null && plan.standardTotal != null) {
    const realized = Math.max(0, Number(plan.firstComparableTotal) - Number(plan.standardTotal));
    await db.sourcingAllocationPlan.update({ where: { id: plan.id }, data: { realizedSavings: realized } });
    await addEvent(enquiryId, "savings.recognized", { planId: plan.id, realizedSavings: realized, purchaseOrderCount: refreshedPos.length });
  }
  return output.sort((a, b) => a.poNumber.localeCompare(b.poNumber));
}

/** Owner-triggered invalidation for manual override; used by tests and UI. */
export async function invalidateReleasedAllocation(enquiryId: string, reason: string): Promise<boolean> {
  const plan = await db.sourcingAllocationPlan.findFirst({ where: { enquiryId, status: "RELEASED" }, orderBy: { version: "desc" } });
  if (!plan) return false;
  await invalidatePlan(plan.id, reason);
  return true;
}

export { parseJson };
