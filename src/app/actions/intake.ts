"use server";

import { revalidateOrgPath } from "@/lib/revalidate";
import { redirect } from "next/navigation";
import { authorize } from "@/lib/auth";
import { writeAudit } from "@/lib/audit";
import {preserveUnsupportedManualRequest,preserveUnsupportedPublicSupplierForm} from "@/lib/procurement/retiredManualEvidence";

function str(value: FormDataEntryValue | null): string | null {
  const text = String(value ?? "").trim();
  return text.length > 0 ? text : null;
}

export async function createManualEnquiryAction(formData: FormData) {
  const user = await authorize("enquiries.review");
  if (!user) redirect("/login");

  const text = String(formData.get("text")??"");
  const customer = str(formData.get("customerName")) ?? "Walk-in customer";
  const phone = str(formData.get("customerPhone"));
  const email = str(formData.get("customerEmail"));
  if (!text.trim()) redirect("/enquiries/new?error=Enter+the+customer+request");

  const attachments: Array<{ filename: string; buffer: Buffer }> = [];
  const files = formData.getAll("attachments").filter((file): file is File => file instanceof File && file.size > 0);
  if(files.length>5)redirect("/enquiries/new?error="+encodeURIComponent("Up to five attachments can be retained at once; nothing was saved."));
  for (const file of files) {
    attachments.push({ filename: file.name, buffer: Buffer.from(await file.arrayBuffer()) });
  }

  const result=await preserveUnsupportedManualRequest(user.id,{text,from:phone??email??customer,fromName:customer,phone,email,attachments});
  if(!result.ok)redirect("/enquiries/new?error="+encodeURIComponent(result.reason));
  await writeAudit({actorId:user.id,actorLabel:user.name,action:"procurement.manual_source_retained",entityType:"Message",entityId:result.receipt.messageId,meta:{duplicate:result.receipt.duplicate,attachmentWarnings:result.receipt.warnings.length}});
  revalidateOrgPath(user.organizationId,"/activity");
  redirect("/enquiries/new?retained="+encodeURIComponent(result.receipt.messageId));
}

/**
 * Public supplier response evidence only. The bearer token locates the
 * previous request; submitted fields are retained as unverified, not applied.
 */
export async function submitSupplierResponseAction(formData: FormData) {
  const token = String(formData.get("token") ?? "");
  const unitPrice = Number(String(formData.get("unitPrice") ?? "").replace(/,/g, ""));
  const currency = (str(formData.get("currency")) ?? "").toUpperCase();

  if (!Number.isFinite(unitPrice) || unitPrice <= 0) {
    redirect(`/supplier-response/${token}?error=Enter+a+valid+unit+price`);
  }
  if (!/^[A-Z]{3}$/.test(currency)) {
    redirect(`/supplier-response/${token}?error=Use+a+three-letter+currency+such+as+AED`);
  }

  const priceBasis = str(formData.get("priceBasis"));
  if (priceBasis !== "DELIVERED" && priceBasis !== "EX_WORKS") {
    redirect(`/supplier-response/${token}?error=Choose+whether+delivery+is+included`);
  }

  const result=await preserveUnsupportedPublicSupplierForm(formData);
  if(!result.ok)redirect(`/supplier-response/${token}?error=${encodeURIComponent(result.reason)}`);
  redirect(`/supplier-response/${token}?retained=${encodeURIComponent(result.receipt.messageId)}`);
}
