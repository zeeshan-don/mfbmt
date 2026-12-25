import {db} from "../db";
import {requireTenantId} from "../tenant";
import {parseJson} from "../json";
import {readMailboxSetupState} from "../onboarding/readiness";
import {isSenderExcluded} from "../workflow/enquiry";

/** Owner-only local correspondence evidence. This is not a matching or
 * dispatch tool and never returns mailbox credentials or object-store keys. */
export async function readRetainedUnmatchedSupplierSource(organizationId:string,ownerId:string,replyId:string){
 if(await requireTenantId()!==organizationId)return null;
 const owner=await db.user.findFirst({where:{organizationId,id:ownerId,role:"OWNER",isActive:true},select:{id:true}});
 if(!owner)return null;
 const reply=await db.supplierEmailReply.findFirst({where:{organizationId,id:replyId,matchingStatus:"UNMATCHED"},select:{externalMessageId:true,provider:true,fromAddress:true,mailboxRole:true,mailboxAddress:true,correlationJson:true}});
 if(!reply?.externalMessageId||!reply.mailboxAddress||!["SALES","PROCUREMENT"].includes(reply.mailboxRole??"")||!["GMAIL","MICROSOFT365"].includes(reply.provider))return null;
 if((await isSenderExcluded({channel:"EMAIL",from:reply.fromAddress})).excluded)return null;
 const aliases=await db.contact.findMany({where:{organizationId,email:{equals:reply.fromAddress,mode:"insensitive"}},select:{phone:true},take:2});
 for(const alias of aliases)if(alias.phone&&(await isSenderExcluded({channel:"WHATSAPP",from:alias.phone})).excluded)return null;
 const m=await db.message.findFirst({where:{organizationId,channel:"EMAIL",direction:"INBOUND",externalMessageId:reply.externalMessageId,processingStatus:"NEEDS_REVIEW",bodyRetained:true,enquiryId:null},include:{attachments:{select:{id:true,organizationId:true,filename:true,sha256:true,sizeBytes:true}}}});
 if(!m||m.fromAddress.toLowerCase()!==reply.fromAddress.trim().toLowerCase())return null;
 const raw=parseJson<{parkedProcurementReceipt?:{provider?:string;connectionId?:string;mailboxRole?:string;mailboxAddress?:string;relatedEnquiryId?:string|null;nativeId?:string;internetMessageId?:string;providerThreadId?:string;inReplyTo?:string;packetDigest?:string;packetComplete?:boolean};bodyTruncated?:boolean;attachmentFetchIncomplete?:boolean}>(m.rawMeta,{}),p=raw.parkedProcurementReceipt;
 if(!p?.connectionId||p.provider!==reply.provider||p.mailboxRole!==reply.mailboxRole||p.mailboxAddress?.trim().toLowerCase()!==reply.mailboxAddress.trim().toLowerCase())return null;
 const box=await db.mailboxConnection.findFirst({where:{organizationId,id:p.connectionId,provider:reply.provider,role:reply.mailboxRole!,status:"CONNECTED",address:{equals:reply.mailboxAddress,mode:"insensitive"}}});
 if(!box||!(await readMailboxSetupState(box)).connected)return null;
 // The historical source and its file-download URL keep the exact same owner,
 // connected mailbox and issued-parent visibility boundary as the case page.
 const mark=parseJson<{nativeOriginal?:string;sourceMessageId?:string;historicalParent?:{quoteId:string;enquiryId:string;parent:string;thread:string}|null}>(reply.correlationJson,{});
 if(p.relatedEnquiryId||mark.historicalParent){
  const h=mark.historicalParent;if(!h||h.enquiryId!==p.relatedEnquiryId||mark.sourceMessageId!==m.id||!p.packetComplete||p.packetDigest!==mark.nativeOriginal||!p.provider||!p.nativeId)return null;
  const peer=await(await import("./historicalParentReceipt")).readIssuedParentEvidence({provider:p.provider,mailboxRole:p.mailboxRole,mailboxAddress:p.mailboxAddress,from:reply.fromAddress,externalMessageId:reply.externalMessageId,internetMessageId:p.internetMessageId,providerThreadId:p.providerThreadId,inReplyTo:p.inReplyTo,nativeConnectionId:p.connectionId,providerNativeReplyId:p.nativeId,receivedAt:m.receivedAt,providerReceivedAt:m.receivedAt});
  if(peer?.side!=="SUPPLIER"||peer.enquiryId!==h.enquiryId||peer.quoteId!==h.quoteId||peer.parent!==h.parent||peer.thread!==h.thread)return null;
 }
 return {id:m.id,subject:m.subject,body:m.body,receivedAt:m.receivedAt,bodyTruncated:raw.bodyTruncated===true,attachmentIncomplete:raw.attachmentFetchIncomplete===true,attachments:m.attachments.filter(a=>a.organizationId===organizationId).map(({id,filename,sha256,sizeBytes})=>({id,filename,sha256,sizeBytes}))};
}
