"use server";

import { RETIRED_PROCUREMENT_REASON } from "@/lib/procurement/retiredWorkflow";

import { redirect } from "next/navigation";
import { authorizeOwner } from "@/lib/auth";

export async function recordManualOfferAction(_formData: FormData) {
  const owner=await authorizeOwner();
  if(!owner)redirect("/login");
  redirect("/sourcing?error="+encodeURIComponent(RETIRED_PROCUREMENT_REASON));
}

export async function approveOfferAction(_formData: FormData) {
  const owner=await authorizeOwner();
  if(!owner)redirect("/login");
  redirect("/sourcing?error="+encodeURIComponent(RETIRED_PROCUREMENT_REASON));
}

export async function requestMoreQuotesAction(_formData: FormData) {
  const owner=await authorizeOwner();
  if(!owner)redirect("/login");
  redirect("/sourcing?error="+encodeURIComponent(RETIRED_PROCUREMENT_REASON));
}

export async function createSupplierQuoteAction(_formData: FormData) {
  const owner=await authorizeOwner();
  if(!owner)redirect("/login");
  redirect("/sourcing?error="+encodeURIComponent(RETIRED_PROCUREMENT_REASON));
}
