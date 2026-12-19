"use server";

import { revalidateOrgPath } from "@/lib/revalidate";
import { redirect } from "next/navigation";
import { db } from "@/lib/db";
import { authorizeOwner } from "@/lib/auth";
import { writeAudit } from "@/lib/audit";
import { env } from "@/lib/env";
import { stringifyJson } from "@/lib/json";
import { sendSupplierQuoteRequest } from "@/lib/workflow/supplierQuotes";
import { supplierSendGuard } from "@/lib/suppliers/sendGuard";
import { validateSupplierRfqDraft } from "@/lib/outbound/supplierRfq";

/**
 * Owner edit of a supplier-facing draft. The original customer request is
 * untouched; only the outbound subject/body are edited, and the quality report
 * is recomputed so a saved edit cannot silently bypass validation.
 */
export async function updateSupplierDraftAction(formData: FormData) {
  const user = await authorizeOwner();
  if (!user) redirect("/login");

  const quoteId = String(formData.get("quoteId") ?? "");
  const subject = String(formData.get("subject") ?? "").trim().slice(0, 180);
  const body = String(formData.get("body") ?? "").trim().slice(0, 12_000);
  if (!quoteId || !subject || !body) {
    redirect(`/suppliers/outreach/${quoteId}?error=Subject+and+message+are+required`);
  }

  const quote = await db.supplierQuote.findFirst({
    where: { id: quoteId, status: "DRAFT", organizationId: user.organizationId },
    include: { items: true },
  });
  if (!quote) {
    redirect("/suppliers/outreach?error=That+draft+is+no+longer+waiting+for+review");
  }

  const findings = validateSupplierRfqDraft({
    subject,
    body,
    items: quote.items.map((line) => ({
      description: line.description,
      quantity: line.quantity,
      unit: line.unit,
      missingFields: [],
    })),
  });
  const blocking = findings.filter((finding) => finding.severity === "error");

  await db.supplierQuote.update({
    where: { id: quote.id },
    data: {
      subject,
      messageBody: body,
      draftQualityJson: stringifyJson({
        ok: blocking.length === 0,
        checkedAt: new Date().toISOString(),
        findings,
        editedByOwner: true,
      }),
      lastError:
        blocking.length > 0
          ? `Quality check: ${blocking.map((finding) => finding.message).join(" ").slice(0, 560)}`
          : null,
    },
  });
  await writeAudit({
    actorId: user.id,
    actorLabel: user.name,
    action: "supplier_quote.draft_edited",
    entityType: "SupplierQuote",
    entityId: quote.id,
    meta: { blocking: blocking.length, findings: findings.length },
  });
  revalidateOrgPath(user.organizationId, "/suppliers/outreach");
  revalidateOrgPath(user.organizationId, `/suppliers/outreach/${quote.id}`);
  redirect(`/suppliers/outreach/${quote.id}?saved=1`);
}

/**
 * Batch approval is still an explicit owner decision for each supplier message.
 * One click creates a durable APPROVED approval row per quote, then uses the
 * normal guarded sender. A blocked/excluded supplier or a daily cap stops that
 * message without affecting the rest of the batch.
 */
