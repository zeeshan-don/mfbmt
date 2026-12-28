import {createHash} from "node:crypto";
import type {Prisma,SourcingMessage} from "@prisma/client";
import {db} from "../db";
import {parseJson} from "../json";
import {requireTenantId} from "../tenant";
import {lockCommercialEnquiry} from "../commercial/enquiryLock";
import {supplierOutreachAddress} from "../unattended/outreachShortlist";
import {SUPPLIER_REMINDER_TERMS} from "../unattended/commercialWording";
import {enqueueUnattendedMessage,dispatchPendingForEnquiry,verifiedNativeReminderPlan} from "../unattended/planning";
import {activeReminderPolicy,currentDurableReminderScope,isDurableOutreachGrant,preliminaryRecordingEnvironment,preliminaryQuotaAvailable} from "./durableOutreachGrant";
import {sourceFirstPlanCoverage} from "./sourceFirstCoverage";
import {isActiveV2Case} from "./activeCaseOwnership";

type Tx=Prisma.TransactionClient;
type Candidate={requestId:string;dueAt:string;digest:string;grantId:string;policy:NonNullable<Awaited<ReturnType<typeof activeReminderPolicy>>>;initial:SourcingMessage;sender:string;threadId:string|null;providerThreadId:string;parent:string;subject:string;body:string;sourceId:string;sourceVersion:string;operationKey:string};
type Claim={org:string;enquiryId:string;grantId:string;kind:string;recipient?:string;sender?:string|null;operation:string;subject?:string;body?:string;providerThreadId?:string|null;inReplyTo?:string|null;references?:string|null};
const sha=(v:unknown)=>createHash("sha256").update(JSON.stringify(v)).digest("hex");
const operationKey=(initial:string)=>"native-reminder:"+sha(initial);
const recordingGrant=(generation:string)=>"recording-reminder:"+generation;
export const isRecordedReminderGrant=(id:string)=>/^recording-reminder:[a-f0-9-]{36}$/.test(id);

/** Preliminary reminders require their own owner opt-in. Historical grant
 * expiry is sending authority only; a fresh same-generation standing owner
 * authorization determines reminder authority, not the expired first send. */
