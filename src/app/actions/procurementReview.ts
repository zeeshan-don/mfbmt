"use server";

import { revalidatePath } from "next/cache";
import { db } from "@/lib/db";
import { requirePermission, requireUser } from "@/lib/auth";
import { requireTenantId } from "@/lib/tenant";
import { enqueueJob } from "@/lib/workflow/jobs";
import { JOB_TYPES } from "@/lib/constants";
import { recordBuyerOffer, confirmBuyerOffer, compareOffers, ensureComparison, applyComparisonResult, createFindingIfThreshold } from "@/lib/procurement/review";

export async function recordBuyerOfferAction(formData: FormData) {
  await requirePermission("enquiries.view");
  const orgId = await requireTenantId();
  const enquiryId = String(formData.get("enquiryId") || "");
  const supplierName = String(formData.get("supplierName") || "").trim();
  if (!enquiryId || !supplierName) return;

  const enquiry = await db.enquiry.findFirst({ where: { id: enquiryId, organizationId: orgId } });
  if (!enquiry) return;

  const requestedItemId = String(formData.get("enquiryItemId") || "").trim();
  let enquiryItemId = requestedItemId
    ? (await db.enquiryItem.findFirst({ where: { id: requestedItemId, enquiryId, organizationId: orgId } }))?.id ?? null
    : null;
  // When the buyer records an offer against a purchase with a single line,
  // link that line automatically so verbal confirmation can target it. Hold
  // the request when several lines remain plausible.
  if (!enquiryItemId) {
    const candidateItems = await db.enquiryItem.findMany({
      where: { enquiryId, organizationId: orgId, retiredAt: null },
      select: { id: true },
    });
    if (candidateItems.length === 1) enquiryItemId = candidateItems[0].id;
  }

  const verbal = formData.get("verbal") === "on";
  const priceBasis = String(formData.get("priceBasis") || "").trim() || null;
  const offer = await recordBuyerOffer({
    enquiryId,
    enquiryItemId,
    supplierName,
    scope: String(formData.get("scope") || "") || null,
    quantity: formData.get("quantity") ? Number(formData.get("quantity")) : null,
    quantityUnit: String(formData.get("quantityUnit") || "") || null,
    price: formData.get("price") ? Number(formData.get("price")) : null,
    currency: String(formData.get("currency") || "") || null,
    verbal,
    source: String(formData.get("source") || "").trim() || (verbal ? "VERBAL" : "BUYER"),
    terms: { paymentTerms: formData.get("paymentTerms") || undefined, leadTime: formData.get("leadTime") || undefined, priceBasis: priceBasis || undefined },
    evidence: { note: formData.get("evidence") || undefined, correspondence: formData.get("correspondence") || undefined },
  });
  // If an eligible, independently sourced offer exists for the same purchase
  // line, ensure comparison. Verbal offers that are still awaiting written
  // confirmation cannot produce an approvable package.
  const independent = await db.supplierOffer.findFirst({
    where: {
      organizationId: orgId,
      ...(enquiryItemId ? { enquiryItemId } : { enquiryItem: { enquiryId } }),
      offerSource: "INDEPENDENT",
      isEligible: true,
    },
    orderBy: { createdAt: "desc" },
  });
  if (!offer.awaitingConfirmation && independent && offer.price != null && independent.unitPrice != null) {
    let indEvidence: Record<string, unknown> = {};
    try { indEvidence = JSON.parse(independent.evidenceJson || "{}"); } catch { indEvidence = {}; }
    const item = enquiryItemId ? await db.enquiryItem.findUnique({ where: { id: enquiryItemId } }) : null;
    const cmp = await ensureComparison({
      organizationId: orgId,
      enquiryId,
      enquiryItemId: enquiryItemId ?? independent.enquiryItemId ?? null,
      buyerOfferId: offer.id,
      independentOfferId: independent.id,
    });
    const result = compareOffers(
      {
        price: offer.price,
        currency: offer.currency,
        quantity: offer.quantity,
        quantityUnit: offer.quantityUnit,
        scope: offer.scope,
        priceBasis: priceBasis,
        terms: JSON.parse(offer.termsJson || "{}"),
      },
      {
        price: independent.unitPrice,
        currency: independent.currency,
        quantity: independent.procurementQuantity ?? independent.quantityAvailable,
        quantityUnit: item?.unit ?? null,
        scope: independent.productTitle,
        priceBasis: (indEvidence.priceBasis as string | null | undefined) ?? null,
        terms: {},
      },
    );
    await applyComparisonResult(cmp.id, result);
    if (result.status === "COMPARABLE") {
      await createFindingIfThreshold({
        comparisonId: cmp.id,
        organizationId: orgId,
        thresholdAmount: 1000,
        thresholdPct: 10,
        buyerPrice: offer.price,
        independentPrice: independent.unitPrice,
        currency: offer.currency,
      });
      const existingPkg = await db.decisionPackage.findFirst({ where: { enquiryId, comparisonId: cmp.id } });
      if (!existingPkg) {
        await db.decisionPackage.create({
          data: {
            organizationId: orgId,
            enquiryId,
            comparisonId: cmp.id,
            status: "PENDING",
            snapshotJson: JSON.stringify({
              buyerOfferId: offer.id,
              buyerOfferVersion: offer.version,
              independentOfferId: independent.id,
              independentOfferVersion: independent.version,
              comparisonUpdatedAt: cmp.updatedAt?.toISOString() ?? null,
              result,
              signature: JSON.stringify({
                buyerOfferId: offer.id,
                buyerOfferVersion: offer.version,
                independentOfferId: independent.id,
                independentOfferVersion: independent.version,
                comparisonUpdatedAt: cmp.updatedAt?.toISOString() ?? null,
                result,
              }),
            }),
          },
        });
      }
    }
  }
  try {
    await enqueueJob({ type: JOB_TYPES.REVIEW_PROCUREMENT as any, payload: { enquiryId }, idempotencyKey: `procurement-review:${enquiryId}:${offer.id}` });
  } catch (e) { console.error("enqueue review failed", e); }
  revalidatePath(`/enquiries/${enquiryId}`);
  revalidatePath("/quote-tracking");
  revalidatePath("/price-review");
}

