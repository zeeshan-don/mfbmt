import { db } from "@/lib/db";
import { requireTenantId } from "@/lib/tenant";
import { writeAudit } from "@/lib/audit";
import { parseJson, stringifyJson } from "@/lib/json";
import { queueSupplierSearch } from "@/lib/workflow/queueSupplierSearch";

export type ProcurementAutomationPolicy = {
  autoCounteroffer: boolean;
  counterofferDiscountPct: number;
  autoIndependentOutreach: boolean;
  maxIndependentSuppliers: number;
  autoVerbalConfirmation: boolean;
};

const POLICY_KEY = "procurement.automation";
const DEFAULT_POLICY: ProcurementAutomationPolicy = {
  autoCounteroffer: false,
  counterofferDiscountPct: 5,
  autoIndependentOutreach: false,
  maxIndependentSuppliers: 2,
  autoVerbalConfirmation: false,
};

function boundedNumber(value: unknown, fallback: number, min: number, max: number) {
  const number = typeof value === "number" ? value : Number(value);
  return Number.isFinite(number) ? Math.max(min, Math.min(max, number)) : fallback;
}

export async function getProcurementAutomationPolicy(
  organizationId?: string,
): Promise<ProcurementAutomationPolicy> {
  const orgId = organizationId ?? (await requireTenantId());
  const setting = await db.appSetting.findUnique({
    where: { organizationId_key: { organizationId: orgId, key: POLICY_KEY } },
  });
  const stored = parseJson<Partial<ProcurementAutomationPolicy>>(setting?.value ?? "{}", {});
  return {
    autoCounteroffer: stored.autoCounteroffer === true,
    counterofferDiscountPct: boundedNumber(stored.counterofferDiscountPct, DEFAULT_POLICY.counterofferDiscountPct, 0, 30),
    autoIndependentOutreach: stored.autoIndependentOutreach === true,
    maxIndependentSuppliers: Math.round(
      boundedNumber(stored.maxIndependentSuppliers, DEFAULT_POLICY.maxIndependentSuppliers, 1, 5),
    ),
    autoVerbalConfirmation: stored.autoVerbalConfirmation === true,
  };
}

export async function saveProcurementAutomationPolicy(input: Partial<ProcurementAutomationPolicy>) {
  const organizationId = await requireTenantId();
  const current = await getProcurementAutomationPolicy(organizationId);
  const next: ProcurementAutomationPolicy = {
    autoCounteroffer: input.autoCounteroffer ?? current.autoCounteroffer,
    counterofferDiscountPct: boundedNumber(
      input.counterofferDiscountPct,
      current.counterofferDiscountPct,
      0,
      30,
    ),
    autoIndependentOutreach: input.autoIndependentOutreach ?? current.autoIndependentOutreach,
    maxIndependentSuppliers: Math.round(
      boundedNumber(input.maxIndependentSuppliers, current.maxIndependentSuppliers, 1, 5),
    ),
    autoVerbalConfirmation: input.autoVerbalConfirmation ?? current.autoVerbalConfirmation,
  };
  await db.appSetting.upsert({
    where: { organizationId_key: { organizationId, key: POLICY_KEY } },
    create: { organizationId, key: POLICY_KEY, value: stringifyJson(next) },
    update: { value: stringifyJson(next) },
  });
  return next;
}

async function approveAndSendExactDraft(quoteId: string): Promise<{ ok: boolean; detail: string }> {
  const quote = await db.supplierQuote.findUnique({
    where: { id: quoteId },
    include: { supplier: true },
  });
  if (!quote) return { ok: false, detail: "Supplier request not found." };
  let approval = await db.approval.findFirst({
    where: { type: "SUPPLIER_QUOTE_SEND", entityId: quote.id, status: "PENDING" },
    orderBy: { createdAt: "desc" },
  });
  if (!approval) {
    approval = await db.approval.create({
      data: {
        organizationId: quote.organizationId,
        type: "SUPPLIER_QUOTE_SEND",
        entityType: "SupplierQuote",
        entityId: quote.id,
        enquiryId: quote.enquiryItemId
          ? (await db.enquiryItem.findUnique({ where: { id: quote.enquiryItemId }, select: { enquiryId: true } }))?.enquiryId ?? null
          : null,
        status: "PENDING",
        requestedBy: "Orchestrator",
        payloadJson: stringifyJson({
          supplier: quote.supplier.name,
          subject: quote.subject,
          body: quote.messageBody,
          to: quote.sentTo ?? quote.supplier.email ?? null,
          channel: quote.channel ?? "email",
        }),
      },
    });
  }
  const approved = await db.approval.updateMany({
    where: { id: approval.id, status: "PENDING" },
    data: {
      status: "APPROVED",
      decidedAt: new Date(),
      reason: "Standing procurement policy: independent price check.",
    },
  });
  if (approved.count !== 1) return { ok: false, detail: "This request was already decided." };
  const { sendSupplierQuoteRequest } = await import("@/lib/workflow/supplierQuotes");
  const result = await sendSupplierQuoteRequest(quote.id);
  if (!result.ok) {
    await db.approval.updateMany({
      where: { id: approval.id, status: "APPROVED" },
      data: { status: "PENDING", decidedAt: null, reason: result.detail.slice(0, 500) },
    });
  }
  return result;
}

