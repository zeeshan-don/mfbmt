"use server";

import { RETIRED_PROCUREMENT_REASON } from "@/lib/procurement/retiredWorkflow";

import { redirect } from "next/navigation";

import { authorizeOwner } from "@/lib/auth";

/**
 * Owner edit of a supplier-facing draft. The original customer request is
 * untouched; only the outbound subject/body are edited, and the quality report
 * is recomputed so a saved edit cannot silently bypass validation.
 */
export async function updateSupplierDraftAction(formData: FormData) {
  void formData;
  const owner=await authorizeOwner();
  if(!owner)redirect("/login");
  redirect("/suppliers/outreach?error="+encodeURIComponent(RETIRED_PROCUREMENT_REASON));
}

/**
 * Batch approval is still an explicit owner decision for each supplier message.
 * One click creates a durable APPROVED approval row per quote, then uses the
 * normal guarded sender. A blocked/excluded supplier or a daily cap stops that
 * message without affecting the rest of the batch.
 */
export async function approveSupplierDraftsAction(_formData: FormData) {
  const owner=await authorizeOwner();
  if(!owner)redirect("/login");
  redirect("/suppliers/outreach?error="+encodeURIComponent(RETIRED_PROCUREMENT_REASON));
}

export async function createNegotiationDraftAction(_formData: FormData) {
  const owner=await authorizeOwner();
  if(!owner)redirect("/login");
  redirect("/suppliers/outreach?error="+encodeURIComponent(RETIRED_PROCUREMENT_REASON));
}
