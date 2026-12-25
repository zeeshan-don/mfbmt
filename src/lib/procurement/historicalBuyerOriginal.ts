import {createHash} from "node:crypto";
import {db} from "../db";
import {requireTenantId} from "../tenant";
import {parseJson} from "../json";
import {readMailboxSetupState} from "../onboarding/readiness";
import {isSenderExcluded} from "../workflow/enquiry";
import {assertAllowedUpload,keyBelongsToOrganization,readAttachment,saveAttachmentForOrganization} from "../storage";
import {readHistoricalParent,readIssuedParentEvidence} from "./historicalParentReceipt";
import {retainParkedProcurementMail,retainedSourceDigest} from "./retiredInbound";

export type BuyerOriginal = Parameters<typeof retainParkedProcurementMail>[0]&{rawPlainBody?:string|null};
const reason="Historical buyer correspondence: original evidence only; no quote, order or commercial action was executed.";
export const HISTORICAL_BUYER_SOURCE_RETRY="HISTORICAL_BUYER_SOURCE_RETRY";
const sha=(b:Buffer)=>createHash("sha256").update(b).digest("hex");
async function authorized(i:BuyerOriginal){
 const org=await requireTenantId();
 if(!i.nativeConnectionId||!i.providerNativeReplyId||i.mailboxRole!=="SALES"||!i.mailboxAddress||!["GMAIL","MICROSOFT365"].includes(i.provider)||i.externalMessageId!==i.internetMessageId||!i.receivedAt||!i.providerReceivedAt||i.receivedAt.valueOf()!==i.providerReceivedAt.valueOf()||i.receivedAt>new Date()||i.providerAuthFailed)return false;
 if((await isSenderExcluded({channel:"EMAIL",from:i.from})).excluded)return false;
 for(const c of await db.contact.findMany({where:{organizationId:org,email:{equals:i.from,mode:"insensitive"}},select:{phone:true}}))if(c.phone&&(await isSenderExcluded({channel:"WHATSAPP",from:c.phone})).excluded)return false;
 const box=await db.mailboxConnection.findFirst({where:{organizationId:org,id:i.nativeConnectionId,provider:i.provider,role:"SALES",address:{equals:i.mailboxAddress,mode:"insensitive"},status:"CONNECTED"}});
 return !!box&&(await readMailboxSetupState(box)).connected;
}
/** Preserve only a presently authenticated Sales original. Never acknowledge a
 * partial packet; exact replay can restore omitted storage copies, but changed
 * content or authority cannot reuse the receipt. Association is evidence only. */