async function preliminaryCandidate(c:Tx,org:string,enquiryId:string,initial:SourcingMessage,sourceId?:string,sourceVersion?:string,pendingId?:string):Promise<Candidate|null>{
 if(await requireTenantId()!==org||initial.organizationId!==org||initial.enquiryId!==enquiryId||initial.kind!=="CLARIFICATION"||initial.threadId||!initial.sentAt||!initial.providerMessageId||!initial.providerThreadId||!initial.senderAddress)return null;
 const [p,proof]=await Promise.all([activeReminderPolicy(c,org),(await import("./nativePreliminaryOptions")).sentPreliminaryParent(c,org,initial)]),now=Date.now();
 if(!p||p.policy.preliminaryReminder!==true||p.policy.preliminaryOptions!==true||!proof||proof.grant.generation!==p.policy.generation||proof.grant.mailboxConnectionId!==p.policy.mailboxConnectionId||proof.grant.sender!==p.policy.mailboxAddress||p.policyVersion!==initial.policyVersion||initial.sentAt.getTime()<Date.parse(p.policy.issuedAt)||initial.sentAt.getTime()>now||!await isActiveV2Case(c,org,enquiryId))return null;
 const current=await(await import("./responsesAgent")).caseRequestSource(c,org,{enquiryId,jobId:"",workerId:"",attempt:0});
 if(!current.data||current.data.sourceId!==proof.grant.sourceId||current.version!==proof.grant.sourceVersion||current.data.triage!=="DEMAND"||!current.data.allowNonbindingRfq||current.data.readOnlyHeldReplay||current.data.repairResearchOnly||sourceId!==undefined&&sourceId!==current.data.sourceId||sourceVersion!==undefined&&sourceVersion!==current.version)return null;
 sourceId=current.data.sourceId;sourceVersion=current.version;
 const enquiry=await c.enquiry.findFirst({where:{organizationId:org,id:enquiryId,archivedAt:null,isDemo:false,status:{notIn:["CLOSED","REJECTED","IGNORED","APPROVED","QUOTED","AWAITING_APPROVAL"]}},select:{responseDeadline:true}});if(!enquiry)return null;
 const due=new Date(initial.sentAt.getTime()+p.delayHours*3600000),deadline=(await import("./caseWait")).boundedSupplierResponseDeadline(initial.sentAt,enquiry.responseDeadline),expiry=Math.min(+deadline,Date.parse(p.policy.expiresAt));if(+due>=expiry||now>=expiry||!await preliminaryQuotaAvailable(c,org,enquiryId,p.policy,1))return null;
 const supplier=await c.supplier.findFirst({where:{organizationId:org,id:proof.group.supplierId,status:"ACTIVE",identityStatus:"VERIFIED",isDemo:false,doNotContact:false,bouncedAt:null},select:{name:true,notes:true,email:true,lastVerifiedAt:true,contacts:{select:{email:true}}}});
 if(!supplier||!supplier.lastVerifiedAt||+supplier.lastVerifiedAt>now||now-+supplier.lastVerifiedAt>=30*86400000||/sample|test only|do not use/i.test(supplier.name+" "+(supplier.notes??""))||supplierOutreachAddress(supplier.email,supplier.contacts)!==initial.recipient||await c.excludedContact.findFirst({where:{organizationId:org,identifier:{in:[initial.recipient,...[supplier.email,...supplier.contacts.map(x=>x.email)].filter((x):x is string=>typeof x==="string").map(x=>x.trim().toLowerCase())]}}}))return null;
 const ref=initial.subject?.match(/\[ARGUS-OPTIONS:[a-f0-9]{24}\]/i)?.[0];if(!ref||!proof.group.lineIds.length)return null;
 const rows=await c.enquiryItem.findMany({where:{organizationId:org,enquiryId,retiredAt:null,id:{in:proof.group.lineIds}}});if(rows.length!==proof.group.lineIds.length||rows.some(r=>{const e=parseJson<{sourceId?:string;sourceVersion?:string;descriptionEvidence?:string}>(r.extractedJson,{});return e.sourceId!==sourceId||e.sourceVersion!==sourceVersion||e.descriptionEvidence!==r.description;}))return null;
 const [reply,retained,other,quote,po]=await Promise.all([
  c.supplierEmailReply.findFirst({where:{organizationId:org,receivedAt:{gte:initial.sentAt},OR:[{providerThreadId:initial.providerThreadId},{inReplyTo:{contains:initial.providerMessageId}},{referencesHeader:{contains:initial.providerMessageId}},{subject:{contains:ref}},{correlationJson:{contains:initial.id}}]},select:{id:true}}),
  c.message.findFirst({where:{organizationId:org,channel:"EMAIL",direction:"INBOUND",receivedAt:{gte:initial.sentAt},OR:[{subject:{contains:ref}},{rawMeta:{contains:initial.providerThreadId}},{rawMeta:{contains:initial.providerMessageId}}]},select:{id:true}}),
  c.sourcingMessage.findFirst({where:{organizationId:org,enquiryId,recipient:initial.recipient,id:{notIn:[initial.id,...(pendingId?[pendingId]:[])]},kind:{in:["RFQ_INITIAL","RFQ_AMENDMENT","NEGOTIATION","REMINDER","CLARIFICATION"]}},select:{id:true}}),
  c.customerQuotation.findFirst({where:{organizationId:org,enquiryId},select:{id:true}}),c.approval.findFirst({where:{organizationId:org,enquiryId,type:{in:["CUSTOMER_QUOTATION","SUPPLIER_PO"]}},select:{id:true}})
 ]);if(reply||retained||other||quote||po)return null;
 const subject="Reminder - "+initial.subject,body=["Dear Supplier,","","Please let us know whether you can provide the information requested in our preliminary product-options email and retain the reference "+ref+" in your reply.","This is a nonbinding request for information; no purchase or price commitment is made.","","Regards,","Procurement"].join("\n");
 const digest=sha([org,enquiryId,sourceId,sourceVersion,initial.id,proof.outboundId,proof.group.groupId,proof.group.proof,initial.sentAt.toISOString(),initial.providerThreadId,initial.providerMessageId,initial.recipient,initial.senderAddress,p.policy.generation,p.policyVersion,p.delayHours,due.toISOString(),subject,body]);
 return {requestId:initial.id,dueAt:due.toISOString(),digest,grantId:proof.grant.id,policy:p,initial,sender:initial.senderAddress,threadId:null,providerThreadId:initial.providerThreadId,parent:initial.providerMessageId,subject,body,sourceId,sourceVersion,operationKey:operationKey(initial.id)};
}
/** Only the same exact, current, initially sent native RFQ may receive a
 * reminder. Neither a recipient in the model's text nor any prior negotiation
 * is authority. Retained matched and unmatched replies are both suppressors. */
