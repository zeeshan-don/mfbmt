import {db} from "../db";
import {requireTenantId} from "../tenant";
import {parseJson} from "../json";
import {readHistoricalParent,readIssuedParentEvidence} from "./historicalParentReceipt";
import {retainParkedProcurementMail,retainedSourceDigest} from "./retiredInbound";
type Source=Parameters<typeof retainParkedProcurementMail>[0];
const reason="Exact historical quotation correspondence retained; no acceptance, offer, order or sending authority was inferred.";
type Marker={provider?:"GMAIL"|"MICROSOFT365";relatedEnquiryId?:string;connectionId?:string;nativeId?:string;mailboxRole?:string;mailboxAddress?:string;providerThreadId?:string;internetMessageId?:string;inReplyTo?:string;references?:string;packetComplete?:boolean;packetDigest?:string;reason?:string};
function parentInput(m:{externalMessageId:string|null;fromAddress:string;receivedAt:Date},p:Marker){
 return {provider:p.provider??"",externalMessageId:m.externalMessageId??"",receivedAt:m.receivedAt,providerReceivedAt:m.receivedAt,from:m.fromAddress,nativeConnectionId:p.connectionId,providerNativeReplyId:p.nativeId,mailboxRole:p.mailboxRole,mailboxAddress:p.mailboxAddress,internetMessageId:p.internetMessageId,providerThreadId:p.providerThreadId,inReplyTo:p.inReplyTo};
}
async function sourceRows(org:string,enq:string,id?:string){
 return db.message.findMany({where:{organizationId:org,channel:"EMAIL",direction:"INBOUND",processingStatus:"NEEDS_REVIEW",enquiryId:null,bodyRetained:true,skipReason:reason,...(id?{id}:{}),rawMeta:{contains:JSON.stringify(enq)}},orderBy:[{receivedAt:"desc"},{id:"desc"}],take:id?1:100,include:{attachments:{select:{id:true}}}});
}
/** Exact, lossless plain-body proof only. Rich, partial, archived, ambiguous,
 * changed, disconnected and native-owned packets are not claimed here. */
export async function preserveExactHistoricalText(i:Source){
 if(!i.body.trim()||i.body.trim()!==i.body||i.body.length>19000||(i.subject?.length??0)>290||i.bodyHtml||i.attachments?.length||i.attachmentFetchIncomplete!==false||i.sourcePacketComplete===false)return null;
 const old=await readHistoricalParent(i);if(!old)return null;
 const org=await requireTenantId();
 const receipt=await retainParkedProcurementMail(i,old.enquiryId,reason);
 const [m]=await sourceRows(org,old.enquiryId,receipt.messageId);
 if(!m||!m.body||m.body!==i.body||m.subject!==(i.subject??null)||m.attachments.length||m.fromAddress.toLowerCase()!==i.from.trim().toLowerCase()||m.receivedAt.getTime()!==i.providerReceivedAt!.getTime())return null;
 const meta=parseJson<{parkedProcurementReceipt?:Marker;attachmentFetchIncomplete?:boolean;bodyTruncated?:boolean}>(m.rawMeta,{}),p=meta.parkedProcurementReceipt;
 if(!p||!p.packetComplete||meta.attachmentFetchIncomplete||meta.bodyTruncated||p.relatedEnquiryId!==old.enquiryId||p.reason!==reason||p.nativeId!==i.providerNativeReplyId||p.connectionId!==i.nativeConnectionId||p.references!==(i.references??null))return null;
 const check=await readHistoricalParent(parentInput(m,p));if(!check||JSON.stringify(check)!==JSON.stringify(old))return null;
 return {messageId:m.id,duplicate:receipt.duplicate,parent:check};
}
/** Narrow cutover for a source-explicit full quote acceptance or priced quote.
 * No promise is inferred from free text: these records are correspondence only.
 * Leave new enquiries, operating/fulfilment replies, ambiguous parents, and
 * non-lossless multipart packets to their separate compatibility paths. */
