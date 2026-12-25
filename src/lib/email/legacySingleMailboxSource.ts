import {createHash} from "node:crypto";
import {db} from "../db";
import {requireTenantId} from "../tenant";
import {parseJson} from "../json";
import {assertAllowedUpload,keyBelongsToOrganization,readAttachment} from "../storage";
import {ingestInboundMessage,isSenderExcluded,type ParkedProcurementReceipt} from "../workflow/enquiry";
import {retainedSourceDigest} from "../procurement/retiredInbound";
const hash=(v:string|Buffer)=>createHash("sha256").update(v).digest("hex");
export const SINGLE_MAILBOX_SOURCE_RETRY="Single-mailbox original not completely retained; retry same provider message.";
const reason="Single connected mailbox — original retained for owner. Connect separate Sales and Procurement mailboxes to authorize automated processing.";
type Provider="GMAIL"|"MICROSOFT365";
export type LegacyMailboxProof={provider:Provider;integrationId:string;account:string;identity:string|null};
type FileProof={filename:string;sizeBytes:number;sha256:string};
type Mark=LegacyMailboxProof&{bodySha256:string;originalHtmlFile:string|null;files:FileProof[]};
type Parked=ParkedProcurementReceipt&{legacySingleMailboxV1:Mark};
const email=(v:unknown)=>typeof v==="string"&&/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v.trim())?v.trim().toLowerCase():null;
async function activeLegacyRow(org:string,provider:Provider){
 if(!await db.organization.findFirst({where:{id:org,status:"ACTIVE"},select:{id:true}})||await db.mailboxConnection.count({where:{organizationId:org}}))return null;
 const rows=await db.integration.findMany({where:{organizationId:org,key:{in:["GMAIL","MICROSOFT365","ZOHO_MAIL"]},status:"CONNECTED"},take:3});return rows.length===1&&rows[0].key===provider?rows[0]:null;
}
/** Called only after the normal single-mailbox provider profile read with the same token.
 * Bind missing cosmetic identity to that actual integration by CAS; reject account drift.
 * This is evidence retention, never a split mailbox or processing/outreach permission. */
