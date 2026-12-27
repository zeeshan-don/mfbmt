import { recordBillableEnquiryUsage } from "../billing/enquiryMeter";
import {createHash} from "node:crypto";
import type {Prisma} from "@prisma/client";
import {z} from "zod";
import {db} from "../db";
import {requireTenantId} from "../tenant";
import {parseJson} from "../json";
import {canonicalPhone,parseEmailAddress,isPrivateCategory} from "../intake/identity";
import {hasRecordedEmailAuthenticationFailure,explicitSingleRasterRequest} from "../workflow/unknownSenderImageHold";
import {JOB_TYPES} from "../constants";
import {enqueueJob} from "../workflow/jobs";
import {nextNumber} from "../workflow/sequences";
import {lockCommercialEnquiry} from "../commercial/enquiryLock";
import {authoredQuoteRevisionEvidence} from "./caseQuoteRevision";
import {currentCustomerDeliveryLocation,currentCustomerQuoteCurrency,currentCustomerDeliveryTarget,rfqCustomerTermSourceSelect} from "../unattended/rfqCustomerTerms";

import {nativeIntakeEnabled,attachmentRequestSubject} from "./defaultIntakePolicy";
import {caseRequestSource} from "./responsesAgent";
import {caseOriginalGrantKey} from "./caseOriginalEvidence";
import {soleBuyerWorkbookCover} from "./buyerOfficeRequestScope";
import {scopeRetainedCustomerEmail,type StoredHtmlReplyScope} from "../email/inboundBody";
import {readMailboxSetupState} from "../onboarding/readiness";
import {getMailboxConfig} from "../email/mailboxes";
import {readVerifiedWaitingSalesConsent,readVerifiedPausedSalesConsent,nativePolicyConsentDigest,restoreVerifiedNativeReadingInTransaction} from "./existingTenantIntakePolicy";
import {recordPendingSalesHold,readPendingSalesHold,finishedPendingSalesKey,mailboxIdentityDigest,waitingSalesReason,waitingPausedSalesReason,type PendingSalesMarker} from "./pendingIntakeReplay";
type Tx=Prisma.TransactionClient;
type Job={jobId:string;workerId:string;attempt:number;enquiryId:string};
const hash=(s:string)=>createHash("sha256").update(s).digest("hex");
export const caseTriageKey=(enquiry:string)=>"procurement.case.triage.v1:"+enquiry;
const dispositions=["DEMAND","NON_DEMAND","MIXED","INSUFFICIENT"] as const;
export const headerContentOnlyScope=(headers?:Record<string,string>)=>Object.entries(headers??{}).some(([k,v])=>/^list-unsubscribe/i.test(k)||(/^auto-submitted$/i.test(k)&&(typeof v!=="string"||v.trim().toLowerCase()!=="no")));
const parsedMark=z.object({v:z.literal(1),sourceId:z.string(),organizationId:z.string(),enquiryId:z.string(),fingerprint:z.string().length(64),state:z.enum(["PENDING",...dispositions]),sourceVersion:z.string().nullable(),quoteHash:z.string().nullable(),headerContentOnly:z.literal(true).optional(),heldReplay:z.object({consentKind:z.enum(["WAITING_POLICY","WAITING_PAUSE"]).optional(),actorId:z.string(),policyDigest:z.string().regex(/^[a-f0-9]{64}$/)}).strict().optional(),repairReadOnly:z.object({actorId:z.string().min(1),policyDigest:z.string().regex(/^[a-f0-9]{64}$/),consentDigest:z.string().regex(/^[a-f0-9]{64}$/),pausedAt:z.string().datetime()}).strict().optional()}).strict();
const authShape=z.object({enabled:z.literal(true),processor:z.literal("OPENAI_RESPONSES"),agentFirst:z.object({enabled:z.literal(true),maxCalls:z.number().int().min(1).max(96),maxUsd:z.number().positive().max(1000),governor:z.boolean().optional()}).strict(),allowFirstContactTriage:z.boolean().optional(),allowSalesText:z.boolean().optional(),allowWhatsAppText:z.boolean().optional(),mailbox:z.string().optional(),whatsAppNumberId:z.string().optional()}).passthrough();
const sourceFields={id:true,externalMessageId:true,organizationId:true,conversationId:true,enquiryId:true,direction:true,channel:true,fromAddress:true,toPhoneNumberId:true,body:true,bodyRetained:true,bodyHash:true,subject:true,rawMeta:true,skipReason:true,processingStatus:true,classification:true,classificationSource:true,classificationReason:true,classificationConfidence:true,createdAt:true,receivedAt:true,toAddress:true,conversation:{select:{organizationId:true,contactId:true}},attachments:{select:{id:true,sha256:true,sizeBytes:true,messageId:true,enquiryId:true,organizationId:true,mimeType:true,filename:true},orderBy:{id:"asc"}}} as const;
type Source=Prisma.MessageGetPayload<{select:typeof sourceFields}>;
const stamp=(m:Source)=>hash(JSON.stringify([m.organizationId,m.id,m.conversationId,m.channel,m.externalMessageId,m.fromAddress,m.toPhoneNumberId,m.receivedAt.toISOString(),m.bodyHash,m.subject,m.rawMeta,m.attachments.map(a=>[a.id,a.sha256,a.sizeBytes,a.mimeType,a.filename])]));
const readSource=(tx:Tx,org:string,source:string)=>tx.message.findFirst({where:{id:source,organizationId:org},select:sourceFields});
const policy=async(tx:Tx,org:string)=>authShape.safeParse(parseJson((await tx.appSetting.findFirst({where:{organizationId:org,key:"procurement.agent.v1"},select:{value:true}}))?.value??null,null));
const recipient=(s:string)=>s.includes("@")?parseEmailAddress(s):canonicalPhone(s);
async function excluded(tx:Tx,org:string,sender:string,phone:string|null){
 const ids=new Set([recipient(sender),canonicalPhone(phone)].filter(Boolean));
 return (await tx.excludedContact.findMany({where:{organizationId:org},select:{category:true,identifier:true}})).some(x=>isPrivateCategory(x.category)&&ids.has(recipient(x.identifier)));
}
type Meta={nativeSalesOrigin?:{connectionId:string;provider:string;address:string};emailHeaders?:Record<string,string>;excludedCategory?:unknown;bodyTruncated?:boolean;attachmentFetchIncomplete?:boolean;nativePendingCutoverV1?:boolean;htmlReplyScope?:StoredHtmlReplyScope;authoredInlineAttachmentAmbiguous?:boolean;pendingMedia?:unknown[];mediaFailures?:unknown[];whatsappReplyToId?:string;whatsappProcurementReceipt?:{version:number;kind:string;number:string;payloadSha:string;receivedAt:string};whatsappNativeImageReceipt?:{version:number;mediaId:string;attachmentId:string;sha256:string;mimeType:string;sizeBytes:number;filename:string}};
async function sourcePermitted(tx:Tx,org:string,m:Source,p:z.infer<typeof authShape>,contactId:string|null){
 if(m.attachments.some(a=>a.enquiryId!==m.enquiryId||a.organizationId!==org||a.messageId!==m.id))return false;
 if(m.direction!=="INBOUND"||m.skipReason||!m.bodyRetained||m.body===null||m.bodyHash!==hash(m.body)||m.classificationSource==="owner"||m.processingStatus==="IGNORED")return false;
 const meta=parseJson<Meta|null>(m.rawMeta,null);if(!meta||meta.excludedCategory||meta.bodyTruncated||meta.attachmentFetchIncomplete||meta.authoredInlineAttachmentAmbiguous||meta.pendingMedia?.length||meta.mediaFailures?.length)return false;
 const contact=contactId?await tx.contact.findFirst({where:{organizationId:org,id:contactId},select:{email:true,phone:true,kind:true}}):null;
 const known=!!contact&&["CUSTOMER","SUPPLIER"].includes(contact.kind);
 if((contactId&&!contact)||isPrivateCategory(contact?.kind)||await excluded(tx,org,m.fromAddress,contact?.phone??null))return false;
 if(!known){
  // A new correspondent may release only the owner-authorized current source. Never
  // establish supplier identity, send rights, or a relationship from an inbound address.
  // Email attachments retain the existing source rules; first-contact WhatsApp media
  // must meet the narrowly scoped verified single-raster admission rules below.
  // For a first-time WhatsApp sender the explicit single-image request is only an
  // intake candidate; the exact signed provider and native image receipts below remain mandatory.
  const firstWaRaster = m.channel==="WHATSAPP" && m.attachments.length===1 && p.allowWhatsAppImages===true && meta.whatsappProcurementReceipt?.kind==="image" && explicitSingleRasterRequest(m.body);
  if(!p.allowFirstContactTriage||(m.attachments.length&&m.channel!=="EMAIL"&&!firstWaRaster)||(contact&&contact.kind!=="UNKNOWN"))return false;
  const a=m.channel==="EMAIL"?parseEmailAddress(m.fromAddress):canonicalPhone(m.fromAddress);if(!a)return false;
  const rows=await tx.contact.findMany({where:m.channel==="EMAIL"?{organizationId:org,email:{equals:a,mode:"insensitive"}}:{organizationId:org,phone:a},select:{id:true},take:2});
  if(rows.length>1||(rows.length===1&&rows[0].id!==contactId))return false;
 }
 if(m.channel==="EMAIL"){
  const a=parseEmailAddress(m.fromAddress),o=meta.nativeSalesOrigin;if(!p.allowSalesText||!a||(contact&&parseEmailAddress(contact.email)!==a)||!o||typeof o.address!=="string"||!["GMAIL","MICROSOFT365"].includes(o.provider)||!p.mailbox||p.mailbox.toLowerCase()!==o.address.toLowerCase()||hasRecordedEmailAuthenticationFailure(meta.emailHeaders))return false;
  if(Object.entries(meta.emailHeaders??{}).some(([k,v])=>k.trim().toLowerCase()==="from"&&parseEmailAddress(v)!==a))return false;
  if(contact&&await tx.contact.count({where:{organizationId:org,email:{equals:a,mode:"insensitive"}}})!==1)return false;
  return !!await tx.mailboxConnection.findFirst({where:{organizationId:org,id:o.connectionId,role:"SALES",status:"CONNECTED",provider:o.provider,address:{equals:o.address,mode:"insensitive"}},select:{id:true}});
 }
 const r=meta.whatsappProcurementReceipt;
 if(m.channel!=="WHATSAPP"||!p.allowWhatsAppText||!p.whatsAppNumberId||!r||r.version!==1||r.number!==p.whatsAppNumberId||m.toPhoneNumberId!==r.number||!m.externalMessageId||r.receivedAt!==m.receivedAt.toISOString()||m.receivedAt>new Date()||!/^[a-f0-9]{64}$/.test(r.payloadSha)||meta.whatsappReplyToId||!canonicalPhone(m.fromAddress)||(contact&&canonicalPhone(m.fromAddress)!==canonicalPhone(contact.phone)))return false;
 if(r.kind==="image"){const f=m.attachments[0],i=meta.whatsappNativeImageReceipt;if(m.attachments.length!==1||!f||!i||i.version!==1||!i.mediaId||f.id!==i.attachmentId||f.filename!==i.filename||f.sha256!==i.sha256||f.mimeType!==i.mimeType||f.sizeBytes!==i.sizeBytes||!["image/jpeg","image/png"].includes(i.mimeType))return false;}
 else if(r.kind!=="text"||m.attachments.length)return false;
 return !!await tx.integration.findFirst({where:{organizationId:org,key:"WHATSAPP",status:"CONNECTED"},select:{id:true}})&&!!await tx.webhookEvent.findFirst({where:{organizationId:org,provider:"WHATSAPP",externalId:m.externalMessageId,payloadHash:r.payloadSha,status:{in:["QUEUED","PROCESSED"]}},select:{id:true}});
}
// Source verification is deliberately distinct from processor consent; no AI is
// called while identifying what may be retained for an eventual explicit owner decision.
async function pendingSalesCandidate(tx:Tx,org:string,m:Source,contactId:string|null,requireCutover=true,freshHeaderOnly=false){
 if(!contactId||m.channel!=="EMAIL"||m.enquiryId||m.classification!==null||m.classificationSource!==null||m.classificationConfidence!==null||m.conversation.organizationId!==org||m.conversation.contactId!==contactId)return null;
 const meta=parseJson<Meta|null>(m.rawMeta,null),o=meta?.nativeSalesOrigin;
 if(!meta||requireCutover&&meta.nativePendingCutoverV1!==true||!o||!o.address||m.attachments.length>24||m.attachments.some(a=>a.sizeBytes<=0||!/^[a-f0-9]{64}$/.test(a.sha256)))return null;
 if(!freshHeaderOnly&&(/^\s*(?:re|fw|fwd)\s*:/i.test(m.subject??"")||Object.entries(meta.emailHeaders??{}).some(([k,v])=>/^(?:in-reply-to|references|resent-|list-|auto-submitted)/i.test(k)&&v.trim()&&(k.toLowerCase()!=="auto-submitted"||v.trim().toLowerCase()!=="no"))))return null;
 const scope=scopeRetainedCustomerEmail(m.body??"",m.subject,meta.htmlReplyScope);
 if(!freshHeaderOnly&&scope.hasHistoricalBody||scope.ambiguousHtml||(!scope.body.trim()&&!m.attachments.length))return null;
 const contact=await tx.contact.findFirst({where:{organizationId:org,id:contactId},select:{kind:true,email:true}});
 if(!contact||!["UNKNOWN","CUSTOMER"].includes(contact.kind)||parseEmailAddress(contact.email)!==parseEmailAddress(m.fromAddress))return null;
 const box=await tx.mailboxConnection.findFirst({where:{organizationId:org,id:o.connectionId,address:{equals:o.address,mode:"insensitive"},provider:o.provider,status:"CONNECTED",role:"SALES"}});
 if(!box||!(await readMailboxSetupState(box)).connected)return null;
 const config=await getMailboxConfig(box);
 const accountIdentity=box.provider==="GMAIL"?config.googleSubject:[config.graphUserId,config.tenantId];
 const identityDigest=hash(JSON.stringify([box.provider,accountIdentity,config.accountEmail]));
 // Require exact current Sales origin + a consistent To recipient. BCC-only and
 // forwarded/alias cases are not replay candidates without explicit evidence.
 if(!m.toAddress||parseEmailAddress(m.toAddress)!==parseEmailAddress(box.address))return null;
 if(!await sourcePermitted(tx,org,m,{enabled:true,processor:"OPENAI_RESPONSES",agentFirst:{enabled:true,maxCalls:1,maxUsd:0.001},allowSalesText:true,allowFirstContactTriage:true,mailbox:box.address},contactId))return null;
 return {org,sourceId:m.id,contactId,fingerprint:hash(JSON.stringify([stamp(m),contactId,contact.kind,box.id,identityDigest,m.createdAt.toISOString(),m.toAddress])),connectionId:box.id,mailboxDigest:mailboxIdentityDigest(box.address),sourceCreatedAt:m.createdAt.toISOString()};
}
async function createNeutralCase(tx:Tx,org:string,m:Source,contactId:string|null,p:z.infer<typeof authShape>,heldReplay?:{consentKind?:"WAITING_POLICY"|"WAITING_PAUSE";actorId:string;policyDigest:string},headerContentOnly=false){
 const e=await tx.enquiry.create({data:{organizationId:org,publicRef:await nextNumber("CASE",4,tx),channel:m.channel,conversationId:m.conversationId,contactId,rawText:m.body??"",classification:"UNCLEAR",classificationConfidence:0,status:"NEW",requiresReview:false}});
 const mark:z.infer<typeof parsedMark>={v:1,sourceId:m.id,organizationId:org,enquiryId:e.id,fingerprint:stamp(m),state:"PENDING",sourceVersion:null,quoteHash:null,...(heldReplay?{heldReplay}:{}),...(headerContentOnly?{headerContentOnly:true}:{})};
 await tx.appSetting.create({data:{organizationId:org,key:caseTriageKey(e.id),value:JSON.stringify(mark)}});
 const claimed=await tx.message.updateMany({where:{id:m.id,organizationId:org,enquiryId:null,classificationSource:null},data:{enquiryId:e.id,processingStatus:"PROCESSING",classification:null,classificationSource:null,classificationConfidence:null,classificationReason:null}});
 if(claimed.count!==1)throw Error("TRIAGE_SOURCE_CONCURRENT_CHANGE");
 await tx.attachment.updateMany({where:{organizationId:org,messageId:m.id,enquiryId:null},data:{enquiryId:e.id}});
 if(p.scopedOriginalsAtIntake===true&&m.attachments.length&&m.attachments.length<=24){
  const src=await caseRequestSource(tx,org,{enquiryId:e.id,jobId:"",workerId:"",attempt:0});
  if(src.data){const originals=src.data.attachments.filter(a=>/^[a-f0-9]{64}$/.test(a.sha256)&&(src.data!.allowImageProcessing&&["image/jpeg","image/png"].includes(a.mediaType)||src.data!.allowDocumentProcessing&&["application/pdf","text/csv","text/tab-separated-values","application/vnd.openxmlformats-officedocument.spreadsheetml.sheet","application/vnd.ms-outlook"].includes(a.mediaType)));
   if(originals.length)await tx.appSetting.create({data:{organizationId:org,key:caseOriginalGrantKey(m.id),value:JSON.stringify({processor:"OPENAI_RESPONSES",sourceVersion:src.version,attachments:originals.map(a=>({id:a.id,sha256:a.sha256,scope:"CURRENT_ENQUIRY_ORIGINAL_WITH_EMBEDDED_DATA"}))})}});}
 }
 await enqueueJob({type:JOB_TYPES.EXTRACT_ENQUIRY,payload:{enquiryId:e.id},idempotencyKey:"neutral-case:"+m.id},tx);
 return {outcome:"neutral_case_created",enquiryId:e.id};
}
// Caller holds the organization lock; original marker + policy + source are
// all rechecked before consuming the one immutable source admission.
export async function replayMarkedSalesSource(tx:Tx,org:string,saved:PendingSalesMarker){
 if(org!==await requireTenantId()||!nativeIntakeEnabled()||saved.org!==org)return null;
 await tx.$queryRaw`SELECT "id" FROM "Message" WHERE "id"=${saved.sourceId} AND "organizationId"=${org} FOR UPDATE`;
 const current=await readPendingSalesHold(tx,org,saved.sourceId);
 if(!current||JSON.stringify(current.marker)!==JSON.stringify(saved))return null;
 const m=await readSource(tx,org,saved.sourceId),reason=saved.kind==="WAITING_POLICY"?waitingSalesReason:waitingPausedSalesReason;
 if(!m||m.processingStatus!=="NEEDS_REVIEW"||m.classificationReason!==reason||m.enquiryId)return {state:"STALE" as const};
 if(await tx.appSetting.findUnique({where:{organizationId_key:{organizationId:org,key:caseOriginalGrantKey(m.id)}}}))return {state:"STALE" as const};
 const verified=await pendingSalesCandidate(tx,org,m,saved.contactId);
 if(!verified||verified.fingerprint!==saved.fingerprint||verified.connectionId!==saved.connectionId||verified.sourceCreatedAt!==saved.sourceCreatedAt||verified.mailboxDigest!==saved.mailboxDigest)return {state:"STALE" as const};
 const p=await policy(tx,org),commercial=await tx.sourcingPolicy.findFirst({where:{organizationId:org},select:{commercialWorkflow:true,pausedAt:true}});
 if(!p.success||commercial?.commercialWorkflow!=="OWNER_APPROVAL"||!await sourcePermitted(tx,org,m,p.data,saved.contactId))return null;
 const paused=commercial.pausedAt?await readVerifiedPausedSalesConsent(tx,org):null;
 let receipt:{actorId:string;policyDigest:string;mailbox:string};
 if(saved.kind==="WAITING_POLICY"){
  const consent=await readVerifiedWaitingSalesConsent(tx,org);
  if(!consent||Date.parse(saved.sourceCreatedAt)>consent.consentedAt.getTime())return null;
  if(commercial.pausedAt&&(!paused||paused.waitingSalesIntake!==true||paused.pausedAt!==commercial.pausedAt.toISOString()||paused.actorId!==consent.actorId||paused.mailbox!==consent.mailbox||paused.policyDigest!==consent.policyDigest))return null;
  receipt=consent;
 }else{
  const policyRow=await tx.appSetting.findFirst({where:{organizationId:org,key:"procurement.agent.v1"},select:{value:true}});
  if(!saved.pauseScope||!commercial.pausedAt||saved.pauseScope.pausedAt!==commercial.pausedAt.toISOString()||!policyRow||saved.pauseScope.policyDigest!==nativePolicyConsentDigest(JSON.parse(policyRow.value)))return {state:"STALE" as const};
  if(!paused||paused.waitingDuringPause!==true||paused.policyDigest!==saved.pauseScope.policyDigest||paused.pausedAt!==saved.pauseScope.pausedAt)return null;
  receipt=paused;
 }
 if(saved.mailboxDigest!==mailboxIdentityDigest(receipt.mailbox))return {state:"STALE" as const};
 const admitted=await createNeutralCase(tx,org,m,saved.contactId,p.data,{consentKind:saved.kind,actorId:receipt.actorId,policyDigest:receipt.policyDigest});
 return {state:"RELEASED" as const,enquiryId:admitted.enquiryId};
}
// Disabled or missing authority parks new eligible business messages; it never selects
// a different processor. Only this release's new durable Sales-origin messages can be replayed.
export async function admitNeutralCase(messageId:string,contactId:string|null){
 const org=await requireTenantId();
 return db.$transaction(async tx=>{
  await tx.$queryRaw`SELECT "id" FROM "Organization" WHERE "id"=${org} FOR UPDATE`;
  await tx.$queryRaw`SELECT "id" FROM "Message" WHERE "id"=${messageId} AND "organizationId"=${org} FOR UPDATE`;
  const m=await readSource(tx,org,messageId);if(!m||!["EMAIL","WHATSAPP"].includes(m.channel))return null;
  if(m.enquiryId)return {outcome:"enquiry_exists",enquiryId:m.enquiryId};
  if(m.classificationSource==="owner"||m.skipReason||!m.bodyRetained||["IGNORED","PROCESSED"].includes(m.processingStatus))return {outcome:"retained_without_case"};
  const pending=await readPendingSalesHold(tx,org,m.id),finished=await tx.appSetting.findUnique({where:{organizationId_key:{organizationId:org,key:finishedPendingSalesKey(m.id)}}});
  if(pending||finished)return {outcome:"agent_policy_held"};
  let p=await policy(tx,org),raw=await tx.appSetting.findFirst({where:{organizationId:org,key:"procurement.agent.v1"},select:{value:true}});
  let verified:Awaited<ReturnType<typeof pendingSalesCandidate>>=null;
  if(nativeIntakeEnabled()&&!p.success&&["RECEIVED","QUEUED","PROCESSING"].includes(m.processingStatus)){
   verified=await pendingSalesCandidate(tx,org,m,contactId);
   if(verified&&raw&&await restoreVerifiedNativeReadingInTransaction(tx,org)){p=await policy(tx,org);raw=await tx.appSetting.findFirst({where:{organizationId:org,key:"procurement.agent.v1"},select:{value:true}});}
  }
  if(!nativeIntakeEnabled()||!p.success){
   const reason=!nativeIntakeEnabled()?"Procurement processing paused by the operator. No alternate processor was used.":raw?"Operations: check procurement processing limits and permissions.":waitingSalesReason;
   const changed=await tx.message.updateMany({where:{id:m.id,organizationId:org,channel:{in:["EMAIL","WHATSAPP"]},enquiryId:null,processingStatus:{in:["RECEIVED","QUEUED","PROCESSING"]},classificationSource:null},data:{processingStatus:"NEEDS_REVIEW",classificationReason:reason}});
   // No marker for a historical/manual hold, existing malformed policy, or explicit disable.
   if(changed.count===1&&nativeIntakeEnabled()&&!raw&&verified){
    const priorReceipt=await tx.appSetting.findUnique({where:{organizationId_key:{organizationId:org,key:"procurement.reading-consent.v1"}}});
    const priorAuthorization=await tx.auditLog.findFirst({where:{organizationId:org,entityType:"Organization",entityId:org,action:{in:["procurement.native_reading_authorized","procurement.native_planner_restored","onboarding.completed"]}},select:{id:true}});
    // A deleted policy is not proof that a company never made a decision.
    if(!priorReceipt&&!priorAuthorization)await recordPendingSalesHold(tx,{...verified,kind:"WAITING_POLICY"});
   }
   return {outcome:"agent_policy_held"};
  }
  // A generic pre-existing held source is never silently re-admitted through this path.
  if(m.processingStatus==="NEEDS_REVIEW")return {outcome:"retained_without_case"};
  const commercial=await tx.sourcingPolicy.findFirst({where:{organizationId:org},select:{commercialWorkflow:true,pausedAt:true}});
  // Ordinary automated/list headers alone do not classify a business message.
  // Admit only this current authenticated source with an immutable read-only
  // marker; it grants no buyer identity or operational authority.
  const headerOnly=m.channel==="EMAIL"&&headerContentOnlyScope(parseJson<Meta|null>(m.rawMeta,null)?.emailHeaders);
  if(commercial?.commercialWorkflow!=="OWNER_APPROVAL"||!await sourcePermitted(tx,org,m,p.data,contactId)){
   await tx.message.updateMany({where:{id:m.id,organizationId:org,enquiryId:null},data:{processingStatus:"NEEDS_REVIEW",classificationReason:"Agent-first inspection held: channel, contact, source or permission not verified."}});
   return {outcome:"agent_source_held"};
  }
  if(commercial.pausedAt&&m.channel==="EMAIL"){
   // An ordinarily authorized, newly observed Sales source is not released
   // into a worker that will merely park on a broad pause. Keep its own narrow
   // post-cutover wait marker, tied to the exact policy and pause epoch.
   const candidate=await pendingSalesCandidate(tx,org,m,contactId,true,headerOnly);
   const paused=candidate?await readVerifiedPausedSalesConsent(tx,org):null;
   if(candidate&&paused&&paused.pausedAt===commercial.pausedAt.toISOString()&&candidate.mailboxDigest===mailboxIdentityDigest(paused.mailbox)){
    return createNeutralCase(tx,org,m,contactId,p.data,{consentKind:"WAITING_PAUSE",actorId:paused.actorId,policyDigest:paused.policyDigest},headerOnly);
   }
   const changed=await tx.message.updateMany({where:{organizationId:org,id:m.id,enquiryId:null,classificationSource:null,processingStatus:{in:["RECEIVED","QUEUED","PROCESSING"]}},data:{processingStatus:"NEEDS_REVIEW",classificationReason:waitingPausedSalesReason}});
   if(!headerOnly&&candidate&&raw&&changed.count===1)await recordPendingSalesHold(tx,{...candidate,kind:"WAITING_PAUSE",pauseScope:{pausedAt:commercial.pausedAt.toISOString(),policyDigest:nativePolicyConsentDigest(JSON.parse(raw.value))}});
   return {outcome:"agent_policy_held"};
  }
  return createNeutralCase(tx,org,m,contactId,p.data,undefined,headerOnly);
 });
}
// Recheck source ownership, revocation and source integrity inside the caller's transaction.
// A missing marker on a CASE container is corruption, never implicit promotion to legacy.
export async function readCaseTriage(tx:Tx,org:string,enquiry:string,sourceId:string){
 if(org!==await requireTenantId())throw Error("TRIAGE_TENANT_MISMATCH");
 const row=await tx.appSetting.findFirst({where:{organizationId:org,key:caseTriageKey(enquiry)},select:{value:true}});
 const e=await tx.enquiry.findFirst({where:{id:enquiry,organizationId:org},select:{publicRef:true,contactId:true,archivedAt:true,classification:true,status:true}});
 if(!row){if(e?.publicRef.startsWith("CASE-"))throw Error("TRIAGE_MISSING_MARKER");return null;}
 const mark=parsedMark.parse(parseJson(row.value,null)),m=await readSource(tx,org,sourceId),p=await policy(tx,org);
 if(!nativeIntakeEnabled()||!p.success||!e||e.archivedAt||["REJECTED","CLOSED"].includes(e.status)||(mark.state==="PENDING"&&(e.status!=="NEW"||e.classification!=="UNCLEAR"))||!m||m.enquiryId!==enquiry||mark.organizationId!==org||mark.enquiryId!==enquiry||mark.sourceId!==sourceId||mark.fingerprint!==stamp(m)||!await sourcePermitted(tx,org,m,p.data,e.contactId))throw Error("TRIAGE_SOURCE_CHANGED_OR_REVOKED");
 if(!!mark.headerContentOnly!==(m.channel==="EMAIL"&&headerContentOnlyScope(parseJson<Meta|null>(m.rawMeta,null)?.emailHeaders)))throw Error("TRIAGE_HEADER_SCOPE_CHANGED");
 if(mark.heldReplay){const consent=mark.heldReplay.consentKind==="WAITING_PAUSE"?await readVerifiedPausedSalesConsent(tx,org):await readVerifiedWaitingSalesConsent(tx,org);if(!consent||consent.actorId!==mark.heldReplay.actorId||consent.policyDigest!==mark.heldReplay.policyDigest)throw Error("TRIAGE_WAITING_SALES_CONSENT_REVOKED");}
 if(mark.repairReadOnly){
  if(mark.heldReplay)throw Error("TRIAGE_MIXED_REPAIR_SCOPE");
  const promotion=await import("./workbookResearchPromotion");
  if(await tx.appSetting.findUnique({where:{organizationId_key:{organizationId:org,key:promotion.workbookResearchPromotionKey(enquiry)}},select:{key:true}})){
   if(!await promotion.readWorkbookResearchPromotion(tx,org,enquiry,sourceId))throw Error("TRIAGE_WORKBOOK_RESEARCH_SCOPE_REVOKED");
   return mark;
  }
  const permit=await readVerifiedPausedSalesConsent(tx,org);
  if(!permit||permit.actorId!==mark.repairReadOnly.actorId||permit.policyDigest!==mark.repairReadOnly.policyDigest||permit.consentDigest!==mark.repairReadOnly.consentDigest||permit.pausedAt!==mark.repairReadOnly.pausedAt)throw Error("TRIAGE_WORKBOOK_REPAIR_SCOPE_REVOKED");
 }
 return mark;
}
const decisionSchema=z.object({disposition:z.enum(dispositions),sourceQuote:z.string().trim().min(1).max(400)}).strict();
const attachmentDecisionSchema=z.object({disposition:z.enum(dispositions),evidenceDigest:z.string().regex(/^[a-f0-9]{64}$/),sourceQuote:z.string().max(300)}).strict();
export const attachmentIntentKey=(enquiry:string)=>"procurement.attachment-intent.v1:"+enquiry;
export function attachmentDispositionTool(evidenceDigest:string){return {type:"function",name:"record_attachment_disposition",description:"Classify this current attachment-only message using the exact inspected original workbook and independently verified unpriced requested-quantity schedule proof. Select DEMAND only when the document itself establishes a genuine request for quotation or procurement, not a catalogue, stock report, PO, invoice, supplier offer, reference, prior schedule, or ambiguous file. Do not invent any wording from the blank email. If a subject exists, cite its exact original text as sourceQuote; otherwise use an empty string. Choose MIXED or INSUFFICIENT when intent remains uncertain. This is classification only, not permission to send or approve anything.",strict:true,parameters:{type:"object",properties:{disposition:{type:"string",enum:dispositions},evidenceDigest:{type:"string",enum:[evidenceDigest]},sourceQuote:{type:"string"}},required:["disposition","evidenceDigest","sourceQuote"],additionalProperties:false}};}
export const caseDispositionTool={type:"function",name:"record_case_disposition",description:"Classify this current message from its actual source and an exact authored quote. For an empty body and one inspected attachment, use the exact standalone subject requesting a quotation. DEMAND means a new request, not a supplier offer, a reminder or quoted history. MIXED or INSUFFICIENT keeps operations blocked. Never infer a request from an inherited table or signature. Unverified HTML layout content may be classified as NON_DEMAND when the authored text establishes that; possible demand from an unverified layout remains MIXED or INSUFFICIENT, not a product commitment.",strict:true,parameters:{type:"object",properties:{disposition:{type:"string",enum:dispositions},sourceQuote:{type:"string"}},required:["disposition","sourceQuote"],additionalProperties:false}};
// Caller holds its native claim; the lease, source, existing owner state, consent, and
// unchanged decision are independently checked. This action creates no commercial records.
export async function recordCaseDisposition(tx:Tx,org:string,j:Job,source:{sourceId:string;sourceVersion:string;body:string},args:unknown,attachmentMode=false){
 const d=attachmentMode?attachmentDecisionSchema.parse(args):decisionSchema.parse(args);
 await lockCommercialEnquiry(tx,j.enquiryId);
 const lease=await tx.backgroundJob.findFirst({where:{organizationId:org,id:j.jobId,lockedBy:j.workerId,attempts:j.attempt,status:"PROCESSING",type:"EXTRACT_ENQUIRY",leaseExpiresAt:{gt:new Date()}},select:{payloadJson:true}});
 if(!lease||parseJson<{enquiryId?:string}>(lease.payloadJson,{}).enquiryId!==j.enquiryId)throw Error("TRIAGE_LEASE_LOST");
 const mark=await readCaseTriage(tx,org,j.enquiryId,source.sourceId);
 const current=await (await import("./responsesAgent")).caseRequestSource(tx,org,j);
 if(!mark||!current.data||current.version!==source.sourceVersion||current.data.sourceId!==source.sourceId||current.data.body!==source.body)throw Error("TRIAGE_EVIDENCE_NOT_CURRENT");
 const attachmentProof=attachmentMode&&"evidenceDigest" in d&&d.sourceQuote===(current.data.subject??"").trim()&&!current.data.headerContentOnly&&!current.data.layoutContentOnly&&!current.data.readOnlyHeldReplay&&!current.data.repairResearchOnly?await(await import("./attachmentOnlyWorkbookIntent")).proveAttachmentOnlyWorkbookIntent(tx,org,j.enquiryId,current.data):null;
 if(attachmentMode?(!attachmentProof||!("evidenceDigest" in d)||attachmentProof.proofDigest!==d.evidenceDigest):!("sourceQuote" in d)||(!current.data.body.includes(d.sourceQuote)&&!(current.data.body.trim()===""&&current.data.attachments.length===1&&!current.data.hasQuotedHistory&&attachmentRequestSubject(current.data.subject)&&d.sourceQuote===current.data.subject.trim())))throw Error("TRIAGE_EVIDENCE_NOT_CURRENT");
 // A prior-quote request which has fallen through into neutral intake is not
 // proof of a new procurement demand. Even an erroneous DEMAND proposal quoting
 // a genuine product line must not promote the revision table. Retain the full
 // source for reconciliation, including any mixed/possibly new product rows.
 const revisionEvidence=d.disposition==="DEMAND"?authoredQuoteRevisionEvidence(current.data.body):null;
 const layoutDemand=current.data.layoutContentOnly&&d.disposition==="DEMAND";
 const disposition=revisionEvidence||layoutDemand?"MIXED":d.disposition;
 if(current.data.attachments.length&&["DEMAND","NON_DEMAND"].includes(disposition)){
  const row=await tx.appSetting.findFirst({where:{organizationId:org,key:"procurement.case.v2:"+j.enquiryId},select:{value:true}});
  const memory=parseJson<{history?:Array<{event?:string;version?:string;action?:string;code?:string;ok?:boolean;refs?:string[]}>}>(row?.value??null,{});
  // The source version pins the complete stable (id, digest, byte length) manifest.
  if(memory.history?.some(r=>r.event===source.sourceId&&r.version===current.version&&r.code==="ORIGINAL_VERIFIED_REFERENCE"&&r.ok)){
   const proof=await (await import("./authoredOfficePacket")).resolveAuthoredOfficePacket(org,j.enquiryId,current.data,tx);
   if(proof.kind!=="verified"&&!await (await import("./deterministicOfficePacket")).resolveDeterministicOfficePacket(org,j.enquiryId,current.data,tx))throw Error("TRIAGE_ORIGINAL_INSPECTION_REQUIRED");
  }
  if(!current.data.attachments.every(a=>memory.history?.some(r=>r.ok===true&&r.event===source.sourceId&&r.version===current.version&&r.action==="inspect_original_attachment"&&((["ORIGINAL_RASTER_EVIDENCE","ORIGINAL_CELL_EVIDENCE"].includes(r.code??"")&&r.refs?.includes(a.id))||(["ORIGINAL_VERIFIED_DECORATION","ORIGINAL_VERIFIED_REFERENCE"].includes(r.code??"")&&r.refs?.length===3&&r.refs[0]===source.sourceId&&r.refs[1]===a.id&&r.refs[2]===a.sha256)))))throw Error("TRIAGE_ORIGINAL_INSPECTION_REQUIRED");
 }
 const quoteHash=attachmentProof?hash("attachment-intent:"+attachmentProof.proofDigest):hash(revisionEvidence??("sourceQuote" in d?d.sourceQuote:""));
 if(mark.state!=="PENDING"){if(mark.state===disposition&&mark.quoteHash===quoteHash&&mark.sourceVersion===current.version)return {ok:true,code:"TRIAGE_"+mark.state};throw Error("TRIAGE_DISPOSITION_ALREADY_RECORDED");}
 const newMark={...mark,state:disposition,sourceVersion:current.version,quoteHash};
 if(attachmentProof){await tx.appSetting.create({data:{organizationId:org,key:attachmentIntentKey(j.enquiryId),value:JSON.stringify({v:1,kind:attachmentProof.kind,sourceId:attachmentProof.sourceId,sourceVersion:attachmentProof.sourceVersion,attachmentId:attachmentProof.attachmentId,sha256:attachmentProof.sha256,proofDigest:attachmentProof.proofDigest,rowCount:attachmentProof.rowCount,disposition,quoteHash})}});}
 await tx.appSetting.update({where:{organizationId_key:{organizationId:org,key:caseTriageKey(j.enquiryId)}},data:{value:JSON.stringify(newMark)}});
 const active=disposition==="DEMAND",neg=disposition==="NON_DEMAND";
 const updated=await tx.message.updateMany({where:{id:source.sourceId,enquiryId:j.enquiryId,organizationId:org,bodyRetained:true,processingStatus:"PROCESSING",classificationSource:null},data:{classification:active?"RFQ":neg?"BUSINESS_OTHER":"UNCLEAR",classificationSource:"ai",classificationReason:revisionEvidence?"Current quotation revision has no verified existing quote link; retain current evidence for reconciliation before new demand.":(attachmentProof?"Verified original attachment disposition: ":"Case source disposition: ")+disposition,processingStatus:active?"PROCESSING":neg?"PROCESSED":"NEEDS_REVIEW"}});
 if(updated.count!==1)throw Error("TRIAGE_OWNER_OR_SOURCE_CHANGED");
 if(active){const enq=await tx.enquiry.findFirst({where:{id:j.enquiryId,organizationId:org},select:{publicRef:true,channel:true,status:true}});if(enq)await recordBillableEnquiryUsage({organizationId:org,enquiryId:j.enquiryId,publicRef:enq.publicRef,channel:enq.channel,sourceMessageId:source.sourceId,classification:"DEMAND",status:enq.status,demandKind:"DEMAND"},tx);}
 // Carry an existing buyer's address into the commercial lifecycle only after a real demand verdict.
 // Never copy a model argument, Reply-To, a thread participant, a supplier, or an unverified first contact.
 let verifiedCustomer:string|undefined;
 let deliveryLocation:string|undefined,currency:string|undefined,requestedDeliveryTimeframe:string|undefined,deliveryDate:Date|undefined,urgency:string|undefined;
 if(active&&!mark.headerContentOnly){
  const m=await readSource(tx,org,source.sourceId),e=await tx.enquiry.findFirst({where:{id:j.enquiryId,organizationId:org},select:{contactId:true,customerEmail:true,currency:true,deliveryLocation:true,deliveryDate:true,requestedDeliveryTimeframe:true,urgency:true,...rfqCustomerTermSourceSelect}});
  // This independently verified source requirement remains a nonbinding buyer
  // target even for a first-time sender. It grants no buyer/send authority.
  if(m?.channel==="EMAIL"&&e&&soleBuyerWorkbookCover(current.data)){const target=currentCustomerDeliveryTarget(e);if(target){if(e.deliveryDate&&e.deliveryDate.getTime()!==target.date.getTime()||e.requestedDeliveryTimeframe&&e.requestedDeliveryTimeframe!==target.phrase)throw Error("TRIAGE_COMMERCIAL_TERMS_CONFLICT");requestedDeliveryTimeframe=target.phrase;deliveryDate=target.date;urgency=target.urgent&&!e.urgency?"URGENT":undefined;}}
  if(m?.channel==="EMAIL"&&e?.contactId){
   const addr=parseEmailAddress(m.fromAddress);
   const contacts=addr?await tx.contact.findMany({where:{organizationId:org,email:{equals:addr,mode:"insensitive"}},select:{id:true,kind:true,email:true},take:2}):[];
   if(contacts.length===1&&contacts[0].kind==="CUSTOMER"&&contacts[0].id===e.contactId&&parseEmailAddress(contacts[0].email)===addr){
    if(e.customerEmail&&parseEmailAddress(e.customerEmail)!==addr)throw Error("TRIAGE_OWNER_OR_SOURCE_CHANGED");
    verifiedCustomer=addr;
    const location=currentCustomerDeliveryLocation(e),requestedCurrency=currentCustomerQuoteCurrency(e);
    if(location&&e.deliveryLocation&&e.deliveryLocation!==location||requestedCurrency&&e.currency&&e.currency!==requestedCurrency)throw Error("TRIAGE_COMMERCIAL_TERMS_CONFLICT");
    deliveryLocation=location??undefined;currency=requestedCurrency??undefined;
   }
  }
 }
 await tx.enquiry.update({where:{id:j.enquiryId},data:{classification:active?"RFQ":neg?"BUSINESS_OTHER":"UNCLEAR",customerEmail:verifiedCustomer,deliveryLocation,currency,requestedDeliveryTimeframe,deliveryDate,urgency,status:active?"EXTRACTING":neg?"IGNORED":"NEEDS_REVIEW",requiresReview:!active&&!neg}});
 await tx.sourcingEvent.create({data:{organizationId:org,enquiryId:j.enquiryId,type:"PROC_CASE_DISPOSITION",payloadJson:JSON.stringify({sourceId:source.sourceId,sourceVersion:current.version,disposition,quoteHash,...(attachmentProof?{attachmentIntent:{kind:attachmentProof.kind,attachmentId:attachmentProof.attachmentId,sha256:attachmentProof.sha256,proofDigest:attachmentProof.proofDigest,rowCount:attachmentProof.rowCount}}:{}),...(deliveryLocation||currency||requestedDeliveryTimeframe?{authoredCommercialTerms:{deliveryLocation,currency,requestedDeliveryTimeframe,deliveryDate}}:{}),...(revisionEvidence||layoutDemand?{requestedDisposition:d.disposition,reason:layoutDemand?"UNVERIFIED_CURRENT_HTML_SCHEDULE":"UNBOUND_AUTHORED_QUOTATION_REVISION"}:{})})}});
 return {ok:true,code:"TRIAGE_"+disposition,...(revisionEvidence||layoutDemand?{reason:layoutDemand?"UNVERIFIED_CURRENT_HTML_SCHEDULE":"UNBOUND_AUTHORED_QUOTATION_REVISION"}:{})};
}
// Only the reviewed workbook handoff service calls this inside its transaction after
// independently validating the existing row identities, pause, owner and no effects.
export async function verifiedLegacyWorkbookTriageSource(tx:Tx,org:string,enquiryId:string,messageId:string){
 if(org!==await requireTenantId()||!nativeIntakeEnabled())throw Error("HANDOFF_PROCESSOR_DISABLED");
 const p=await policy(tx,org), e=await tx.enquiry.findFirst({where:{id:enquiryId,organizationId:org}}),m=await readSource(tx,org,messageId);
 if(!p.success||p.data.scopedOriginalsAtIntake!==true||p.data.allowSalesDocuments!==true||!e||e.channel!=="EMAIL"||e.archivedAt||!["RFQ","UNCLEAR"].includes(e.classification)||!["NEEDS_REVIEW","READY","EXTRACTING","SOURCING"].includes(e.status)||!m||m.enquiryId!==e.id||m.channel!=="EMAIL"||m.classificationSource==="owner"||m.body?.trim()||m.attachments.length!==1||!attachmentRequestSubject(m.subject)||!await sourcePermitted(tx,org,m,p.data,e.contactId))throw Error("HANDOFF_SOURCE_UNAUTHORIZED");
 if(await tx.appSetting.findUnique({where:{organizationId_key:{organizationId:org,key:caseTriageKey(enquiryId)}}}))throw Error("HANDOFF_EXISTING_TRIAGE");
 return {e,m};
}
export async function stageLegacyWorkbookTriage(tx:Tx,org:string,enquiryId:string,messageId:string,repairReadOnly?:NonNullable<z.infer<typeof parsedMark>["repairReadOnly"]>){
 const {e,m}=await verifiedLegacyWorkbookTriageSource(tx,org,enquiryId,messageId);
 const mark:z.infer<typeof parsedMark>={v:1,sourceId:m.id,organizationId:org,enquiryId:e.id,fingerprint:stamp(m),state:"PENDING",sourceVersion:null,quoteHash:null,...(repairReadOnly?{repairReadOnly}:{})};
 // Re-open only the local enquiry inspection, not company automation. Existing genuine
 // classification is not represented as Sol's disposition. Billing remains on this same enquiry.
 const changed=await tx.enquiry.updateMany({where:{id:e.id,organizationId:org,updatedAt:e.updatedAt},data:{status:"NEW",classification:"UNCLEAR",classificationConfidence:0,requiresReview:false,reviewReason:null}});
 if(changed.count!==1)throw Error("HANDOFF_STALE_ENQUIRY");
 await tx.message.update({where:{id:m.id},data:{processingStatus:"PROCESSING",classification:null,classificationSource:null,classificationConfidence:null,classificationReason:null}});
 await tx.appSetting.create({data:{organizationId:org,key:caseTriageKey(enquiryId),value:JSON.stringify(mark)}});
 const current=await caseRequestSource(tx,org,{enquiryId,jobId:"",workerId:"",attempt:0});
 if(!current.data||current.data.sourceId!==messageId||current.data.hasQuotedHistory||current.data.body.trim()||!current.data.allowDocumentProcessing)throw Error("HANDOFF_SOURCE_NOT_BOUND");
 const original=current.data.attachments[0],key=caseOriginalGrantKey(messageId);
 const value=JSON.stringify({processor:"OPENAI_RESPONSES",sourceVersion:current.version,attachments:[{id:original.id,sha256:original.sha256,scope:"CURRENT_ENQUIRY_ORIGINAL_WITH_EMBEDDED_DATA"}]});
 const old=await tx.appSetting.findUnique({where:{organizationId_key:{organizationId:org,key}}});
 // Existing grant may have been intentionally revoked or restricted. Never replace it.
 if(old&&old.value!==value)throw Error("HANDOFF_EXISTING_ORIGINAL_SCOPE");
 if(!old)await tx.appSetting.create({data:{organizationId:org,key,value}});
 return current.data;
}
// Ownership is a narrower question than permission to process. A legitimate
// native container remains owned if consent or the source content later changes;
// readCaseTriage will hold it, never send it back to legacy automation.
export async function ownsBoundNeutralSource(tx:Tx,org:string,enquiryId:string){
 if(org!==await requireTenantId())return false;
 const row=await tx.appSetting.findFirst({where:{organizationId:org,key:caseTriageKey(enquiryId)},select:{value:true}});
 const marker=parsedMark.safeParse(parseJson(row?.value??null,null));
 if(!marker.success||marker.data.organizationId!==org||marker.data.enquiryId!==enquiryId)return false;
 const enq=await tx.enquiry.findFirst({where:{organizationId:org,id:enquiryId},select:{id:true,publicRef:true}});
 const source=await tx.message.findFirst({where:{organizationId:org,id:marker.data.sourceId,enquiryId},select:{id:true}});
 return !!enq?.publicRef.startsWith("CASE-")&&!!source;
}