async function candidate(c:Tx,org:string,enquiryId:string,initial:SourcingMessage,sourceId?:string,sourceVersion?:string,pendingId?:string):Promise<Candidate|null>{
 if(initial.kind==="CLARIFICATION")return preliminaryCandidate(c,org,enquiryId,initial,sourceId,sourceVersion,pendingId);
 if(await requireTenantId()!==org||initial.organizationId!==org||initial.enquiryId!==enquiryId||initial.kind!=="RFQ_INITIAL"||initial.status!=="SENT"||initial.round!==1||initial.batchId||initial.mailboxRole!=="PROCUREMENT"||!initial.senderAddress||!initial.threadId||!initial.providerThreadId||!initial.providerMessageId||!initial.outboundMessageId||!initial.sentAt)return null;
 const p=await activeReminderPolicy(c,org),now=new Date();if(!p||!await isActiveV2Case(c,org,enquiryId)||initial.senderAddress!==p.policy.mailboxAddress||initial.policyVersion!==p.policyVersion||initial.sentAt>now||initial.sentAt.getTime()<Date.parse(p.policy.issuedAt))return null;
 const current=await(await import("./responsesAgent")).caseRequestSource(c,org,{enquiryId,jobId:"",workerId:"",attempt:0});
 if(!current.data||current.data.triage!=="DEMAND"||!current.data.allowNonbindingRfq||current.data.readOnlyHeldReplay||current.data.repairResearchOnly||sourceId!==undefined&&sourceId!==current.data.sourceId||sourceVersion!==undefined&&sourceVersion!==current.version)return null;
 sourceId=current.data.sourceId;sourceVersion=current.version;
 const decision=parseJson<{responsesOutreachGrant?:string;providerSimulated?:boolean}>(initial.decisionJson,{}),recorded=preliminaryRecordingEnvironment()&&decision.responsesOutreachGrant==="recording"&&decision.providerSimulated===true;
 if(!recorded&&(!decision.responsesOutreachGrant||!isDurableOutreachGrant(decision.responsesOutreachGrant)||decision.providerSimulated!==false))return null;
 const actualGrant=recorded?{id:recordingGrant(p.policy.generation),expires:new Date(Math.min(initial.sentAt.getTime()+86400000,Date.parse(p.policy.expiresAt))).toISOString()}:await currentDurableReminderScope(c,org,enquiryId,initial.recipient,initial.senderAddress);
 if(!actualGrant||!recorded&&actualGrant.id!==decision.responsesOutreachGrant||Date.parse(actualGrant.expires)<=+now)return null;
 const enq=await c.enquiry.findFirst({where:{organizationId:org,id:enquiryId,archivedAt:null,isDemo:false,status:{notIn:["CLOSED","REJECTED","IGNORED","APPROVED","QUOTED","AWAITING_APPROVAL"]}},select:{publicRef:true,responseDeadline:true}});
 if(!enq||!/^[A-Za-z0-9_.-]{1,80}$/.test(enq.publicRef??""))return null;
 const due=new Date(initial.sentAt.getTime()+p.delayHours*3600000),expiry=Math.min(Date.parse(actualGrant.expires),Date.parse(p.policy.expiresAt),enq.responseDeadline?.getTime()??Infinity);
 if(+due>=expiry||+now>=expiry||!await preliminaryQuotaAvailable(c,org,enquiryId,p.policy,1))return null;
 const [thread,ledger,plan]=await Promise.all([
  c.supplierThread.findFirst({where:{organizationId:org,id:initial.threadId,enquiryId,supplierEmail:initial.recipient,status:"AWAITING",providerThreadId:initial.providerThreadId,providerMessageId:initial.providerMessageId,lastInboundAt:null},include:{lines:true}}),
  c.outboundMessage.findFirst({where:{organizationId:org,id:initial.outboundMessageId,operationKey:initial.operationKey,kind:"SUPPLIER_RFQ",channel:"EMAIL",relatedType:"Enquiry",relatedId:enquiryId,status:"SENT",recipient:initial.recipient,providerMessageId:initial.providerMessageId,providerThreadId:initial.providerThreadId,sentAt:initial.sentAt,attempts:{gt:0},claimToken:null,leaseExpiresAt:null}}),
  verifiedNativeReminderPlan(c,org,enquiryId,sourceVersion,initial.senderAddress,decision.responsesOutreachGrant!),
 ]);
 if(!thread||thread.firstSentAt?.getTime()!==initial.sentAt.getTime()||!ledger||ledger.body!==initial.body||ledger.subject!==initial.subject||!plan||plan.payload.policyVersion!==p.policyVersion||!/^[A-Za-z0-9_.-]{8,100}$/.test(thread.correlationToken))return null;
 const supplier=await c.supplier.findFirst({where:{organizationId:org,id:thread.supplierId,status:{in:["ACTIVE","UNVERIFIED"]},isDemo:false,doNotContact:false,bouncedAt:null},select:{name:true,notes:true,email:true,contacts:{select:{email:true},orderBy:{isPrimary:"desc"}}}});
 if(!supplier||/sample|test only|do not use/i.test(supplier.name+" "+(supplier.notes??""))||supplierOutreachAddress(supplier.email,supplier.contacts)!==initial.recipient||await c.excludedContact.findFirst({where:{organizationId:org,identifier:{in:[initial.recipient,...[supplier.email,...supplier.contacts.map(x=>x.email)].filter((x):x is string=>typeof x==="string").map(x=>x.trim().toLowerCase())]}},select:{id:true}}))return null;
 const included=plan.payload.lines.filter(l=>thread.lines.some(t=>t.enquiryItemId===l.enquiryItemId));
 if(!included.length||included.length!==thread.lines.length||!await sourceFirstPlanCoverage(c,{org,enquiryId,sourceId,sourceVersion},plan.payload.lines,null))return null;
 const lines=await c.enquiryItem.findMany({where:{organizationId:org,enquiryId,retiredAt:null,id:{in:included.map(l=>l.enquiryItemId)}}});
 if(lines.length!==included.length||included.some(l=>{const r=lines.find(x=>x.id===l.enquiryItemId),proof=parseJson<{sourceId?:string;sourceVersion?:string}>(r?.extractedJson??null,{});return !r||r.description!==l.description||r.quantity!==l.quantity||r.unit!==l.unit||r.lineNo!==l.lineNo||r.reviewStatus!=="PENDING"||r.specSource!=="EXTRACTED"||r.specConfirmedAt||proof.sourceId!==sourceId||proof.sourceVersion!==sourceVersion;}))return null;
 // Any subsequent action or response, including an unmatched retained message
 // correlated by the exact provider thread/parent/token, cancels the no-reply
 // premise. Never infer a response from status alone and never ignore a hold.
 const ref="[ARGUS-RFQ:"+thread.correlationToken+"]",sameThreadIds=[initial.id,...(pendingId?[pendingId]:[])];
 const [later,offers,commercialQuote,ownerApproval,received,retained]=await Promise.all([
  c.sourcingMessage.findFirst({where:{organizationId:org,enquiryId,threadId:thread.id,id:{notIn:sameThreadIds}},select:{id:true}}),
  c.sourcingOfferVersion.findFirst({where:{organizationId:org,enquiryId,threadId:thread.id},select:{id:true}}),
  c.customerQuotation.findFirst({where:{organizationId:org,enquiryId},select:{id:true}}),
  c.approval.findFirst({where:{organizationId:org,enquiryId,type:{in:["CUSTOMER_QUOTATION","SUPPLIER_PO"]}},select:{id:true}}),
  c.supplierEmailReply.findFirst({where:{organizationId:org,receivedAt:{gte:initial.sentAt},OR:[{providerThreadId:initial.providerThreadId},{inReplyTo:{contains:initial.providerMessageId}},{referencesHeader:{contains:initial.providerMessageId}},{subject:{contains:ref}},{correlationJson:{contains:thread.id}},{correlationJson:{contains:initial.id}}]},select:{id:true}}),
  c.message.findFirst({where:{organizationId:org,channel:"EMAIL",direction:"INBOUND",receivedAt:{gte:initial.sentAt},OR:[{subject:{contains:ref}},{rawMeta:{contains:initial.providerThreadId}},{rawMeta:{contains:initial.providerMessageId}},{rawMeta:{contains:thread.id}},{rawMeta:{contains:initial.id}}]},select:{id:true}}),
 ]);
 if(later||offers||commercialQuote||ownerApproval||received||retained)return null;
 const subject="Reminder RFQ "+enq.publicRef+" - "+ref,body=["Dear Supplier,","","Our RFQ "+enq.publicRef+" is still awaiting your quotation. "+SUPPLIER_REMINDER_TERMS,"","Please reply to this email and keep the reference "+ref+" in the subject.","","Regards,","Procurement"].join("\n");
 const digest=sha([org,enquiryId,sourceId,sourceVersion,initial.id,ledger.id,thread.id,initial.sentAt.toISOString(),initial.providerThreadId,initial.providerMessageId,initial.recipient,initial.senderAddress,plan.id,plan.proof,actualGrant.id,p.policy.generation,p.policyVersion,p.delayHours,due.toISOString(),subject,body]);
 return {requestId:initial.id,dueAt:due.toISOString(),digest,grantId:actualGrant.id,policy:p,initial,sender:initial.senderAddress,threadId:thread.id,providerThreadId:initial.providerThreadId,parent:initial.providerMessageId,subject,body,sourceId,sourceVersion,operationKey:operationKey(initial.id)};
}

