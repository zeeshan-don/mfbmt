import { createHash } from "node:crypto";
import { z } from "zod";
import { db } from "../db";
import { requireTenantId } from "../tenant";
import { assertAllowedUpload, keyBelongsToOrganization, readAttachment, saveAttachmentForOrganization, storageReadiness } from "../storage";
import { parseJson } from "../json";
import { parseEmailAddress, isPrivateCategory } from "../intake/identity";
import { getMailboxConfig } from "./mailboxes";
import { enqueueJob } from "../workflow/jobs";
import type { IngestInput } from "../workflow/enquiry";

const hash = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const manifest = z.array(z.object({ id: z.string().regex(/^[A-Za-z0-9_-]+={0,2}$/).max(4096),
  name: z.string().min(1).max(180), size: z.number().int().positive().max(6 * 1024 * 1024), mime: z.string().min(1).max(128) }).strict()).min(1).max(10);
const receipt = z.object({ v: z.literal(1), connectionId:z.string().min(1).max(128), address:z.string().email(),
  nativeId:z.string().regex(/^[A-Za-z0-9_-]+$/).max(512), threadId:z.string().min(1).max(512),
  identity:digest, envelope:digest, parts:manifest }).strict();
export type GmailSalesTransfer = z.infer<typeof receipt>;
const unique = (r:GmailSalesTransfer) => new Set(r.parts.map(x=>x.id)).size===r.parts.length &&
  new Set(r.parts.map(x=>x.name.toLowerCase())).size===r.parts.length;
export async function verifiedGmailTransfer(input:{
 connectionId:string;address:string;nativeId:string;threadId:string; envelope:unknown;parts:unknown;
}):Promise<GmailSalesTransfer|undefined> {
 const org=await requireTenantId();
 const box=await db.mailboxConnection.findFirst({where:{organizationId:org,id:input.connectionId,role:"SALES",provider:"GMAIL",status:"CONNECTED",address:{equals:input.address,mode:"insensitive"}}});
 if(!box)return undefined;
 const cfg=await getMailboxConfig(box);
 if(!cfg.googleSubject||parseEmailAddress(cfg.accountEmail)!==parseEmailAddress(box.address))return undefined;
 const r=receipt.safeParse({v:1,connectionId:box.id,address:parseEmailAddress(box.address),nativeId:input.nativeId,threadId:input.threadId,
  identity:hash(JSON.stringify([cfg.googleSubject,cfg.accountEmail])),envelope:hash(JSON.stringify(input.envelope)),parts:input.parts});
 return r.success&&unique(r.data)?r.data:undefined;
}

/** Only a complete re-delivery of a current previously retained partial receipt.
 * No provider fetch, new source ID, historical adoption, or commercial permission.
 */
