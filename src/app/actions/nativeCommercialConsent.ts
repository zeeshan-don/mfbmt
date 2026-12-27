"use server";
import {redirect} from "next/navigation";
import {authorizeOwner} from "@/lib/auth";
import {revalidateOrgPath} from "@/lib/revalidate";
import {provisionNativeCommercialConsent,revokeNativeCommercialConsent} from "@/lib/procurement/nativeCommercialConsent";

async function authorizeCommercialResult(form:FormData){
 const owner=await authorizeOwner();if(!owner)return "/login";
 const result=await provisionNativeCommercialConsent(owner,form);
 revalidateOrgPath(owner.organizationId,"/onboarding");
 return "/onboarding?commercial="+result.toLowerCase();
}

async function revokeCommercialResult(){
 const owner=await authorizeOwner();if(!owner)return "/login";
 const result=await revokeNativeCommercialConsent(owner);
 revalidateOrgPath(owner.organizationId,"/onboarding");
 return "/onboarding?commercial="+(result?"revoked":"denied");
}

export async function authorizeCommercialDraftingAction(form:FormData){redirect(await authorizeCommercialResult(form));}
export async function authorizeOnboardingCommercialAction(form:FormData){return authorizeCommercialResult(form);}
export async function revokeCommercialDraftingAction(){redirect(await revokeCommercialResult());}
export async function revokeOnboardingCommercialAction(){return revokeCommercialResult();}