export async function nativeReminderCandidates(c:Tx,org:string,enquiryId:string,sourceId:string,sourceVersion:string){
 if(!await activeReminderPolicy(c,org))return [];
 const initials=await c.sourcingMessage.findMany({where:{organizationId:org,enquiryId,kind:{in:["RFQ_INITIAL","CLARIFICATION"]},status:"SENT",batchId:null},orderBy:{id:"asc"},take:13});if(initials.length>12)return [];
 const result=[];for(const i of initials){const x=await candidate(c,org,enquiryId,i,sourceId,sourceVersion);if(x)result.push({requestId:x.requestId,dueAt:x.dueAt,digest:x.digest});}return result;
}

type Job={jobId:string;workerId:string;attempt:number;enquiryId:string};
export async function queueNativeSupplierReminder(c:Tx,org:string,j:Job,source:{sourceId:string;sourceVersion:string},requestId:unknown){
 if(typeof requestId!=="string"||!await c.backgroundJob.findFirst({where:{organizationId:org,id:j.jobId,status:"PROCESSING",lockedBy:j.workerId,attempts:j.attempt,leaseExpiresAt:{gt:new Date()}},select:{id:true}}))return null;
 const initial=await c.sourcingMessage.findFirst({where:{organizationId:org,enquiryId:j.enquiryId,id:requestId}}),x=initial&&await candidate(c,org,j.enquiryId,initial,source.sourceId,source.sourceVersion);
 if(!x||Date.parse(x.dueAt)>Date.now())return null;
 // The one-shot operation identity is tied to the original initial RFQ, not
 // the reminder policy generation, so a reauthorization cannot resend it.
 const queued=await enqueueUnattendedMessage({enquiryId:j.enquiryId,threadId:x.threadId,kind:"REMINDER",round:1,operationKey:x.operationKey,recipient:x.initial.recipient,subject:x.subject,body:x.body,policyVersion:x.policy.policyVersion,decision:{nativeReminder:{requestId:x.requestId,dueAt:x.dueAt,digest:x.digest,sourceId:x.sourceId,sourceVersion:x.sourceVersion,generation:x.policy.policy.generation,jobId:j.jobId,workerId:j.workerId,attempt:j.attempt},responsesOutreachGrant:x.grantId,permission:"automatic_within_policy",policyVersion:x.policy.policyVersion},metadata:{initialRequestId:x.requestId,reminderDigest:x.digest}},{client:c,senderAddress:x.sender});
 return queued.created&&queued.message?.id?queued.message.id:null;
}

