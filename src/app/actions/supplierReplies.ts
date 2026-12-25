"use server";

import { RETIRED_PROCUREMENT_REASON } from "@/lib/procurement/retiredWorkflow";

import { revalidateOrgPath } from "@/lib/revalidate";
import { redirect } from "next/navigation";
import { authorizeOwner } from "@/lib/auth";
import { markAttachmentPageUnreadable } from "@/lib/intake/documentReview";
import { confirmSupplierReplyExtraction, linkSupplierReplyToSupplier, markSupplierReplyQuotedItemIrrelevant, setSupplierReplyReviewStatus } from "@/lib/workflow/supplierReply";

export async function markSupplierDocumentPageUnreadableAction(formData: FormData) {
  const user = await authorizeOwner();
  if (!user) redirect("/login");
  const attachmentId = String(formData.get("attachmentId") ?? "");
  const page = Number(formData.get("page") ?? 0);
  try {
    await markAttachmentPageUnreadable({ attachmentId, page, actorId: user.id, actorLabel: user.name });
  } catch (error) {
    redirect(`/suppliers/replies?error=${encodeURIComponent(error instanceof Error ? error.message : "Could not mark the page")}`);
  }
  revalidateOrgPath(user.organizationId, "/suppliers/replies");
  redirect("/suppliers/replies?saved=1");
}

export async function assignSupplierReplyAction(_formData: FormData) {
  const owner=await authorizeOwner();
  if(!owner)redirect("/login");
  redirect("/suppliers/replies?error="+encodeURIComponent(RETIRED_PROCUREMENT_REASON));
}

export async function correctSupplierReplyFieldsAction(_formData: FormData) {
  const owner=await authorizeOwner();
  if(!owner)redirect("/login");
  redirect("/suppliers/replies?error="+encodeURIComponent(RETIRED_PROCUREMENT_REASON));
}

export async function confirmSupplierReplyAction(formData: FormData) {
  const user = await authorizeOwner();
  if (!user) redirect("/login");
  const replyId = String(formData.get("replyId") ?? "");
  if (!replyId) redirect("/suppliers/replies?error=Missing+supplier+reply");

  const result = await confirmSupplierReplyExtraction({ replyId, userId: user.id, actorLabel: user.name });
  revalidateOrgPath(user.organizationId, "/suppliers/replies");
  if (!result.ok) redirect(`/suppliers/replies?error=${encodeURIComponent(result.error)}`);
  redirect("/suppliers/replies?saved=1");
}

export async function markSupplierReplyItemIrrelevantAction(formData: FormData) {
  const user = await authorizeOwner();
  if (!user) redirect("/login");
  const replyId = String(formData.get("replyId") ?? "");
  const itemIndex = Number(formData.get("itemIndex") ?? -1);
  if (!replyId) redirect("/suppliers/replies?error=Missing+supplier+reply");

  const result = await markSupplierReplyQuotedItemIrrelevant({
    replyId,
    itemIndex,
    note: String(formData.get("note") ?? "") || null,
    userId: user.id,
    actorLabel: user.name,
  });
  revalidateOrgPath(user.organizationId, "/suppliers/replies");
  if (!result.ok) redirect(`/suppliers/replies?error=${encodeURIComponent(result.error)}`);
  redirect("/suppliers/replies?saved=1");
}

export async function linkSupplierReplySupplierAction(formData: FormData) {
  const user = await authorizeOwner();
  if (!user) redirect("/login");
  const replyId = String(formData.get("replyId") ?? "");
  const supplierId = String(formData.get("supplierId") ?? "");
  if (!replyId || !supplierId) redirect("/suppliers/replies?error=Choose+the+supplier");

  const result = await linkSupplierReplyToSupplier({ replyId, supplierId, userId: user.id, actorLabel: user.name });
  revalidateOrgPath(user.organizationId, "/suppliers/replies");
  if (!result.ok) redirect(`/suppliers/replies?error=${encodeURIComponent(result.error)}`);
  redirect("/suppliers/replies?saved=1");
}

export async function reprocessSupplierReplyAction(_formData: FormData) {
  const owner=await authorizeOwner();
  if(!owner)redirect("/login");
  redirect("/suppliers/replies?error="+encodeURIComponent(RETIRED_PROCUREMENT_REASON));
}

export async function reprocessSupplierReplyDocumentsAction(_formData: FormData) {
  const owner=await authorizeOwner();
  if(!owner)redirect("/login");
  redirect("/suppliers/replies?error="+encodeURIComponent(RETIRED_PROCUREMENT_REASON));
}

export async function dismissSupplierReplyAction(formData: FormData) {
  const user = await authorizeOwner();
  if (!user) redirect("/login");
  const replyId = String(formData.get("replyId") ?? "");
  const reviewStatus = String(formData.get("reviewStatus") ?? "DISMISSED") === "REVIEWED" ? "REVIEWED" : "DISMISSED";
  if (!replyId) redirect("/suppliers/replies?error=Missing+supplier+reply");

  const result = await setSupplierReplyReviewStatus({
    replyId,
    reviewStatus,
    userId: user.id,
    actorLabel: user.name,
  });
  revalidateOrgPath(user.organizationId, "/suppliers/replies");
  if (!result.ok) redirect(`/suppliers/replies?error=${encodeURIComponent(result.error)}`);
  redirect("/suppliers/replies?saved=1");
}
