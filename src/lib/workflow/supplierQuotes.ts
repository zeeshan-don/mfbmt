import { currentInventoryCoverage } from "../inventory/currentCoverage";
import { inventoryCoverage } from "../inventory/coverage";
import { procurementReadiness } from "./procurementReadiness";
import { procurementUnit } from "../catalog/procurementUnits";
import { db, rawDb } from "../db";
import { matchProduct } from "../inventory/matching";
import { env, isDemoMode } from "../env";
import { writeAudit } from "../audit";
import { parseJson, stringifyJson } from "../json";
import { outboundOperationKey, sendOutboundOnce } from "../outbound/messages";
import { sendWhatsAppText } from "../intake/whatsapp";
import { activeEmailProvider, sendEmail } from "../email/send";
import { getWhatsAppCredentials } from "../integrations/whatsapp";
import { parseFastenerSpec, parseFastenerSpecJson } from "../fasteners/spec";
import { rfqClarifications } from "../fasteners/requirements";
import { industrialSpecFromFields, parseIndustrialSpecJson, withoutPackageValveMetadata } from "../catalog/industrialSpec";
import { getCurrentOrganization } from "../organization";
import { requireTenantId } from "../tenant";
import { OFFER_PROVENANCE_LABELS, classifyOfferProvenance, offerSourceFor } from "../procurement/provenance";
import { supplierSendGuard } from "../suppliers/sendGuard";
import { governorEnabled } from "../ai/governor";
import { verifyOutboundDraft } from "../unattended/outboundGovernor";
import { getOrgLimits } from "../limits";
import {
  composeSupplierRfq,
  mergeRfqFindings,
  reviewSupplierRfqWithAi,
  supplierRfqProblems,
  validateSupplierRfqDraft,
  type SupplierRfqFinding,
  type SupplierRfqItem,
} from "../outbound/supplierRfq";

function quoteLink(token: string): string {
  return `${env.APP_URL.replace(/\/$/, "")}/supplier-response/${token}`;
}

/**
 * Backwards-compatible helper. New code composes through composeSupplierRfq so
 * internal fields and specification strings are never concatenated into a
 * supplier-facing message.
 */
export function draftSupplierMessage(input: {
  supplierName: string;
  companyName: string;
  enquiryRef: string;
  items: Array<{ description: string; quantity: number; unit: string; specs?: string | null }>;
  link: string;
  correlationToken?: string | null;
}): { subject: string; body: string } {
  const draft = composeSupplierRfq({
    supplierName: input.supplierName,
    companyName: input.companyName,
    enquiryRef: input.enquiryRef,
    items: input.items.map((item) => ({
      description: item.description,
      quantity: item.quantity,
      unit: item.unit,
    })),
    link: input.link,
    correlationToken: input.correlationToken ?? null,
  });
  return { subject: draft.subject, body: draft.body };
}

function rfqItemFor(item: {
  description: string;
  size: string | null;
  material: string | null;
  grade: string | null;
  pressureRating: string | null;
  schedule: string | null;
  standard: string | null;
  brand: string | null;
  quantity: number;
  unit: string;
  missingFields: string;
  technicalRequirements?: Record<string, string>;
  /** Product-specific clarification wording; replaces generic labels when set. */
  clarifications?: string[] | null;
}): SupplierRfqItem {
  return {
    description: item.description,
    quantity: item.quantity,
    unit: item.unit,
    size: item.size,
    material: item.material,
    grade: item.grade,
    pressureRating: item.pressureRating,
    schedule: item.schedule,
    standard: item.standard,
    brand: item.brand,
    technicalRequirements: item.technicalRequirements,
    missingFields: item.clarifications ?? parseJson<string[]>(item.missingFields, []),
    sourceRef: null,
  };
}

function qualityProblems(findings: SupplierRfqFinding[]): string[] {
  return supplierRfqProblems(findings);
}

/**
 * Creates a supplier quotation request with a secure expiring response link.
 * Nothing is sent until the owner approves.
 */