/** Both pre-dispatch and atomic transport-quota claim revalidate the same
 * proof. The latter additionally requires the single claimed ledger, exact
 * provider parent and still-live native worker lease. */
export async function validateNativeReminderDispatch(c:Tx,a:Claim,stage:"queued"|"sending"="sending"){
 if(a.kind!=="REMINDER"||!a.recipient||!a.sender)return null;
 if(stage==="sending")await lockCommercialEnquiry(c,a.enquiryId);
 const m=await c.sourcingMessage.findFirst({where:{organizationId:a.org,enquiryId:a.enquiryId,id:a.operation,kind:"REMINDER",status:stage==="queued"?"QUEUED":"SENDING",recipient:a.recipient,senderAddress:a.sender,mailboxRole:"PROCUREMENT",batchId:null,round:1,sentAt:null,providerMessageId:null,providerThreadId:null}});
 const d=parseJson<{responsesOutreachGrant?:string;nativeReminder?:{requestId:string;dueAt:string;digest:string;sourceId:string;sourceVersion:string;generation:string;jobId:string;workerId:string;attempt:number}}>(m?.decisionJson??null,{}),r=d.nativeReminder;
 if(!m||!r||d.responsesOutreachGrant!==a.grantId||!m.outboundMessageId||typeof r.jobId!=="string"||typeof r.workerId!=="string"||!Number.isSafeInteger(r.attempt))return null;
 const initial=await c.sourcingMessage.findFirst({where:{organizationId:a.org,enquiryId:a.enquiryId,id:r.requestId}}),x=initial&&await candidate(c,a.org,a.enquiryId,initial,r.sourceId,r.sourceVersion,m.id);
 if(!x||Date.parse(x.dueAt)>Date.now()||x.digest!==r.digest||x.dueAt!==r.dueAt||x.policy.policy.generation!==r.generation||x.grantId!==a.grantId||m.operationKey!==x.operationKey||m.threadId!==x.threadId||m.policyVersion!==x.policy.policyVersion||m.subject!==x.subject||m.body!==x.body||a.subject!==x.subject||a.body!==x.body||m.attachmentsJson!=="[]"||m.attachmentStorageJson!=="[]")return null;
 const ledger=await c.outboundMessage.findFirst({where:{organizationId:a.org,id:m.outboundMessageId,operationKey:m.operationKey,kind:"SUPPLIER_REMINDER",channel:"EMAIL",relatedType:"Enquiry",relatedId:a.enquiryId,recipient:a.recipient,subject:x.subject,body:x.body,providerMessageId:null,providerThreadId:null,sentAt:null,status:stage==="queued"?"PENDING":"SENDING",attempts:stage==="queued"?0:1,...(stage==="queued"?{claimToken:null,leaseExpiresAt:null}:{claimToken:{not:null},leaseExpiresAt:{gt:new Date()}})}});
 if(!ledger)return null;
 const metadata=parseJson<{initialRequestId?:string;reminderDigest?:string;threadId?:string;enquiryId?:string;sourcingKind?:string;mailboxRole?:string;senderAddress?:string}>(ledger.metadataJson,{});
 if(metadata.initialRequestId!==x.requestId||metadata.reminderDigest!==x.digest||metadata.threadId!==x.threadId||metadata.enquiryId!==a.enquiryId||metadata.sourcingKind!=="REMINDER"||metadata.mailboxRole!=="PROCUREMENT"||metadata.senderAddress!==x.sender||!await c.backgroundJob.findFirst({where:{organizationId:a.org,id:r.jobId,status:"PROCESSING",lockedBy:r.workerId,attempts:r.attempt,leaseExpiresAt:{gt:new Date()}},select:{id:true}}))return null;
 if(stage==="sending"&&(a.providerThreadId!==x.providerThreadId||a.inReplyTo!==x.parent||a.references!==x.parent))return null;
 return {grant:{id:x.grantId},policy:x.policy.policy};
}

