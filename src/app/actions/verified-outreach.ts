"use server";

import {redirect} from "next/navigation";
import {requireOwner} from "@/lib/auth";
import {revalidateOrgPath} from "@/lib/revalidate";
import {setVerifiedOutreachPolicy} from "@/lib/procurement/durableOutreachOwner";

export async function saveVerifiedOutreachPolicyAction(formData:FormData){
 const user=await requireOwner();
 const result=await setVerifiedOutreachPolicy(user,formData);
 if(!result.ok){
  const messages:Record<string,string>={OWNER_REQUIRED:"Active owner authorization is required.",INVALID_TENANT:"Invalid workspace.",INVALID_INPUT:"Review the explicit authorization and bounded limits.",PROCUREMENT_MAILBOX_REQUIRED:"Choose the exact connected Procurement mailbox.",PROCUREMENT_SEND_CONSENT_REQUIRED:"The selected Procurement mailbox does not have verified sending permission.",NATIVE_PROCUREMENT_POLICY_REQUIRED:"Finish business-enquiry reading for your connected Sales and Procurement mailboxes first.",AUTOMATION_PAUSED:"Supplier automation remains paused. No sending permission or company setting changed.",NEGOTIATION_TERMS_REQUIRED:"Set the commercial terms and negotiation hours in onboarding before enabling automatic negotiation."};
  redirect("/settings?error="+encodeURIComponent(messages[result.reason]??"Authorization was not changed.")+"#verified-outreach");
 }
 revalidateOrgPath(user.organizationId,"/settings");
 redirect("/settings?saved="+(result.enabled?"verified-outreach-authorized":"verified-outreach-revoked")+"#verified-outreach");
}