export async function bindLegacyMailbox(provider:Provider,accountAddress:unknown,identity:string|null):Promise<LegacyMailboxProof|null>{
 const org=await requireTenantId(),account=email(accountAddress);if(!account||provider==="MICROSOFT365"&&!identity)return null;
 const row=await activeLegacyRow(org,provider);if(!row)return null;const cfg=parseJson<Record<string,unknown>>(row.configJson,{});
 if(cfg.accountEmail!=null&&email(cfg.accountEmail)!==account||row.accountLabel&&email(row.accountLabel)&&email(row.accountLabel)!==account||provider==="MICROSOFT365"&&cfg.graphUserId!=null&&cfg.graphUserId!==identity)return null;
 if(cfg.accountEmail!==account||provider==="MICROSOFT365"&&cfg.graphUserId!==identity){const changed=await db.integration.updateMany({where:{organizationId:org,id:row.id,configJson:row.configJson,status:"CONNECTED"},data:{configJson:JSON.stringify({...cfg,accountEmail:account,...(provider==="MICROSOFT365"?{graphUserId:identity}:{})})}});if(changed.count!==1)return null;}
 return {provider,integrationId:row.id,account,identity};
}
async function stillBound(org:string,p:LegacyMailboxProof){const row=await activeLegacyRow(org,p.provider);if(!row||row.id!==p.integrationId)return false;const c=parseJson<{accountEmail?:string;graphUserId?:string}>(row.configJson,{});return email(c.accountEmail)===p.account&&(p.provider==="GMAIL"?p.identity===null:!!p.identity&&c.graphUserId===p.identity);}
async function excluded(from:string){if((await isSenderExcluded({channel:"EMAIL",from})).excluded)return true;const aliases=await db.contact.findMany({where:{email:{equals:from,mode:"insensitive"}},select:{phone:true},take:3});for(const a of aliases)if(a.phone&&(await isSenderExcluded({channel:"WHATSAPP",from:a.phone})).excluded)return true;return false;}
type Packet={nativeId:string;externalId:string;thread?:string|null;internetId?:string|null;inReplyTo?:string|null;references?:string|null;from:string;fromName?:string|null;subject?:string|null;body:string;html?:string|null;receivedAt:Date;providerReceivedAt:Date|null;attachments:{filename:string;buffer:Buffer}[];incomplete:boolean;authFailed:boolean};
async function filesMatch(org:string,rows:{organizationId:string;filename:string;sizeBytes:number;sha256:string;storagePath:string}[],manifest:FileProof[]){if(rows.length!==manifest.length)return false;for(const f of manifest){const matches=rows.filter(a=>a.organizationId===org&&a.filename===f.filename&&a.sizeBytes===f.sizeBytes&&a.sha256===f.sha256);if(matches.length!==1||!keyBelongsToOrganization(matches[0].storagePath,org).ok)return false;try{const bytes=await readAttachment(matches[0].storagePath);if(bytes.length!==f.sizeBytes||hash(bytes)!==f.sha256)return false;}catch{return false;}}return true;}
export async function retainLegacySingleMailbox(p:LegacyMailboxProof|null,i:Packet){
 const org=await requireTenantId();if(!p||!await stillBound(org,p))throw Error(SINGLE_MAILBOX_SOURCE_RETRY);
 // Private-contact exclusion must precede any body/attachment storage and cannot
 // be bypassed by an alias already linked to an excluded WhatsApp number.
 if(await excluded(i.from))return {ingested:false,ignored:true};
 if(i.incomplete||i.authFailed||!i.nativeId||!i.externalId||!i.providerReceivedAt||i.providerReceivedAt.valueOf()!==i.receivedAt.valueOf()||i.body.length>20_000||(i.html?.length??0)>=2*1024*1024)throw Error(SINGLE_MAILBOX_SOURCE_RETRY);
 const attachments=[...i.attachments];let originalHtmlFile:string|null=null;
 if(i.html){originalHtmlFile="argus-original-html-"+hash(i.html).slice(0,16)+".txt";if(attachments.some(a=>a.filename===originalHtmlFile))throw Error(SINGLE_MAILBOX_SOURCE_RETRY);attachments.push({filename:originalHtmlFile,buffer:Buffer.from(i.html,"utf8")});}
 const files:FileProof[]=[];for(const a of attachments){const valid=assertAllowedUpload(a.buffer,a.filename,{allowUnsupported:true});if(!valid.ok)throw Error(SINGLE_MAILBOX_SOURCE_RETRY);files.push({filename:valid.filename,sizeBytes:a.buffer.length,sha256:hash(a.buffer)});}
 if(new Set(files.map(f=>JSON.stringify(f))).size!==files.length)throw Error(SINGLE_MAILBOX_SOURCE_RETRY);
 const packetDigest=retainedSourceDigest({provider:p.provider,externalMessageId:i.externalId,providerNativeReplyId:i.nativeId,providerThreadId:i.thread,internetMessageId:i.internetId,inReplyTo:i.inReplyTo,references:i.references,from:i.from,subject:i.subject,body:i.body,bodyHtml:i.html,receivedAt:i.receivedAt,providerReceivedAt:i.providerReceivedAt,attachments:i.attachments,mailboxRole:null,mailboxAddress:p.account});
 const parked:Parked={provider:p.provider,nativeId:i.nativeId,connectionId:null,mailboxRole:null,mailboxAddress:p.account,providerThreadId:i.thread??null,internetMessageId:i.internetId??null,inReplyTo:i.inReplyTo??null,references:i.references??null,reason,relatedEnquiryId:null,packetDigest,packetComplete:false,legacySingleMailboxV1:{...p,bodySha256:hash(i.body),originalHtmlFile,files}};
 const result=await ingestInboundMessage({channel:"EMAIL",externalMessageId:i.externalId,from:i.from,fromName:i.fromName,subject:i.subject,body:i.body,bodyHtml:i.html,receivedAt:i.receivedAt,conversationExternalId:i.thread,attachments,parkedProcurementReceipt:parked});
 if(result.ignored)return {ingested:false,ignored:true};
 const row=await db.message.findFirst({where:{organizationId:org,id:result.messageId,channel:"EMAIL",direction:"INBOUND",enquiryId:null,processingStatus:"NEEDS_REVIEW",bodyRetained:true},include:{attachments:true}});
 const meta=parseJson<{parkedProcurementReceipt?:Parked;attachmentFetchIncomplete?:boolean;bodyTruncated?:boolean}>(row?.rawMeta??null,{});
 if(!row||meta.attachmentFetchIncomplete||meta.bodyTruncated||JSON.stringify(meta.parkedProcurementReceipt)!==JSON.stringify(parked)||row.bodyHash!==hash(row.body??"")||row.bodyHash!==parked.legacySingleMailboxV1.bodySha256||!await filesMatch(org,row.attachments,files)||!await stillBound(org,p))throw Error(SINGLE_MAILBOX_SOURCE_RETRY);
 return {ingested:!result.duplicate,ignored:false};
}
/** Owner-only archive of complete, verified same-account packets. No recipient,
 * source grants, native case linkage or commercial evidence is inferred. */
export async function readLegacySingleMailboxSources(org:string,ownerId:string,exactId?:string){
 if(await requireTenantId()!==org||!await db.user.findFirst({where:{organizationId:org,id:ownerId,role:"OWNER",isActive:true},select:{id:true}}))return [];
 const rows=await db.message.findMany({where:{organizationId:org,channel:"EMAIL",direction:"INBOUND",enquiryId:null,processingStatus:"NEEDS_REVIEW",bodyRetained:true,rawMeta:{contains:'"legacySingleMailboxV1"'},...(exactId?{id:exactId}:{})},include:{attachments:true},orderBy:{receivedAt:"desc"},take:exactId?1:30});
 const out=[];for(const row of rows){const meta=parseJson<{parkedProcurementReceipt?:Parked;attachmentFetchIncomplete?:boolean;bodyTruncated?:boolean}>(row.rawMeta,{}),p=meta.parkedProcurementReceipt,m=p?.legacySingleMailboxV1;
  if(!p||!m||p.connectionId!==null||p.mailboxRole!==null||p.relatedEnquiryId!==null||p.packetComplete!==false||p.provider!==m.provider||p.mailboxAddress!==m.account||p.reason!==reason||!p.nativeId||!p.packetDigest||meta.attachmentFetchIncomplete||meta.bodyTruncated||!Array.isArray(m.files)||row.bodyHash!==hash(row.body??"")||row.bodyHash!==m.bodySha256||await excluded(row.fromAddress)||!await stillBound(org,m)||!await filesMatch(org,row.attachments,m.files))continue;
  out.push({id:row.id,account:m.account,subject:row.subject,body:row.body,receivedAt:row.receivedAt,attachments:row.attachments.map(({id,filename,sha256,sizeBytes})=>({id,filename,sha256,sizeBytes}))});
 }return out;
}
