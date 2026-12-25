"use server";
import {redirect} from "next/navigation";
import {authorizeOwner} from "@/lib/auth";
import {revalidateOrgPath} from "@/lib/revalidate";
import {provisionNativeCommercialConsent,revokeNativeCommercialConsent} from "@/lib/procurement/nativeCommercialConsent";

export async function authorizeCommercialDraftingAction(form:FormData){
 const owner=await authorizeOwner();if(!owner)redirect("/login");
 const result=await provisionNativeCommercialConsent(owner,form);
 revalidateOrgPath(owner.organizationId,"/onboarding");
 redirect("/onboarding?commercial="+result.toLowerCase()+"#commercial-draft-preparation");
}

export async function revokeCommercialDraftingAction(){
 const owner=await authorizeOwner();if(!owner)redirect("/login");
 const result=await revokeNativeCommercialConsent(owner);
 revalidateOrgPath(owner.organizationId,"/onboarding");
 redirect("/onboarding?commercial="+(result?"revoked":"denied")+"#commercial-draft-preparation");
}
