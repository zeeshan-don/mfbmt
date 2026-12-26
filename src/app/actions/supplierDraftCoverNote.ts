"use server";
import {authorizeOwner} from "@/lib/auth";
import {redirect} from "next/navigation";
import {revalidateOrgPath} from "@/lib/revalidate";
import {addSupplierDraftCoverNote} from "@/lib/commercial/supplierDraftCoverNote";
export async function editSupplierDraftCoverNoteAction(form:FormData){
 const user=await authorizeOwner();if(!user)redirect("/login");
 const id=String(form.get("approvalId")??""),result=await addSupplierDraftCoverNote({organizationId:user.organizationId,actorId:user.id,approvalId:id,contentHash:String(form.get("contentHash")??""),note:String(form.get("note")??"")});
 revalidateOrgPath(user.organizationId,"/approvals");
 if(!result.ok)redirect(`/approvals/${encodeURIComponent(id)}?error=${encodeURIComponent(result.error)}`);
 redirect(`/approvals/${result.approvalId}`);
}
