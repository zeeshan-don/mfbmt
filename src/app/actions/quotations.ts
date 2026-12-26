"use server";

import { RETIRED_PROCUREMENT_REASON } from "@/lib/procurement/retiredWorkflow";

import { revalidateOrgPath } from "@/lib/revalidate";
import { redirect } from "next/navigation";
import { authorizeOwner } from "@/lib/auth";
import { updateQuotationCommercialTerms, updateQuotationLinePrice, updateQuotationLineTechnical, setQuotationOutcome, generateAndStoreQuotationPdf } from "@/lib/workflow/quotations";

export async function updateQuotationPriceAction(formData: FormData) {
  const user = await authorizeOwner();
  if (!user) redirect("/login");
  const quotationId = String(formData.get("quotationId") ?? "");
  const itemId = String(formData.get("itemId") ?? "");
  const raw = String(formData.get("unitPrice") ?? "").trim();
  const unitPrice = Number(raw.replace(/,/g, ""));
  if (!raw || Number.isNaN(unitPrice) || unitPrice < 0) {
    redirect(`/quotations/${quotationId}?error=${encodeURIComponent("Enter a valid selling price.")}`);
  }

  const result = await updateQuotationLinePrice({
    quotationId,
    itemId,
    unitPrice,
    expectedVersion:Number(formData.get("quotationVersion")??0),expectedApprovalHash:String(formData.get("approvalContentHash")??""),
    reason: String(formData.get("reason") ?? "").trim() || null,
    userId: user.id,
    actorLabel: user.name,
  });
  revalidateOrgPath(user.organizationId, `/quotations/${quotationId}`);
  if (!result.ok) redirect(`/quotations/${quotationId}?error=${encodeURIComponent(result.error ?? "Could not update the price")}`);
  // Avoid a full page reload after each price save; revalidation refreshes the data in place.
}

export async function updateQuotationTechnicalAction(formData: FormData) {
  const user = await authorizeOwner();
  if (!user) redirect("/login");
  const quotationId = String(formData.get("quotationId") ?? "");
  const itemId = String(formData.get("itemId") ?? "");
  const leadTimeRaw = String(formData.get("leadTimeDays") ?? "").trim();
  const leadTimeDays = leadTimeRaw ? Number(leadTimeRaw) : null;
  const validityRaw = String(formData.get("validityDate") ?? "").trim();
  const result = await updateQuotationLineTechnical({
    quotationId,
    itemId,
    countryOfOrigin: String(formData.get("countryOfOrigin") ?? ""),
    certification: String(formData.get("certification") ?? ""),
    leadTimeDays: leadTimeDays != null && Number.isFinite(leadTimeDays) ? leadTimeDays : null,
    deliveryTerms: String(formData.get("deliveryTerms") ?? ""),
    validityDate: validityRaw ? new Date(validityRaw) : null,
    technicalNotes: String(formData.get("technicalNotes") ?? ""),
    userId: user.id,
    actorLabel: user.name,
  });
  revalidateOrgPath(user.organizationId, `/quotations/${quotationId}`);
  if (!result.ok) redirect(`/quotations/${quotationId}?error=${encodeURIComponent(result.error ?? "Could not update technical terms")}`);
  redirect(`/quotations/${quotationId}?saved=1`);
}

export async function updateQuotationTermsAction(formData: FormData) {
  const user = await authorizeOwner();
  if (!user) redirect("/login");
  const quotationId = String(formData.get("quotationId") ?? "");
  const result = await updateQuotationCommercialTerms({
    quotationId,
    paymentTerms: String(formData.get("paymentTerms") ?? ""),
    deliveryTerms: String(formData.get("deliveryTerms") ?? ""),
    deliveryAddress: String(formData.get("deliveryAddress") ?? ""),
    userId: user.id,
    actorLabel: user.name,
  });
  revalidateOrgPath(user.organizationId, `/quotations/${quotationId}`);
  if (!result.ok) redirect(`/quotations/${quotationId}?error=${encodeURIComponent(result.error ?? "Could not update commercial terms")}`);
  redirect(`/quotations/${quotationId}?saved=1`);
}

export async function setQuotationOutcomeAction(formData: FormData) {
  const user = await authorizeOwner();
  if (!user) redirect("/login");
  const quotationId = String(formData.get("quotationId") ?? "");
  const result = await setQuotationOutcome({
    quotationId,
    outcome: String(formData.get("outcome") ?? ""),
    reason: String(formData.get("reason") ?? "") || null,
    userId: user.id,
    actorLabel: user.name,
  });
  revalidateOrgPath(user.organizationId, `/quotations/${quotationId}`);
  if (!result.ok) redirect(`/quotations/${quotationId}?error=${encodeURIComponent(result.error ?? "Could not record outcome")}`);
  redirect(`/quotations/${quotationId}?saved=1`);
}

export async function generateQuotationPdfAction(formData: FormData) {
  const user = await authorizeOwner();
  if (!user) redirect("/login");
  const quotationId = String(formData.get("quotationId") ?? "");
  const result = await generateAndStoreQuotationPdf(quotationId);
  revalidateOrgPath(user.organizationId, `/quotations/${quotationId}`);
  if (!result.ok) redirect(`/quotations/${quotationId}?error=${encodeURIComponent(result.error ?? "Could not create the PDF")}`);
  redirect(`/quotations/${quotationId}?pdf=1`);
}

/**
 * Releases an approved quotation.
 *
 * EMAIL and WHATSAPP perform a real provider request; the quotation is only
 * marked SENT when the provider accepts it. MANUAL is an explicit confirmation
 * that the owner sent the downloaded PDF themselves, and is recorded as such.
 */
export async function sendQuotationAction(_formData: FormData) {
  const owner=await authorizeOwner();
  if(!owner)redirect("/login");
  redirect("/approvals?error="+encodeURIComponent(RETIRED_PROCUREMENT_REASON));
}

export async function shortenNativeQuotationValidityAction(formData:FormData){
 const user=await authorizeOwner();if(!user)redirect("/login");const quotationId=String(formData.get("quotationId")??""),raw=String(formData.get("validityDate")??"");
 const validityDate=new Date(raw+"T00:00:00Z");if(!/^\d{4}-\d{2}-\d{2}$/.test(raw)||!Number.isFinite(validityDate.valueOf())||validityDate.toISOString().slice(0,10)!==raw)redirect("/quotations/"+quotationId+"?error="+encodeURIComponent("Enter a valid future date."));
 const r=await(await import("@/lib/procurement/ownerNativeQuoteEdit")).editNativeQuotePrice({quotationId,validityDate,expectedVersion:Number(formData.get("quotationVersion")??0),expectedApprovalHash:String(formData.get("approvalContentHash")??""),userId:user.id,actorLabel:user.name,reason:String(formData.get("reason")??"")});revalidateOrgPath(user.organizationId,"/quotations/"+quotationId);redirect("/quotations/"+quotationId+(r.ok?"?saved=1":"?error="+encodeURIComponent(r.error??"Edit not completed.")));
}
