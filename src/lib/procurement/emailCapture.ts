import crypto from "node:crypto";
import { db } from "@/lib/db";
import { requireTenantId } from "@/lib/tenant";
import { writeAudit } from "@/lib/audit";
import { parseJson, stringifyJson } from "@/lib/json";
import { parseEmailAddress } from "@/lib/intake/identity";
import { recordBuyerOffer } from "./review";
import { startIndependentPriceCheck } from "./automation";

export type ProcurementEmailDirection = "OUTBOUND" | "INBOUND";

export type ProcurementEmailInput = {
  provider: "GMAIL" | "MICROSOFT365" | "ZOHO_MAIL" | "APPROVED_COPY";
  externalMessageId: string;
  direction: ProcurementEmailDirection;
  from: string;
  fromName?: string | null;
  to: string;
  subject?: string | null;
  body: string;
  providerThreadId?: string | null;
  internetMessageId?: string | null;
  inReplyTo?: string | null;
  references?: string | null;
  receivedAt?: Date;
  /** Set by an approved copy when the link is already known. */
  enquiryId?: string | null;
  enquiryItemId?: string | null;
  supplierId?: string | null;
  buyerId?: string | null;
  buyerEmail?: string | null;
  supplierReplyId?: string | null;
  supplierQuoteId?: string | null;
};

export type ProcurementEmailCaptureResult = {
  ok: boolean;
  duplicate: boolean;
  messageId: string;
  status: "LINKED" | "NEEDS_REVIEW" | "DUPLICATE" | "IGNORED";
  enquiryId?: string | null;
  supplierId?: string | null;
  supplierQuoteId?: string | null;
  buyerOfferId?: string | null;
  reason?: string;
};

function hashCode(value: string) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function randomToken(bytes: number) {
  return crypto.randomBytes(bytes).toString("hex");
}

function referenceCandidates(text: string): string[] {
  const found = text.match(/\bENQ-[A-Z0-9][A-Z0-9-]{3,}\b/gi) ?? [];
  return [...new Set(found.map((value) => value.toUpperCase()))];
}

function extractBuyerPrice(text: string): { price: number; currency: string | null } | null {
  const match =
    text.match(
      /\b(?:buyer|our)\s+(?:price|offer|target|quote|verbal)[^\d]{0,30}([0-9][0-9,]*(?:\.[0-9]+)?)/i,
    ) ?? text.match(/\b(?:price|offer|target)\s*[:=-]\s*([0-9][0-9,]*(?:\.[0-9]+)?)/i);
  if (!match) return null;
  const price = Number(match[1].replaceAll(",", ""));
  if (!Number.isFinite(price) || price <= 0) return null;
  const currency = text.match(/\b(AED|USD|EUR|GBP|SAR|QAR)\b/i)?.[1]?.toUpperCase() ?? null;
  return { price, currency };
}

function extractPriceBasis(text: string): "DELIVERED" | "EX_WORKS" | null {
  if (/\bex[- ]?works\b/i.test(text) || /\bfreight\s+(?:is\s+)?extra\b/i.test(text)) return "EX_WORKS";
  if (/\bdelivered\b/i.test(text) || /\bdelivery\s+(?:is\s+)?included\b/i.test(text)) return "DELIVERED";
  return null;
}

function emailCandidates(value: string): string[] {
  const found = value.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi) ?? [];
  return [...new Set(found.map((entry) => entry.toLowerCase()))];
}

async function supplierForAddress(organizationId: string, address: string) {
  return db.supplier.findFirst({
    where: {
      organizationId,
      OR: [
        { email: { equals: address, mode: "insensitive" } },
        { contacts: { some: { email: { equals: address, mode: "insensitive" } } } },
      ],
    },
    include: { contacts: true },
  });
}

async function linkExistingBuyerOffer(messageId: string, enquiryId: string): Promise<string | null> {
  const offers = await db.buyerOffer.findMany({
    where: { organizationId: await requireTenantId(), enquiryId, source: "EMAIL" },
    orderBy: { createdAt: "desc" },
    take: 20,
    select: { id: true, evidenceJson: true },
  });
  for (const offer of offers) {
    const evidence = parseJson<{ procurementEmailMessageId?: string }>(offer.evidenceJson, {});
    if (evidence.procurementEmailMessageId === messageId) return offer.id;
  }
  return null;
}