export async function retainHistoricalBuyerOriginal(i:BuyerOriginal){
 const org=await requireTenantId();
 // This lock covers initial source creation as well as any repair, across
 // concurrent serverless workers. A failed poll retains the provider cursor.
 return db.$transaction(async tx=>{await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${"historical-buyer-source:"+org+":"+i.externalMessageId}))::text AS held`;return retainBuyerUnderLock(i);},{timeout:60000});
}
async function retainBuyerUnderLock(i:BuyerOriginal){
 if(!await authorized(i))throw Error("HISTORICAL_BUYER_SOURCE_UNVERIFIED");
 if(i.sourcePacketComplete!==true||i.attachmentFetchIncomplete||i.body.length>20000||(i.bodyHtml?.length??0)>=2*1024*1024)throw Error(HISTORICAL_BUYER_SOURCE_RETRY);
 const org=await requireTenantId(),parent=await readHistoricalParent(i),related=parent?.side==="BUYER"?parent.enquiryId:null;
 // Plain/rich content remains inert data. The original attachment list is
 // retained separately without HTML execution or reconstructed MIME claims.
 const packet=Buffer.from(JSON.stringify({kind:"HISTORICAL_BUYER_ORIGINAL_V1",body:i.body,rawPlainBody:i.rawPlainBody??i.body,bodyHtml:i.bodyHtml??null,subject:i.subject??null,files:(i.attachments??[]).map(f=>({filename:f.filename,size:f.buffer.length,sha256:sha(f.buffer)}))}),"utf8");
 const packetName="buyer-original-"+sha(packet)+".txt";
 const files=[...(i.attachments??[]),{filename:packetName,buffer:packet}];
 const wanted=files.map(f=>({...f,check:assertAllowedUpload(f.buffer,f.filename,{allowUnsupported:true}),hash:sha(f.buffer)}));
 if(wanted.some(f=>!f.check.ok)||new Set(wanted.map(f=>f.hash)).size!==wanted.length)throw Error("HISTORICAL_BUYER_FILE_UNVERIFIED");
 const source={...i,attachments:files};const digest=retainedSourceDigest(source);
 const r=await retainParkedProcurementMail(source,related,reason);
 if(r.ignored)throw Error("HISTORICAL_BUYER_PRIVACY_CHANGED");
 await db.$transaction(async tx=>{
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${"historical-buyer:"+org+":"+r.messageId}))::text AS held`;
  const m=await tx.message.findFirst({where:{organizationId:org,id:r.messageId,externalMessageId:i.externalMessageId,channel:"EMAIL",direction:"INBOUND",enquiryId:null,bodyRetained:true,processingStatus:"NEEDS_REVIEW"},include:{attachments:true}});
  const raw=parseJson<Record<string,unknown>>(m?.rawMeta,{}),p=raw.parkedProcurementReceipt as {reason?:string;packetDigest?:string;packetComplete?:boolean;relatedEnquiryId?:string|null;connectionId?:string;nativeId?:string}|undefined;
  if(!m||!p?.packetComplete||p.reason!==reason||p.packetDigest!==digest||p.connectionId!==i.nativeConnectionId||p.nativeId!==i.providerNativeReplyId||p.relatedEnquiryId!==related||raw.bodyTruncated===true||m.fromAddress.toLowerCase()!==i.from.trim().toLowerCase()||m.receivedAt.valueOf()!==i.receivedAt!.valueOf()||m.attachments.some(a=>!wanted.some(w=>w.hash===a.sha256)))throw Error("HISTORICAL_BUYER_RECEIPT_CHANGED");
  for(const w of wanted){
   if(!w.check.ok)throw Error("HISTORICAL_BUYER_FILE_UNVERIFIED");
   const exist=m.attachments.filter(a=>a.sha256===w.hash);
   if(exist.length>1)throw Error("HISTORICAL_BUYER_DUPLICATE_FILE");
   if(exist.length){const a=exist[0];if(a.organizationId!==org||a.filename!==w.check.filename||a.sizeBytes!==w.buffer.length||!keyBelongsToOrganization(a.storagePath,org).ok||sha(await readAttachment(a.storagePath))!==w.hash)throw Error("HISTORICAL_BUYER_FILE_CHANGED");continue;}
   const s=await saveAttachmentForOrganization(w.buffer,w.check.filename,org);
   if(s.sha256!==w.hash||s.sizeBytes!==w.buffer.length)throw Error("HISTORICAL_BUYER_FILE_SAVE_FAILED");
   await tx.attachment.create({data:{organizationId:org,messageId:m.id,filename:w.check.filename,mimeType:w.check.mime,detectedMime:w.check.mime,storedName:s.storedName,storagePath:s.storagePath,sizeBytes:s.sizeBytes,sha256:s.sha256}});
  }
  const updated=await tx.message.updateMany({where:{id:m.id,organizationId:org,rawMeta:m.rawMeta},data:{rawMeta:JSON.stringify({...raw,attachmentFetchIncomplete:false,historicalBuyerOriginalV1:{digest,packetName,quoteId:parent?.side==="BUYER"?parent.quoteId:null,version:parent?.side==="BUYER"?parent.version:null}})}});
  if(updated.count!==1)throw Error("HISTORICAL_BUYER_SOURCE_CHANGED");
 },{timeout:30000});
 return {messageId:r.messageId,duplicate:r.duplicate,quotationId:parent?.side==="BUYER"?parent.quoteId:null};
}