export async function currentNativeReminderGrant(c:Tx,org:string,enquiryId:string,recipient?:string,sender?:string|null){
 if(!recipient||!sender)return null;
 const m=await c.sourcingMessage.findMany({where:{organizationId:org,enquiryId,kind:"REMINDER",status:{in:["QUEUED","SENDING"]},recipient,senderAddress:sender},take:2});if(m.length!==1)return null;
 const grant=parseJson<{responsesOutreachGrant?:string}>(m[0].decisionJson,{}).responsesOutreachGrant;
 // The final atomic transport claim supplies and compares actual parent/thread.
 // This preliminary resolver must not pretend to have those transport values.
 if(!grant)return null;
 if(m[0].status==="QUEUED")return (await validateNativeReminderDispatch(c,{org,enquiryId,kind:"REMINDER",recipient,sender,grantId:grant,operation:m[0].id,subject:m[0].subject??undefined,body:m[0].body},"queued"))?.grant.id??null;
 const d=parseJson<{nativeReminder?:{requestId:string;sourceId:string;sourceVersion:string;digest:string}}>(m[0].decisionJson,{}).nativeReminder;
 if(!d)return null;const i=await c.sourcingMessage.findFirst({where:{organizationId:org,enquiryId,id:d.requestId}}),x=i&&await candidate(c,org,enquiryId,i,d.sourceId,d.sourceVersion,m[0].id);
 return x&&x.digest===d.digest&&x.grantId===grant&&Date.parse(x.dueAt)<=Date.now()?grant:null;
}

