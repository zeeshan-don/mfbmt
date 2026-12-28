"use server";
import { redirect } from "next/navigation";
import { requireOwner } from "@/lib/auth";
import { revalidateOrgPath } from "@/lib/revalidate";
import { setBuyerClarificationPermission } from "@/lib/procurement/buyerClarificationPermission";

async function save(form: FormData, onboarding: boolean) {
  const owner = await requireOwner();
  const result = await setBuyerClarificationPermission(owner, form);
  const path = onboarding ? "/onboarding" : "/settings";
  if (!result.ok) return path + "?error=" + encodeURIComponent("Buyer clarification permission was not changed. Check business-reading permission, current Sales mailbox and automation pause.") + (onboarding ? "" : "#buyer-clarification");
  revalidateOrgPath(owner.organizationId, "/settings");
  revalidateOrgPath(owner.organizationId, "/onboarding");
  return path + "?saved=buyer-clarification-" + (result.enabled ? "authorized" : "revoked") + (onboarding ? "" : "#buyer-clarification");
}
export async function saveBuyerClarificationPermissionAction(form: FormData) {
  redirect(await save(form, form.get("returnTo") === "onboarding"));
}
export async function saveOnboardingBuyerClarificationAction(form: FormData) { return save(form, true); }
