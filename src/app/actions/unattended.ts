"use server";

import { redirect } from "next/navigation";
import { db } from "@/lib/db";
import { authorizeOwner } from "@/lib/auth";
import { revalidateOrgPath } from "@/lib/revalidate";
import { getSourcingPolicy, saveSourcingPolicy } from "@/lib/unattended/policy";
import { releaseAllocationPlan, computeAllocationCandidate } from "@/lib/unattended/allocation";
import { reconcileUncertainSourcingMessage, retryFailedSafeMessage, dispatchPendingForEnquiry } from "@/lib/unattended/planning";
import { runUnattendedForEnquiry } from "@/lib/unattended/orchestrator";
import { writeAudit } from "@/lib/audit";
import { recoverModelUncertainCase, type RecoveryReconciliation } from "@/lib/procurement/caseOwnerRecovery";
import { runWithTenant } from "@/lib/tenant";
import { applyOfferSelection, previewOfferSelection } from "@/lib/unattended/selection";

function text(form: FormData, key: string): string | null {
  const value = String(form.get(key) ?? "").trim();
  return value.length > 0 ? value : null;
}

function bool(form: FormData, key: string): boolean {
  return form.get(key) === "on" || form.get(key) === "true" || form.get(key) === "1";
}

function numberOrNull(form: FormData, key: string): number | null {
  const raw = text(form, key);
  if (raw == null) return null;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : null;
}

function safeReturnPath(value: string | null, fallback: string): string {
  if (!value || !value.startsWith("/") || value.startsWith("//")) return fallback;
  return value;
}