/** Resolve the original, threadless options provider parent for fixed reminder transport. */
export async function prepareNativePreliminaryReminder(c:Tx,a:Claim){
 const m=await c.sourcingMessage.findFirst({where:{organizationId:a.org,enquiryId:a.enquiryId,id:a.operation,kind:"REMINDER",threadId:null,status:"QUEUED"}}),d=parseJson<{nativeReminder?:{requestId:string;sourceId:string;sourceVersion:string;digest:string}}>(m?.decisionJson??null,{}).nativeReminder;
 if(!m||!d||!await validateNativeReminderDispatch(c,a,"queued"))return null;
 const initial=await c.sourcingMessage.findFirst({where:{organizationId:a.org,enquiryId:a.enquiryId,id:d.requestId,kind:"CLARIFICATION"}}),x=initial&&await preliminaryCandidate(c,a.org,a.enquiryId,initial,d.sourceId,d.sourceVersion,m.id);
 return x&&x.digest===d.digest?{providerThreadId:x.providerThreadId,parent:x.parent,evidence:{kind:"NONBINDING_PRELIMINARY_OPTIONS_REMINDER",commercialUse:false,originalRequestId:x.requestId,sourceVersion:x.sourceVersion,previouslyIssuedOptions:true,oneReminderOnly:true}}:null;
}
export async function dispatchNativeSupplierReminder(enquiryId:string,id:string){
 await dispatchPendingForEnquiry(enquiryId,{exactReminderMessageIds:[id]});
 const m=await db.sourcingMessage.findFirst({where:{organizationId:await requireTenantId(),id,enquiryId,kind:"REMINDER"},select:{status:true,providerMessageId:true}});
 return m?.status==="SENT"&&m.providerMessageId?{ok:true,code:"NATIVE_SUPPLIER_REMINDER_SENT"}:{ok:false,code:m?.status==="UNCERTAIN"||m?.status==="SENDING"?"REMINDER_DELIVERY_UNCERTAIN":"DURABLE_OUTREACH_REMINDER_BLOCKED"};
}
