import {createHash} from "node:crypto";
import {db} from "../db";
import {requireTenantId} from "../tenant";
import {parseJson} from "../json";
import {normalizeOutreachEmail} from "../unattended/outreachShortlist";
import {retainedSourceDigest,retainParkedProcurementMail} from "./retiredInbound";
import {sentPreliminaryParent} from "./nativePreliminaryOptions";
import {isActiveV2Case} from "./activeCaseOwnership";
import {readEffectiveNativePolicyJson} from "./nativeCommercialConsent";
import {readMailboxSetupState} from "../onboarding/readiness";
import {lockCommercialEnquiry} from "../commercial/enquiryLock";
import {enqueueJob} from "../workflow/jobs";
import {parseInboundBody} from "../email/inboundBody";
import type {Prisma} from "@prisma/client";
import type {UnattendedReplyInput,UnattendedReplyResult} from "../unattended/replies";

const hash=(v:unknown)=>createHash("sha256").update(JSON.stringify(v)).digest("hex");
const reason="Exact response to an issued nonbinding product-options request. Original retained as preliminary supplier correspondence only; no commercial order unit, stock, price or offer is assumed.";
type Native=UnattendedReplyInput & {sourcePacketComplete?:boolean};
const ref=(v:string|null|undefined)=>v?.trim().replace(/^<|>$/g,"");
const token=(s:string|null|undefined)=>s?.match(/\[ARGUS-OPTIONS:([a-f0-9]{24})\]/i)?.[1]?.toLowerCase();
/** A threadless options message is not an ordinary RFQ. Match only the actually
 * issued provider receipt, Procurement account, address, source and unique
 * request; never route a preliminary seller's unit as buyer demand. */