export async function createSupplierQuoteRequest(input: {
  supplierId: string;
  enquiryItemId: string;
  userId: string;
  actorLabel: string;
  draft?: boolean;
  client?: any;
}): Promise<{ ok: true; quoteId: string; link: string } | { ok: false; error: string }> {
  const client = input.client ?? db;
  const [supplier, item] = await Promise.all([
    client.supplier.findUnique({ where: { id: input.supplierId } }),
    client.enquiryItem.findUnique({ where: { id: input.enquiryItemId }, include: { enquiry: true } }),
  ]);
  if (!supplier) return { ok: false, error: "Supplier not found." };
  if (!item) return { ok: false, error: "Product line not found." };
  const readiness = procurementReadiness(item);
  const unit = procurementUnit(item.unit);
  const [current] = await currentInventoryCoverage([item], client);
  const quantity = inventoryCoverage(current).toSource;
  if (!readiness.canRequest || !unit || quantity == null) {
    return { ok: false, error: `Product needs clarification or source review before requesting a supplier RFQ. ${readiness.reasons.join(", ")}`.trim() };
  }
  if (quantity <= 0) return { ok: false, error: "Verified stock covers the requested quantity." };
  if (!supplier.email && !supplier.whatsapp) {
    return { ok: false, error: "This supplier has no email or WhatsApp number recorded." };
  }
  const existing = await client.supplierQuote.findFirst({
    where: { supplierId: input.supplierId, enquiryItemId: item.id, status: { not: "EXPIRED" } },
    select: { id: true, status: true },
  });
  if (existing) {
    return {
      ok: false,
      error:
        existing.status === "DRAFT"
          ? "A draft request for this supplier and product is already waiting."
          : "A request already exists for this supplier and product. Use the existing RFQ instead of sending a duplicate.",
    };
  }

  const crypto = await import("node:crypto");
  const token = crypto.randomBytes(24).toString("base64url");
  // Opaque reference embedded in the RFQ so a reply can be correlated even when
  // the provider does not preserve thread headers. It is not a secret and grants
  // no access by itself.
  const correlationToken = crypto.randomBytes(8).toString("hex").toUpperCase();
  const organization = await getCurrentOrganization();
  const requestedFastenerSpec = parseFastenerSpecJson(item.fastenerSpecJson);
  const persistedIndustrial = parseIndustrialSpecJson(item.industrialSpecJson);
  const attributes = persistedIndustrial ? withoutPackageValveMetadata(persistedIndustrial, item.description).attributes : {};
  const source = parseJson<{ otherSpecs?: Record<string, string> }>(item.extractedJson, {});
  const technicalRequirements = Object.fromEntries(Object.entries({
    endConnection: attributes.endConnection ?? attributes.connection,
    trimMaterial: attributes.trimMaterial,
    operation: attributes.operation,
    testing: attributes.testing,
    certification: attributes.certification ?? source.otherSpecs?.certification,
  }).flatMap(([field, value]) => value ? [[field, value]] : []));
  const rfqItem = rfqItemFor({
    technicalRequirements,
    clarifications: requestedFastenerSpec ? rfqClarifications(requestedFastenerSpec) : null,
    description: item.description,
    size: item.size,
    material: item.material,
    grade: item.grade,
    pressureRating: item.pressureRating,
    schedule: item.schedule,
    standard: item.standard,
    brand: item.brand,
    quantity,
    unit,
    missingFields: item.missingFields,
  });

  const composed = composeSupplierRfq({
    supplierName: supplier.name,
    companyName: organization?.name ?? "Procurement",
    enquiryRef: item.enquiry.publicRef,
    items: [rfqItem],
    link: quoteLink(token),
    correlationToken,
    requiredDelivery: item.enquiry.requestedDeliveryTimeframe ?? null,
  });
  // Deterministic validation always runs. The semantic review runs for an
  // owner-requested RFQ, where a paid model call is justified; drafts for
  // discovered prospects are still validated deterministically and cannot be
  // sent until the owner approves them.
  const semanticFindings = input.draft
    ? []
    : await reviewSupplierRfqWithAi({
        subject: composed.subject,
        body: composed.body,
        items: [rfqItem],
      }).catch(() => []);
  const findings = mergeRfqFindings(composed.findings, semanticFindings);
  const blocking = qualityProblems(findings);
  if (!input.draft && blocking.length > 0) {
    return {
      ok: false,
      error: `The supplier message was not prepared because it failed quality checks: ${blocking.join(" ")}`,
    };
  }

  const quote = await client.supplierQuote.create({
    data: {
      supplierId: supplier.id,
      enquiryItemId: item.id,
      token,
      correlationToken,
      status: input.draft ? "DRAFT" : "AWAITING_APPROVAL",
      expiresAt: new Date(Date.now() + 14 * 24 * 60 * 60 * 1000),
      subject: composed.subject,
      messageBody: composed.body,
      draftQualityJson: stringifyJson({
        ok: blocking.length === 0,
        checkedAt: new Date().toISOString(),
        findings,
      }),
      items: {
        create: [
          {
            description: composed.items[0]?.description ?? item.description,
            quantity,
            unit,
            notes: composed.items[0]?.specification ?? null,
          },
        ],
      },
    },
  });

  const message = { subject: composed.subject, body: composed.body };

  if (input.draft) {
    await writeAudit({
      actorId: input.userId === "system" ? null : input.userId,
      actorLabel: input.actorLabel,
      action: findings.some((finding) => finding.severity === "error")
        ? "supplier_quote.drafted_with_quality_issues"
        : "supplier_quote.drafted",
      entityType: "SupplierQuote",
      entityId: quote.id,
      meta: {
        supplier: supplier.name,
        enquiryItemId: item.id,
        qualityFindings: findings.filter((finding) => finding.severity === "error").length,
      },
    });
    return { ok: true, quoteId: quote.id, link: quoteLink(token) };
  }

  const approval = await client.approval.create({
    data: {
      type: "SUPPLIER_QUOTE_SEND",
      entityType: "SupplierQuote",
      entityId: quote.id,
      enquiryId: item.enquiryId,
      status: "PENDING",
      requestedBy: input.actorLabel,
      payloadJson: stringifyJson({
        supplier: supplier.name,
        subject: message.subject,
        body: message.body,
        to: supplier.email ?? supplier.whatsapp ?? supplier.phone,
        channel: supplier.email ? "email" : "whatsapp",
      }),
    },
  });

  await writeAudit({
    actorId: input.userId === "system" ? null : input.userId,
    actorLabel: input.actorLabel,
    action: "supplier_quote.requested",
    entityType: "SupplierQuote",
    entityId: quote.id,
    meta: { approvalId: approval.id, supplier: supplier.name },
  });

  return { ok: true, quoteId: quote.id, link: quoteLink(token) };
}

/** A queued RFQ. It has no approval and cannot be sent until the owner approves it. */
export async function createDraftSupplierQuoteRequest(input: {
  supplierId: string;
  enquiryItemId: string;
  userId: string;
  actorLabel: string;
}) {
  return createSupplierQuoteRequest({ ...input, draft: true });
}

/**
 * Sends an approved supplier quotation request. Never runs without approval.
 *
 * The provider call is protected by the durable outbound ledger: the message is
 * claimed atomically before the call, and a provider timeout/5xx leaves an
 * UNKNOWN record that is never retried automatically.
 */
export type SupplierQuoteSendResult =
  | { ok: true; detail: string; disposition?: "DELEGATED" }
  | { ok: false; detail: string; disposition?: "POLICY_BLOCKED" };

