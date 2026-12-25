"use server";
import {redirect} from "next/navigation";
import {confirmWorkbookRepairPage,confirmWorkbookResearchPage} from "@/lib/procurement/legacyWorkbookRepairPage";

export async function confirmWorkbookRepairAction(form:FormData){
 const enquiryId=String(form.get("enquiryId")??"");
 if(!/^[A-Za-z0-9_.:-]{1,180}$/.test(enquiryId))redirect("/enquiries");
 const r=await confirmWorkbookRepairPage({enquiryId,reviewedDigest:String(form.get("reviewedDigest")??""),consentDigest:String(form.get("consentDigest")??""),confirmed:form.get("confirmRepair")==="yes"});
 if(r.status==="DENIED")redirect("/enquiries");
 redirect("/enquiries/"+encodeURIComponent(enquiryId)+"/repair-workbook?result="+encodeURIComponent(r.status));
}
export async function confirmWorkbookResearchAction(form:FormData){
 const enquiryId=String(form.get("enquiryId")??"");
 if(!/^[A-Za-z0-9_.:-]{1,180}$/.test(enquiryId))redirect("/enquiries");
 const r=await confirmWorkbookResearchPage({enquiryId,reviewedDigest:String(form.get("reviewedDigest")??""),confirmed:form.get("confirmResearch")==="yes"});
 if(r.status==="DENIED")redirect("/enquiries");
 redirect("/enquiries/"+encodeURIComponent(enquiryId)+"/repair-workbook?result="+encodeURIComponent(r.status));
}