export async function startIndependentPriceCheck(input: {
  enquiryId: string;
  enquiryItemId: string;
  excludeSupplierId?: string | null;
}): Promise<{ queued: boolean; requested: number }> {
  const organizationId = await requireTenantId();
  const item = await db.enquiryItem.findFirst({
    where: { id: input.enquiryItemId, enquiryId: input.enquiryId, organizationId },
    include: { enquiry: { select: { archivedAt: true } } },
  });
  if (!item || item.retiredAt || item.reviewStatus === "REJECTED" || item.enquiry.archivedAt) {
    return { queued: false, requested: 0 };
  }
  const policy = await getProcurementAutomationPolicy(organizationId);

  const existingIndependent = await db.supplierOffer.count({
    where: {
      organizationId,
      enquiryItemId: item.id,
      offerSource: "INDEPENDENT",
      unitPrice: { not: null },
      supplierId: input.excludeSupplierId ? { not: input.excludeSupplierId } : undefined,
    },
  });
  if (existingIndependent > 0) return { queued: false, requested: 0 };

  let queued = false;
  try {
    const result = await queueSupplierSearch(item.id, "QUICK");
    queued = result.ok;
  } catch (error) {
    await writeAudit({
      action: "procurement.independent_sourcing_failed",
      entityType: "EnquiryItem",
      entityId: item.id,
      actorLabel: "Orchestrator",
      meta: { error: error instanceof Error ? error.message.slice(0, 300) : "unknown" },
    });
  }

  const suppliers = await db.supplier.findMany({
    where: {
      organizationId,
      status: "ACTIVE",
      doNotContact: false,
      email: { not: null },
      id: input.excludeSupplierId ? { not: input.excludeSupplierId } : undefined,
    },
    orderBy: [{ lastQuotedAt: "desc" }, { createdAt: "asc" }],
    take: policy.maxIndependentSuppliers,
    select: { id: true, name: true },
  });

  let requested = 0;
  const { createSupplierQuoteRequest } = await import("@/lib/workflow/supplierQuotes");
  for (const supplier of suppliers) {
    const existing = await db.supplierQuote.findFirst({
      where: {
        organizationId,
        supplierId: supplier.id,
        enquiryItemId: item.id,
        status: { not: "EXPIRED" },
      },
      select: { id: true, status: true },
    });
    if (existing) {
      if (policy.autoIndependentOutreach && ["DRAFT", "AWAITING_APPROVAL", "REQUESTED"].includes(existing.status)) {
        const sent = await approveAndSendExactDraft(existing.id);
        if (sent.ok) requested += 1;
      }
      continue;
    }
    try {
      const created = await createSupplierQuoteRequest({
        supplierId: supplier.id,
        enquiryItemId: item.id,
        userId: "system",
        actorLabel: "Orchestrator",
      });
      if (!created.ok) continue;
      requested += 1;
      await db.supplierQuote.update({
        where: { id: created.quoteId },
        data: {
          requestedTermsJson: stringifyJson({
            independentPriceCheck: true,
            excludedFromCounteroffer: true,
          }),
        },
      });
      if (policy.autoIndependentOutreach) {
        await approveAndSendExactDraft(created.quoteId);
      }
    } catch (error) {
      await writeAudit({
        action: "procurement.independent_rfq_failed",
        entityType: "Supplier",
        entityId: supplier.id,
        actorLabel: "Orchestrator",
        meta: {
          enquiryItemId: item.id,
          error: error instanceof Error ? error.message.slice(0, 300) : "unknown",
        },
      });
    }
  }

  return { queued, requested };
}