export async function sendSupplierQuoteRequest(supplierQuoteId: string): Promise<SupplierQuoteSendResult> {
  const { getSourcingPolicy } = await import("../unattended/policy");
  let policy: Awaited<ReturnType<typeof getSourcingPolicy>>;
  try {
    policy = await getSourcingPolicy();
  } catch {
    return { ok: false, disposition: "POLICY_BLOCKED", detail: "Could not verify sourcing settings. No RFQ was sent." };
  }
  if (policy) {
    if (policy.pausedAt) {
      return { ok: false, disposition: "POLICY_BLOCKED", detail: "Sourcing automation is paused. No RFQ was sent." };
    }
    const routedQuote = await db.supplierQuote.findUnique({
      where: { id: supplierQuoteId },
      select: { enquiryId: true, enquiryItem: { select: { enquiryId: true } } },
    });
    const routedEnquiryId = routedQuote?.enquiryId ?? routedQuote?.enquiryItem?.enquiryId ?? null;
    if (routedEnquiryId) {
      const { runUnattendedForEnquiry } = await import("../unattended/orchestrator");
      await runUnattendedForEnquiry(routedEnquiryId).catch(() => undefined);
      return { ok: true, disposition: "DELEGATED", detail: "Handed off to grouped sourcing. No email was sent for this individual draft." };
    }
    return { ok: false, detail: "Unattended sourcing policy is enabled; per-line RFQ sending is disabled." };
  }
  const quote = await db.supplierQuote.findUnique({
    where: { id: supplierQuoteId },
    include: { supplier: true, items: true },
  });
  if (!quote) return { ok: false, detail: "Supplier request not found." };
  const organizationId = await requireTenantId();
  if (quote.organizationId !== organizationId) return { ok: false, detail: "Supplier request not found." };
  const approval = await db.approval.findFirst({
    where: { type: "SUPPLIER_QUOTE_SEND", entityId: quote.id, status: "APPROVED" },
  });
  if (!approval) return { ok: false, detail: "This request has not been approved for sending." };
  if (quote.status === "RESPONDED") return { ok: true, detail: "The supplier already responded." };
  if (governorEnabled() && quote.status === "SENT") return { ok: true, detail: "This request was already sent." };
  let governorSource: Record<string, unknown> | null = null;
  let governorEnquiryId = quote.enquiryId;

  if (quote.kind === "NEGOTIATION_COUNTEROFFER") {
    if (!quote.sourceOfferId && !quote.sourceQuoteId) {
      // allow legacy
    }
    if (!quote.sourceQuoteId) {
      return { ok: false, detail: "This negotiation draft is not linked to a source supplier quote." };
    }
    const sourceQuote = await db.supplierQuote.findUnique({ where: { id: quote.sourceQuoteId } });
    if (!sourceQuote || sourceQuote.supplierId !== quote.supplierId || sourceQuote.enquiryItemId !== quote.enquiryItemId) {
      return { ok: false, detail: "The source supplier quote no longer matches the recipient and product." };
    }
    if (!["SENT", "RESPONDED"].includes(sourceQuote.status)) {
      return { ok: false, detail: "The source supplier quote is no longer current." };
    }
    if (!sourceQuote.providerThreadId && !sourceQuote.providerMessageId) {
      return { ok: false, detail: "The original supplier thread could not be confirmed." };
    }
    if (sourceQuote.providerThreadId !== quote.providerThreadId || sourceQuote.providerMessageId !== quote.providerMessageId) {
      return { ok: false, detail: "The supplier thread changed. Prepare a fresh negotiation draft." };
    }
    if (quote.enquiryItemId) {
      const newerOffer = await db.supplierOffer.findFirst({
        where: {
          enquiryItemId: quote.enquiryItemId,
          supplierId: quote.supplierId,
          createdAt: { gt: quote.createdAt },
        },
        select: { id: true },
      });
      if (newerOffer) {
        return { ok: false, detail: "The supplier quote was revised. Prepare a fresh negotiation draft." };
      }
    }
    if (governorEnabled() && quote.sourceOfferId) {
      const offer = await db.supplierOffer.findFirst({
        where: { id: quote.sourceOfferId, organizationId, supplierId: quote.supplierId, enquiryItemId: quote.enquiryItemId ?? undefined,
          quoteItem: { quoteId: sourceQuote.id } },
        select: { unitPrice: true, currency: true, paymentTerms: true, leadTimeDays: true },
      });
      if (!offer) return { ok: false, detail: "The supplier's original offer could not be verified; the counteroffer remains a draft." };
      governorSource = { currentSupplierOffer: offer, requestedNegotiationTerms: parseJson(quote.requestedTermsJson ?? "{}", {}) };
    }
    const { validateNegotiationDraft } = await import("./negotiations");
    const problems = validateNegotiationDraft(quote.subject ?? "", quote.messageBody ?? "");
    if (problems.length > 0) {
      return { ok: false, detail: problems.join(" ") };
    }
  }

  if (quote.enquiryItemId) {
    const current = await db.enquiryItem.findUnique({
      where: { id: quote.enquiryItemId },
      include: { enquiry: { select: { publicRef: true, requestedDeliveryTimeframe: true } } },
    });
    if (!current || !procurementReadiness(current).canRequest) {
      return { ok: false, detail: "The product requires clarification or source review before this RFQ can be sent." };
    }
    const [verified] = await currentInventoryCoverage([current]);
    if (quote.items.some((line) => line.quantity !== inventoryCoverage(verified).toSource ||
      procurementUnit(line.unit) !== procurementUnit(current.unit))) {
      return { ok: false, detail: "The demand quantity or unit changed. Prepare a fresh supplier request." };
    }
    if (governorEnabled() && (quote.kind !== "NEGOTIATION_COUNTEROFFER" || governorSource)) {
      governorEnquiryId = current.enquiryId;
      const industrial = parseIndustrialSpecJson(current.industrialSpecJson);
      governorSource = {
        ...governorSource,
        rfqReference: current.enquiry.publicRef,
        requiredDelivery: current.enquiry.requestedDeliveryTimeframe,
        lines: [{
          lineNo: current.lineNo, description: current.description,
          quantity: inventoryCoverage(verified).toSource, unit: procurementUnit(current.unit),
          size: current.size, material: current.material, grade: current.grade, pressureRating: current.pressureRating,
          schedule: current.schedule, standard: current.standard,
          technicalRequirements: industrial ? withoutPackageValveMetadata(industrial, current.description).attributes : null,
        }],
      };
    }
  }

  // Final gate before any provider call. This also protects drafts created
  // before the composer was fixed: contaminated or internally-worded messages
  // are blocked instead of being sent just because an approval exists.
  const finalCheck = validateSupplierRfqDraft({
    subject: quote.subject ?? "",
    body: quote.messageBody ?? "",
    items: quote.items.map((line) => ({
      description: line.description,
      quantity: line.quantity,
      unit: line.unit,
      missingFields: [],
      sourceRef: null,
    })),
  });
  const finalProblems = qualityProblems(finalCheck);
  if (finalProblems.length > 0) {
    await db.supplierQuote.update({
      where: { id: quote.id },
      data: { lastError: `Quality check blocked sending: ${finalProblems.join(" ")}`.slice(0, 600) },
    });
    await writeAudit({
      action: "supplier_quote.quality_blocked",
      entityType: "SupplierQuote",
      entityId: quote.id,
      actorLabel: "quality-validator",
      meta: { findings: finalCheck.filter((finding) => finding.severity === "error") },
    });
    return {
      ok: false,
      detail: `The supplier message failed its final quality check and was not sent: ${finalProblems.join(" ")}`,
    };
  }

  const guard = await supplierSendGuard(quote.supplierId);
  if (!guard.ok) return { ok: false, detail: guard.error ?? "Sending is blocked for this supplier." };

  const organization = await getCurrentOrganization();
  const subject = quote.subject ?? `Quotation request — ${organization?.name ?? "Procurement"}`;
  const body = quote.messageBody ?? "";
  const emailProvider = await activeEmailProvider();
  const whatsapp = quote.supplier.whatsapp ? await getWhatsAppCredentials() : null;
  const channel: "email" | "whatsapp" | null =
    quote.supplier.email && (emailProvider !== "none" || isDemoMode)
      ? "email"
      : quote.supplier.whatsapp && whatsapp
        ? "whatsapp"
        : null;
  if (!channel) {
    return {
      ok: false,
      detail:
        "No sending channel is configured. Connect a company email account or WhatsApp Business in Settings, or copy the message and send it yourself.",
    };
  }
  const recipient = (channel === "email" ? quote.supplier.email : quote.supplier.whatsapp) as string;
  let inReplyTo = quote.providerMessageId ?? undefined;
  if (quote.kind === "NEGOTIATION_COUNTEROFFER") {
    const payload = parseJson<{ subject?: string; body?: string; to?: string | null; sourceQuoteId?: string | null }>(approval.payloadJson, {});
    if (
      payload.sourceQuoteId !== quote.sourceQuoteId ||
      payload.subject !== (quote.subject ?? "") ||
      payload.body !== (quote.messageBody ?? "") ||
      (payload.to ?? null) !== recipient
    ) {
      return { ok: false, detail: "The approved draft or recipient changed. Request approval again." };
    }
    if (channel === "email" && emailProvider === "microsoft365" && quote.sourceQuoteId) {
      const supplierReply = await db.supplierEmailReply.findFirst({
        where: {
          organizationId,
          supplierQuoteId: quote.sourceQuoteId,
          supplierId: quote.supplierId,
          fromAddress: recipient.trim().toLowerCase(),
          provider: "MICROSOFT365",
          providerThreadId: quote.providerThreadId,
          matchingStatus: "MATCHED",
          reviewStatus: { not: "DISMISSED" },
          internetMessageId: { not: null },
        },
        orderBy: [{ receivedAt: "desc" }, { id: "desc" }],
        select: { internetMessageId: true },
      });
      const replyId = supplierReply?.internetMessageId?.trim().match(/^<?([^<>\s]+@[^<>\s]+)>?$/)?.[1];
      if (replyId) inReplyTo = `<${replyId}>`;
      if (!inReplyTo) return { ok: false, detail: "Wait for a matched Outlook reply before sending this counteroffer." };
    }
  }

  if (governorEnabled()) {
    const payload = parseJson<{ policy?: string; subject?: string; body?: string; to?: string | null }>(approval.payloadJson, {});
    const standing = payload.policy === "supplierAutoSendVerified";
    // SupplierQuote has no update timestamp. Compare the exact fields this
    // decision was based on; never hold or deliver a concurrently edited draft.
    const reviewed = {
      status: quote.status, subject: quote.subject, messageBody: quote.messageBody, channel: quote.channel,
      supplierId: quote.supplierId, enquiryItemId: quote.enquiryItemId, sourceQuoteId: quote.sourceQuoteId,
      sourceOfferId: quote.sourceOfferId, requestedTermsJson: quote.requestedTermsJson, token: quote.token,
    };
    const validStanding = !standing || (channel === "email" && quote.supplier.status === "ACTIVE" &&
      quote.supplier.identityStatus === "VERIFIED" && (await getOrgLimits()).supplierAutoSendVerified);
    const approvalMatches = (payload.subject == null || payload.subject === subject)
      && (payload.body == null || payload.body === body) && (payload.to == null || payload.to === recipient);
    const review = validStanding && approvalMatches
      ? await verifyOutboundDraft({
          enquiryId: governorEnquiryId ?? quote.id,
          kind: quote.kind === "NEGOTIATION_COUNTEROFFER" ? "NEGOTIATION" : "RFQ_INITIAL",
          subject, body, html: null, attachmentHashes: [], evidence: governorSource,
        })
      : { ok: false as const, reason: "The approved recipient, draft or standing permission changed." };
    if (!review.ok) {
      const detail = `${review.reason} Review the saved draft before retrying; no email was sent.`;
      await db.supplierQuote.updateMany({ where: { id: quote.id, ...reviewed }, data: { lastError: detail.slice(0, 500) } });
      await writeAudit({
        action: "supplier_quote.governor_hold", entityType: "SupplierQuote", entityId: quote.id,
        actorLabel: "governor", meta: { reason: review.reason, approvalId: approval.id },
      });
      return { ok: false, detail };
    }
    const [currentQuote, currentApproval, currentGuard] = await Promise.all([
      db.supplierQuote.findFirst({ where: { id: quote.id, ...reviewed }, select: { id: true } }),
      db.approval.findUnique({ where: { id: approval.id }, select: { status: true, payloadJson: true } }),
      supplierSendGuard(quote.supplierId),
    ]);
    if (!currentGuard.ok || !currentQuote || currentApproval?.status !== "APPROVED" || currentApproval.payloadJson !== approval.payloadJson ||
        (channel === "email" ? currentGuard.supplier?.email : currentGuard.supplier?.whatsapp) !== recipient) {
      return { ok: false, detail: "The draft, approval or supplier changed during verification. Nothing was sent." };
    }
  }

  // Reserve the one permitted negotiation round at the purchase-and-supplier
  // level before any simulated or real delivery happens. A worker that resumes
  // after an interruption may find the quote already SENDING; in that case the
  // round is already reserved by this quote and no re-reservation is needed.
  if (quote.kind === "NEGOTIATION_COUNTEROFFER" && quote.status !== "SENDING" && quote.status !== "SENT") {
    let reserved: boolean | null = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        reserved = await db.$transaction(
          async (tx) => {
            const competing = await tx.supplierQuote.count({
              where: {
                organizationId,
                kind: "NEGOTIATION_COUNTEROFFER",
                supplierId: quote.supplierId,
                enquiryItemId: quote.enquiryItemId ?? undefined,
                status: { in: ["SENDING", "SENT", "RESPONDED"] },
                id: { not: quote.id },
              },
            });
            if (competing >= 1) return false;
            const updated = await tx.supplierQuote.updateMany({
              where: { id: quote.id, status: { in: ["DRAFT", "AWAITING_APPROVAL"] } },
              data: { status: "SENDING" },
            });
            return updated.count === 1;
          },
          { isolationLevel: "Serializable" },
        );
        break;
      } catch (error: unknown) {
        if ((error as { code?: string })?.code === "P2034" && attempt < 2) continue;
        throw error;
      }
    }
    if (reserved === null) throw new Error("Negotiation round reservation failed.");
    if (!reserved) {
      return { ok: false, detail: "A negotiation round has already been completed for this supplier and purchase." };
    }
  }

  const limitedApproval = approval;

  const result = await sendOutboundOnce(
    {
      operationKey: outboundOperationKey(["supplier-rfq", quote.id]),
      kind: "SUPPLIER_RFQ",
      channel: channel.toUpperCase(),
      recipient,
      subject,
      body,
      relatedType: "SupplierQuote",
      relatedId: quote.id,
      metadata: { approvalId: limitedApproval.id, supplierId: quote.supplierId },
    },
    async () => {
      // Demo mode never reaches a provider, but it still records a durable SENT
      // row so repeated clicks and retries cannot create duplicate simulations.
      if (isDemoMode) {
        return {
          outcome: "SENT",
          simulated: true,
          providerMessageId: "demo-simulated",
          detail: "Demo simulation: recorded as sent. No supplier message was transmitted.",
        };
      }
      if (channel === "email") {
        const sent = await sendEmail({ to: recipient, subject, text: body, threadId: quote.providerThreadId ?? undefined, inReplyTo, references: inReplyTo, mailboxRole: "PROCUREMENT" });
        if (sent.ok) {
          if (sent.simulated) {
            return {
              outcome: "SENT",
              simulated: true,
              providerMessageId: "demo-simulated",
              detail: "Demo simulation: recorded as sent. No supplier message was transmitted.",
            };
          }
          return {
            outcome: "SENT",
            providerMessageId: sent.providerIds?.messageId ?? null,
            providerThreadId: sent.providerIds?.threadId ?? null,
            detail: `Sent to ${recipient}.`,
          };
        }
        return sent.uncertain
          ? { outcome: "UNKNOWN", error: sent.error }
          : { outcome: "FAILED_SAFE", error: sent.error };
      }
      const sent = await sendWhatsAppText(recipient, body);
      if (sent.ok) {
        return {
          outcome: "SENT",
          simulated: sent.simulated,
          providerMessageId: sent.messageId ?? null,
          detail: sent.detail,
        };
      }
      return sent.uncertain
        ? { outcome: "UNKNOWN", error: sent.detail }
        : { outcome: "FAILED_SAFE", error: sent.detail };
    },
  );

  if (result.status === "SENT" || result.status === "ALREADY_SENT") {
    await rawDb.supplierQuote.update({
      where: { id: quote.id, organizationId },
      data: {
        status: "SENT",
        sentAt: quote.sentAt ?? new Date(),
        sentTo: recipient,
        providerMessageId: result.providerMessageId ?? quote.providerMessageId,
        providerThreadId: result.providerThreadId ?? quote.providerThreadId,
        channel,
        lastError: null,
      },
    });
    await db.supplier.update({ where: { id: quote.supplierId }, data: { lastQuotedAt: new Date() } });
    if (result.status === "ALREADY_SENT") {
      return { ok: true, detail: "Already sent earlier; no duplicate message was transmitted." };
    }
    await writeAudit({
      actorLabel: result.simulated ? "demo-simulation" : "system",
      action: result.simulated ? "supplier_quote.simulated_sent" : "supplier_quote.sent",
      entityType: "SupplierQuote",
      entityId: quote.id,
      meta: { channel, to: recipient, outboundId: result.messageId ?? null },
    });
    return {
      ok: true,
      detail: result.simulated
        ? "Demo simulation: recorded as sent. No supplier message was transmitted."
        : (result.detail || `Sent to ${recipient}.`),
    };
  }

  await rawDb.supplierQuote.update({
    where: { id: quote.id, organizationId },
    data: {
      ...(quote.kind === "NEGOTIATION_COUNTEROFFER" ? { status: "DRAFT" } : {}),
      lastError: result.detail.slice(0, 600),
    },
  });
  await writeAudit({
    action:
      result.status === "UNCERTAIN" || result.status === "IN_PROGRESS"
        ? "supplier_quote.send_uncertain"
        : "supplier_quote.send_failed",
    entityType: "SupplierQuote",
    entityId: quote.id,
    actorLabel: "system",
    meta: { channel, to: recipient, status: result.status, detail: result.detail },
  });
  return { ok: false, detail: result.detail };
}
/**
 * Sends one approved reminder for an unanswered RFQ.
 *
 * A reminder is an external business message, so it requires its own APPROVED
 * approval row for the exact next reminder round. The scheduled reminder job
 * only creates that pending approval; it never sends on its own.
 */