export async function saveArgusPolicyAction(formData: FormData) {
  const user = await authorizeOwner();
  if (!user) redirect("/login");
  const returnTo = safeReturnPath(text(formData, "returnTo"), "/settings");
  const existing = await getSourcingPolicy();
  await saveSourcingPolicy(
    {
      outreachEnabled: bool(formData, "outreachEnabled"),
      followUpEnabled: bool(formData, "followUpEnabled"),
      negotiationEnabled: bool(formData, "negotiationEnabled"),
      customerQuotingEnabled: bool(formData, "customerQuotingEnabled"),
      purchasingEnabled: bool(formData, "purchasingEnabled"),
      resaleMode: bool(formData, "resaleMode"),
      maxItemsPerEnquiry: numberOrNull(formData, "maxItemsPerEnquiry") ?? existing?.maxItemsPerEnquiry ?? 50,
      maxNegotiationRounds: numberOrNull(formData, "maxNegotiationRounds") ?? existing?.maxNegotiationRounds ?? 1,
      maxOrderValueAed: numberOrNull(formData, "maxOrderValueAed"),
      maxEnquiryExposureAed: numberOrNull(formData, "maxEnquiryExposureAed"),
      maxOrdersPerSupplier: numberOrNull(formData, "maxOrdersPerSupplier") ?? existing?.maxOrdersPerSupplier ?? 5,
      allowSplitFulfilment: bool(formData, "allowSplitFulfilment"),
      allowSurplusPurchases: bool(formData, "allowSurplusPurchases"),
      planningDeadlineHours: numberOrNull(formData, "planningDeadlineHours") ?? existing?.planningDeadlineHours ?? 24,
      quoteValidityDays: numberOrNull(formData, "quoteValidityDays") ?? existing?.quoteValidityDays ?? 30,
      markupPct: numberOrNull(formData, "markupPct") ?? existing?.markupPct ?? 15,
      marginFloorPct: numberOrNull(formData, "marginFloorPct") ?? existing?.marginFloorPct ?? 0,
    },
    { id: user.id, label: user.name ?? user.email ?? "Owner" },
  );
  revalidateOrgPath(user.organizationId, returnTo.split(/[?#]/, 1)[0]);
  redirect(`${returnTo}${returnTo.includes("?") ? "&" : "?"}saved=argus-policy`);
}

export async function toggleArgusPausedAction(formData: FormData) {
  const user = await authorizeOwner();
  if (!user) redirect("/login");
  const returnTo = safeReturnPath(text(formData, "returnTo"), "/settings");
  const paused = bool(formData, "paused");
  const actor = { id: user.id, label: user.name ?? user.email ?? "Owner" };
  await saveSourcingPolicy({ paused }, actor);
  revalidateOrgPath(user.organizationId, returnTo.split(/[?#]/, 1)[0]);
  redirect(`${returnTo}${returnTo.includes("?") ? "&" : "?"}saved=argus-${paused ? "paused" : "resumed"}`);
}

export async function releaseArgusPlanAction(formData: FormData) {
  const user = await authorizeOwner();
  if (!user) redirect("/login");
  const enquiryId = text(formData, "enquiryId");
  const returnTo = safeReturnPath(text(formData, "returnTo"), enquiryId ? `/enquiries/${enquiryId}` : "/enquiries");
  if (!enquiryId) redirect(returnTo);
  const result = await releaseAllocationPlan({
    enquiryId,
    actorId: user.id,
    actorLabel: user.name ?? user.email ?? "Owner",
  });
  await writeAudit({
    action: "sourcing_allocation.owner_release",
    entityType: "SourcingAllocationPlan",
    entityId: result.planId ?? enquiryId,
    actorId: user.id,
    actorLabel: user.name ?? user.email ?? "Owner",
    meta: { released: result.released, reason: result.reason ?? null },
  }).catch(() => undefined);
  revalidateOrgPath(user.organizationId, returnTo.split(/[?#]/, 1)[0]);
  redirect(`${returnTo}${returnTo.includes("?") ? "&" : "?"}saved=${result.released ? "plan-released" : "plan-blocked"}`);
}

export async function reconcileArgusMessageAction(formData: FormData) {
  const user = await authorizeOwner();
  if (!user) redirect("/login");
  const messageId = text(formData, "messageId");
  const resolution = text(formData, "resolution");
  const enquiryId = text(formData, "enquiryId");
  const returnTo = safeReturnPath(text(formData, "returnTo"), enquiryId ? `/enquiries/${enquiryId}` : "/enquiries");
  if (!messageId || (resolution !== "CONFIRMED_SENT" && resolution !== "CONFIRMED_NOT_SENT")) {
    redirect(`${returnTo}${returnTo.includes("?") ? "&" : "?"}error=invalid-reconcile`);
  }
  await reconcileUncertainSourcingMessage({
    messageId,
    resolution,
    actorId: user.id,
    actorLabel: user.name ?? user.email ?? "Owner",
    note: "Reconciled from the enquiry page.",
  });
  revalidateOrgPath(user.organizationId, returnTo.split(/[?#]/, 1)[0]);
  redirect(`${returnTo}${returnTo.includes("?") ? "&" : "?"}saved=reconciled`);
}

export async function retryArgusMessageAction(formData: FormData) {
  const user = await authorizeOwner();
  if (!user) redirect("/login");
  const messageId = text(formData, "messageId");
  const enquiryId = text(formData, "enquiryId");
  const returnTo = safeReturnPath(text(formData, "returnTo"), enquiryId ? `/enquiries/${enquiryId}` : "/enquiries");
  if (!messageId) redirect(returnTo);
  const result = await retryFailedSafeMessage({
    messageId,
    actorId: user.id,
    actorLabel: user.name ?? user.email ?? "Owner",
  });
  if (result.requeued && enquiryId) await dispatchPendingForEnquiry(enquiryId);
  revalidateOrgPath(user.organizationId, returnTo.split(/[?#]/, 1)[0]);
  redirect(`${returnTo}${returnTo.includes("?") ? "&" : "?"}saved=${result.requeued ? "requeued" : "retry-blocked"}`);
}

/**
 * Owner-only audited recovery of an agent case held as MODEL_UNCERTAIN.
 * Reconciles listed UNKNOWN sends only after the owner confirms the mailbox check,
 * then releases the hold and queues a normal case wake. See caseOwnerRecovery.ts.
 */
export async function recoverModelUncertainCaseAction(formData: FormData) {
  const user = await authorizeOwner();
  if (!user) redirect("/login");
  const enquiryId = text(formData, "enquiryId");
  const returnTo = safeReturnPath(text(formData, "returnTo"), enquiryId ? "/enquiries/" + enquiryId : "/enquiries");
  const sep = returnTo.includes("?") ? "&" : "?";
  if (!enquiryId) redirect(returnTo + sep + "error=invalid-recovery");
  let reconciliations: RecoveryReconciliation[] = [];
  const rawList = text(formData, "reconciliations");
  if (rawList) {
    try {
      const parsed = JSON.parse(rawList);
      if (!Array.isArray(parsed)) throw new Error("shape");
      reconciliations = parsed.map((x) => ({
        outboundMessageId: String(x?.outboundMessageId ?? ""),
        resolution: String(x?.resolution ?? "") as RecoveryReconciliation["resolution"],
        providerMessageId: x?.providerMessageId ? String(x.providerMessageId) : null,
        providerThreadId: x?.providerThreadId ? String(x.providerThreadId) : null,
      }));
    } catch {
      redirect(returnTo + sep + "error=invalid-recovery");
    }
  }
  const result = await runWithTenant(
    { organizationId: user.organizationId, userId: user.id, source: "session" },
    () => recoverModelUncertainCase({
      enquiryId: enquiryId!,
      actor: { id: user.id, label: user.name ?? user.email ?? "Owner", role: user.role },
      reason: text(formData, "reason") ?? "",
      mailboxVerified: bool(formData, "mailboxVerified"),
      reconciliations,
    }),
  );
  revalidateOrgPath(user.organizationId, returnTo.split(/[?#]/, 1)[0]);
  redirect(returnTo + sep + (result.ok ? "saved=case-recovered" : "error=recovery-" + result.code.toLowerCase()));
}
export async function recomputeArgusAllocationAction(formData: FormData) {
  const user = await authorizeOwner();
  if (!user) redirect("/login");
  const enquiryId = text(formData, "enquiryId");
  const returnTo = safeReturnPath(text(formData, "returnTo"), enquiryId ? `/enquiries/${enquiryId}` : "/enquiries");
  if (!enquiryId) redirect(returnTo);
  try {
    const computed = await computeAllocationCandidate(enquiryId);
    await writeAudit({
      action: "sourcing_allocation.recomputed",
      entityType: "SourcingAllocationPlan",
      entityId: computed.plan.id,
      actorId: user.id,
      actorLabel: user.name ?? user.email ?? "Owner",
      meta: { version: computed.plan.version },
    }).catch(() => undefined);
  } catch (error) {
    const reason = error instanceof Error ? error.message : "Could not recalculate the basket.";
    redirect(`${returnTo}${returnTo.includes("?") ? "&" : "?"}error=${encodeURIComponent(reason)}`);
  }
  revalidateOrgPath(user.organizationId, returnTo.split(/[?#]/, 1)[0]);
  revalidateOrgPath(user.organizationId, "/approvals");
  redirect(`${returnTo}${returnTo.includes("?") ? "&" : "?"}saved=allocation-recomputed`);
}

export async function selectArgusOfferAction(formData: FormData) {
  const user = await authorizeOwner();
  if (!user) redirect("/login");
  const enquiryId = text(formData, "enquiryId");
  const offerVersionId = text(formData, "offerVersionId");
  const confirm = bool(formData, "confirm");
  const returnTo = safeReturnPath(text(formData, "returnTo"), enquiryId ? `/enquiries/${enquiryId}` : "/enquiries");
  if (!enquiryId || !offerVersionId) redirect(returnTo);

  if (!confirm) {
    // First click calculates and displays the recalculated basket preview. It
    // does not persist an override until the owner confirms the selection.
    const preview = await previewOfferSelection({ enquiryId, offerVersionId });
    if (!preview.ok) {
      redirect(`${returnTo}${returnTo.includes("?") ? "&" : "?"}error=${encodeURIComponent(preview.error)}`);
    }
    revalidateOrgPath(user.organizationId, returnTo.split(/[?#]/, 1)[0]);
    redirect(`${returnTo}${returnTo.includes("?") ? "&" : "?"}previewOffer=${encodeURIComponent(offerVersionId)}#compare-suppliers`);
  }

  // Confirmation revalidates the exact offer version and persists the draft.
  const applied = await applyOfferSelection({
    enquiryId,
    offerVersionId,
    actorId: user.id,
    actorLabel: user.name ?? user.email ?? "Owner",
  });
  if (!applied.ok) {
    redirect(`${returnTo}${returnTo.includes("?") ? "&" : "?"}error=${encodeURIComponent(applied.error)}`);
  }
  revalidateOrgPath(user.organizationId, returnTo.split(/[?#]/, 1)[0]);
  revalidateOrgPath(user.organizationId, "/approvals");
  redirect(`${returnTo}${returnTo.includes("?") ? "&" : "?"}saved=offer-selected#compare-suppliers`);
}

export async function runArgusAction(formData: FormData) {
  const user = await authorizeOwner();
  if (!user) redirect("/login");
  const enquiryId = text(formData, "enquiryId");
  const returnTo = safeReturnPath(text(formData, "returnTo"), enquiryId ? `/enquiries/${enquiryId}` : "/enquiries");
  if (!enquiryId) redirect(returnTo);
  await runUnattendedForEnquiry(enquiryId);
  revalidateOrgPath(user.organizationId, returnTo.split(/[?#]/, 1)[0]);
  redirect(`${returnTo}${returnTo.includes("?") ? "&" : "?"}saved=argus-run`);
}