function priceBasisFromOffer(evidenceJson: string | null | undefined): string | null {
  const evidence = parseJson<{ priceBasis?: unknown }>(evidenceJson ?? "{}", {});
  return typeof evidence.priceBasis === "string" ? evidence.priceBasis : null;
}

export async function initiateCounteroffer(input: {
  offerId: string;
  quoteId: string;
  replyId?: string | null;
}): Promise<{ ok: boolean; quoteId?: string; approvalId?: string; sent?: boolean; detail: string }> {
  const organizationId = await requireTenantId();
  const quote = await db.supplierQuote.findFirst({
    where: { id: input.quoteId, organizationId },
    include: {
      supplier: true,
      items: true,
      enquiryItem: { include: { enquiry: true } },
    },
  });
  if (!quote || quote.kind !== "RFQ") return { ok: false, detail: "This is not an original supplier quote." };
  const requestedTerms = parseJson<Record<string, unknown>>(quote.requestedTermsJson ?? "{}", {});
  if (requestedTerms.excludedFromCounteroffer === true) {
    return { ok: false, detail: "This supplier is part of the independent price check." };
  }
  if (!quote.enquiryItem || !quote.enquiryItemId) return { ok: false, detail: "The quote is not linked to a purchase line." };
  if (quote.items.length !== 1) return { ok: false, detail: "Multi-line quotes need a manual negotiation." };

  const offer = await db.supplierOffer.findFirst({
    where: { id: input.offerId, organizationId, quoteItemId: { not: null } },
  });
  if (!offer) return { ok: false, detail: "The supplier offer was not found." };
  const unitPrice = offer.unitPrice ?? quote.items[0]?.unitPrice ?? null;
  if (unitPrice == null || unitPrice <= 0) return { ok: false, detail: "The supplier did not state a usable price." };
  if (!["EXACT", "EQUIVALENT"].includes(offer.matchStatus)) {
    return { ok: false, detail: "The supplier offer is not an exact or equivalent match." };
  }
  if (!priceBasisFromOffer(offer.evidenceJson)) {
    return { ok: false, detail: "The supplier did not state whether delivery is included." };
  }

  const existing = await db.supplierQuote.findFirst({
    where: {
      organizationId,
      kind: "NEGOTIATION_COUNTEROFFER",
      supplierId: quote.supplierId,
      enquiryItemId: quote.enquiryItemId,
      status: { not: "EXPIRED" },
    },
    orderBy: { createdAt: "desc" },
  });
  if (existing) {
    const approval = await db.approval.findFirst({
      where: { type: "SUPPLIER_QUOTE_SEND", entityId: existing.id, status: "PENDING" },
      orderBy: { createdAt: "desc" },
    });
    return {
      ok: true,
      quoteId: existing.id,
      approvalId: approval?.id,
      sent: ["SENT", "RESPONDED"].includes(existing.status),
      detail: "A counteroffer already exists for this purchase.",
    };
  }

  const policy = await getProcurementAutomationPolicy(organizationId);
  const targetPrice = Math.round(unitPrice * (1 - policy.counterofferDiscountPct / 100) * 100) / 100;
  const { createNegotiationCounteroffer } = await import("@/lib/workflow/negotiations");
  const created = await createNegotiationCounteroffer({
    sourceQuoteId: quote.id,
    concession: "PRICE",
    targetPrice,
    targetCurrency: offer.currency ?? quote.items[0]?.currency ?? quote.enquiryItem.enquiry.currency,
    userId: "system",
    actorLabel: "Orchestrator",
  });
  if (!created.ok) return { ok: false, detail: created.error };

  const counteroffer = await db.supplierQuote.findUnique({
    where: { id: created.quoteId },
    include: { supplier: true },
  });
  if (!counteroffer) return { ok: false, detail: "The counteroffer draft could not be read." };
  const to = counteroffer.sentTo ?? counteroffer.supplier.email ?? null;
  const approval = await db.approval.create({
    data: {
      organizationId,
      type: "SUPPLIER_QUOTE_SEND",
      entityType: "SupplierQuote",
      entityId: counteroffer.id,
      enquiryId: quote.enquiryItem.enquiryId,
      status: "PENDING",
      requestedBy: "Orchestrator",
      payloadJson: stringifyJson({
        supplier: counteroffer.supplier.name,
        subject: counteroffer.subject,
        body: counteroffer.messageBody,
        to,
        channel: counteroffer.channel ?? "email",
        sourceQuoteId: counteroffer.sourceQuoteId,
        counteroffer: true,
        replyId: input.replyId ?? null,
      }),
    },
  });
  await db.supplierQuote.update({
    where: { id: counteroffer.id },
    data: { status: "AWAITING_APPROVAL" },
  });

  let sent = false;
  if (policy.autoCounteroffer) {
    const approved = await db.approval.updateMany({
      where: { id: approval.id, status: "PENDING" },
      data: {
        status: "APPROVED",
        decidedAt: new Date(),
        reason: "Standing procurement policy: one counteroffer.",
      },
    });
    if (approved.count === 1) {
      const { sendSupplierQuoteRequest } = await import("@/lib/workflow/supplierQuotes");
      const result = await sendSupplierQuoteRequest(counteroffer.id);
      sent = result.ok;
      if (!result.ok) {
        await db.approval.update({
          where: { id: approval.id },
          data: {
            status: "PENDING",
            decidedAt: null,
            reason: `Automatic send stopped: ${result.detail}`.slice(0, 500),
          },
        });
        await db.supplierQuote.update({
          where: { id: counteroffer.id },
          data: { status: "AWAITING_APPROVAL", lastError: result.detail.slice(0, 600) },
        });
      }
    }
  }

  await writeAudit({
    action: sent ? "procurement.counteroffer_sent" : "procurement.counteroffer_approval_required",
    entityType: "SupplierQuote",
    entityId: counteroffer.id,
    actorLabel: "Orchestrator",
    meta: {
      sourceQuoteId: quote.id,
      approvalId: approval.id,
      targetPrice,
      currency: offer.currency ?? quote.items[0]?.currency ?? null,
      sent,
    },
  });
  return {
    ok: true,
    quoteId: counteroffer.id,
    approvalId: sent ? undefined : approval.id,
    sent,
    detail: sent ? "One counteroffer was sent in the existing thread." : "One counteroffer needs owner approval.",
  };
}