export async function sendSupplierReminder(supplierQuoteId: string): Promise<{ ok: boolean; detail: string }> {
  const { hasUnattendedPolicy } = await import("../unattended/policy");
  if (await hasUnattendedPolicy().catch(() => false)) {
    const routedQuote = await db.supplierQuote.findUnique({
      where: { id: supplierQuoteId },
      select: { enquiryId: true, enquiryItem: { select: { enquiryId: true } } },
    });
    const routedEnquiryId = routedQuote?.enquiryId ?? routedQuote?.enquiryItem?.enquiryId ?? null;
    if (routedEnquiryId) {
      const { queueRemindersForEnquiry } = await import("../unattended/orchestrator");
      const sent = await queueRemindersForEnquiry(routedEnquiryId).catch(() => 0);
      return { ok: true, detail: `Unattended sourcing reminder pass completed (${sent} queued/sent).` };
    }
    return { ok: false, detail: "Unattended sourcing policy is enabled; per-line reminders are disabled." };
  }
  const quote = await db.supplierQuote.findUnique({
    where: { id: supplierQuoteId },
    include: { supplier: true },
  });
  if (!quote) return { ok: false, detail: "Supplier request not found." };
  if (quote.status !== "SENT" || !quote.sentAt) return { ok: false, detail: "Only a sent, unanswered request can be reminded." };
  if (quote.reminderCount >= env.SUPPLIER_REMINDER_MAX) return { ok: false, detail: "The reminder limit for this request has been reached." };

  const approval = await db.approval.findFirst({
    where: { type: "SUPPLIER_REMINDER", entityId: quote.id, status: "APPROVED" },
    orderBy: { decidedAt: "desc" },
  });
  if (!approval) {
    return {
      ok: false,
      detail: "A supplier reminder requires owner approval. No reminder was sent; request approval first.",
    };
  }
  const approvedRound = Number(parseJson<{ round?: number }>(approval.payloadJson, {}).round ?? 0);
  const nextRound = quote.reminderCount + 1;
  if (approvedRound !== nextRound) {
    return {
      ok: false,
      detail: `The approved reminder is for round ${approvedRound || "unknown"}, not round ${nextRound}. No reminder was sent.`,
    };
  }

  const guard = await supplierSendGuard(quote.supplierId);
  if (!guard.ok) return { ok: false, detail: guard.error ?? "Sending is blocked for this supplier." };

  const organization = await getCurrentOrganization();
  const subject = `Reminder: ${quote.subject ?? `Quotation request — ${organization?.name ?? "Procurement"}`}`;
  const body = [
    `Dear ${quote.supplier.name},`,
    "",
    "This is a polite reminder for the quotation request below. If you have already replied, please ignore this message.",
    "",
    quote.messageBody ?? "",
    "",
    "Thank you,",
    `Procurement — ${organization?.name ?? "Procurement"}`,
  ].join("\n");
  const emailProvider = await activeEmailProvider();
  const whatsapp = quote.supplier.whatsapp ? await getWhatsAppCredentials() : null;
  const channel: "email" | "whatsapp" | null =
    quote.supplier.email && (emailProvider !== "none" || isDemoMode)
      ? "email"
      : quote.supplier.whatsapp && whatsapp
        ? "whatsapp"
        : null;
  if (!channel) return { ok: false, detail: "No sending channel is configured for this reminder." };
  const recipient = (channel === "email" ? quote.supplier.email : quote.supplier.whatsapp) as string;

  const result = await sendOutboundOnce(
    {
      operationKey: outboundOperationKey(["supplier-reminder", quote.id, nextRound]),
      kind: "SUPPLIER_REMINDER",
      channel: channel.toUpperCase(),
      recipient,
      subject,
      body,
      relatedType: "SupplierQuote",
      relatedId: quote.id,
      metadata: { approvalId: approval.id, round: nextRound, supplierId: quote.supplierId },
    },
    async () => {
      if (isDemoMode) {
        return {
          outcome: "SENT",
          simulated: true,
          providerMessageId: "demo-simulated",
          detail: "Demo simulation: reminder recorded, not transmitted.",
        };
      }
      if (channel === "email") {
        const sent = await sendEmail({ to: recipient, subject, text: body, threadId: quote.providerThreadId ?? undefined, inReplyTo: quote.providerMessageId ?? undefined, references: quote.providerMessageId ?? undefined, mailboxRole: "PROCUREMENT" });
        if (sent.ok) {
          return {
            outcome: "SENT",
            simulated: sent.simulated,
            providerMessageId: sent.providerIds?.messageId ?? null,
            providerThreadId: sent.providerIds?.threadId ?? null,
            detail: sent.simulated ? "Demo simulation: reminder recorded, not transmitted." : "Reminder sent.",
          };
        }
        return sent.uncertain
          ? { outcome: "UNKNOWN", error: sent.error }
          : { outcome: "FAILED_SAFE", error: sent.error };
      }
      const sent = await sendWhatsAppText(recipient, body);
      if (sent.ok) {
        return {
          outcome: "SENT",
          simulated: sent.simulated,
          providerMessageId: sent.messageId ?? null,
          detail: sent.detail,
        };
      }
      return sent.uncertain
        ? { outcome: "UNKNOWN", error: sent.detail }
        : { outcome: "FAILED_SAFE", error: sent.detail };
    },
  );

  if (result.status === "SENT" || result.status === "ALREADY_SENT") {
    if (result.status === "SENT") {
      await db.supplierQuote.update({
        where: { id: quote.id },
        data: {
          reminderSentAt: new Date(),
          reminderCount: { increment: 1 },
          lastError: null,
        },
      });
    }
    await writeAudit({
      actorLabel: result.simulated ? "demo-simulation" : result.status === "ALREADY_SENT" ? "system" : "system",
      action: result.simulated ? "supplier_quote.reminder_simulated" : "supplier_quote.reminder_sent",
      entityType: "SupplierQuote",
      entityId: quote.id,
      meta: { supplier: quote.supplier.name, channel, to: recipient, round: nextRound, outboundId: result.messageId ?? null },
    });
    return {
      ok: true,
      detail:
        result.status === "ALREADY_SENT"
          ? "This reminder was already sent; no duplicate message was transmitted."
          : result.simulated
            ? "Demo simulation: reminder recorded, not transmitted."
            : "Reminder sent.",
    };
  }

  await db.supplierQuote.update({
    where: { id: quote.id },
    data: { lastError: result.detail.slice(0, 600) },
  });
  await writeAudit({
    action: "supplier_quote.reminder_failed",
    entityType: "SupplierQuote",
    entityId: quote.id,
    actorLabel: "system",
    meta: { channel, to: recipient, round: nextRound, status: result.status, detail: result.detail },
  });
  return { ok: false, detail: result.detail };
}

