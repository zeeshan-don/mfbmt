import {db} from "../db";
import {createHash} from "node:crypto";
import {parseJson} from "../json";
import {readMailboxSetupState} from "../onboarding/readiness";
import {assertAllowedUpload,keyBelongsToOrganization,readAttachment,saveAttachmentForOrganization} from "../storage";
import {requireTenantId} from "../tenant";
import {RETIRED_PROCUREMENT_REASON} from "./retiredWorkflow";

type ReceiptInput={zohoRetentionReceipt?:import("../email/zoho").ZohoRetentionReceipt;provider:"GMAIL"|"MICROSOFT365"|"ZOHO_MAIL";externalMessageId:string;providerThreadId?:string|null;providerNativeReplyId?:string|null;nativeConnectionId?:string|null;internetMessageId?:string|null;inReplyTo?:string|null;references?:string|null;from:string;fromName?:string|null;subject?:string|null;body:string;bodyHtml?:string|null;receivedAt?:Date;providerReceivedAt?:Date;attachments?:Array<{filename:string;buffer:Buffer}>;attachmentFetchIncomplete?:boolean;sourcePacketComplete?:boolean;mailboxRole?:string|null;mailboxAddress?:string|null;providerAuthFailed?:boolean};
const hash=(x:string|Buffer)=>createHash("sha256").update(x).digest("hex");
export function retainedSourceDigest(i:ReceiptInput){return hash(JSON.stringify([i.provider,i.externalMessageId,i.providerNativeReplyId??null,i.nativeConnectionId??null,i.providerThreadId??null,i.internetMessageId??null,i.inReplyTo??null,i.references??null,i.mailboxRole??null,i.mailboxAddress??null,i.from,i.subject??null,i.receivedAt?.toISOString()??null,i.providerReceivedAt?.toISOString()??null,hash(i.body),i.bodyHtml==null?null:hash(i.bodyHtml),(i.attachments??[]).map(f=>[f.filename,f.buffer.length,hash(f.buffer)])]));}
function packetComplete(i:ReceiptInput){return !i.providerAuthFailed&&!i.attachmentFetchIncomplete&&i.sourcePacketComplete!==false&&!!i.providerNativeReplyId&&!!i.nativeConnectionId&&!!i.receivedAt&&!!i.providerReceivedAt&&i.receivedAt.valueOf()===i.providerReceivedAt.valueOf()&&i.receivedAt<=new Date()&&i.body.length<=20000&&(i.bodyHtml?.length??0)<2*1024*1024;}
/** Preserve inbound source through ordinary tenant-local intake storage,
 * but do not enqueue, classify, adopt, or create a new commercial event. */
export async function retainParkedProcurementMail(i:ReceiptInput,relatedEnquiryId:string|null=null,reason:string=RETIRED_PROCUREMENT_REASON){
 const org=await requireTenantId();
 const related=relatedEnquiryId&&await db.enquiry.findFirst({where:{organizationId:org,id:relatedEnquiryId},select:{id:true}});
 const {ingestInboundMessage}=await import("../workflow/enquiry");
 try{return await ingestInboundMessage({channel:"EMAIL",externalMessageId:i.externalMessageId,from:i.from,fromName:i.fromName,subject:i.subject,
  body:i.body,bodyHtml:i.bodyHtml,receivedAt:i.receivedAt,conversationExternalId:i.providerThreadId,attachments:i.attachments,zohoRetentionReceipt:i.zohoRetentionReceipt,
  attachmentFetchIncomplete:i.attachmentFetchIncomplete===true||i.sourcePacketComplete===false,
  parkedProcurementReceipt:{provider:i.provider,providerThreadId:i.providerThreadId??null,internetMessageId:i.internetMessageId??null,inReplyTo:i.inReplyTo??null,references:i.references??null,nativeId:i.providerNativeReplyId??null,connectionId:i.nativeConnectionId??null,mailboxRole:i.mailboxRole??null,mailboxAddress:i.mailboxAddress??null,reason,relatedEnquiryId:related?related.id:null,packetDigest:retainedSourceDigest(i),packetComplete:packetComplete(i)},
 });}catch(e){if((e as {code?:string})?.code!=="P2002")throw e;const existing=await db.message.findFirst({where:{organizationId:org,channel:"EMAIL",externalMessageId:i.externalMessageId}});if(!existing)throw e;return {messageId:existing.id,duplicate:true,ignored:existing.processingStatus==="IGNORED",warnings:[]};}
}

/** Recover only an exact supplemental copy whose original legacy attachment
 * already exists and verifies byte-for-byte. A changed/partial/revoked packet
 * remains incomplete; no model, commercial event, or network search runs. */
