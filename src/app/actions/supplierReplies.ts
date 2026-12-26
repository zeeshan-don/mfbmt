"use server";

import { RETIRED_PROCUREMENT_REASON } from "@/lib/procurement/retiredWorkflow";
import { redirect } from "next/navigation";
import { authorizeOwner } from "@/lib/auth";

// Old form URLs may remain open in a browser. They cannot mutate retained records.
async function historicalReplyOnly(formData: FormData) {
  void formData;
  const owner=await authorizeOwner();
  if(!owner)redirect("/login");
  redirect("/suppliers/replies?error="+encodeURIComponent(RETIRED_PROCUREMENT_REASON));
}

export async function markSupplierDocumentPageUnreadableAction(formData:FormData){return historicalReplyOnly(formData);}
export async function assignSupplierReplyAction(formData:FormData){return historicalReplyOnly(formData);}
export async function correctSupplierReplyFieldsAction(formData:FormData){return historicalReplyOnly(formData);}
export async function confirmSupplierReplyAction(formData:FormData){return historicalReplyOnly(formData);}
export async function markSupplierReplyItemIrrelevantAction(formData:FormData){return historicalReplyOnly(formData);}
export async function linkSupplierReplySupplierAction(formData:FormData){return historicalReplyOnly(formData);}
export async function reprocessSupplierReplyAction(formData:FormData){return historicalReplyOnly(formData);}
export async function reprocessSupplierReplyDocumentsAction(formData:FormData){return historicalReplyOnly(formData);}
export async function dismissSupplierReplyAction(formData:FormData){return historicalReplyOnly(formData);}