export type SupplierResponseInput = {
  token: string;
  unitPrice: number;
  currency: string;
  offeredDescription?: string | null;
  size?: string | null;
  material?: string | null;
  grade?: string | null;
  pressureRating?: string | null;
  standard?: string | null;
  fastenerType?: string | null;
  threadSeries?: string | null;
  pitchMm?: number | null;
  lengthMm?: number | null;
  propertyClass?: string | null;
  finish?: string | null;
  moq?: number | null;
  quantityAvailable?: number | null;
  leadTimeDays?: number | null;
  /** "DELIVERED" means the unit price already includes delivery. */
  priceBasis?: "DELIVERED" | "EX_WORKS" | null;
  shippingCost?: number | null;
  otherCharges?: number | null;
  taxes?: number | null;
  deliveryLocation?: string | null;
  paymentTerms?: string | null;
  validityDays?: number | null;
  availability?: string | null;
  notes?: string | null;
};

/** Server-side validation for the public supplier form. Never trust the browser. */
export function validateSupplierResponse(input: SupplierResponseInput): string | null {
  if (!input.token) return "This link is not valid.";
  if (!Number.isFinite(input.unitPrice) || input.unitPrice <= 0) return "Enter a valid unit price.";
  if (!/^[A-Z]{3}$/.test(input.currency.toUpperCase())) return "Use a three-letter currency such as AED.";
  for (const [label, value] of [
    ["Minimum order quantity", input.moq],
    ["Available quantity", input.quantityAvailable],
    ["Shipping charges", input.shippingCost],
    ["Other charges", input.otherCharges],
    ["Taxes", input.taxes],
    ["Lead time", input.leadTimeDays],
  ] as const) {
    if (value != null && (!Number.isFinite(value) || value < 0)) return `${label} must be a number of zero or more.`;
  }
  if (input.priceBasis === "DELIVERED" && input.shippingCost != null && input.shippingCost > 0) {
    return "Delivery is included, but a separate shipping charge was entered. Correct the delivery basis or the charge.";
  }
  if (input.validityDays != null && (!Number.isInteger(input.validityDays) || input.validityDays < 1 || input.validityDays > 365)) {
    return "Quote validity must be between 1 and 365 days.";
  }
  return null;
}