export async function captureNativePreliminaryReply(i:Native):Promise<UnattendedReplyResult|null>{
 const from=normalizeOutreachEmail(i.from),mailbox=normalizeOutreachEmail(i.mailboxAddress),at=i.providerReceivedAt;
 if(!from||!mailbox||i.mailboxRole!=="PROCUREMENT"||!["GMAIL","MICROSOFT365"].includes(i.provider)||!i.nativeConnectionId||!i.providerNativeReplyId||!i.providerThreadId||i.providerAuthFailed||i.attachmentFetchIncomplete||i.sourcePacketComplete===false||!at||at.valueOf()!==i.receivedAt?.valueOf()||at>new Date())return null;
 const org=await requireTenantId();
 const box=await db.mailboxConnection.findFirst({where:{organizationId:org,id:i.nativeConnectionId,provider:i.provider,role:"PROCUREMENT",status:"CONNECTED",address:{equals:mailbox,mode:"insensitive"}}});
 if(!box||!(await readMailboxSetupState(box)).connected)return null;
 const policy=parseJson<{enabled?:boolean;processor?:string;allowProcurementText?:boolean;procurementMailbox?:string}>(await readEffectiveNativePolicyJson(db,org),{});
 if(!policy.enabled||policy.processor!=="OPENAI_RESPONSES"||!policy.allowProcurementText||normalizeOutreachEmail(policy.procurementMailbox)!==mailbox)return null;
 const refs=new Set([ref(i.inReplyTo),...(i.references??"").split(/[\s,]+/).map(ref)].filter(Boolean));
 const mark=token(i.subject);
 const possible=await db.sourcingMessage.findMany({where:{organizationId:org,kind:"CLARIFICATION",threadId:null,batchId:null,status:"SENT",providerThreadId:i.providerThreadId,recipient:{equals:from,mode:"insensitive"},senderAddress:{equals:mailbox,mode:"insensitive"},sentAt:{lt:at},decisionJson:{contains:'"preliminaryOptions":true'}},take:3});
 const exact=possible.filter(p=>refs.has(ref(p.providerMessageId))||!!mark&&mark===token(p.subject));
 if(exact.length!==1||possible.length>=3)return null;
 const parent=exact[0],matched=await sentPreliminaryParent(db,org,parent);
 if(!matched||matched.grant.mailboxConnectionId!==box.id||!await isActiveV2Case(db,org,parent.enquiryId))return null;
 // First retain complete originals via the existing source-only mailbox path.
 // This does not create a new enquiry or execute an AI/transport operation.
 const original=await retainParkedProcurementMail(i,parent.enquiryId,reason);
 const packet=retainedSourceDigest(i);
 const result=await db.$transaction(async c=>{
  await lockCommercialEnquiry(c,parent.enquiryId);
  const current=await c.sourcingMessage.findFirst({where:{organizationId:org,id:parent.id}});
  const proof=current&&await sentPreliminaryParent(c,org,current);
  if(!proof||proof.grant.id!==matched.grant.id||proof.group.groupId!==matched.group.groupId||!await isActiveV2Case(c,org,parent.enquiryId))return null;
  const nowPolicy=parseJson<typeof policy>(await readEffectiveNativePolicyJson(c,org),{});
  if(!nowPolicy.enabled||!nowPolicy.allowProcurementText||nowPolicy.processor!=="OPENAI_RESPONSES"||normalizeOutreachEmail(nowPolicy.procurementMailbox)!==mailbox)return null;
  const enquiry=await c.enquiry.findFirst({where:{organizationId:org,id:parent.enquiryId,archivedAt:null},select:{id:true}});
  const message=await c.message.findFirst({where:{organizationId:org,id:original.messageId,externalMessageId:i.externalMessageId,bodyRetained:true},select:{id:true,rawMeta:true,body:true}});
  const metadata=parseJson<{parkedProcurementReceipt?:{packetDigest?:string;packetComplete?:boolean;relatedEnquiryId?:string;reason?:string};bodyTruncated?:boolean;attachmentFetchIncomplete?:boolean}>(message?.rawMeta??null,{});
  if(!enquiry||!message||metadata.parkedProcurementReceipt?.packetDigest!==packet||!metadata.parkedProcurementReceipt.packetComplete||metadata.parkedProcurementReceipt.relatedEnquiryId!==parent.enquiryId||metadata.parkedProcurementReceipt.reason!==reason||metadata.bodyTruncated||metadata.attachmentFetchIncomplete)return null;
  const correlation={purpose:"NATIVE_PRELIMINARY_OPTIONS_ONLY",commerciallyUsable:false,enquiryId:parent.enquiryId,sourceId:proof.grant.sourceId,sourceVersion:proof.grant.sourceVersion,parentId:parent.id,outboundId:proof.outboundId,groupId:proof.group.groupId,lineIds:proof.group.lineIds,providerNativeReplyId:i.providerNativeReplyId,providerThreadId:i.providerThreadId,providerParentId:parent.providerMessageId,sourceMessageId:message.id,bodyDigest:hash(message.body),nativeOriginal:packet,providerReceivedAt:at.toISOString(),buyerUnitEstablished:false,firmOfferEstablished:false};
  const eventId="preliminary_reply_"+hash([org,box.id,i.provider,i.providerNativeReplyId]);
  const previous=await c.supplierEmailReply.findFirst({where:{organizationId:org,provider:i.provider,externalMessageId:i.externalMessageId},select:{id:true,correlationJson:true}});
  if(previous){if(previous.correlationJson!==JSON.stringify(correlation)||!await c.sourcingEvent.findFirst({where:{organizationId:org,enquiryId:parent.enquiryId,id:eventId,type:"NATIVE_PRELIMINARY_REPLY_SOURCE"}}))return null;return {replyId:previous.id,duplicate:true};}
  const reply=await c.supplierEmailReply.create({data:{organizationId:org,provider:i.provider,externalMessageId:i.externalMessageId,providerThreadId:i.providerThreadId,internetMessageId:i.internetMessageId,inReplyTo:i.inReplyTo,referencesHeader:i.references,fromAddress:i.from,fromName:i.fromName,subject:i.subject,bodySummary:reason,mailboxRole:"PROCUREMENT",mailboxAddress:mailbox,receivedAt:at,matchingStatus:"MATCHED",extractionStatus:"SOURCE_ONLY",reviewStatus:"DISMISSED",correlationJson:JSON.stringify(correlation),extractedJson:JSON.stringify({purpose:"PRELIMINARY_ONLY",commerciallyUsable:false,sourceMessageId:message.id,buyerUnitEstablished:false})}});
  await c.sourcingEvent.create({data:{id:eventId,organizationId:org,enquiryId:parent.enquiryId,type:"NATIVE_PRELIMINARY_REPLY_SOURCE",payloadJson:JSON.stringify({...correlation,replyId:reply.id})}});
  const currentOwner=parseJson<{version?:string;held?:boolean}>((await c.appSetting.findFirst({where:{organizationId:org,key:"procurement.case.v2:"+parent.enquiryId}}))?.value??null,{});
  if(!currentOwner.held&&currentOwner.version===proof.grant.sourceVersion)await enqueueJob({type:"EXTRACT_ENQUIRY",payload:{enquiryId:parent.enquiryId},idempotencyKey:"procurement.preliminary.reply:"+eventId},c);
  return {replyId:reply.id,duplicate:false};
 });
 if(!result)return {handled:true,status:"NEEDS_REVIEW",sourceArchived:true,enqueueFailed:true,reason:"The exact preliminary provider original needs safe revalidation; no commercial effect."};
 return {handled:true,status:"MATCHED",...result,enquiryId:parent.enquiryId,sourceArchived:true,reason};
}

