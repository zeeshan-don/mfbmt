import {createHash} from "node:crypto";
import {db} from "../db";
import {requireTenantId} from "../tenant";
import {readMailboxSetupState} from "../onboarding/readiness";
import {parseJson} from "../json";
import {isSenderExcluded} from "../workflow/enquiry";
import {assertAllowedUpload,keyBelongsToOrganization,readAttachment,saveAttachmentForOrganization} from "../storage";
import {retainedSourceDigest,retainParkedProcurementMail} from "./retiredInbound";
import type {SupplierReplyInput,SupplierReplyResult} from "../workflow/supplierReply";

import {readHistoricalParent,readIssuedParentEvidence} from "./historicalParentReceipt";
import {readRetainedUnmatchedSupplierSource} from "./retainedSupplierSourceView";
const historicalReason="Attached reply to an earlier issued supplier RFQ retained on its original enquiry. No offer or acknowledgement was created.";
const orphanReason="Procurement mailbox original retained without a unique native commercial parent. No supplier identity, offer, acknowledgement or order was inferred.";
const reason="Unlinked supplier correspondence retained as original evidence. No offer, purchase acknowledgement or commercial action was inferred.";
const hash=(b:Buffer)=>createHash("sha256").update(b).digest("hex");
const incomplete=(id?:string):SupplierReplyResult=>({handled:true,status:"NEEDS_REVIEW",replyId:id,enqueueFailed:true,originalTransferRetry:true,reason:"Original supplier correspondence is incomplete or differs from the retained provider resource; delivery is not acknowledged."});
type Meta={attachmentFetchIncomplete?:boolean;bodyTruncated?:boolean;parkedProcurementReceipt?:{relatedEnquiryId?:string|null;provider?:string;providerThreadId?:string;internetMessageId?:string;inReplyTo?:string;mailboxRole?:string;mailboxAddress?:string;reason?:string;connectionId?:string;nativeId?:string;packetDigest?:string;packetComplete?:boolean}};
async function connected(i:SupplierReplyInput,org:string,unattributed=false){
 if(!i.nativeConnectionId||!i.providerNativeReplyId||!i.mailboxAddress||!i.providerThreadId||!i.internetMessageId||i.externalMessageId!==i.internetMessageId||i.mailboxRole!=="PROCUREMENT"||!["GMAIL","MICROSOFT365"].includes(i.provider)||i.providerAuthFailed||!i.providerReceivedAt||!i.receivedAt||i.providerReceivedAt.valueOf()!==i.receivedAt.valueOf()||!Number.isFinite(i.receivedAt.valueOf())||i.receivedAt>new Date())return false;
 const box=await db.mailboxConnection.findFirst({where:{id:i.nativeConnectionId,organizationId:org,provider:i.provider,role:"PROCUREMENT",status:"CONNECTED",address:{equals:i.mailboxAddress,mode:"insensitive"}}});
 if(!box||!(await readMailboxSetupState(box)).connected||(await isSenderExcluded({channel:"EMAIL",from:i.from})).excluded)return false;
 const aliases=await db.contact.findMany({where:{organizationId:org,email:{equals:i.from,mode:"insensitive"}},select:{phone:true,kind:true},take:3});
 if(!unattributed&&(aliases.length>1||aliases.some(a=>a.kind==="CUSTOMER")))return false;
 for(const a of aliases)if(a.phone&&(await isSenderExcluded({channel:"WHATSAPP",from:a.phone})).excluded)return false;
 return true;
}
async function noExistingBusiness(i:SupplierReplyInput,org:string,supplierId:string){
 const email={equals:i.from.trim(),mode:"insensitive" as const},thread=i.providerThreadId!;
 const evidence=await Promise.all([
  db.supplierQuote.findFirst({where:{organizationId:org,OR:[{supplierId},{sentTo:email},{providerThreadId:thread}]},select:{id:true}}),
  db.supplierThread.findFirst({where:{organizationId:org,OR:[{supplierId},{supplierEmail:email},{providerThreadId:thread}]},select:{id:true}}),
  db.sourcingBatch.findFirst({where:{organizationId:org,OR:[{supplierId},{supplierEmail:email}]},select:{id:true}}),
  db.purchaseOrder.findFirst({where:{organizationId:org,OR:[{supplierId},{sentTo:email},{providerThreadId:thread}]},select:{id:true}}),
  db.customerQuotation.findFirst({where:{organizationId:org,OR:[{customerEmail:email},{sentTo:email},{providerThreadId:thread}]},select:{id:true}}),
  db.outboundMessage.findFirst({where:{organizationId:org,OR:[{recipient:email},{providerThreadId:thread}]},select:{id:true}}),
 ]);
 return evidence.every(x=>x===null);
}
/** This is an original-evidence intake, not a price reader or case adoption.
 * Limit it to a provider-confirmed, lossless, unthreaded ordinary offer from
 * a unique verified supplier with NO prior RFQ, PO, batch, quotation or send.
 * A real active/historical parent, customer, mixed intent or incomplete
 * transport must never be misclassified as a free-standing catalogue offer. */
