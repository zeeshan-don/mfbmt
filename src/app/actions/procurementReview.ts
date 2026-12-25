"use server";

import { revalidatePath } from "next/cache";
import { db } from "@/lib/db";
import { requirePermission, requireUser } from "@/lib/auth";
import { requireTenantId } from "@/lib/tenant";
import {
  recordBuyerOffer,
  confirmBuyerOffer,
  recordDecision,
} from "@/lib/procurement/review";

export async function recordBuyerOfferAction(formData: FormData) {
  const actor = await requirePermission("enquiries.review");
  const orgId = await requireTenantId();
  if (actor.organizationId !== orgId) throw new Error("Not authorized");
  const enquiryId = String(formData.get("enquiryId") || "");
  const supplierName = String(formData.get("supplierName") || "").trim();
  if (!enquiryId || !supplierName) throw new Error("Purchase and supplier name are required.");

  const enquiry = await db.enquiry.findFirst({ where: { id: enquiryId, organizationId: orgId, archivedAt:null } });
  if (!enquiry) throw new Error("Purchase not found.");

  const requestedItemId = String(formData.get("enquiryItemId") || "").trim();
  let enquiryItemId = requestedItemId
    ? (await db.enquiryItem.findFirst({ where: { id: requestedItemId, enquiryId, organizationId: orgId, retiredAt:null } }))?.id ?? null
    : null;
  // When the buyer records an offer against a purchase with a single line,
  // retain that unambiguous line association with the note. Hold
  // the line association when several lines remain plausible.
  if (requestedItemId && !enquiryItemId) throw new Error("Purchase line not found.");
  if (!enquiryItemId) {
    const candidateItems = await db.enquiryItem.findMany({
      where: { enquiryId, organizationId: orgId, retiredAt: null },
      select: { id: true },
    });
    if (candidateItems.length === 1) enquiryItemId = candidateItems[0].id;
  }

  const verbal = formData.get("verbal") === "on";
  const priceBasis = String(formData.get("priceBasis") || "").trim() || null;
  await recordBuyerOffer({
    enquiryId,
    enquiryItemId,
    supplierName,
    scope: String(formData.get("scope") || "") || null,
    quantity: formData.get("quantity") ? Number(formData.get("quantity")) : null,
    quantityUnit: String(formData.get("quantityUnit") || "") || null,
    price: formData.get("price") ? Number(formData.get("price")) : null,
    currency: String(formData.get("currency") || "") || null,
    verbal,
    source: verbal ? "VERBAL" : "BUYER",
    terms: { paymentTerms: formData.get("paymentTerms") || undefined, leadTime: formData.get("leadTime") || undefined, priceBasis: priceBasis || undefined },
    evidence: { note: String(formData.get("evidence") || "") || undefined, correspondence: String(formData.get("correspondence") || "") || undefined, manualRecordedBy: { userId: actor.id, role: actor.role } },
  });

  // A retained note is not a request to run legacy comparisons, generate approvals or send email.
  revalidatePath(`/enquiries/${enquiryId}`);
  revalidatePath("/quote-tracking");
  revalidatePath("/price-review");
  revalidatePath("/decisions");
}

export async function confirmBuyerOfferAction(formData: FormData) {
  const actor = await requirePermission("enquiries.review");
  const orgId = await requireTenantId();
  if (actor.organizationId !== orgId) throw new Error("Not authorized");
  const offerId = String(formData.get("offerId") || "").trim();
  if (!offerId) return;
  const offer = await db.buyerOffer.findFirst({ where: { id: offerId, organizationId: orgId } });
  if (!offer) return;
  await confirmBuyerOffer({ offerId });
  revalidatePath(`/enquiries/${offer.enquiryId}`);
  revalidatePath("/quote-tracking");
  revalidatePath("/price-review");
  revalidatePath("/decisions");
}

/**
 * Owner decision with a fresh verification of the exact evidence.
 *
 * `recordDecision` revalidates the offer versions, the comparison timestamp,
 * the supplier provenance and the decimal difference inside a serializable
 * transaction. A stale or no-longer-valid package is marked STALE instead of
 * being approved, and the owner sees the reason.
 */
export async function recordDecisionAction(formData: FormData) {
  const user = await requireUser();
  if (user.role !== "OWNER") throw new Error("Not authorized");
  const packageId = String(formData.get("packageId") || "");
  const decision = String(formData.get("decision") || "");
  const reason = String(formData.get("reason") || "");
  if (!packageId || !decision) return;
  if (!["approve", "reject", "clarify"].includes(decision)) throw new Error("Unknown decision");

  const pkg = await db.decisionPackage.findFirst({ where: { id: packageId, organizationId: user.organizationId } });
  if (!pkg) throw new Error("Decision package not found");

  await recordDecision({
    packageId,
    decision: decision as "approve" | "reject" | "clarify",
    reason,
    userId: user.id,
  });

  revalidatePath("/reporting");
  revalidatePath("/assistant");
  revalidatePath("/decisions");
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
  revalidatePath("/decisions");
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
  revalidatePath("/decisions");
}
