import { recordBillableEnquiryUsage } from "../billing/enquiryMeter";
import {createHash} from "node:crypto";
import type {Prisma} from "@prisma/client";
import {z} from "zod";
import {db} from "../db";
import {requireTenantId} from "../tenant";
import {parseJson} from "../json";
import {canonicalPhone,parseEmailAddress,isPrivateCategory} from "../intake/identity";
import {hasRecordedEmailAuthenticationFailure} from "../workflow/unknownSenderImageHold";
import {JOB_TYPES} from "../constants";
import {enqueueJob} from "../workflow/jobs";
import {nextNumber} from "../workflow/sequences";
import {lockCommercialEnquiry} from "../commercial/enquiryLock";
import {authoredQuoteRevisionEvidence} from "./caseQuoteRevision";
import {currentCustomerDeliveryLocation,currentCustomerQuoteCurrency,rfqCustomerTermSourceSelect} from "../unattended/rfqCustomerTerms";

type Tx=Prisma.TransactionClient;
type Job={jobId:string;workerId:string;attempt:number;enquiryId:string};
const hash=(s:string)=>createHash("sha256").update(s).digest("hex");
export const caseTriageKey=(enquiry:string)=>"procurement.case.triage.v1:"+enquiry;
const dispositions=["DEMAND","NON_DEMAND","MIXED","INSUFFICIENT"] as const;
const parsedMark=z.object({v:z.literal(1),sourceId:z.string(),organizationId:z.string(),enquiryId:z.string(),fingerprint:z.string().length(64),state:z.enum(["PENDING",...dispositions]),sourceVersion:z.string().nullable(),quoteHash:z.string().nullable()}).strict();
const authShape=z.object({enabled:z.literal(true),processor:z.literal("OPENAI_RESPONSES"),agentFirst:z.object({enabled:z.literal(true),maxCalls:z.number().int().min(1).max(96),maxUsd:z.number().positive().max(1000),governor:z.boolean().optional()}).strict(),allowFirstContactTriage:z.boolean().optional(),allowSalesText:z.boolean().optional(),allowWhatsAppText:z.boolean().optional(),mailbox:z.string().optional(),whatsAppNumberId:z.string().optional()}).passthrough();
const sourceFields={id:true,externalMessageId:true,organizationId:true,conversationId:true,enquiryId:true,direction:true,channel:true,fromAddress:true,toPhoneNumberId:true,body:true,bodyRetained:true,bodyHash:true,subject:true,rawMeta:true,skipReason:true,processingStatus:true,classificationSource:true,receivedAt:true,attachments:{select:{id:true,sha256:true,sizeBytes:true,messageId:true,enquiryId:true,organizationId:true,mimeType:true,filename:true},orderBy:{id:"asc"}}} as const;
type Source=Prisma.MessageGetPayload<{select:typeof sourceFields}>;
const stamp=(m:Source)=>hash(JSON.stringify([m.organizationId,m.id,m.conversationId,m.channel,m.externalMessageId,m.fromAddress,m.toPhoneNumberId,m.receivedAt.toISOString(),m.bodyHash,m.subject,m.rawMeta,m.attachments.map(a=>[a.id,a.sha256,a.sizeBytes,a.mimeType,a.filename])]));
const readSource=(tx:Tx,org:string,source:string)=>tx.message.findFirst({where:{id:source,organizationId:org},select:sourceFields});
const policy=async(tx:Tx,org:string)=>authShape.safeParse(parseJson((await tx.appSetting.findFirst({where:{organizationId:org,key:"procurement.agent.v1"},select:{value:true}}))?.value??null,null));
const recipient=(s:string)=>s.includes("@")?parseEmailAddress(s):canonicalPhone(s);
async function excluded(tx:Tx,org:string,sender:string,phone:string|null){
 const ids=new Set([recipient(sender),canonicalPhone(phone)].filter(Boolean));
 return (await tx.excludedContact.findMany({where:{organizationId:org},select:{category:true,identifier:true}})).some(x=>isPrivateCategory(x.category)&&ids.has(recipient(x.identifier)));
}
type Meta={nativeSalesOrigin?:{connectionId:string;provider:string;address:string};emailHeaders?:Record<string,string>;excludedCategory?:unknown;bodyTruncated?:boolean;attachmentFetchIncomplete?:boolean;authoredInlineAttachmentAmbiguous?:boolean;pendingMedia?:unknown[];mediaFailures?:unknown[];whatsappReplyToId?:string;whatsappProcurementReceipt?:{version:number;kind:string;number:string;payloadSha:string;receivedAt:string};whatsappNativeImageReceipt?:{version:number;mediaId:string;attachmentId:string;sha256:string;mimeType:string;sizeBytes:number;filename:string}};
async function sourcePermitted(tx:Tx,org:string,m:Source,p:z.infer<typeof authShape>,contactId:string|null){
 if(m.attachments.some(a=>a.enquiryId!==m.enquiryId||a.organizationId!==org||a.messageId!==m.id))return false;
 if(m.direction!=="INBOUND"||m.skipReason||!m.bodyRetained||m.body===null||m.bodyHash!==hash(m.body)||m.classificationSource==="owner"||m.processingStatus==="IGNORED")return false;
 const meta=parseJson<Meta|null>(m.rawMeta,null);if(!meta||meta.excludedCategory||meta.bodyTruncated||meta.attachmentFetchIncomplete||meta.authoredInlineAttachmentAmbiguous||meta.pendingMedia?.length||meta.mediaFailures?.length)return false;
 const contact=contactId?await tx.contact.findFirst({where:{organizationId:org,id:contactId},select:{email:true,phone:true,kind:true}}):null;
 const known=!!contact&&["CUSTOMER","SUPPLIER"].includes(contact.kind);
 if((contactId&&!contact)||isPrivateCategory(contact?.kind)||await excluded(tx,org,m.fromAddress,contact?.phone??null))return false;
 if(!known){
  // A new correspondent may release text only, with a distinct tenant grant. Never
  // establish supplier identity, send rights, or a relationship from an inbound address.
  // A new correspondent's email attachments are inspected like a known buyer's;
  // WhatsApp media from a new correspondent keeps its existing receipt rules.
  if(!p.allowFirstContactTriage||(m.attachments.length&&m.channel!=="EMAIL")||(contact&&contact.kind!=="UNKNOWN"))return false;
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
// This is only a durable inspection container. A configured but unauthorized source is held
// locally, never silently forwarded to a secondary processor or classified as product demand.
export async function admitNeutralCase(messageId:string,contactId:string|null){
 if(process.env.ARGUS_AGENT_FIRST_ENABLED!=="1")return null;
 const org=await requireTenantId();
 return db.$transaction(async tx=>{
  const p=await policy(tx,org);
  if(!p.success){
   const raw=parseJson<{enabled?:boolean;processor?:string;agentFirst?:{enabled?:boolean}}|null>((await tx.appSetting.findFirst({where:{organizationId:org,key:"procurement.agent.v1"},select:{value:true}}))?.value??null,null);
   if(raw?.enabled===true&&raw.processor==="OPENAI_RESPONSES"&&raw.agentFirst?.enabled===true){
    await tx.message.updateMany({where:{id:messageId,organizationId:org,channel:{in:["EMAIL","WHATSAPP"]},enquiryId:null,processingStatus:{in:["RECEIVED","QUEUED","PROCESSING"]},classificationSource:null},data:{processingStatus:"NEEDS_REVIEW",classificationReason:"Agent-first limits or source permissions are invalid."}});
    return {outcome:"agent_policy_held"};
   }
   return null;
  }
  await tx.$queryRaw`SELECT "id" FROM "Message" WHERE "id"=${messageId} AND "organizationId"=${org} FOR UPDATE`;
  const m=await readSource(tx,org,messageId);if(!m||!["EMAIL","WHATSAPP"].includes(m.channel))return null;
  if(m.enquiryId)return {outcome:"enquiry_exists",enquiryId:m.enquiryId};
  if(m.classificationSource==="owner"||m.skipReason||!m.bodyRetained||["IGNORED","PROCESSED"].includes(m.processingStatus))return {outcome:"retained_without_case"};
  const commercial=await tx.sourcingPolicy.findFirst({where:{organizationId:org},select:{commercialWorkflow:true}});
  if(commercial?.commercialWorkflow!=="OWNER_APPROVAL"||!await sourcePermitted(tx,org,m,p.data,contactId)){
   await tx.message.updateMany({where:{id:m.id,organizationId:org,enquiryId:null},data:{processingStatus:"NEEDS_REVIEW",classificationReason:"Agent-first inspection held: channel, contact, source or permission not verified."}});
   return {outcome:"agent_source_held"};
  }
  const e=await tx.enquiry.create({data:{organizationId:org,publicRef:await nextNumber("CASE",4,tx),channel:m.channel,conversationId:m.conversationId,contactId,rawText:m.body??"",classification:"UNCLEAR",classificationConfidence:0,status:"NEW",requiresReview:false}});
  const mark:z.infer<typeof parsedMark>={v:1,sourceId:m.id,organizationId:org,enquiryId:e.id,fingerprint:stamp(m),state:"PENDING",sourceVersion:null,quoteHash:null};
  await tx.appSetting.create({data:{organizationId:org,key:caseTriageKey(e.id),value:JSON.stringify(mark)}});
  await tx.message.update({where:{id:m.id},data:{enquiryId:e.id,processingStatus:"PROCESSING",classification:null,classificationSource:null,classificationConfidence:null,classificationReason:null}});
  await tx.attachment.updateMany({where:{organizationId:org,messageId:m.id,enquiryId:null},data:{enquiryId:e.id}});
  await enqueueJob({type:JOB_TYPES.EXTRACT_ENQUIRY,payload:{enquiryId:e.id},idempotencyKey:"neutral-case:"+m.id},tx);
  return {outcome:"neutral_case_created",enquiryId:e.id};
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
 if(process.env.ARGUS_AGENT_FIRST_ENABLED!=="1"||!p.success||!e||e.archivedAt||["REJECTED","CLOSED"].includes(e.status)||(mark.state==="PENDING"&&(e.status!=="NEW"||e.classification!=="UNCLEAR"))||!m||m.enquiryId!==enquiry||mark.organizationId!==org||mark.enquiryId!==enquiry||mark.sourceId!==sourceId||mark.fingerprint!==stamp(m)||!await sourcePermitted(tx,org,m,p.data,e.contactId))throw Error("TRIAGE_SOURCE_CHANGED_OR_REVOKED");
 return mark;
}
const decisionSchema=z.object({disposition:z.enum(dispositions),sourceQuote:z.string().trim().min(1).max(400)}).strict();
export const caseDispositionTool={type:"function",name:"record_case_disposition",description:"Classify this current message from its actual source and an exact authored quote. DEMAND means a new request, not a supplier offer, a reminder or quoted history. MIXED or INSUFFICIENT keeps operations blocked. Never infer a request from an inherited table or signature.",strict:true,parameters:{type:"object",properties:{disposition:{type:"string",enum:dispositions},sourceQuote:{type:"string"}},required:["disposition","sourceQuote"],additionalProperties:false}};
// Caller holds its native claim; the lease, source, existing owner state, consent, and
// unchanged decision are independently checked. This action creates no commercial records.
export async function recordCaseDisposition(tx:Tx,org:string,j:Job,source:{sourceId:string;sourceVersion:string;body:string},args:unknown){
 const d=decisionSchema.parse(args);
 await lockCommercialEnquiry(tx,j.enquiryId);
 const lease=await tx.backgroundJob.findFirst({where:{organizationId:org,id:j.jobId,lockedBy:j.workerId,attempts:j.attempt,status:"PROCESSING",type:"EXTRACT_ENQUIRY",leaseExpiresAt:{gt:new Date()}},select:{payloadJson:true}});
 if(!lease||parseJson<{enquiryId?:string}>(lease.payloadJson,{}).enquiryId!==j.enquiryId)throw Error("TRIAGE_LEASE_LOST");
 const mark=await readCaseTriage(tx,org,j.enquiryId,source.sourceId);
 const current=await (await import("./responsesAgent")).caseRequestSource(tx,org,j);
 if(!mark||!current.data||current.version!==source.sourceVersion||current.data.sourceId!==source.sourceId||current.data.body!==source.body||!current.data.body.includes(d.sourceQuote))throw Error("TRIAGE_EVIDENCE_NOT_CURRENT");
 // A prior-quote request which has fallen through into neutral intake is not
 // proof of a new procurement demand. Even an erroneous DEMAND proposal quoting
 // a genuine product line must not promote the revision table. Retain the full
 // source for reconciliation, including any mixed/possibly new product rows.
 const revisionEvidence=d.disposition==="DEMAND"?authoredQuoteRevisionEvidence(current.data.body):null;
 const disposition=revisionEvidence?"MIXED":d.disposition;
 if(current.data.attachments.length&&["DEMAND","NON_DEMAND"].includes(disposition)){
  const row=await tx.appSetting.findFirst({where:{organizationId:org,key:"procurement.case.v2:"+j.enquiryId},select:{value:true}});
  const memory=parseJson<{history?:Array<{event?:string;version?:string;action?:string;code?:string;ok?:boolean;refs?:string[]}>}>(row?.value??null,{});
  // The source version pins the complete stable (id, digest, byte length) manifest.
  if(!current.data.attachments.every(a=>memory.history?.some(r=>r.ok===true&&r.event===source.sourceId&&r.version===current.version&&r.action==="inspect_original_attachment"&&((["ORIGINAL_RASTER_EVIDENCE","ORIGINAL_CELL_EVIDENCE"].includes(r.code??"")&&r.refs?.includes(a.id))||(r.code==="ORIGINAL_VERIFIED_DECORATION"&&r.refs?.length===3&&r.refs[0]===source.sourceId&&r.refs[1]===a.id&&r.refs[2]===a.sha256)))))throw Error("TRIAGE_ORIGINAL_INSPECTION_REQUIRED");
 }
 const quoteHash=hash(revisionEvidence??d.sourceQuote);
 if(mark.state!=="PENDING"){if(mark.state===disposition&&mark.quoteHash===quoteHash&&mark.sourceVersion===current.version)return {ok:true,code:"TRIAGE_"+mark.state};throw Error("TRIAGE_DISPOSITION_ALREADY_RECORDED");}
 const newMark={...mark,state:disposition,sourceVersion:current.version,quoteHash};
 await tx.appSetting.update({where:{organizationId_key:{organizationId:org,key:caseTriageKey(j.enquiryId)}},data:{value:JSON.stringify(newMark)}});
 const active=disposition==="DEMAND",neg=disposition==="NON_DEMAND";
 const updated=await tx.message.updateMany({where:{id:source.sourceId,enquiryId:j.enquiryId,organizationId:org,bodyRetained:true,processingStatus:"PROCESSING",classificationSource:null},data:{classification:active?"RFQ":neg?"BUSINESS_OTHER":"UNCLEAR",classificationSource:"ai",classificationReason:revisionEvidence?"Current quotation revision has no verified existing quote link; retain current evidence for reconciliation before new demand.":"Case source disposition: "+disposition,processingStatus:active?"PROCESSING":neg?"PROCESSED":"NEEDS_REVIEW"}});
 if(updated.count!==1)throw Error("TRIAGE_OWNER_OR_SOURCE_CHANGED");
 if(active){const enq=await tx.enquiry.findFirst({where:{id:j.enquiryId,organizationId:org},select:{publicRef:true,channel:true,status:true}});if(enq)await recordBillableEnquiryUsage({organizationId:org,enquiryId:j.enquiryId,publicRef:enq.publicRef,channel:enq.channel,sourceMessageId:source.sourceId,classification:"DEMAND",status:enq.status,demandKind:"DEMAND"},tx);}
 // Carry an existing buyer's address into the commercial lifecycle only after a real demand verdict.
 // Never copy a model argument, Reply-To, a thread participant, a supplier, or an unverified first contact.
 let verifiedCustomer:string|undefined;
 let deliveryLocation:string|undefined,currency:string|undefined;
 if(active){
  const m=await readSource(tx,org,source.sourceId),e=await tx.enquiry.findFirst({where:{id:j.enquiryId,organizationId:org},select:{contactId:true,customerEmail:true,currency:true,deliveryLocation:true,...rfqCustomerTermSourceSelect}});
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
 await tx.enquiry.update({where:{id:j.enquiryId},data:{classification:active?"RFQ":neg?"BUSINESS_OTHER":"UNCLEAR",customerEmail:verifiedCustomer,deliveryLocation,currency,status:active?"EXTRACTING":neg?"IGNORED":"NEEDS_REVIEW",requiresReview:!active&&!neg}});
 await tx.sourcingEvent.create({data:{organizationId:org,enquiryId:j.enquiryId,type:"PROC_CASE_DISPOSITION",payloadJson:JSON.stringify({sourceId:source.sourceId,sourceVersion:current.version,disposition,quoteHash,...(deliveryLocation||currency?{authoredCommercialTerms:{deliveryLocation,currency}}:{}),...(revisionEvidence?{requestedDisposition:d.disposition,reason:"UNBOUND_AUTHORED_QUOTATION_REVISION"}:{})})}});
 return {ok:true,code:"TRIAGE_"+disposition,...(revisionEvidence?{reason:"UNBOUND_AUTHORED_QUOTATION_REVISION"}:{})};
}