export async function routeExactHistoricalQuotationText(i:Source){
 // A source already parked for this exact provider resource is not a new
 // event after an owner later authorizes a case handoff.
 if(i.nativeConnectionId&&i.providerNativeReplyId&&i.externalMessageId){
  const org=await requireTenantId(),old=await db.message.findFirst({where:{organizationId:org,channel:"EMAIL",externalMessageId:i.externalMessageId,skipReason:reason,processingStatus:"NEEDS_REVIEW"},select:{id:true,rawMeta:true}});
  if(old){
   const p=parseJson<{parkedProcurementReceipt?:Marker}>(old.rawMeta,{}).parkedProcurementReceipt;
   if(p?.nativeId===i.providerNativeReplyId&&p.connectionId===i.nativeConnectionId&&p.provider===i.provider){
    if(!p.packetComplete||p.packetDigest!==retainedSourceDigest(i)||!await readIssuedParentEvidence(i))return {complete:false as const};
    return {complete:true as const,id:old.id,duplicate:true};
   }
  }
 }
 if(!i.body.trim()||i.body.trim()!==i.body||i.body.length>19000||(i.subject?.length??0)>290||i.bodyHtml||i.attachments?.length||i.attachmentFetchIncomplete!==false||i.sourcePacketComplete===false)return null;
 const b=i.body.toLowerCase();
 if(/\b(?:please quote|new enquiry|new inquiry|new requirement|additional items|purchase order|acknowledg\w*)\b/i.test(b))return null;
 // A reply that mixes new demand or acceptance with a negotiation is not a
 // simple historical counteroffer. Do not infer scope from sender or price.
 const counter=i.mailboxRole==="SALES"&&(await import("../orders/customerCounteroffer")).isCounterofferRequest(i.subject??null,i.body);
 if(!counter&&!/\b(?:accept|quotation|unit price|firm price)\b/i.test(b))return null;
 const parent=await readHistoricalParent(i);if(!parent)return null;
 if(parent.side==="BUYER"){
  const q=await db.customerQuotation.findFirst({where:{organizationId:await requireTenantId(),id:parent.quoteId,enquiryId:parent.enquiryId,version:parent.version!,status:"SENT"},select:{quoteNumber:true}});
  const ref=q?.quoteNumber.toLowerCase()+" v"+parent.version;
  if(!q)return null;
  const normalized=b.replace(/\s+/g," ");
  const accepted=["we accept quotation "+ref+" in full as issued.","i accept quotation "+ref+" in full as issued.","we accept all items, prices and terms of quotation "+ref+" as issued."].includes(normalized);
  // Limit this pre-cutover receipt to a pure request to revise this issued
  // version; multi-intent requests remain on their separate compatibility path.
  const exactRevision=counter&&["can you offer a better price on quotation "+ref+"?","please offer a discount on quotation "+ref+".","please send a revised price for quotation "+ref+"."].includes(normalized);
  if(!accepted&&!exactRevision)return null;
 }else if(!/\b(?:firm price|unit price)\s*:\s*(?:[a-z]{3}\s+[0-9]|[0-9][0-9,.]*\s+[a-z]{3}\b)/i.test(b))return null;
 const receipt=await preserveExactHistoricalText(i);
 // If a competing packet or privacy change invalidated the retained view,
 // report an incomplete transfer, not a successful new quote or old decision.
 return receipt?{complete:true as const,id:receipt.messageId,duplicate:receipt.duplicate}
               :{complete:false as const};
}
/** Original text on the exact existing enquiry, rechecking current owner,
 * version, sender privacy and mailbox. Historical evidence is never consent. */
export async function historicalTextForOwner(org:string,ownerId:string,enq:string){
 if(await requireTenantId()!==org||!await db.user.findFirst({where:{organizationId:org,id:ownerId,role:"OWNER",isActive:true},select:{id:true}}))return [];
 const out=[];
 for(const m of await sourceRows(org,enq)){
  const meta=parseJson<{parkedProcurementReceipt?:Marker;attachmentFetchIncomplete?:boolean;bodyTruncated?:boolean}>(m.rawMeta,{}),p=meta.parkedProcurementReceipt;
  if(!m.body||!p?.packetComplete||p.reason!==reason||p.relatedEnquiryId!==enq||meta.attachmentFetchIncomplete||meta.bodyTruncated||m.attachments.length)continue;
  const parent=await readIssuedParentEvidence(parentInput(m,p));if(!parent||parent.enquiryId!==enq)continue;
  out.push({id:m.id,subject:m.subject,body:m.body,receivedAt:m.receivedAt,side:parent.side,version:parent.version});
 }
 return out;
}