export async function readParkedBuyerSources(org:string,ownerId:string,exactId?:string){
 if(await requireTenantId()!==org||!await db.user.findFirst({where:{organizationId:org,id:ownerId,role:"OWNER",isActive:true},select:{id:true}}))return [];
 const rows=await db.message.findMany({where:{organizationId:org,channel:"EMAIL",direction:"INBOUND",bodyRetained:true,processingStatus:"NEEDS_REVIEW",enquiryId:null,rawMeta:{contains:'"historicalBuyerOriginalV1"'},...(exactId?{id:exactId}:{})},orderBy:{receivedAt:"desc"},take:exactId?1:50,include:{attachments:true}});
 const visible=[];
 for(const m of rows){
  const raw=parseJson<{parkedProcurementReceipt?:{provider:BuyerOriginal["provider"];connectionId:string;nativeId:string;providerThreadId:string;internetMessageId:string;inReplyTo:string;references:string;mailboxRole:string;mailboxAddress:string;reason:string;packetDigest:string;packetComplete:boolean;relatedEnquiryId:string|null};historicalBuyerOriginalV1?:{digest:string;packetName:string;quoteId:string|null;version:number|null};attachmentFetchIncomplete?:boolean;bodyTruncated?:boolean}>(m.rawMeta,{}),p=raw.parkedProcurementReceipt,h=raw.historicalBuyerOriginalV1;
  if(!p||!h||p.reason!==reason||!p.packetComplete||h.digest!==p.packetDigest||raw.attachmentFetchIncomplete||raw.bodyTruncated)continue;
  const i:BuyerOriginal={provider:p.provider,nativeConnectionId:p.connectionId,providerNativeReplyId:p.nativeId,providerThreadId:p.providerThreadId,internetMessageId:p.internetMessageId,inReplyTo:p.inReplyTo,references:p.references,mailboxRole:p.mailboxRole,mailboxAddress:p.mailboxAddress,externalMessageId:m.externalMessageId,from:m.fromAddress,receivedAt:m.receivedAt,providerReceivedAt:m.receivedAt,body:m.body??""};
  if(!await authorized(i))continue;
  if(h.quoteId){const q=await readIssuedParentEvidence(i);if(q?.side!=="BUYER"||q.quoteId!==h.quoteId||q.version!==h.version||q.enquiryId!==p.relatedEnquiryId)continue;}else if(p.relatedEnquiryId!==null)continue;
  const a=m.attachments.filter(a=>a.filename===h.packetName&&a.organizationId===org&&keyBelongsToOrganization(a.storagePath,org).ok);if(a.length!==1)continue;
  try{
   const b=await readAttachment(a[0].storagePath);if(sha(b)!==a[0].sha256||b.length!==a[0].sizeBytes)continue;
   const packet=JSON.parse(b.toString("utf8"));if(packet.kind!=="HISTORICAL_BUYER_ORIGINAL_V1"||typeof packet.body!=="string"||!Array.isArray(packet.files))continue;
   const attachments=m.attachments.filter(a=>a.organizationId===org);
   if(attachments.length!==packet.files.length+1)continue;
   let complete=true;
   for(const f of packet.files as Array<{filename:string;size:number;sha256:string}>){
    const c=attachments.filter(x=>x.sha256===f.sha256&&x.sizeBytes===f.size&&keyBelongsToOrganization(x.storagePath,org).ok);
    if(c.length!==1||sha(await readAttachment(c[0].storagePath))!==f.sha256){complete=false;break;}
   }
   if(!complete)continue;
   visible.push({id:m.id,subject:m.subject,body:packet.body,receivedAt:m.receivedAt,quoteId:h.quoteId,attachments:attachments.map(({id,filename})=>({id,filename}))});
  }catch{/* incomplete original remains parked and unavailable */}
 }
 return visible;
}