export async function approveSupplierDraftsAction(formData: FormData) {
  const user = await authorizeOwner();
  if (!user) redirect("/login");

  const ids = [...new Set(formData.getAll("quoteIds").map(String).filter(Boolean))].slice(
    0,
    env.SUPPLIER_DAILY_SEND_LIMIT,
  );
  if (ids.length === 0) redirect("/suppliers/outreach?error=Choose+at+least+one+draft");

  let sent = 0;
  let delegated = 0;
  const failures: string[] = [];

  for (const quoteId of ids) {
    const quote = await db.supplierQuote.findUnique({
      where: { id: quoteId },
      include: { supplier: { select: { name: true } } },
    });
    if (!quote || quote.status !== "DRAFT" || quote.organizationId !== user.organizationId) {
      failures.push("A selected draft is no longer waiting.");
      continue;
    }

    const guard = await supplierSendGuard(quote.supplierId);
    if (!guard.ok) {
      failures.push(`${quote.supplier.name}: ${guard.error ?? "sending is blocked"}`);
      await db.supplierQuote.update({
        where: { id: quote.id },
        data: { lastError: guard.error ?? "Sending is blocked." },
      });
      continue;
    }

    const approval = await db.approval.create({
      data: {
        type: "SUPPLIER_QUOTE_SEND",
        entityType: "SupplierQuote",
        entityId: quote.id,
        enquiryId: quote.enquiryItemId
          ? (await db.enquiryItem.findUnique({ where: { id: quote.enquiryItemId }, select: { enquiryId: true } }))?.enquiryId ?? null
          : null,
        status: "APPROVED",
        requestedBy: quote.subject ? "draft queue" : "draft queue",
        decidedById: user.id,
        decidedAt: new Date(),
        reason: "Approved as part of the owner's batch draft review.",
        payloadJson: stringifyJson({
          supplier: quote.supplier.name,
                     subject: quote.subject,
           body: quote.messageBody ?? null,
           to: quote.sentTo ?? null,
           sourceQuoteId: (quote as { sourceQuoteId?: string | null }).sourceQuoteId ?? null,
          batch: true,
          approvedBy: user.name,
        }),
      },
    });

    const result = await sendSupplierQuoteRequest(quote.id);
    if (result.disposition === "DELEGATED") {
      delegated += 1;
      await writeAudit({
        actorId: user.id,
        actorLabel: user.name,
        action: "supplier_quote.batch_delegated",
        entityType: "SupplierQuote",
        entityId: quote.id,
        meta: { supplier: quote.supplier.name, approvalId: approval.id },
      });
    } else if (result.ok) {
      sent += 1;
      await writeAudit({
        actorId: user.id,
        actorLabel: user.name,
        action: "supplier_quote.batch_sent",
        entityType: "SupplierQuote",
        entityId: quote.id,
        meta: { supplier: quote.supplier.name, approvalId: approval.id },
      });
    } else {
      await db.approval.update({
        where: { id: approval.id },
        data: { status: "CANCELLED", reason: result.detail.slice(0, 500) },
      });
      await db.supplierQuote.update({ where: { id: quote.id }, data: { lastError: result.detail.slice(0, 500) } });
      failures.push(`${quote.supplier.name}: ${result.detail}`);
    }
  }

  revalidateOrgPath(user.organizationId, "/suppliers/outreach");
  revalidateOrgPath(user.organizationId, "/suppliers");
  const query = new URLSearchParams();
  if (sent) query.set("sent", String(sent));
  if (delegated) query.set("delegated", String(delegated));
  if (failures.length) query.set("error", failures.join(" · ").slice(0, 700));
  redirect(`/suppliers/outreach?${query.toString()}`);
}


export async function createNegotiationDraftAction(formData: FormData) {
  const user = await authorizeOwner();
  if (!user) redirect("/login");

  const sourceQuoteId = String(formData.get("sourceQuoteId") ?? "").trim();
  const concession = String(formData.get("concession") ?? "PRICE").trim() as "PRICE" | "DELIVERY" | "PAYMENT_TERMS";
  const targetPriceRaw = String(formData.get("targetPrice") ?? "").trim();
  const targetPrice = targetPriceRaw ? Number(targetPriceRaw) : null;
  const targetCurrency = String(formData.get("targetCurrency") ?? "").trim() || null;
  const targetDeliveryRaw = String(formData.get("targetDeliveryDays") ?? "").trim();
  const targetDeliveryDays = targetDeliveryRaw ? Number(targetDeliveryRaw) : null;
  const targetPaymentTerms = String(formData.get("targetPaymentTerms") ?? "").trim() || null;

  if (!sourceQuoteId) {
    redirect("/suppliers/negotiations?error=Choose+a+supplier+quote");
  }

  const { createNegotiationCounteroffer } = await import("@/lib/workflow/negotiations");
  const result = await createNegotiationCounteroffer({
    sourceQuoteId,
    concession,
    targetPrice: Number.isFinite(targetPrice as number) ? targetPrice : null,
    targetCurrency,
    targetDeliveryDays: Number.isFinite(targetDeliveryDays as number) ? targetDeliveryDays : null,
    targetPaymentTerms,
    userId: user.id,
    actorLabel: user.name,
  });

  if (!result.ok) {
    redirect(`/suppliers/negotiations?error=${encodeURIComponent(result.error)}`);
  }

  revalidateOrgPath(user.organizationId, "/suppliers/outreach");
  redirect(`/suppliers/outreach/${result.quoteId}`);
}