/**
 * Supplier submits a quote via the public form; an offer is created for comparison.
 *
 * A submitted price does not prove technical equivalence: the match is recomputed
 * from the specs the supplier states, and the offer stays UNVERIFIED until the
 * owner reviews it. Missing costs stay missing so the landed cost is not faked.
 */
export async function recordSupplierResponse(
  input: SupplierResponseInput,
): Promise<{ ok: true; matchStatus: string } | { ok: false; error: string }> {
  const problem = validateSupplierResponse(input);
  if (problem) return { ok: false, error: problem };

  const quote = await db.supplierQuote.findUnique({
    where: { token: input.token },
    include: { supplier: true, items: { include: { quote: true } } },
  });
  if (!quote) return { ok: false, error: "This link is not valid." };
  if (quote.expiresAt.getTime() < Date.now()) return { ok: false, error: "This quotation link has expired." };
  if (quote.status === "RESPONDED") return { ok: false, error: "A response was already submitted for this request." };

  if (quote.items.length > 1) return { ok: false, error: "Reply to the RFQ email with a separate price for each line." };
  const item = quote.items[0];
  if (!item || !quote.enquiryItemId) return { ok: false, error: "The request is incomplete." };

  const requested = await db.enquiryItem.findUnique({ where: { id: quote.enquiryItemId } });
  if (!requested) return { ok: false, error: "The request is incomplete." };

  const offeredDescription = input.offeredDescription?.trim() || "";
  const offeredSpec = parseFastenerSpec({
    description: offeredDescription,
    size: input.size ?? null,
    material: input.material ?? null,
    grade: input.grade ?? null,
    standard: input.standard ?? null,
  });
  // Supplier-entered structured fields take precedence over text extraction.
  if (input.fastenerType) offeredSpec.type = input.fastenerType as typeof offeredSpec.type;
  if (input.threadSeries) offeredSpec.threadSeries = input.threadSeries as typeof offeredSpec.threadSeries;
  if (input.pitchMm != null) offeredSpec.pitchMm = input.pitchMm;
  if (input.lengthMm != null) offeredSpec.lengthMm = input.lengthMm;
  if (input.propertyClass) offeredSpec.propertyClass = input.propertyClass;
  if (input.finish) offeredSpec.finish = input.finish as typeof offeredSpec.finish;

  const requestedIndustrial = parseIndustrialSpecJson(requested.industrialSpecJson);
  const offeredIndustrial = requestedIndustrial
    ? industrialSpecFromFields(
        requestedIndustrial.category,
        {
          description: offeredDescription,
          size: input.size ?? null,
          material: input.material ?? null,
          grade: input.grade ?? null,
          pressureRating: input.pressureRating ?? null,
          standard: input.standard ?? null,
        },
        { source: "SUPPLIER_CONFIRMED" },
      )
    : null;

  const equivalences = await db.materialEquivalence.findMany({
    where: { isActive: true },
    select: { requestedMaterial: true, offeredMaterial: true, requestedGrade: true, offeredGrade: true, reason: true },
  });

  const match = matchProduct(
    {
      description: requested.description,
      category: requested.category,
      brand: requested.brand,
      size: requested.size,
      material: requested.material,
      grade: requested.grade,
      pressureRating: requested.pressureRating,
      schedule: requested.schedule,
      standard: requested.standard,
      fastenerSpec: parseFastenerSpecJson(requested.fastenerSpecJson),
      industrialSpec: requestedIndustrial,
    },
    {
      description: offeredDescription,
      size: input.size ?? null,
      material: input.material ?? null,
      grade: input.grade ?? null,
      pressureRating: input.pressureRating ?? null,
      standard: input.standard ?? null,
      fastenerSpec: offeredSpec,
      industrialSpec: offeredIndustrial,
    },
    { strictStandard: Boolean(requested.standard), equivalences },
  );

  const validityDate =
    input.validityDays && input.validityDays > 0
      ? new Date(Date.now() + input.validityDays * 24 * 60 * 60 * 1000)
      : null;
  // A supplier who states a delivered price is not asked for a separate
  // freight line: the price already covers it. An ex-works quote keeps an
  // unstated freight line genuinely unknown.
  const delivered = input.priceBasis === "DELIVERED";

  // A counteroffer response or a second reply from the same supplier is a
  // revision, not an independent benchmark. The earlier offer is linked so the
  // revision chain stays visible.
    // Only a prior written supplier quote makes this form submission a revision.
  // Catalogue listings and sourcing results from the same supplier are not
  // written quotes, so they must not relabel the first reply as a revision.
  const earlierOffer = await db.supplierOffer.findFirst({
    where: {
      enquiryItemId: quote.enquiryItemId,
      supplierId: quote.supplierId,
      sourceType: { notIn: ["INTERNAL_DB", "INTERNAL_SUPPLIER_RECORD", "INTERNAL", "PUBLIC_WEB", "MARKETPLACE", "SEARCH_RESULT", "PAGE", "SEARCH_SNIPPET"] },
    },
    orderBy: { createdAt: "asc" },
    select: { id: true },
  });
  const provenance = classifyOfferProvenance({
    offerSource: "INDEPENDENT",
    supplierId: quote.supplierId,
    supplierName: quote.supplier.name,
    parentOfferId: quote.sourceOfferId ?? null,
    hasEarlierSupplierOffer: Boolean(quote.kind === "NEGOTIATION_COUNTEROFFER" || quote.sourceQuoteId || earlierOffer),
    quoteKind: quote.kind,
  });
  const parentOfferId =
    quote.sourceOfferId ?? (provenance === "SAME_SUPPLIER_REVISION" ? earlierOffer?.id ?? null : null);

  const offer = await db.supplierOffer.create({
    data: {
      enquiryItemId: quote.enquiryItemId,
      supplierId: quote.supplierId,
      supplierName: quote.supplier.name,
      productTitle: offeredDescription || "Supplier price (offered product not stated)",
      matchStatus: match.status,
      unitPrice: input.unitPrice,
      currency: input.currency.toUpperCase(),
      quantityAvailable: input.quantityAvailable ?? null,
      moq: input.moq ?? null,
      shippingCost: delivered ? input.shippingCost ?? 0 : input.shippingCost ?? null,
      otherCharges: input.otherCharges ?? null,
      taxes: input.taxes ?? null,
      leadTimeDays: input.leadTimeDays != null ? Math.round(input.leadTimeDays) : null,
      deliveryLocation: input.deliveryLocation ?? null,
      paymentTerms: input.paymentTerms ?? null,
      validityDate,
      status: "QUOTE_RECEIVED",
      sourceType: "SUPPLIER_QUOTE",
      offerSource: offerSourceFor(provenance),
      quotedAt: new Date(),
      quoteRef: quote.id,
      offeredSpecJson: stringifyJson(offeredSpec),
      // A supplier form submission is evidence of a price, not proof of equivalence.
      verificationStatus: "UNVERIFIED",
      evidenceJson: stringifyJson({
        submittedBySupplier: true,
        provenance,
        provenanceLabel: OFFER_PROVENANCE_LABELS[provenance],
        revisedFromOfferId: parentOfferId,
        receivedAt: new Date().toISOString(),
        availability: input.availability ?? null,
        notes: input.notes ?? null,
        priceBasis: input.priceBasis ?? null,
        statedSpecs: {
          description: offeredDescription || null,
          size: input.size ?? null,
          material: input.material ?? null,
          grade: input.grade ?? null,
          pressureRating: input.pressureRating ?? null,
          standard: input.standard ?? null,
        },
        match: { status: match.status, reasons: match.reasons ?? [], mismatches: match.mismatches ?? [] },
      }),
      quoteItemId: item.id,
      parentOfferId,
    },
  });

  await db.supplierQuote.update({
    where: { id: quote.id },
    data: {
      status: "RESPONDED",
      respondedAt: new Date(),
      responseNote: input.notes ?? null,
    },
  });
  await db.supplierQuoteItem.update({
    where: { id: item.id },
    data: {
      unitPrice: input.unitPrice,
      currency: input.currency.toUpperCase(),
      moq: input.moq ?? null,
      leadTimeDays: input.leadTimeDays != null ? Math.round(input.leadTimeDays) : null,
      shippingCost: delivered ? input.shippingCost ?? 0 : input.shippingCost ?? null,
      otherCharges: input.otherCharges ?? null,
      taxes: input.taxes ?? null,
      validityDate,
      notes: input.notes ?? null,
    },
  });

  const { recomputeOffersForItem } = await import("../costing/evaluate");
  await recomputeOffersForItem(quote.enquiryItemId);
  await db.enquiryItem.update({ where: { id: quote.enquiryItemId }, data: { sourcingStatus: "RESULTS_READY" } });

  const { ensureSourcingApproval } = await import("./approvals");
  await ensureSourcingApproval(quote.enquiryItemId);
  await db.auditLog.create({
    data: {
      action: "supplier_quote.responded",
      entityType: "SupplierQuote",
      entityId: quote.id,
      actorLabel: "supplier",
      metaJson: stringifyJson({
        offerId: offer.id,
        unitPrice: input.unitPrice,
        currency: input.currency.toUpperCase(),
        matchStatus: match.status,
      }),
    },
  });

  return { ok: true, matchStatus: match.status };
}