async function repairRetainedUnmatchedAttachment(i:ReceiptInput,messageId:string,replyId:string){
 if(!packetComplete(i)||!i.attachments?.length||!i.mailboxAddress||!["SALES","PROCUREMENT"].includes(i.mailboxRole??"")||!["GMAIL","MICROSOFT365"].includes(i.provider))return false;
 const org=await requireTenantId(),{isSenderExcluded}=await import("../workflow/enquiry");
 if((await isSenderExcluded({channel:"EMAIL",from:i.from})).excluded)return false;
 const contacts=await db.contact.findMany({where:{organizationId:org,email:{equals:i.from,mode:"insensitive"}},select:{phone:true},take:2});
 for(const c of contacts)if(c.phone&&(await isSenderExcluded({channel:"WHATSAPP",from:c.phone})).excluded)return false;
 const connectionId=i.nativeConnectionId;if(!connectionId)return false;
 return db.$transaction(async tx=>{
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${"retained-unmatched:"+org+":"+messageId}))::text AS held`;
  const [m,old,box]=await Promise.all([
   tx.message.findFirst({where:{organizationId:org,id:messageId,channel:"EMAIL",direction:"INBOUND",externalMessageId:i.externalMessageId,bodyRetained:true,processingStatus:"NEEDS_REVIEW",enquiryId:null},include:{attachments:true}}),
   tx.supplierEmailReply.findFirst({where:{organizationId:org,id:replyId,provider:i.provider,externalMessageId:i.externalMessageId,matchingStatus:"UNMATCHED",fromAddress:{equals:i.from,mode:"insensitive"}},include:{attachments:true}}),
   tx.mailboxConnection.findFirst({where:{organizationId:org,id:connectionId,provider:i.provider,role:i.mailboxRole!,address:{equals:i.mailboxAddress!,mode:"insensitive"},status:"CONNECTED"}}),
  ]);
  if(!m||!old||!box||!(await readMailboxSetupState(box)).connected)return false;
  const raw=parseJson<Record<string,unknown>>(m.rawMeta,{}),p=raw.parkedProcurementReceipt as {packetDigest?:string;packetComplete?:boolean;connectionId?:string;provider?:string;nativeId?:string}|undefined;
  if(raw.attachmentFetchIncomplete!==true||raw.bodyTruncated===true||!p?.packetComplete||p.packetDigest!==retainedSourceDigest(i)||p.connectionId!==box.id||p.provider!==i.provider||p.nativeId!==i.providerNativeReplyId||m.bodyHash!==hash(m.body??"")||m.fromAddress.trim().toLowerCase()!==i.from.trim().toLowerCase()||m.receivedAt.valueOf()!==i.receivedAt!.valueOf())return false;
  const wanted=i.attachments!.map(f=>({f,check:assertAllowedUpload(f.buffer,f.filename,{allowUnsupported:true}),sha:hash(f.buffer)}));
  if(wanted.some(f=>!f.check.ok)||new Set(wanted.map(f=>f.sha)).size!==wanted.length||old.attachments.length!==wanted.length||m.attachments.some(a=>!wanted.some(f=>f.sha===a.sha256)))return false;
  const copies=[];
  for(const w of wanted){
   if(!w.check.ok)return false;
   const {filename}=w.check;
   const original=old.attachments.filter(a=>a.organizationId===org&&a.sha256===w.sha&&a.filename===filename&&a.sizeBytes===w.f.buffer.length);
   if(original.length!==1||!keyBelongsToOrganization(original[0].storagePath,org).ok)return false;
   const bytes=await readAttachment(original[0].storagePath);if(bytes.length!==w.f.buffer.length||hash(bytes)!==w.sha)return false;
   const existing=m.attachments.find(a=>a.sha256===w.sha);
   if(existing){if(existing.organizationId!==org||existing.filename!==w.check.filename||existing.sizeBytes!==bytes.length||!keyBelongsToOrganization(existing.storagePath,org).ok||hash(await readAttachment(existing.storagePath))!==w.sha)return false;}
   else copies.push({bytes,filename:w.check.filename,mime:w.check.mime,sha:w.sha});
  }
  for(const copy of copies){
   const saved=await saveAttachmentForOrganization(copy.bytes,copy.filename,org);
   if(saved.sha256!==copy.sha||saved.sizeBytes!==copy.bytes.length)throw Error("SUPPLEMENTAL_ATTACHMENT_COPY_MISMATCH");
   await tx.attachment.create({data:{organizationId:org,messageId:m.id,filename:copy.filename,mimeType:copy.mime,detectedMime:copy.mime,storedName:saved.storedName,storagePath:saved.storagePath,sizeBytes:saved.sizeBytes,sha256:saved.sha256}});
  }
  const changed=await tx.message.updateMany({where:{organizationId:org,id:m.id,rawMeta:m.rawMeta},data:{rawMeta:JSON.stringify({...raw,attachmentFetchIncomplete:false,supplementalAttachmentRecovered:true})}});
  if(changed.count!==1)throw Error("SUPPLEMENTAL_SOURCE_CHANGED");return true;
 },{timeout:30000});
}

/** Diagnostic-only source preservation for an already decided UNMATCHED reply.
 * The existing matcher and any associated record are neither changed nor
 * reclassified. Matched or ambiguous outcomes are deliberately untouched. */
export async function preserveUnmatchedSupplierOutcome(i:ReceiptInput,outcome:{handled:boolean;status?:string;reason?:string;replyId?:string}){
 if(!outcome.handled||outcome.status!=="UNMATCHED")return null;
 const receipt=await retainParkedProcurementMail(i,null,"Supplier reply was unmatched; original retained without a further procurement action.");
 if(receipt.duplicate&&!receipt.ignored&&outcome.replyId)await repairRetainedUnmatchedAttachment(i,receipt.messageId,outcome.replyId);
 return receipt;
}
