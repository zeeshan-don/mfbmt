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

async function approveAndSendExactDraft(quoteId: string, client: any = db): Promise<{ ok: boolean; detail: string }> {
  const quote = await db.supplierQuote.findUnique({
    where: { id: quoteId },
    include: { supplier: true },
  });
  if (!quote) return { ok: false, detail: "Supplier request not found." };
  let approval = await client.approval.findFirst({
    where: { type: "SUPPLIER_QUOTE_SEND", entityId: quote.id, status: "PENDING" },
    orderBy: { createdAt: "desc" },
  });
  if (!approval) {
    approval = await client.approval.create({
      data: {
        organizationId: quote.organizationId,
        type: "SUPPLIER_QUOTE_SEND",
        entityType: "SupplierQuote",
        entityId: quote.id,
        enquiryId: quote.enquiryItemId
          ? (await client.enquiryItem.findUnique({ where: { id: quote.enquiryItemId }, select: { enquiryId: true } }))?.enquiryId ?? null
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
  const approved = await client.approval.updateMany({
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
    await client.approval.updateMany({
      where: { id: approval.id, status: "APPROVED" },
      data: { status: "PENDING", decidedAt: null, reason: result.detail.slice(0, 500) },
    });
  }
  return result;
}

/** Approves a supplier quote for a policy-driven send without sending it.
 *  The actual provider call is performed later by the durable SEND_SUPPLIER_RFQ
 *  job, so an interruption after approval cannot lose or duplicate the send. */
async function approveForPolicySend(quoteId: string, reason: string, client: any = db): Promise<{ ok: boolean; detail: string }> {
  const quote = await client.supplierQuote.findUnique({ where: { id: quoteId }, include: { supplier: true } });
  if (!quote) return { ok: false, detail: "Supplier request not found." };
  let approval = await client.approval.findFirst({
    where: { type: "SUPPLIER_QUOTE_SEND", entityId: quote.id, status: "PENDING" },
    orderBy: { createdAt: "desc" },
  });
  if (!approval) {
    approval = await client.approval.create({
      data: {
        organizationId: quote.organizationId,
        type: "SUPPLIER_QUOTE_SEND",
        entityType: "SupplierQuote",
        entityId: quote.id,
        enquiryId: quote.enquiryItemId
          ? (await client.enquiryItem.findUnique({ where: { id: quote.enquiryItemId }, select: { enquiryId: true } }))?.enquiryId ?? null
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
  const approved = await client.approval.updateMany({
    where: { id: approval.id, status: "PENDING" },
    data: { status: "APPROVED", decidedAt: new Date(), reason },
  });
  if (approved.count !== 1) {
    const already = await client.approval.findFirst({ where: { id: approval.id, status: "APPROVED" } });
    if (!already) return { ok: false, detail: "This request was already decided." };
  }
  return { ok: true, detail: "approved" };
}

export async function startIndependentPriceCheck(input: {
  enquiryId: string;
  enquiryItemId: string;
  excludeSupplierId?: string | null;
}): Promise<{ queued: boolean; requested: number; sent?: number; queuedSends?: number; reason?: string }> {
  const { hasUnattendedPolicy } = await import("../unattended/policy");
  if (await hasUnattendedPolicy().catch(() => false)) {
    return {
      queued: false,
      requested: 0,
      sent: 0,
      queuedSends: 0,
      reason: "Unattended sourcing policy is enabled; grouped sourcing handles supplier checks.",
    };
  }
  const organizationId = await requireTenantId();
  const item = await db.enquiryItem.findFirst({
    where: { id: input.enquiryItemId, enquiryId: input.enquiryId, organizationId },
    include: { enquiry: { select: { archivedAt: true } } },
  });
  if (!item || item.retiredAt || item.reviewStatus === "REJECTED" || item.enquiry.archivedAt) {
    return { queued: false, requested: 0, sent: 0, queuedSends: 0, reason: "The purchase line is not available for an independent check." };
  }
  const policy = await getProcurementAutomationPolicy(organizationId);

  // An existing "independent" row is not proof of an independent benchmark. A
  // legacy revision from the buyer's own supplier must not stop a genuine
  // check from running.
  const existingIndependentQuote = await db.supplierQuote.findFirst({
    where: {
      organizationId,
      enquiryItemId: item.id,
      requestedTermsJson: { contains: "independentPriceCheck" },
      status: { not: "EXPIRED" },
    },
    select: { id: true },
  });
  if (existingIndependentQuote) {
    // Clean up any stale pending marker; the durable outcome already exists.
    const pendingExternalId = `independent-check-pending-${item.id}`;
    await db.procurementEmailMessage.deleteMany({
      where: { organizationId, provider: "APPROVED_COPY", direction: "INBOUND", externalMessageId: pendingExternalId },
    }).catch(() => undefined);
    return { queued: false, requested: 0, sent: 0, queuedSends: 0, reason: "An independent price check is already recorded for this line." };
  }

  // Persist a durable independent-check request per purchase line BEFORE sourcing
  // can complete. This is the recovery marker: if qualification is interrupted,
  // the pending row survives and can be resumed by a worker or replay.
  const pendingExternalId = `independent-check-pending-${item.id}`;
  const pendingEvidence = JSON.stringify({ pending: true, itemId: item.id, excludeSupplierId: input.excludeSupplierId ?? null });
  await db.procurementEmailMessage.upsert({
    where: { organizationId_provider_direction_externalMessageId: { organizationId, provider: "APPROVED_COPY", direction: "INBOUND", externalMessageId: pendingExternalId } },
    create: {
      organizationId,
      provider: "APPROVED_COPY",
      externalMessageId: pendingExternalId,
      direction: "INBOUND",
      fromAddress: "system@argus.local",
      toAddress: "owner@mfbmt.local",
      subject: `Independent check pending for ${item.description}`,
      bodySummary: "Waiting for sourcing to complete before selecting an independent supplier.",
      status: "RECEIVED",
      reason: "Sourcing in progress.",
      enquiryId: item.enquiryId,
      enquiryItemId: item.id,
      evidenceJson: pendingEvidence,
    },
    update: {
      status: "RECEIVED",
      reason: "Sourcing in progress.",
      evidenceJson: pendingEvidence,
    },
  }).catch(() => undefined);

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

  // Wait for the sourcing job so item-level evidence is available. The job is
  // idempotent: a replay waits for the same completed session.
  for (let attempt = 0; attempt < 150; attempt += 1) {
    const current = await db.enquiryItem.findUnique({ where: { id: item.id }, select: { sourcingStatus: true } });
    if (!current || !["QUEUED", "SEARCHING"].includes(current.sourcingStatus)) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  const afterSourcing = await db.enquiryItem.findUnique({ where: { id: item.id }, select: { sourcingStatus: true } });
  const preliminaryOffers = await db.supplierOffer.count({
    where: { organizationId, enquiryItemId: item.id, matchStatus: { in: ["EXACT", "EQUIVALENT"] } },
  });
  if (afterSourcing && ["QUEUED", "SEARCHING"].includes(afterSourcing.sourcingStatus) && preliminaryOffers === 0) {
    // Sourcing still running; pending marker already persisted above.
    return { queued: true, requested: 0, sent: 0, queuedSends: 0, reason: "Sourcing in progress." };
  }

  const result = await qualifyIndependentSupplier(organizationId, item, input.excludeSupplierId ?? null, queued, policy);
  return { queued, requested: result.requested, sent: result.sent ?? 0, queuedSends: result.queued ?? 0, reason: result.reason };
}

async function qualifyIndependentSupplier(
  organizationId: string,
  item: any,
  excludeSupplierId: string | null,
  queued: boolean,
  policy: ProcurementAutomationPolicy,
): Promise<{ requested: number; queued?: number; sent?: number; reason?: string }> {
  // Serialize concurrent qualifications for this purchase line so concurrent
  // workers and replays produce exactly one outcome (one draft or one review).
  const txResult = await db.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`independent-check:${item.id}`}))`;

    // Re-check under the lock: another worker may have finished already.
    const existingIndependentQuote = await tx.supplierQuote.findFirst({
      where: {
        organizationId,
        enquiryItemId: item.id,
        requestedTermsJson: { contains: "independentPriceCheck" },
        status: { not: "EXPIRED" },
      },
      select: { id: true },
    });
    if (existingIndependentQuote) {
      const pendingExternalId = `independent-check-pending-${item.id}`;
      await tx.procurementEmailMessage.deleteMany({
        where: { organizationId, provider: "APPROVED_COPY", direction: "INBOUND", externalMessageId: pendingExternalId },
      });
      return { requested: 0, queued: 0, reason: "An independent price check is already recorded for this line." };
    }

    // Select suppliers from item-level evidence only. Sample suppliers and
  // suppliers without catalogue, quote, or sourcing evidence never receive a
  // draft, even when they rank first by last quote date.
  const evidenceOffers = await tx.supplierOffer.findMany({
    where: {
      organizationId,
      enquiryItemId: item.id,
      matchStatus: { in: ["EXACT", "EQUIVALENT"] },
      supplierId: { not: null },
    },
    include: {
      supplier: true,
      searchResult: { select: { id: true, sourceUrl: true, title: true, adapter: true, availability: true, evidenceJson: true } },
    },
    orderBy: [{ unitPrice: "asc" }, { createdAt: "asc" }],
  });

  type QualifiedSupplier = { supplier: any; offer: any; evidence: string };
  const qualifiedBySupplier = new Map<string, QualifiedSupplier>();
  for (const offer of evidenceOffers) {
    if (!offer.supplier || offer.supplier.doNotContact || offer.supplier.status !== "ACTIVE") continue;
    if (offer.supplier.isDemo || /\(sample\)/i.test(offer.supplier.name)) continue;
    if (excludeSupplierId && offer.supplierId === excludeSupplierId) continue;
    // An exact, contactable supplier qualifies even when its price is only
    // available on request. A supplier with no contact channel cannot receive
    // an RFQ, so it never qualifies.
    const contactable = Boolean(offer.supplier.email || offer.supplier.whatsapp);
    if (!contactable) continue;
    const linkedSourcingText = [
      (offer as any).availability,
      offer.evidenceJson,
      offer.searchResult?.availability,
      offer.searchResult?.evidenceJson,
      offer.searchResult?.title,
    ].filter(Boolean).join(" ");
    const priceOnRequest =
      (offer.unitPrice == null || offer.unitPrice <= 0) &&
      (/on\s*request/i.test(linkedSourcingText));
    const hasPrice = offer.unitPrice != null && offer.unitPrice > 0;
    if (!hasPrice && !priceOnRequest) continue;
    const priceNote = priceOnRequest ? " (price on request)" : "";
    const evidence =
      (offer.searchResultId
        ? `sourcing result: ${offer.searchResult?.title ?? offer.searchResultId}`
        : offer.sourceType === "INTERNAL_DB"
          ? `catalogue record: ${offer.productTitle}`
          : offer.sourceType === "SUPPLIER_QUOTE"
            ? `prior quote: ${offer.productTitle}`
            : `item evidence: ${offer.productTitle}`) + priceNote;
    const supplierId = offer.supplierId as string;
    const existing = qualifiedBySupplier.get(supplierId);
    if (!existing || (offer.unitPrice ?? Infinity) < (existing.offer.unitPrice ?? Infinity)) {
      qualifiedBySupplier.set(supplierId, { supplier: offer.supplier, offer, evidence });
    }
  }

  const qualified = [...qualifiedBySupplier.values()];
  if (qualified.length === 0) {
    const reason = "No qualified independent supplier: no catalogue record, prior quote, or sourcing result matched this item.";
    await tx.enquiryItem.updateMany({ where: { id: item.id }, data: { sourcingStatus: "NO_QUALIFIED_SUPPLIER" } }).catch(() => undefined);
    const reviewExternalId = `independent-check-${item.id}`;
    await tx.procurementEmailMessage.upsert({
      where: { organizationId_provider_direction_externalMessageId: { organizationId, provider: "APPROVED_COPY", direction: "INBOUND", externalMessageId: reviewExternalId } },
      create: {
        organizationId,
        provider: "APPROVED_COPY",
        externalMessageId: reviewExternalId,
        direction: "INBOUND",
        fromAddress: "system@argus.local",
        toAddress: "owner@mfbmt.local",
        subject: `Independent check for ${item.description}`,
        bodySummary: reason,
        status: "NEEDS_REVIEW",
        reason,
        enquiryId: item.enquiryId,
        enquiryItemId: item.id,
        evidenceJson: JSON.stringify({ reason, itemId: item.id }),
      },
      update: {
        status: "NEEDS_REVIEW",
        reason,
        bodySummary: reason,
        evidenceJson: JSON.stringify({ reason, itemId: item.id }),
      },
    });
    // Remove the pending marker now that the durable review is recorded.
    const pendingExternalId = `independent-check-pending-${item.id}`;
    await tx.procurementEmailMessage.deleteMany({
      where: { organizationId, provider: "APPROVED_COPY", direction: "INBOUND", externalMessageId: pendingExternalId },
    });
    await writeAudit({
      action: "procurement.independent_check_no_supplier",
      entityType: "EnquiryItem",
      entityId: item.id,
      actorLabel: "Orchestrator",
      meta: { reason, enquiryId: item.enquiryId },
    });
    return { requested: 0, queued: 0, reason };
  }

  const suppliers = qualified
    .map((entry) => entry.supplier)
    .slice(0, policy.maxIndependentSuppliers);

  let requested = 0;
  let queuedSends = 0;
  const { createSupplierQuoteRequest } = await import("@/lib/workflow/supplierQuotes");
  const { enqueueJob } = await import("@/lib/workflow/jobs");
  const { JOB_TYPES } = await import("@/lib/constants");
  for (const entry of qualified.slice(0, policy.maxIndependentSuppliers)) {
    const supplier = entry.supplier;
    const existing = await tx.supplierQuote.findFirst({
      where: {
        organizationId,
        supplierId: supplier.id,
        enquiryItemId: item.id,
        status: { not: "EXPIRED" },
      },
      select: { id: true, status: true, requestedTermsJson: true },
    });
    if (existing) {
      // Repair a partially committed draft: a worker interrupted after the
      // quote insert but before its selection evidence was recorded must still
      // end up with the evidence durably stored on retry. Preserve any RFQ
      // terms already stored on the quote.
      const existingTerms = parseJson<Record<string, unknown>>(existing.requestedTermsJson ?? "{}", {});
      await tx.supplierQuote.update({
        where: { id: existing.id },
        data: {
          requestedTermsJson: JSON.stringify({
            ...existingTerms,
            independentPriceCheck: true,
            excludedFromCounteroffer: true,
            selectionEvidence: entry.evidence,
            supplierOfferId: entry.offer.id,
          }),
        },
      });
      if (policy.autoIndependentOutreach && ["DRAFT", "AWAITING_APPROVAL", "REQUESTED"].includes(existing.status)) {
        const approved = await approveForPolicySend(existing.id, "Standing procurement policy: independent price check.", tx);
        if (approved.ok) {
          await enqueueJob({ type: JOB_TYPES.SEND_SUPPLIER_RFQ as any, payload: { supplierQuoteId: existing.id }, idempotencyKey: `send-rfq-${existing.id}` }, tx);
          queuedSends += 1;
        }
      }
      continue;
    }
    const created = await createSupplierQuoteRequest({
      supplierId: supplier.id,
      enquiryItemId: item.id,
      userId: "system",
      actorLabel: "Orchestrator",
      client: tx,
    });
    if (!created.ok) {
      await writeAudit({
        action: "procurement.independent_rfq_failed",
        entityType: "Supplier",
        entityId: supplier.id,
        actorLabel: "Orchestrator",
        meta: {
          enquiryItemId: item.id,
          error: created.error.slice(0, 300),
        },
      });
      throw new Error(created.error);
    }
    requested += 1;
    const existingQuote = await tx.supplierQuote.findUnique({ where: { id: created.quoteId }, select: { requestedTermsJson: true } });
    const existingTerms = parseJson<Record<string, unknown>>(existingQuote?.requestedTermsJson ?? "{}", {});
    await tx.supplierQuote.update({
      where: { id: created.quoteId },
      data: {
        requestedTermsJson: JSON.stringify({
          ...existingTerms,
          independentPriceCheck: true,
          excludedFromCounteroffer: true,
          selectionEvidence: entry.evidence,
          supplierOfferId: entry.offer.id,
        }),
      },
    });
    if (policy.autoIndependentOutreach) {
      const approved = await approveForPolicySend(created.quoteId, "Standing procurement policy: independent price check.", tx);
      if (approved.ok) {
        await enqueueJob({ type: JOB_TYPES.SEND_SUPPLIER_RFQ as any, payload: { supplierQuoteId: created.quoteId }, idempotencyKey: `send-rfq-${created.quoteId}` }, tx);
        queuedSends += 1;
      }
    }
  }

  // Durable outcome recorded; remove the pending recovery marker.
  const pendingExternalId = `independent-check-pending-${item.id}`;
  await tx.procurementEmailMessage.deleteMany({
    where: { organizationId, provider: "APPROVED_COPY", direction: "INBOUND", externalMessageId: pendingExternalId },
  });

  return { requested, queued: queuedSends };
  }, { timeout: 60000 });

  // The two early-return paths (already recorded / no supplier) come back as
  // txResult too.
  if (txResult.reason) {
    return { requested: txResult.requested ?? 0, queued: txResult.queued ?? 0, reason: txResult.reason };
  }

  const requested = txResult.requested ?? 0;
  const queuedSends = txResult.queued ?? 0;
  return { requested, queued: queuedSends, sent: 0 };
}

export async function resumePendingIndependentChecks(input: {
  enquiryItemId: string;
  excludeSupplierId?: string | null;
}): Promise<{ resumed: number; requested: number; queued?: number; sent?: number; reason?: string }> {
  const { hasUnattendedPolicy } = await import("../unattended/policy");
  if (await hasUnattendedPolicy().catch(() => false)) {
    return { resumed: 0, requested: 0, reason: "Unattended sourcing policy is enabled; grouped sourcing handles supplier checks." };
  }
  const organizationId = await requireTenantId();
  const item = await db.enquiryItem.findFirst({
    where: { id: input.enquiryItemId, organizationId },
    include: { enquiry: { select: { archivedAt: true } } },
  });
  if (!item || item.retiredAt || item.reviewStatus === "REJECTED" || item.enquiry?.archivedAt) {
    return { resumed: 0, requested: 0, reason: "The purchase line is not available for an independent check." };
  }

  const pending = await db.procurementEmailMessage.findMany({
    where: {
      organizationId,
      enquiryItemId: item.id,
      provider: "APPROVED_COPY",
      direction: "INBOUND",
      externalMessageId: { startsWith: "independent-check-pending-" },
    },
  });

  const existingIndependentQuote = await db.supplierQuote.findFirst({
    where: {
      organizationId,
      enquiryItemId: item.id,
      requestedTermsJson: { contains: "independentPriceCheck" },
      status: { not: "EXPIRED" },
    },
    select: { id: true },
  });

  let excludeSupplierId = input.excludeSupplierId ?? null;
  for (const p of pending) {
    const ev = parseJson<{ excludeSupplierId?: string | null }>(p.evidenceJson, {});
    if (ev.excludeSupplierId) excludeSupplierId = ev.excludeSupplierId;
  }

  if (existingIndependentQuote) {
    const pendingExternalId = `independent-check-pending-${item.id}`;
    await db.procurementEmailMessage.deleteMany({
      where: { organizationId, provider: "APPROVED_COPY", direction: "INBOUND", externalMessageId: pendingExternalId },
    }).catch(() => undefined);
    return { resumed: pending.length, requested: 0, reason: "An independent price check is already recorded for this line." };
  }

  if (pending.length === 0) {
    return { resumed: 0, requested: 0, reason: "No pending independent check." };
  }

  const policy = await getProcurementAutomationPolicy(organizationId);
  const result = await qualifyIndependentSupplier(organizationId, item, excludeSupplierId, false, policy);
  return { resumed: pending.length, requested: result.requested, queued: result.queued ?? 0, sent: result.sent ?? 0, reason: result.reason };
}

function priceBasisFromOffer(evidenceJson: string | null | undefined): string | null {
  const evidence = parseJson<{ priceBasis?: unknown }>(evidenceJson ?? "{}", {});
  return typeof evidence.priceBasis === "string" ? evidence.priceBasis : null;
}

export async function initiateCounteroffer(input: {
  offerId: string;
  quoteId: string;
  replyId?: string | null;
}): Promise<{ ok: boolean; quoteId?: string; approvalId?: string; sent?: boolean; queued?: boolean; detail: string }> {
  const { hasUnattendedPolicy } = await import("../unattended/policy");
  if (await hasUnattendedPolicy().catch(() => false)) {
    return {
      ok: false,
      sent: false,
      queued: false,
      detail: "Unattended sourcing policy is enabled; negotiation runs through grouped supplier rounds.",
    };
  }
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
    const policy = await getProcurementAutomationPolicy(organizationId);
    let queued = false;
    let transactionError: Error | null = null;
    if (policy.autoCounteroffer) {
      try {
        await db.$transaction(async (tx) => {
          const approved = await approveForPolicySend(existing.id, "Standing procurement policy: one counteroffer.", tx);
          if (!approved.ok) throw new Error(approved.detail);
          const { enqueueJob } = await import("@/lib/workflow/jobs");
          const { JOB_TYPES } = await import("@/lib/constants");
          await enqueueJob({ type: JOB_TYPES.SEND_SUPPLIER_RFQ as any, payload: { supplierQuoteId: existing.id }, idempotencyKey: `send-rfq-${existing.id}` }, tx);
          queued = true;
        }, { timeout: 60000 });
      } catch (error) {
        queued = false;
        transactionError = error instanceof Error ? error : new Error("Counteroffer send enqueue failed.");
      }
    }
    if (transactionError) {
      return { ok: false, detail: transactionError.message };
    }
    const approval = await db.approval.findFirst({
      where: { type: "SUPPLIER_QUOTE_SEND", entityId: existing.id, status: "PENDING" },
      orderBy: { createdAt: "desc" },
    });
    return {
      ok: true,
      quoteId: existing.id,
      approvalId: approval?.id,
      sent: ["SENT", "RESPONDED"].includes(existing.status),
      queued,
      detail: queued ? "One counteroffer was queued in the existing thread." : "A counteroffer already exists for this purchase.",
    };
  }

  const policy = await getProcurementAutomationPolicy(organizationId);
  const targetPrice = Math.round(unitPrice * (1 - policy.counterofferDiscountPct / 100) * 100) / 100;

  let txResult: { quoteId?: string; approvalId?: string; queued?: boolean; error?: string } | null = null;
  try {
    txResult = await db.$transaction(async (tx) => {
      const { createNegotiationCounteroffer } = await import("@/lib/workflow/negotiations");
      const created = await createNegotiationCounteroffer({
        sourceQuoteId: quote.id,
        concession: "PRICE",
        targetPrice,
        targetCurrency: offer.currency ?? quote.items[0]?.currency ?? quote.enquiryItem?.enquiry?.currency ?? "AED",
        userId: "system",
        actorLabel: "Orchestrator",
        client: tx,
      });
      if (!created.ok) return { error: created.error };

      const counteroffer = await tx.supplierQuote.findUnique({
        where: { id: created.quoteId },
        include: { supplier: true },
      });
      if (!counteroffer) return { error: "The counteroffer draft could not be read." };

      const to = counteroffer.sentTo ?? counteroffer.supplier.email ?? null;
      const approval = await tx.approval.create({
        data: {
          organizationId,
          type: "SUPPLIER_QUOTE_SEND",
          entityType: "SupplierQuote",
          entityId: counteroffer.id,
          enquiryId: quote.enquiryItem?.enquiryId ?? null,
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
      await tx.supplierQuote.update({
        where: { id: counteroffer.id },
        data: { status: "AWAITING_APPROVAL" },
      });

      let queued = false;
      if (policy.autoCounteroffer) {
        const approved = await approveForPolicySend(counteroffer.id, "Standing procurement policy: one counteroffer.", tx);
        if (!approved.ok) throw new Error(approved.detail);
        const { enqueueJob } = await import("@/lib/workflow/jobs");
        const { JOB_TYPES } = await import("@/lib/constants");
        await enqueueJob({ type: JOB_TYPES.SEND_SUPPLIER_RFQ as any, payload: { supplierQuoteId: counteroffer.id }, idempotencyKey: `send-rfq-${counteroffer.id}` }, tx);
        queued = true;
      }

      return { quoteId: counteroffer.id, approvalId: approval.id, queued };
    }, { timeout: 60000 });
  } catch (error) {
    return { ok: false, detail: error instanceof Error ? error.message : "Counteroffer commit failed." };
  }

  if (!txResult || txResult.error) {
    return { ok: false, detail: txResult?.error ?? "Counteroffer commit failed." };
  }

  const queued = txResult.queued === true;
  const counterofferId = txResult.quoteId as string;
  await writeAudit({
    action: queued ? "procurement.counteroffer_queued" : "procurement.counteroffer_approval_required",
    entityType: "SupplierQuote",
    entityId: counterofferId,
    actorLabel: "Orchestrator",
    meta: {
      sourceQuoteId: quote.id,
      approvalId: txResult.approvalId,
      targetPrice,
      currency: offer.currency ?? quote.items[0]?.currency ?? null,
      queued,
    },
  });
  return {
    ok: true,
    quoteId: counterofferId,
    approvalId: queued ? undefined : txResult.approvalId,
    sent: false,
    queued,
    detail: queued ? "One counteroffer was queued in the existing thread." : "One counteroffer needs owner approval.",
  };
}


export async function afterSupplierOffer(input: {
  offerId: string;
  quoteId: string;
  replyId?: string | null;
}): Promise<void> {
  const { hasUnattendedPolicy } = await import("../unattended/policy");
  if (await hasUnattendedPolicy().catch(() => false)) {
    const routed = await db.supplierQuote.findUnique({
      where: { id: input.quoteId },
      select: { enquiryId: true, enquiryItem: { select: { enquiryId: true } } },
    });
    const enquiryId = routed?.enquiryId ?? routed?.enquiryItem?.enquiryId ?? null;
    if (enquiryId) {
      const { runUnattendedForEnquiry } = await import("../unattended/orchestrator");
      await runUnattendedForEnquiry(enquiryId).catch(() => undefined);
    }
    return;
  }
  const quote = await db.supplierQuote.findUnique({
    where: { id: input.quoteId },
    include: { enquiryItem: { select: { enquiryId: true, id: true } }, items: true },
  });
  if (!quote) return;
  if (quote.kind === "RFQ") {
    const result = await initiateCounteroffer(input);
    if (!result.ok) throw new Error(result.detail);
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

export async function requestVerbalConfirmation(input: { buyerOfferId: string }, client: any = db): Promise<{ ok: boolean; quoteId?: string; sent?: boolean; detail: string }> {
  const { hasUnattendedPolicy } = await import("../unattended/policy");
  if (await hasUnattendedPolicy().catch(() => false)) {
    return { ok: false, detail: "Unattended sourcing policy is enabled; legacy verbal confirmation is disabled." };
  }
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

  const approval = await client.approval.create({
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
  let delegated = false;
  let sendDetail: string | undefined;
  const approved = await client.approval.updateMany({
    where: { id: approval.id, status: "PENDING" },
    data: { status: "APPROVED", decidedAt: new Date(), reason: "Standing procurement policy: verbal confirmation." },
  });
  if (approved.count === 1) {
    const { sendSupplierQuoteRequest } = await import("@/lib/workflow/supplierQuotes");
    const result = await sendSupplierQuoteRequest(quote.id);
    delegated = result.disposition === "DELEGATED";
    sent = result.ok && !delegated;
    sendDetail = result.detail;
    if (!result.ok) {
      await client.approval.updateMany({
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
    action: sent ? "procurement.verbal_confirmation_sent" : delegated ?
      "procurement.verbal_confirmation_delegated" : "procurement.verbal_confirmation_approval_required",
    entityType: "SupplierQuote",
    entityId: quote.id,
    actorLabel: "Orchestrator",
    meta: { buyerOfferId: offer.id, sent, delegated },
  });
  return { ok: true, quoteId: quote.id, sent, detail: sent ? "Confirmation request sent." : sendDetail ?? "Confirmation request needs approval." };
}