export async function afterSupplierOffer(input: {
  offerId: string;
  quoteId: string;
  replyId?: string | null;
}): Promise<void> {
  const quote = await db.supplierQuote.findUnique({
    where: { id: input.quoteId },
    include: { enquiryItem: { select: { enquiryId: true, id: true } }, items: true },
  });
  if (!quote) return;
  if (quote.kind === "RFQ") {
    await initiateCounteroffer(input);
    return;
  }
  if (quote.kind !== "NEGOTIATION_COUNTEROFFER" || !quote.enquiryItem) return;
  await db.decisionPackage.updateMany({
    where: { enquiryId: quote.enquiryItem.enquiryId, status: "PENDING" },
    data: { status: "STALE" },
  });
  const { orchestrateProcurementReview } = await import("@/lib/procurement/review");
  await orchestrateProcurementReview(quote.enquiryItem.enquiryId).catch(() => undefined);
  await writeAudit({
    action: "procurement.revised_quote_review",
    entityType: "SupplierQuote",
    entityId: quote.id,
    actorLabel: "Orchestrator",
    meta: { enquiryId: quote.enquiryItem.enquiryId, offerId: input.offerId, replyId: input.replyId ?? null },
  });
}

export async function requestVerbalConfirmation(input: { buyerOfferId: string }): Promise<{ ok: boolean; quoteId?: string; sent?: boolean; detail: string }> {
  const organizationId = await requireTenantId();
  const offer = await db.buyerOffer.findFirst({ where: { id: input.buyerOfferId, organizationId } });
  if (!offer || !offer.awaitingConfirmation) return { ok: false, detail: "No awaiting verbal offer." };
  const policy = await getProcurementAutomationPolicy(organizationId);
  if (!policy.autoVerbalConfirmation) return { ok: false, detail: "Policy does not allow verbal confirmation." };

  if (!offer.enquiryItemId) return { ok: false, detail: "Purchase line is ambiguous." };
  const item = await db.enquiryItem.findFirst({ where: { id: offer.enquiryItemId, organizationId, retiredAt: null } });
  if (!item) return { ok: false, detail: "Purchase line not found." };

  let supplier = offer.supplierId
    ? await db.supplier.findFirst({ where: { id: offer.supplierId, organizationId } })
    : null;
  if (!supplier && offer.supplierName) {
    const matches = await db.supplier.findMany({ where: { organizationId, name: offer.supplierName } });
    if (matches.length !== 1) return { ok: false, detail: "Supplier contact is ambiguous." };
    supplier = matches[0];
  }
  if (!supplier || supplier.identityStatus !== "VERIFIED" || !supplier.email) {
    return { ok: false, detail: "No verified supplier contact." };
  }

  const existing = await db.supplierQuote.findFirst({
    where: { organizationId, supplierId: supplier.id, enquiryItemId: item.id, kind: "VERBAL_CONFIRMATION", status: { not: "EXPIRED" } },
    orderBy: { createdAt: "desc" },
  });
  if (existing) {
    return { ok: true, quoteId: existing.id, sent: ["SENT", "RESPONDED"].includes(existing.status), detail: "A confirmation request already exists." };
  }

  const crypto = await import("node:crypto");
  const token = crypto.randomBytes(24).toString("base64url");
  const correlationToken = crypto.randomBytes(8).toString("hex").toUpperCase();
  const currency = offer.currency ?? "AED";
  const buyerTerms = parseJson<Record<string, unknown>>(offer.termsJson, {});
  const priceBasis = typeof buyerTerms.priceBasis === "string" ? buyerTerms.priceBasis : null;
  const paymentTerms = typeof buyerTerms.paymentTerms === "string" ? buyerTerms.paymentTerms : null;
  const quantity = item.quantity ?? 1;
  const unit = item.unit ?? "pcs";
  const subject = `Written confirmation requested — ${item.description}`.slice(0, 180);
  const body = [
    `Dear ${supplier.name},`,
    "",
    "We are recording a verbal agreement and need your written confirmation.",
    "",
    "Please confirm the following terms:",
    `- Item: ${item.description}`,
    `- Quantity: ${quantity} ${unit}`,
    `- Price: ${offer.price ?? ""} ${currency}`,
    `- Scope: ${offer.scope ?? item.description}`,
    priceBasis ? `- Delivery: ${priceBasis}` : "- Delivery terms",
    paymentTerms ? `- Payment terms: ${paymentTerms}` : "- Payment terms",
    "",
    "Please reply to this email confirming the terms above, or state any changes.",
    "",
    `Reference: RFQ-${correlationToken}`,
  ].join("\n");

  const quote = await db.supplierQuote.create({
    data: {
      organizationId,
      kind: "VERBAL_CONFIRMATION",
      supplierId: supplier.id,
      enquiryItemId: item.id,
      token,
      correlationToken,
      status: "AWAITING_APPROVAL",
      expiresAt: new Date(Date.now() + 14 * 24 * 60 * 60 * 1000),
      subject,
      messageBody: body,
      sentTo: supplier.email,
      channel: "email",
      requestedTermsJson: stringifyJson({ buyerOfferId: offer.id, buyerOfferVersion: offer.version, verbalConfirmation: true }),
      items: {
        create: [
          {
            organizationId,
            description: item.description,
            quantity,
            unit,
          },
        ],
      },
    },
  });

  const approval = await db.approval.create({
    data: {
      organizationId,
      type: "SUPPLIER_QUOTE_SEND",
      entityType: "SupplierQuote",
      entityId: quote.id,
      enquiryId: offer.enquiryId,
      status: "PENDING",
      requestedBy: "Orchestrator",
      payloadJson: stringifyJson({ supplier: supplier.name, subject, body, to: supplier.email, channel: "email" }),
    },
  });

  let sent = false;
  const approved = await db.approval.updateMany({
    where: { id: approval.id, status: "PENDING" },
    data: { status: "APPROVED", decidedAt: new Date(), reason: "Standing procurement policy: verbal confirmation." },
  });
  if (approved.count === 1) {
    const { sendSupplierQuoteRequest } = await import("@/lib/workflow/supplierQuotes");
    const result = await sendSupplierQuoteRequest(quote.id);
    sent = result.ok;
    if (!result.ok) {
      await db.approval.updateMany({
        where: { id: approval.id, status: "APPROVED" },
        data: { status: "PENDING", decidedAt: null, reason: result.detail.slice(0, 500) },
      });
      await db.supplierQuote.update({
        where: { id: quote.id },
        data: { status: "AWAITING_APPROVAL", lastError: result.detail.slice(0, 600) },
      });
    }
  }

  await writeAudit({
    action: sent ? "procurement.verbal_confirmation_sent" : "procurement.verbal_confirmation_approval_required",
    entityType: "SupplierQuote",
    entityId: quote.id,
    actorLabel: "Orchestrator",
    meta: { buyerOfferId: offer.id, sent },
  });
  return { ok: true, quoteId: quote.id, sent, detail: sent ? "Confirmation request sent." : "Confirmation request needs approval." };
}
