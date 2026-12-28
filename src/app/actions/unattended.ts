"use server";

import { RETIRED_PROCUREMENT_REASON } from "@/lib/procurement/retiredWorkflow";

import { redirect } from "next/navigation";
import { authorizeOwner } from "@/lib/auth";
import { revalidateOrgPath } from "@/lib/revalidate";
import { getSourcingPolicy, saveSourcingPolicy } from "@/lib/unattended/policy";
import { reconcileUncertainSourcingMessage } from "@/lib/unattended/planning";
import { recoverModelUncertainCase, type RecoveryReconciliation } from "@/lib/procurement/caseOwnerRecovery";
import { runWithTenant } from "@/lib/tenant";
import { previewOfferSelection } from "@/lib/unattended/selection";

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

export async function releaseArgusPlanAction(_formData: FormData) {
  const owner=await authorizeOwner();
  if(!owner)redirect("/login");
  redirect("/enquiries?error="+encodeURIComponent(RETIRED_PROCUREMENT_REASON));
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
  try {
    await reconcileUncertainSourcingMessage({
      messageId,
      resolution,
      actorId: user.id,
      actorLabel: user.name ?? user.email ?? "Owner",
      note: "Reconciled from the enquiry page.",
    });
  } catch (error) {
    const held = error instanceof Error && error.message.startsWith("The exact provider receipt for this purchase is not independently available.");
    if (!held) throw error;
    redirect(`${returnTo}${returnTo.includes("?") ? "&" : "?"}error=${encodeURIComponent("The purchase delivery is still uncertain. Its exact provider receipt is required; nothing was resent or marked sent.")}`);
  }
  revalidateOrgPath(user.organizationId, returnTo.split(/[?#]/, 1)[0]);
  redirect(`${returnTo}${returnTo.includes("?") ? "&" : "?"}saved=reconciled`);
}

export async function retryArgusMessageAction(_formData: FormData) {
  const owner=await authorizeOwner();
  if(!owner)redirect("/login");
  redirect("/enquiries?error="+encodeURIComponent(RETIRED_PROCUREMENT_REASON));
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
export async function recomputeArgusAllocationAction(_formData: FormData) {
  const owner=await authorizeOwner();
  if(!owner)redirect("/login");
  redirect("/enquiries?error="+encodeURIComponent(RETIRED_PROCUREMENT_REASON));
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

  redirect(returnTo+(returnTo.includes("?")?"&":"?")+"error="+encodeURIComponent(RETIRED_PROCUREMENT_REASON));
}

export async function runArgusAction(_formData: FormData) {
  const owner=await authorizeOwner();
  if(!owner)redirect("/login");
  redirect("/enquiries?error="+encodeURIComponent(RETIRED_PROCUREMENT_REASON));
}