/**
 * Captures one buyer outbound email (or an approved copy) and links it to the
 * purchase and supplier. If the link is not clear, the message is retained for
 * review and no quote or counteroffer is started.
 *
 * The provider message id is the idempotency key. A replay returns the first
 * result and never creates a second quote, buyer offer or counteroffer.
 */
export async function captureProcurementEmail(
  input: ProcurementEmailInput,
): Promise<ProcurementEmailCaptureResult> {
  const organizationId = await requireTenantId();
  const from = parseEmailAddress(input.from) ?? input.from.trim().toLowerCase();
  const to = parseEmailAddress(input.to) ?? input.to.trim().toLowerCase();
  const supplierAddress = input.direction === "OUTBOUND" ? to : from;
  const existing = await db.procurementEmailMessage.findUnique({
    where: {
      organizationId_provider_direction_externalMessageId: {
        organizationId,
        provider: input.provider,
        direction: input.direction,
        externalMessageId: input.externalMessageId,
      },
    },
  });
  if (existing) {
    return {
      ok: true,
      duplicate: true,
      messageId: existing.id,
      status: (existing.status as ProcurementEmailCaptureResult["status"]) ?? "DUPLICATE",
      enquiryId: existing.enquiryId,
      supplierId: existing.supplierId,
      supplierQuoteId: existing.supplierQuoteId,
      reason: existing.reason ?? "This email event was already captured.",
    };
  }

  const text = `${input.subject ?? ""}\n${input.body}`;
  const message = await db.procurementEmailMessage.create({
    data: {
      organizationId,
      provider: input.provider,
      externalMessageId: input.externalMessageId,
      direction: input.direction,
      fromAddress: from,
      fromName: input.fromName ?? null,
      toAddress: to,
      subject: input.subject?.slice(0, 300) ?? null,
      bodySummary: input.body.slice(0, 4000),
      bodyHash: hashCode(input.body),
      providerThreadId: input.providerThreadId ?? null,
      internetMessageId: input.internetMessageId ?? null,
      inReplyTo: input.inReplyTo ?? null,
      referencesHeader: input.references ?? null,
      buyerId: input.buyerId ?? null,
      status: "RECEIVED",
      receivedAt: input.receivedAt ?? new Date(),
    },
  });

  // A buyer copy may name more than one approved supplier. That is not a safe
  // automatic link, because the counteroffer would go to the wrong company.
  if (input.direction === "OUTBOUND" && !input.supplierId) {
    const addresses = emailCandidates(input.to);
    if (addresses.length > 1) {
      const matches = await db.supplier.findMany({
        where: {
          organizationId,
          OR: addresses.flatMap((address) => [
            { email: { equals: address, mode: "insensitive" as const } },
            { contacts: { some: { email: { equals: address, mode: "insensitive" as const } } } },
          ]),
        },
        select: { id: true, name: true },
      });
      const uniqueMatches = [...new Map(matches.map((match) => [match.id, match])).values()];
      if (uniqueMatches.length > 1) {
        const reason = "More than one approved supplier matches this email. Please confirm the supplier.";
        await db.procurementEmailMessage.update({
          where: { id: message.id },
          data: {
            status: "NEEDS_REVIEW",
            reason,
            evidenceJson: stringifyJson({ recipientAddresses: addresses, supplierIds: uniqueMatches.map((match) => match.id) }),
          },
        });
        await writeAudit({
          action: "procurement.outgoing_email_needs_review",
          entityType: "ProcurementEmailMessage",
          entityId: message.id,
          actorLabel: "Orchestrator",
          meta: { reason, supplierIds: uniqueMatches.map((match) => match.id) },
        });
        return { ok: true, duplicate: false, messageId: message.id, status: "NEEDS_REVIEW", supplierId: null, reason };
      }
    }
  }

  const supplier =
    (input.supplierId
      ? await db.supplier.findFirst({ where: { id: input.supplierId, organizationId } })
      : null) ??
    (supplierAddress ? await supplierForAddress(organizationId, supplierAddress) : null);

  // The provider thread is a strong link to an existing purchase even when the
  // subject has lost the reference.
  const threadQuote = input.providerThreadId
    ? await db.supplierQuote.findFirst({
        where: { organizationId, providerThreadId: input.providerThreadId },
        orderBy: { createdAt: "desc" },
        include: { enquiryItem: { select: { enquiryId: true, id: true, description: true, quantity: true, unit: true } } },
      })
    : null;

  const enquiryInclude = { items: { where: { retiredAt: null }, orderBy: { lineNo: "asc" as const } } };
  const explicitEnquiry = input.enquiryId
    ? await db.enquiry.findFirst({
        where: { id: input.enquiryId, organizationId, archivedAt: null },
        include: enquiryInclude,
      })
    : null;
  // Resolve the thread and the written reference separately. When they point at
  // different purchases, the copy is held for review instead of silently
  // following whichever link happens to be stronger.
  const threadEnquiry = threadQuote?.enquiryItem
    ? await db.enquiry.findFirst({
        where: { id: threadQuote.enquiryItem.enquiryId, organizationId, archivedAt: null },
        include: enquiryInclude,
      })
    : null;
  const refs = referenceCandidates(text);
  const referenceEnquiry =
    !explicitEnquiry && refs.length > 0
      ? await db.enquiry.findFirst({
          where: { organizationId, publicRef: { in: refs }, archivedAt: null },
          include: enquiryInclude,
        })
      : null;
  const threadConflict = Boolean(threadEnquiry && referenceEnquiry && threadEnquiry.id !== referenceEnquiry.id);
  const enquiry = explicitEnquiry ?? referenceEnquiry ?? threadEnquiry ?? null;

  if (input.direction === "INBOUND") {
    const supplierQuoteId =
      input.supplierQuoteId ??
      threadQuote?.id ??
      (supplier
        ? (
            await db.supplierQuote.findFirst({
              where: {
                organizationId,
                supplierId: supplier.id,
                status: { in: ["SENT", "RESPONDED", "REQUESTED", "AWAITING_APPROVAL"] },
              },
              orderBy: { createdAt: "desc" },
              select: { id: true },
            })
          )?.id
        : null) ??
      null;
    const linked = await db.supplierQuote.findFirst({
      where: { id: supplierQuoteId ?? "__none__", organizationId },
      include: { enquiryItem: { select: { enquiryId: true, id: true } } },
    });
    const linkedEnquiryId = enquiry?.id ?? linked?.enquiryItem?.enquiryId ?? null;
    await db.procurementEmailMessage.update({
      where: { id: message.id },
      data: {
        status: supplierQuoteId ? "LINKED" : "NEEDS_REVIEW",
        reason: supplierQuoteId ? null : "The reply is not linked to a supplier quote yet.",
        enquiryId: linkedEnquiryId,
        enquiryItemId: linked?.enquiryItem?.id ?? input.enquiryItemId ?? null,
        supplierId: supplier?.id ?? null,
        supplierQuoteId,
        supplierReplyId: input.supplierReplyId ?? null,
        evidenceJson: stringifyJson({ source: "supplier_reply", supplierReplyId: input.supplierReplyId ?? null }),
      },
    });
    return {
      ok: true,
      duplicate: false,
      messageId: message.id,
      status: supplierQuoteId ? "LINKED" : "NEEDS_REVIEW",
      enquiryId: linkedEnquiryId,
      supplierId: supplier?.id ?? null,
      supplierQuoteId,
      reason: supplierQuoteId ? undefined : "The reply is not linked to a supplier quote yet.",
    };
  }

  if (!enquiry || !supplier) {
    const reason = !enquiry
      ? "No purchase reference matched this outgoing email."
      : "The supplier address is not in the approved supplier list.";
    await db.procurementEmailMessage.update({
      where: { id: message.id },
      data: {
        status: "NEEDS_REVIEW",
        reason,
        supplierId: supplier?.id ?? null,
        enquiryId: enquiry?.id ?? null,
        evidenceJson: stringifyJson({ references: referenceCandidates(text), supplierAddress }),
      },
    });
    await writeAudit({
      action: "procurement.outgoing_email_needs_review",
      entityType: "ProcurementEmailMessage",
      entityId: message.id,
      actorLabel: "Orchestrator",
      meta: { reason, supplierId: supplier?.id ?? null, enquiryId: enquiry?.id ?? null },
    });
    return {
      ok: true,
      duplicate: false,
      messageId: message.id,
      status: "NEEDS_REVIEW",
      enquiryId: enquiry?.id ?? null,
      supplierId: supplier?.id ?? null,
      reason,
    };
  }

  const explicitItem = input.enquiryItemId
    ? enquiry.items.find((line) => line.id === input.enquiryItemId) ?? null
    : null;
  const ambiguousLine = enquiry.items.length > 1 && !explicitItem;
  if (threadConflict || ambiguousLine) {
    const reason = threadConflict
      ? "The email reference conflicts with the existing purchase thread."
      : "This email could match several purchase lines. Please confirm the purchase line.";
    await db.procurementEmailMessage.update({
      where: { id: message.id },
      data: {
        status: "NEEDS_REVIEW",
        reason,
        supplierId: supplier.id,
        enquiryId: enquiry.id,
        evidenceJson: stringifyJson({ references: referenceCandidates(text), supplierAddress, itemCount: enquiry.items.length }),
      },
    });
    await writeAudit({
      action: "procurement.outgoing_email_needs_review",
      entityType: "ProcurementEmailMessage",
      entityId: message.id,
      actorLabel: "Orchestrator",
      meta: { reason, supplierId: supplier.id, enquiryId: enquiry.id },
    });
    return {
      ok: true,
      duplicate: false,
      messageId: message.id,
      status: "NEEDS_REVIEW",
      enquiryId: enquiry.id,
      supplierId: supplier.id,
      reason,
    };
  }

  const item = explicitItem ?? enquiry.items[0] ?? null;
  if (!item) {
    await db.procurementEmailMessage.update({
      where: { id: message.id },
      data: {
        status: "NEEDS_REVIEW",
        reason: "The matched purchase has no active product line.",
        supplierId: supplier.id,
        enquiryId: enquiry.id,
      },
    });
    return {
      ok: true,
      duplicate: false,
      messageId: message.id,
      status: "NEEDS_REVIEW",
      enquiryId: enquiry.id,
      supplierId: supplier.id,
      reason: "The matched purchase has no active product line.",
    };
  }

  let quote = await db.supplierQuote.findFirst({
    where: {
      organizationId,
      supplierId: supplier.id,
      kind: "RFQ",
      OR: [
        ...(input.providerThreadId ? [{ providerThreadId: input.providerThreadId }] : []),
        ...(input.internetMessageId ? [{ providerMessageId: input.internetMessageId }] : []),
        { enquiryItemId: item.id },
      ],
      status: { not: "EXPIRED" },
    },
    orderBy: { createdAt: "desc" },
    include: { items: true },
  });

  if (!quote) {
    quote = await db.supplierQuote.create({
      data: {
        organizationId,
        kind: "RFQ",
        supplierId: supplier.id,
        enquiryItemId: item.id,
        token: randomToken(24),
        correlationToken: randomToken(8).toUpperCase(),
        status: "SENT",
        expiresAt: new Date(Date.now() + 14 * 24 * 60 * 60 * 1000),
        subject: input.subject ?? `Quotation request — ${enquiry.publicRef}`,
        messageBody: input.body.slice(0, 12_000),
        sentTo: supplier.email ?? to,
        channel: "email",
        sentAt: input.receivedAt ?? new Date(),
        providerThreadId: input.providerThreadId ?? null,
        providerMessageId: input.internetMessageId ?? input.externalMessageId,
        requestedTermsJson: stringifyJson({
          capturedEmailId: message.id,
          buyerId: input.buyerId ?? null,
          originalOutboundEmail: true,
        }),
        items: {
          create: [
            {
              organizationId,
              description: item.description,
              quantity: item.quantity ?? 1,
              unit: item.unit ?? "pcs",
            },
          ],
        },
      },
      include: { items: true },
    });
  } else {
    const requested = parseJson<Record<string, unknown>>(quote.requestedTermsJson ?? "{}", {});
    await db.supplierQuote.update({
      where: { id: quote.id },
      data: {
        status: quote.status === "RESPONDED" ? "RESPONDED" : "SENT",
        sentAt: quote.sentAt ?? input.receivedAt ?? new Date(),
        sentTo: quote.sentTo ?? supplier.email ?? to,
        channel: quote.channel ?? "email",
        providerThreadId: quote.providerThreadId ?? input.providerThreadId ?? null,
        providerMessageId:
          quote.providerMessageId ?? input.internetMessageId ?? input.externalMessageId,
        requestedTermsJson: stringifyJson({
          ...requested,
          capturedEmailId: message.id,
          buyerId: input.buyerId ?? requested.buyerId ?? null,
        }),
      },
    });
  }

  const buyerAddress = (input.buyerEmail ?? (input.direction === "OUTBOUND" ? from : "")) || null;
  const buyer =
    (input.buyerId
      ? await db.user.findFirst({ where: { id: input.buyerId, organizationId }, select: { id: true } })
      : null) ??
    (buyerAddress
      ? await db.user.findFirst({
          where: { organizationId, email: { equals: buyerAddress, mode: "insensitive" } },
          select: { id: true },
        })
      : null);

  const buyerPrice = extractBuyerPrice(text);
  let buyerOfferId = await linkExistingBuyerOffer(message.id, enquiry.id);
  if (!buyerOfferId && buyerPrice) {
    const basis = extractPriceBasis(text);
    const offer = await recordBuyerOffer({
      enquiryId: enquiry.id,
      enquiryItemId: item.id,
      supplierName: supplier.name,
      supplierId: supplier.id,
      scope: item.description,
      quantity: item.quantity,
      quantityUnit: item.unit,
      price: buyerPrice.price,
      currency: buyerPrice.currency ?? enquiry.currency ?? "AED",
      terms: basis ? { priceBasis: basis } : {},
      evidence: {
        procurementEmailMessageId: message.id,
        outboundEmailId: message.id,
        supplierQuoteId: quote.id,
        providerThreadId: input.providerThreadId ?? null,
        subject: input.subject ?? null,
      },
      source: "EMAIL",
    });
    buyerOfferId = offer.id;
  }

  await db.procurementEmailMessage.update({
    where: { id: message.id },
    data: {
      status: "LINKED",
      enquiryId: enquiry.id,
      enquiryItemId: item.id,
      supplierId: supplier.id,
      supplierQuoteId: quote.id,
      buyerId: buyer?.id ?? input.buyerId ?? null,
      reason: null,
      evidenceJson: stringifyJson({
        quoteStatus: quote.status,
        buyerOfferId,
        providerThreadId: input.providerThreadId ?? null,
        itemId: item.id,
      }),
    },
  });

  // Parallel independent check uses the existing sourcing and RFQ services. It
  // is best-effort: a provider or search outage never drops the buyer email.
  const independentResult = await startIndependentPriceCheck({
    enquiryId: enquiry.id,
    enquiryItemId: item.id,
    excludeSupplierId: supplier.id,
  }).catch(async (error) => {
    await writeAudit({
      action: "procurement.independent_check_failed",
      entityType: "Enquiry",
      entityId: enquiry.id,
      actorLabel: "Orchestrator",
      meta: { error: error instanceof Error ? error.message.slice(0, 300) : "unknown" },
    });
    return { queued: false, requested: -1 };
  });

  await writeAudit({
    action: "procurement.outgoing_email_linked",
    entityType: "ProcurementEmailMessage",
    entityId: message.id,
    actorLabel: "Orchestrator",
    meta: {
      enquiryId: enquiry.id,
      enquiryItemId: item.id,
      supplierId: supplier.id,
      supplierQuoteId: quote.id,
      buyerOfferId,
    },
  });

  return {
    ok: true,
    duplicate: false,
    messageId: message.id,
    status: "LINKED",
    enquiryId: enquiry.id,
    supplierId: supplier.id,
    supplierQuoteId: quote.id,
    buyerOfferId,
  };
}

/** Links a supplier reply row after the existing inbound reply path has run. */
export async function recordSupplierReplyEmail(input: {
  provider: "GMAIL" | "MICROSOFT365" | "ZOHO_MAIL";
  externalMessageId: string;
  from: string;
  fromName?: string | null;
  to: string;
  subject?: string | null;
  body: string;
  providerThreadId?: string | null;
  internetMessageId?: string | null;
  inReplyTo?: string | null;
  references?: string | null;
  receivedAt?: Date;
  supplierId?: string | null;
  supplierQuoteId?: string | null;
  supplierReplyId: string;
}) {
  return captureProcurementEmail({
    ...input,
    direction: "INBOUND",
    buyerId: null,
    buyerEmail: null,
  });
}