export async function confirmBuyerOfferAction(formData: FormData) {
  await requirePermission("enquiries.view");
  const orgId = await requireTenantId();
  const offerId = String(formData.get("offerId") || "").trim();
  if (!offerId) return;
  const offer = await db.buyerOffer.findFirst({ where: { id: offerId, organizationId: orgId } });
  if (!offer) return;
  await confirmBuyerOffer({ offerId });
  revalidatePath(`/enquiries/${offer.enquiryId}`);
  revalidatePath("/quote-tracking");
  revalidatePath("/price-review");
}

export async function recordDecisionAction(formData: FormData) {
  const user = await requireUser();
  if (user.role !== "OWNER") throw new Error("Not authorized");
  const packageId = String(formData.get("packageId") || "");
  const decision = String(formData.get("decision") || "");
  const reason = String(formData.get("reason") || "");
  if (!packageId || !decision) return;
  const pkg = await db.decisionPackage.findUnique({ where: { id: packageId }, include: { comparison: true } });
  if (!pkg || pkg.status !== "PENDING") throw new Error("Decision package is not pending");

  // Bind the decision to the exact quote versions captured when the package was
  // created. Re-check inside a transaction so a concurrent quote change or a
  // stale page cannot approve an outdated package.
  const stale = await db.$transaction(async (tx) => {
    const current = await tx.decisionPackage.findUnique({ where: { id: packageId }, include: { comparison: true } });
    if (!current || current.status !== "PENDING") return "not-pending";
    const snap = (() => {
      try { return JSON.parse(current.snapshotJson || "{}"); } catch { return {}; }
    })() as {
      buyerOfferId?: string | null;
      buyerOfferVersion?: number | null;
      independentOfferId?: string | null;
      independentOfferVersion?: number | null;
      comparisonUpdatedAt?: string | null;
    };
    const buyerOfferId = current.comparison?.buyerOfferId ?? snap.buyerOfferId ?? null;
    const independentOfferId = current.comparison?.independentOfferId ?? snap.independentOfferId ?? null;
    const buyer = buyerOfferId ? await tx.buyerOffer.findUnique({ where: { id: buyerOfferId } }) : null;
    const independent = independentOfferId ? await tx.supplierOffer.findUnique({ where: { id: independentOfferId } }) : null;
    const comparisonChanged =
      !!current.comparison &&
      !!snap.comparisonUpdatedAt &&
      snap.comparisonUpdatedAt !== current.comparison.updatedAt.toISOString();
    const buyerChanged =
      snap.buyerOfferVersion != null && !!buyer && buyer.version !== snap.buyerOfferVersion;
    const independentChanged =
      snap.independentOfferVersion != null && !!independent && independent.version !== snap.independentOfferVersion;
    if (comparisonChanged || buyerChanged || independentChanged) {
      await tx.decisionPackage.update({ where: { id: current.id }, data: { status: "STALE" } });
      return "stale";
    }
    const updated = await tx.decisionPackage.updateMany({
      where: { id: packageId, status: "PENDING" },
      data: {
        status: decision === "approve" ? "APPROVED" : decision === "reject" ? "REJECTED" : "CLARIFICATION_REQUESTED",
        decidedById: user.id,
        decidedAt: new Date(),
        decisionReason: reason || null,
      },
    });
    return updated.count === 1 ? "ok" : "not-pending";
  }, { isolationLevel: "Serializable" });

  if (stale === "not-pending") throw new Error("Decision package is not pending");
  if (stale === "stale") throw new Error("Decision package is outdated; refresh and decide again");
  revalidatePath("/reporting");
  revalidatePath("/assistant");
  revalidatePath(`/enquiries/${pkg.enquiryId}`);
}