export async function recoverGmailTransfer(messageId:string,input:IngestInput):Promise<boolean>{
 const next=receipt.safeParse(input.gmailSalesTransfer),org=await requireTenantId();
 if(!next.success||!unique(next.data)||input.channel!=="EMAIL"||input.attachmentFetchIncomplete||input.authoredInlineAttachmentAmbiguous||
  input.parkedProcurementReceipt||input.bodyHtml||input.body.length>20_000||!input.nativeSalesOrigin||
  input.nativeSalesOrigin.provider!=="GMAIL"||next.data.connectionId!==input.nativeSalesOrigin.connectionId||
  parseEmailAddress(next.data.address)!==parseEmailAddress(input.to)||
  parseEmailAddress(next.data.address)!==parseEmailAddress(input.nativeSalesOrigin.address)||!storageReadiness().ok)return false;
 const files=input.attachments??[];
 if(files.length!==next.data.parts.length||new Set(files.map(f=>f.filename.toLowerCase())).size!==files.length)return false;
 const full=next.data.parts.map(p=>{
   const f=files.find(x=>x.filename===p.name);
   if(!f||f.buffer.length!==p.size)return null;
   const check=assertAllowedUpload(f.buffer,f.filename);
   return check.ok&&check.filename===p.name?{...p,buffer:f.buffer,sha:hash(f.buffer),detected:check.mime}:null;
 });
 if(full.some(f=>!f))return false;
 return db.$transaction(async tx=>{
  await tx.$queryRaw`SELECT "id" FROM "Organization" WHERE "id"=${org} FOR UPDATE`;
  await tx.$queryRaw`SELECT "id" FROM "Message" WHERE "id"=${messageId} AND "organizationId"=${org} FOR UPDATE`;
  const m=await tx.message.findFirst({where:{organizationId:org,id:messageId},include:{attachments:true,conversation:{include:{contact:true}}}});
  const meta=parseJson<Record<string,unknown>>(m?.rawMeta,{});
  const old=receipt.safeParse(meta.gmailSalesTransfer);
  if(!m||!old.success||JSON.stringify(old.data)!==JSON.stringify(next.data)||meta.attachmentFetchIncomplete!==true||
    meta.nativePendingCutoverV1!==true||meta.parkedProcurementReceipt||meta.bodyTruncated||meta.authoredInlineAttachmentAmbiguous||
    m.enquiryId||m.skipReason||!m.bodyRetained||m.classification!==null||m.classificationSource!==null||m.classificationConfidence!==null||
    m.direction!=="INBOUND"||m.channel!=="EMAIL"||m.externalMessageId!==input.externalMessageId||m.processingStatus!=="NEEDS_REVIEW"||
    m.classificationReason!=="Agent-first inspection held: channel, contact, source or permission not verified."||
    m.body!==input.body||m.bodyHash!==hash(input.body)||m.subject!==(input.subject??null)||m.fromAddress!==parseEmailAddress(input.from)||
    m.toAddress!==input.to||m.conversation.externalId!==next.data.threadId||m.receivedAt.getTime()!==input.receivedAt?.getTime()||
    isPrivateCategory(m.conversation.contact?.kind))return false;
  const box=await tx.mailboxConnection.findFirst({where:{organizationId:org,id:next.data.connectionId,role:"SALES",provider:"GMAIL",status:"CONNECTED",address:{equals:next.data.address,mode:"insensitive"}}});
  if(!box)return false;
  const cfg=await getMailboxConfig(box);
  if(!cfg.googleSubject||hash(JSON.stringify([cfg.googleSubject,cfg.accountEmail]))!==next.data.identity)return false;
  const ex=await tx.excludedContact.findMany({where:{organizationId:org},select:{identifier:true}});
  if(ex.some(x=>[m.fromAddress.toLowerCase(),m.conversation.contact?.phone].includes(x.identifier.trim().toLowerCase())))return false;
  const first=await tx.backgroundJob.findUnique({where:{organizationId_idempotencyKey:{organizationId:org,idempotencyKey:"ingest:"+input.externalMessageId}}});
  if(!first||first.status!=="COMPLETED"||first.type!=="INGEST_MESSAGE"||parseJson<{messageId?:string}>(first.payloadJson,{}).messageId!==m.id)return false;
  if(new Set(m.attachments.map(a=>a.filename.toLowerCase())).size!==m.attachments.length)return false;
  for(const a of m.attachments){
   const f=full.find(x=>x?.name===a.filename);
   if(!f||a.organizationId!==org||a.messageId!==m.id||a.enquiryId||a.supplierReplyId||a.acceptanceReviewId||a.sha256!==f.sha||a.sizeBytes!==f.size||a.mimeType!==f.detected||
      keyBelongsToOrganization(a.storagePath,org).ownership!=="owned")return false;
   try{const oldBytes=await readAttachment(a.storagePath);if(oldBytes.length!==f.size||hash(oldBytes)!==f.sha)return false;}catch{return false;}
  }
  // Previous files are never overwritten or dropped. Only missing exact files
  // are added; failure rolls back DB closure/queue, leaving previous evidence.
  for(const f of full){if(!f||m.attachments.some(a=>a.filename===f.name))continue;
   const stored=await saveAttachmentForOrganization(f.buffer,f.name,org);
   if(stored.sha256!==f.sha||stored.sizeBytes!==f.size)throw Error("GMAIL_TRANSFER_STORAGE_MISMATCH");
   await tx.attachment.create({data:{organizationId:org,messageId:m.id,filename:f.name,storedName:stored.storedName,mimeType:f.detected,detectedMime:f.detected,sizeBytes:f.size,sha256:f.sha,storagePath:stored.storagePath}});
  }
  const changed=await tx.message.updateMany({where:{id:m.id,organizationId:org,enquiryId:null,rawMeta:m.rawMeta,processingStatus:"NEEDS_REVIEW",classificationSource:null},
   data:{processingStatus:"QUEUED",classificationReason:null,rawMeta:JSON.stringify({...meta,attachmentFetchIncomplete:undefined,gmailSalesTransfer:undefined,gmailTransferCompletedV1:hash(JSON.stringify(next.data))})}});
  if(changed.count!==1)throw Error("GMAIL_TRANSFER_CHANGED");
  await enqueueJob({type:"INGEST_MESSAGE",payload:{messageId:m.id},idempotencyKey:"gmail-transfer-completed:"+m.id},tx);
  await tx.auditLog.create({data:{organizationId:org,action:"email.gmail_transfer_completed",entityType:"Message",entityId:m.id,actorLabel:"system",metaJson:JSON.stringify({priorAttachments:m.attachments.length,completeAttachments:full.length})}});
  return true;
 });
}