export async function retainProvenUnlinkedSupplier(i:SupplierReplyInput,existingOnly=false,unattributedFallback=false):Promise<SupplierReplyResult|null>{
 if(i.mailboxRole!=="PROCUREMENT"||!i.nativeConnectionId||!i.providerNativeReplyId)return null;
 const org=await requireTenantId(),key={organizationId:org,channel:"EMAIL",externalMessageId:i.externalMessageId};
 const old=await db.message.findFirst({where:key,select:{id:true,rawMeta:true,skipReason:true}});
 if(existingOnly&&old?.skipReason!==reason&&old?.skipReason!==historicalReason&&old?.skipReason!==orphanReason)return null;
 const pointer=await db.supplierEmailReply.findFirst({where:{organizationId:org,provider:i.provider,externalMessageId:i.externalMessageId},select:{id:true,correlationJson:true,supplierId:true}});
 const previously=old?.skipReason===reason||old?.skipReason===historicalReason||old?.skipReason===orphanReason;
 const orphan=previously?old.skipReason===orphanReason:unattributedFallback;
 if(!previously&&(old||pointer))return null;
 if(!await connected(i,org,orphan))return previously||orphan?incomplete(pointer?.id):null;
 const hist=!orphan&&i.inReplyTo?(old?.skipReason===historicalReason?await readIssuedParentEvidence(i):await readHistoricalParent(i)):null;
 const mustRetain=previously||orphan||hist?.side==="SUPPLIER";
 if(i.attachmentFetchIncomplete!==false||i.sourcePacketComplete===false||(!i.body.trim()&&!(hist&&i.attachments?.length))||i.body.length>19000||(i.subject?.length??0)>290)return mustRetain?incomplete(pointer?.id):null;
 // Preserve the provider's exact HTML source as an inert JSON download. It is
 // never rendered or executed; approval covers originals on this historical RFQ
 // only. If the adapter cannot prove it supplied the full body, do not accept it.
 if(i.bodyHtml){
  if(!hist&&!orphan)return previously?incomplete(pointer?.id):null;
  if(i.sourcePacketComplete!==true||Buffer.byteLength(i.bodyHtml)>4*1024*1024)return incomplete(pointer?.id);
  const original=Buffer.from(i.bodyHtml,"utf8"),filename="argus-original-rich-body-"+hash(original).slice(0,16)+".json";
  if((i.attachments??[]).some(f=>f.filename.toLowerCase()===filename))return incomplete(pointer?.id);
  const saved=Buffer.from(JSON.stringify({contentType:"text/html",encoding:"base64",sha256:hash(original),data:original.toString("base64")}),"utf8");
  i={...i,attachments:[...(i.attachments??[]),{filename,buffer:saved}]};
 }
 // An inactive issued RFQ must match unique original enquiry, provider parent,
 // thread, sender, role, mailbox and timestamp; never infer from sender alone.
 if(!orphan&&(i.inReplyTo||i.references)&&hist?.side!=="SUPPLIER")return previously?incomplete(pointer?.id):null;
 if(previously&&(old?.skipReason===historicalReason)!==!!hist)return incomplete(pointer?.id);
 const receiptReason=hist?historicalReason:orphan?orphanReason:reason;
 const text=(i.subject??"")+"\n"+i.body;
 if(!previously&&!hist&&!orphan&&(!/\b(?:price list|our (?:offer|quotation)|firm price|unit price)\b/i.test(text)||/\b(?:please (?:quote|supply)|purchase order|order acknowledgement|delivery note|invoice|ARGUS[-:]|(?:QTN|RFQ|QUOTE|QT|PO|ENQ|CASE)[#:-]\s*\w)/i.test(text)))return null;
 const valid=(i.attachments??[]).map(f=>({f,sha:hash(f.buffer),check:assertAllowedUpload(f.buffer,f.filename,{allowUnsupported:true})}));
 if(valid.some(x=>!x.check.ok)||valid.length>12||new Set(valid.map(x=>x.sha)).size!==valid.length)return mustRetain?incomplete(pointer?.id):null;
 const vendors=await db.supplier.findMany({where:{organizationId:org,OR:[{email:{equals:i.from,mode:"insensitive"}},{contacts:{some:{email:{equals:i.from,mode:"insensitive"}}}}]},select:{id:true,email:true,status:true,identityStatus:true},take:2});
 const v=vendors[0],supplierId=orphan?null:v?.id??null;
 if(!orphan&&(vendors.length!==1||v.email?.toLowerCase()!==i.from.trim().toLowerCase()||v.status!=="ACTIVE"||v.identityStatus!=="VERIFIED"))return mustRetain?incomplete(pointer?.id):null;
 const digest=retainedSourceDigest(i),raw=old&&parseJson<Meta>(old.rawMeta,{});
 if(previously&&(raw?.parkedProcurementReceipt?.packetDigest!==digest||raw.parkedProcurementReceipt.nativeId!==i.providerNativeReplyId||raw.parkedProcurementReceipt.connectionId!==i.nativeConnectionId))return incomplete(pointer?.id);
 if(pointer){const mark=parseJson<{nativeOriginal?:string;sourceMessageId?:string}>(pointer.correlationJson,{});if(mark.nativeOriginal!==digest||mark.sourceMessageId!==old?.id||pointer.supplierId!==supplierId)return incomplete(pointer.id);}
 if(!previously&&!hist&&!orphan&&!await noExistingBusiness(i,org,v.id))return null;
 const rec=await retainParkedProcurementMail(i,hist?.enquiryId??null,receiptReason);
 if(rec.ignored)return incomplete();
 const result=await db.$transaction(async tx=>{
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${"native-unlinked:"+org+":"+rec.messageId}))::text AS held`;
  const m=await tx.message.findFirst({where:{...key,id:rec.messageId,skipReason:receiptReason,enquiryId:null,bodyRetained:true,processingStatus:"NEEDS_REVIEW"},include:{attachments:true}});
  const meta=parseJson<Meta>(m?.rawMeta,{}),p=meta.parkedProcurementReceipt;
  if(!m||m.body!==i.body||m.subject!==(i.subject??null)||m.fromAddress.toLowerCase()!==i.from.trim().toLowerCase()||m.receivedAt.valueOf()!==i.receivedAt!.valueOf()||!p?.packetComplete||p.packetDigest!==digest||p.reason!==receiptReason||(p.relatedEnquiryId??null)!==(hist?.enquiryId??null)||p.nativeId!==i.providerNativeReplyId||p.connectionId!==i.nativeConnectionId||meta.bodyTruncated)return null;
  if(m.attachments.some(a=>!valid.some(x=>x.sha===a.sha256))||new Set(m.attachments.map(a=>a.sha256)).size!==m.attachments.length)return null;
  for(const x of valid){
   if(!x.check.ok)return null;
   const a=m.attachments.find(z=>z.sha256===x.sha);
   if(a){if(a.organizationId!==org||a.filename!==x.check.filename||a.sizeBytes!==x.f.buffer.length||!keyBelongsToOrganization(a.storagePath,org).ok||hash(await readAttachment(a.storagePath))!==x.sha)return null;}
   else{
    if(!meta.attachmentFetchIncomplete||!rec.duplicate)return null; // exact re-delivery only
    const file=await saveAttachmentForOrganization(x.f.buffer,x.check.filename,org);
    if(file.sha256!==x.sha||file.sizeBytes!==x.f.buffer.length||!keyBelongsToOrganization(file.storagePath,org).ok||hash(await readAttachment(file.storagePath))!==x.sha)throw Error("ORIGINAL_ATTACHMENT_VERIFICATION_FAILED");
    await tx.attachment.create({data:{organizationId:org,messageId:m.id,filename:x.check.filename,mimeType:x.check.mime,detectedMime:x.check.mime,storedName:file.storedName,storagePath:file.storagePath,sizeBytes:file.sizeBytes,sha256:x.sha}});
   }
  }
  if(meta.attachmentFetchIncomplete){
   const compare=await tx.message.updateMany({where:{id:m.id,organizationId:org,rawMeta:m.rawMeta},data:{rawMeta:JSON.stringify({...meta,attachmentFetchIncomplete:false})}});if(compare.count!==1)throw Error("ORIGINAL_RECEIPT_CHANGED");
  }
  // The inbox index makes the original available in the existing owner-only
  // supplier-reply view. It grants no quote/enquiry linkage or commercial effect.
  const found=await tx.supplierEmailReply.findFirst({where:{organizationId:org,provider:i.provider,externalMessageId:i.externalMessageId}});
  if(found){const mark=parseJson<{nativeOriginal?:string;sourceMessageId?:string}>(found.correlationJson,{});return mark.nativeOriginal===digest&&mark.sourceMessageId===m.id&&found.matchingStatus==="UNMATCHED"&&found.supplierId===supplierId?found.id:null;}
  const r=await tx.supplierEmailReply.create({data:{organizationId:org,supplierId,provider:i.provider,externalMessageId:i.externalMessageId,providerThreadId:i.providerThreadId,internetMessageId:i.internetMessageId,fromAddress:i.from,subject:i.subject,bodySummary:"Source-only correspondence, not an offer for a procurement case.",receivedAt:i.receivedAt,mailboxRole:i.mailboxRole,mailboxAddress:i.mailboxAddress,matchingStatus:"UNMATCHED",extractionStatus:"SOURCE_ONLY",correlationJson:JSON.stringify({nativeOriginal:digest,sourceMessageId:m.id,historicalParent:hist?{quoteId:hist.quoteId,enquiryId:hist.enquiryId,parent:hist.parent,thread:hist.thread}:null,reason:hist?"Uniquely matched prior RFQ. This source is not a commercial event.":orphan?orphanReason:"No existing issued RFQ, PO, batch, customer quotation or outbound message for this supplier or thread."})},select:{id:true}});
  return r.id;
 },{timeout:30000});
 return result?{handled:true,status:"NEEDS_REVIEW",replyId:result,duplicate:rec.duplicate,unassignedOriginal:orphan,relatedOriginalEnquiryId:hist?.enquiryId,reason:receiptReason}:incomplete(pointer?.id);
}

/** Owner-only historical enquiry view. Reprove current tenant, owner, mailbox,
 * sender privacy, originally issued parent and the exact retained resource. */
export async function historicalSupplierAttachmentsForOwner(org:string,owner:string,enq:string){
 if(await requireTenantId()!==org||!await db.user.findFirst({where:{organizationId:org,id:owner,isActive:true,role:"OWNER"},select:{id:true}}))return [];
 const sources=await db.message.findMany({where:{organizationId:org,channel:"EMAIL",direction:"INBOUND",processingStatus:"NEEDS_REVIEW",skipReason:historicalReason,bodyRetained:true,rawMeta:{contains:JSON.stringify(enq)}},orderBy:{receivedAt:"desc"},take:100});
 const out=[];
 for(const m of sources){
  const p=parseJson<Meta>(m.rawMeta,{}).parkedProcurementReceipt;if(!p?.packetComplete||p.relatedEnquiryId!==enq||!m.externalMessageId||!p.nativeId||!p.connectionId||!p.provider)continue;
  const parent=await readIssuedParentEvidence({from:m.fromAddress,externalMessageId:m.externalMessageId,provider:p.provider,internetMessageId:p.internetMessageId,providerThreadId:p.providerThreadId,inReplyTo:p.inReplyTo,mailboxRole:p.mailboxRole,mailboxAddress:p.mailboxAddress,receivedAt:m.receivedAt,providerReceivedAt:m.receivedAt,nativeConnectionId:p.connectionId,providerNativeReplyId:p.nativeId});if(parent?.side!=="SUPPLIER"||parent.enquiryId!==enq)continue;
  const index=await db.supplierEmailReply.findFirst({where:{organizationId:org,provider:p.provider,externalMessageId:m.externalMessageId,extractionStatus:"SOURCE_ONLY",matchingStatus:"UNMATCHED"}});
  const exact=index&&parseJson<{nativeOriginal?:string;sourceMessageId?:string;historicalParent?:{quoteId:string;enquiryId:string;parent:string;thread:string}}>(index.correlationJson,{});
  if(!index||exact?.nativeOriginal!==p.packetDigest||exact?.sourceMessageId!==m.id||exact?.historicalParent?.quoteId!==parent.quoteId||exact.historicalParent.parent!==parent.parent||exact.historicalParent.thread!==parent.thread||exact.historicalParent.enquiryId!==enq)continue;
  const source=await readRetainedUnmatchedSupplierSource(org,owner,index.id);if(source&&source.id===m.id&&!source.attachmentIncomplete&&!source.bodyTruncated)out.push(source);
 }
 return out;
}