export async function decideProcurementApprovalAction(formData: FormData) {
  const user = await requireUser();
  if (user.role !== "OWNER") throw new Error("Not authorized");
  const approvalId = String(formData.get("approvalId") || "").trim();
  const decision = String(formData.get("decision") || "").trim();
  if (!approvalId || !["APPROVED", "REJECTED"].includes(decision)) return;
  const approval = await db.approval.findFirst({
    where: { id: approvalId, organizationId: user.organizationId, status: "PENDING" },
  });
  if (!approval) throw new Error("This approval is no longer waiting.");
  const { decideApproval } = await import("@/lib/workflow/approvals");
  const result = await decideApproval({
    approvalId: approval.id,
    decision: decision as "APPROVED" | "REJECTED",
    userId: user.id,
    actorLabel: user.name,
    reason: "Owner decision in Assistant.",
  });
  if (!result.ok) throw new Error(result.error);
  revalidatePath("/assistant");
  if (approval.enquiryId) revalidatePath(`/enquiries/${approval.enquiryId}`);
  revalidatePath("/suppliers/outreach");
  revalidatePath("/suppliers/negotiations");
}

export async function dismissFindingAction(formData: FormData) {
  const user = await requireUser();
  if (user.role !== "OWNER") throw new Error("Not authorized");
  const findingId = String(formData.get("findingId") || "");
  const reason = String(formData.get("reason") || "");
  if (!findingId) return;
  await db.commercialFinding.update({
    where: { id: findingId },
    data: { status: "DISMISSED", decidedById: user.id, decidedAt: new Date(), reason: reason || null },
  });
  revalidatePath("/anti-commission");
  revalidatePath("/price-review");
}
