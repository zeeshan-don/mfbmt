import {authorizeOwner} from "../auth";
import {db} from "../db";
import {runWithTenant} from "../tenant";
import {parseJson} from "../json";
import {previewWorkbookResearchPromotion,confirmWorkbookResearchPromotion} from "./workbookResearchPromotion";
import {readVerifiedPausedSalesConsent} from "./existingTenantIntakePolicy";
import {previewLegacyWorkbookTakeover,commitLegacyWorkbookTakeover,workbookRepairJobKey} from "./legacyWorkbookHandoffCommit";

const safeId=(v:string)=>/^[A-Za-z0-9_.:-]{1,180}$/.test(v);
const digest=(v:string)=>/^[a-f0-9]{64}$/.test(v);
const xlsx="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const checkpoint=(id:string)=>"procurement.workbook.handoff.v1:"+id;
type Existing={digest:string;messageId:string;attachmentId:string;rows:number;readOnlyRepair?:{consentDigest:string;jobKey:string}};

async function originalFor(org:string,enquiryId:string){
 if(!safeId(enquiryId))return null;
 const e=await db.enquiry.findFirst({where:{organizationId:org,id:enquiryId,channel:"EMAIL",archivedAt:null,isDemo:false},select:{id:true,publicRef:true,attachments:{select:{id:true,organizationId:true,messageId:true,filename:true,mimeType:true},take:2}}});
 const a=e?.attachments[0];
 if(!e||e.attachments.length!==1||!a||a.organizationId!==org||!a.messageId||a.mimeType!==xlsx)return null;
 const m=await db.message.findFirst({where:{organizationId:org,id:a.messageId,enquiryId,direction:"INBOUND",channel:"EMAIL"},select:{id:true}});
 if(!m)return null;
 return {enquiryId:e.id,messageId:m.id,attachmentId:a.id,publicRef:e.publicRef,filename:a.filename};
}
function messageFor(err:unknown){
 const code=err instanceof Error?err.message:"";
 if(code==="HANDOFF_ORIGINAL_NOT_AVAILABLE"||code==="HANDOFF_ORIGINAL_CHANGED")return "Argus could not verify the stored original workbook. No repair was performed.";
 if(code==="HANDOFF_DOCUMENT_PROCESSOR_CONSENT_REQUIRED"||code==="HANDOFF_REPAIR_PAUSE_CONSENT_REQUIRED"||code==="HANDOFF_PROCESSOR_DISABLED")return "The current business-reading and optional paused Sales-reading permissions are required.";
 if(code==="HANDOFF_EXISTING_JOB_OR_EVIDENCE"||code==="HANDOFF_EXISTING_EFFECTS"||code==="HANDOFF_EDITED_OR_CONFIRMED")return "This request already has work or confirmed evidence that cannot be safely replaced. No changes were made.";
 if(code==="HANDOFF_STALE_REVIEW")return "The request changed after preview. Reopen the preview before confirming.";
 return "This original workbook does not meet the restricted repair requirements. No changes were made.";
}
/** The only actor identity used here comes from the current signed-in session.
 * The browser supplies the enquiry ID and reviewed digest only, never mailbox,
 * original IDs, user/tenant, arbitrary extraction rows or permissions. */
export async function previewWorkbookRepairPage(enquiryId:string){
 const owner=await authorizeOwner();if(!owner)return {status:"DENIED" as const};
 return runWithTenant({organizationId:owner.organizationId,userId:owner.id,source:"session"},async()=>{
  const scope=await originalFor(owner.organizationId,enquiryId);if(!scope)return {status:"DENIED" as const};
  const title={publicRef:scope.publicRef,filename:scope.filename};
  const prior=await db.appSetting.findFirst({where:{organizationId:owner.organizationId,key:checkpoint(enquiryId)},select:{value:true}});
  if(prior){
   const existing=parseJson<Existing|null>(prior.value,null);
   if(!existing?.readOnlyRepair||existing.messageId!==scope.messageId||existing.attachmentId!==scope.attachmentId||!digest(existing.digest)||existing.readOnlyRepair.jobKey!==workbookRepairJobKey(enquiryId,existing.digest))return {status:"BLOCKED" as const,...title,message:"A separate repair receipt already exists. Nothing has been reopened."};
   const job=await db.backgroundJob.findUnique({where:{organizationId_idempotencyKey:{organizationId:owner.organizationId,idempotencyKey:existing.readOnlyRepair.jobKey}},select:{status:true}});
   return {status:"COMMITTED" as const,...title,rowCount:existing.rows,jobStatus:job?.status??"NOT_QUEUED",reviewedDigest:existing.digest,promotion:job?.status==="COMPLETED"?await previewWorkbookResearchPromotion(enquiryId):null};
  }
  const permit=await db.$transaction(tx=>readVerifiedPausedSalesConsent(tx,owner.organizationId));
  if(!permit||permit.actorId!==owner.id)return {status:"CONSENT" as const,...title};
  try{
   const p=await previewLegacyWorkbookTakeover({enquiryId:scope.enquiryId,messageId:scope.messageId,attachmentId:scope.attachmentId});
   return {status:"READY" as const,...title,rowCount:p.rowCount,reviewedDigest:p.digest,consentDigest:permit.consentDigest};
  }catch(e){return {status:"BLOCKED" as const,...title,message:messageFor(e)};}
 });
}
export async function confirmWorkbookRepairPage(input:{enquiryId:string;reviewedDigest:string;consentDigest:string;confirmed:boolean}){
 const owner=await authorizeOwner();
 if(!owner||!input.confirmed||!safeId(input.enquiryId)||!digest(input.reviewedDigest)||!digest(input.consentDigest))return {status:"DENIED" as const};
 return runWithTenant({organizationId:owner.organizationId,userId:owner.id,source:"session"},async()=>{
  const scope=await originalFor(owner.organizationId,input.enquiryId);if(!scope)return {status:"DENIED" as const};
  const permit=await db.$transaction(tx=>readVerifiedPausedSalesConsent(tx,owner.organizationId));
  if(!permit||permit.actorId!==owner.id||permit.consentDigest!==input.consentDigest)return {status:"CONSENT" as const};
  try{
   const result=await commitLegacyWorkbookTakeover({enquiryId:scope.enquiryId,messageId:scope.messageId,attachmentId:scope.attachmentId,reviewedDigest:input.reviewedDigest,readOnlyRepair:{consentDigest:permit.consentDigest}});
   return {status:result.outcome,rowCount:result.rowCount,sendAllowed:false};
  }catch(e){return {status:"BLOCKED" as const,message:messageFor(e)};}
 });
}
export async function confirmWorkbookResearchPage(input:{enquiryId:string;reviewedDigest:string;confirmed:boolean}){
 const a=await authorizeOwner();if(!a||!input.confirmed||!safeId(input.enquiryId)||!digest(input.reviewedDigest))return {status:"DENIED" as const};
 return runWithTenant({organizationId:a.organizationId,userId:a.id,source:"session"},()=>confirmWorkbookResearchPromotion(input.enquiryId,input.reviewedDigest,input.confirmed));
}