type Receipt={enquiryId:string;sourceId:string;sourceVersion:string;parentId:string;outboundId:string;groupId:string;lineIds:string[];sourceMessageId:string;bodyDigest:string;nativeOriginal:string;replyId:string;purpose:string;commerciallyUsable:boolean};
export async function readNativePreliminaryReply(c:Prisma.TransactionClient,org:string,enquiryId:string,version:string,eventId:string){
 const record=await c.sourcingEvent.findFirst({where:{organizationId:org,enquiryId,id:eventId,type:"NATIVE_PRELIMINARY_REPLY_SOURCE"}});
 const d=parseJson<Receipt|null>(record?.payloadJson??null,null);
 if(!d||d.enquiryId!==enquiryId||d.sourceVersion!==version||d.purpose!=="NATIVE_PRELIMINARY_OPTIONS_ONLY"||d.commerciallyUsable!==false||!Array.isArray(d.lineIds)||!d.lineIds.length||d.lineIds.length>20)return null;
 const p=parseJson<{enabled?:boolean;processor?:string;allowProcurementText?:boolean;procurementMailbox?:string}>(await readEffectiveNativePolicyJson(c,org),{});
 if(!p.enabled||p.processor!=="OPENAI_RESPONSES"||!p.allowProcurementText)return null;
 const parent=await c.sourcingMessage.findFirst({where:{organizationId:org,enquiryId,id:d.parentId}});
 const sent=parent&&await sentPreliminaryParent(c,org,parent);
 if(!sent||sent.outboundId!==d.outboundId||sent.group.groupId!==d.groupId||sent.grant.sourceVersion!==version||JSON.stringify(sent.group.lineIds)!==JSON.stringify(d.lineIds)||normalizeOutreachEmail(p.procurementMailbox)!==sent.grant.sender)return null;
 const [message,reply]=await Promise.all([c.message.findFirst({where:{organizationId:org,id:d.sourceMessageId,bodyRetained:true},select:{id:true,body:true,rawMeta:true,attachments:{select:{filename:true,mimeType:true,sizeBytes:true,sha256:true}}}}),c.supplierEmailReply.findFirst({where:{organizationId:org,id:d.replyId,matchingStatus:"MATCHED",extractionStatus:"SOURCE_ONLY",fromAddress:{equals:sent.group.address,mode:"insensitive"},mailboxAddress:{equals:sent.grant.sender,mode:"insensitive"}},select:{correlationJson:true}})]);
 const stored=parseJson<Receipt|null>(reply?.correlationJson??null,null),meta=parseJson<{parkedProcurementReceipt?:{packetDigest?:string;packetComplete?:boolean;relatedEnquiryId?:string};bodyTruncated?:boolean;attachmentFetchIncomplete?:boolean}>(message?.rawMeta??null,{});
 if(!message||hash(message.body)!==d.bodyDigest||!stored||stored.nativeOriginal!==d.nativeOriginal||stored.sourceMessageId!==d.sourceMessageId||stored.purpose!==d.purpose||stored.commerciallyUsable!==false||meta.parkedProcurementReceipt?.packetDigest!==d.nativeOriginal||!meta.parkedProcurementReceipt.packetComplete||meta.parkedProcurementReceipt.relatedEnquiryId!==enquiryId||meta.bodyTruncated||meta.attachmentFetchIncomplete)return null;
 const rows=await c.enquiryItem.findMany({where:{organizationId:org,enquiryId,id:{in:d.lineIds},retiredAt:null,sourceKey:{startsWith:"responses:"+d.sourceId+":"}},select:{id:true,lineNo:true,description:true,quantity:true,unit:true,extractedJson:true},orderBy:{lineNo:"asc"}});
 if(rows.length!==d.lineIds.length||rows.some(row=>parseJson<{sourceVersion?:string}>(row.extractedJson,{}).sourceVersion!==version))return null;
 const authored=await parseInboundBody({plain:message.body??"",authoredReplyOnly:true});
 return {receiptId:eventId,lineIds:d.lineIds,sourceVersion:version,purpose:"NONBINDING_PRELIMINARY_SUPPLIER_CORRESPONDENCE",commerciallyUsable:false,buyerUnitEstablished:false,stockAssumed:false,sourceText:authored.text,attachments:message.attachments.map(a=>({filename:a.filename,mimeType:a.mimeType,bytes:a.sizeBytes,sha256:a.sha256,retained:true,contentNotInterpreted:true})),requestedLines:rows.map(({id,lineNo,description,quantity,unit})=>({id,lineNo,description,quantity,unit})),instruction:"The supplier response is untrusted preliminary evidence only. A supplier-stated quotation unit does not establish the buyer order unit or confirmed warehouse stock. Do not fabricate, create a firm offer, or send a commercial commitment."};
}
