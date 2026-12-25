import {createHash} from "node:crypto";
import type {Prisma} from "@prisma/client";
import {z} from "zod";
import {parseInboundBody} from "./inboundBody";
import {sanitizeFilename} from "../storage";
import {parseEmailAddress} from "../intake/identity";

const sha=(value:string)=>createHash("sha256").update(value).digest("hex");
const digest=z.string().regex(/^[a-f0-9]{64}$/), ident=z.string().min(1).max(600), email=z.string().email().max(254);
const provider=z.enum(["GMAIL","MICROSOFT365"]), role=z.enum(["SALES","PROCUREMENT"]);
const box=z.object({id:ident,provider,role,address:email,accountDigest:digest}).strict();
const file=z.object({filename:z.string().min(1).max(120),sizeBytes:z.number().int().positive(),sha256:digest}).strict();
const markerSchema=z.object({version:z.literal(1),organizationId:ident,resetRef:ident,sourceId:ident,externalMessageId:ident,conversationId:ident,threadId:ident,from:email,toAddress:email.nullable(),subject:z.string().max(20000).nullable(),bodyHash:digest,tableHash:digest.nullable(),receivedAt:z.string().datetime(),mailboxes:z.array(box).min(1).max(2),native:z.object({id:ident,connectionId:ident,plainHash:digest.optional(),htmlHash:digest.nullable().optional()}).strict().nullable(),files:z.array(file).max(200),complete:z.boolean(),recovered:z.object({plainHash:digest,htmlHash:digest.nullable(),fullBodyHash:digest,fullTableHash:digest.nullable(),observedRecipient:email.nullable(),reason:z.enum(["ATTACHMENTS_INCOMPLETE","BODY_TRUNCATED","BODY_AND_ATTACHMENTS_INCOMPLETE"]),rawAttachmentProof:z.literal(true).optional()}).strict().optional()}).strict();
export type TerminalResetReceipt=z.infer<typeof markerSchema>;
export type TerminalResetMailboxScope={id:string;organizationId:string;provider:string;role:string;address:string;status:string;configJson:string};
type Attachment={filename:string;sizeBytes:number;sha256:string;mimeType?:string|null};
export type TerminalResetSource={id:string;organizationId:string;channel:string;direction:string;externalMessageId:string;fromAddress:string;toAddress:string|null;subject:string|null;body:string|null;bodyHash:string|null;bodyRetained:boolean;bodyTablesJson?:string|null;receivedAt:Date;conversationId:string;conversation:{externalId:string|null;organizationId:string};rawMeta:string|null;attachments:readonly Attachment[]};
export type TerminalResetIngress={organizationId:string;connectionId?:string;provider:string;role:string;mailboxAddress:string;nativeId?:string|null;externalMessageId:string;internetMessageId?:string|null;threadId?:string|null;from:string;toAddress?:string|null;subject?:string|null;body:string;bodyHtml?:string|null;receivedAt:Date;providerReceivedAt?:Date|null;complete:boolean;providerAuthFailed?:boolean;attachments:readonly Attachment[];rawAttachments?:readonly Attachment[];rawComplete?:boolean};
export const terminalResetKey=(id:string)=>"procurement.terminal-reset.v1:"+sha(id);
export const terminalResetDigest=(m:TerminalResetReceipt)=>sha(JSON.stringify(m));
export const TERMINAL_RESET_AUDIT_ACTION="email.terminal_reset";
export const terminalResetReason=(resetRef:string)=>"TERMINAL_RESET:"+resetRef;
function object(s:string|null|undefined):Record<string,unknown>|null{try{const r=JSON.parse(s??"{}");return r&&typeof r==="object"&&!Array.isArray(r)?r:null;}catch{return null;}}
function mailbox(row:TerminalResetMailboxScope){
 const c=object(row.configJson), address=parseEmailAddress(row.address), account=typeof c?.accountEmail==="string"?parseEmailAddress(c.accountEmail):null;
 const subject=row.provider==="GMAIL"?c?.googleSubject:c?.graphUserId;
 if(row.status!=="CONNECTED"||!address||address!==account||typeof subject!=="string"||!subject.trim())return null;
 const p=box.safeParse({id:row.id,provider:row.provider,role:row.role,address,accountDigest:sha(JSON.stringify([row.id,row.provider,address,subject,row.provider==="MICROSOFT365"?c?.tenantId??null:null]))});return p.success?p.data:null;
}
function manifest(a:readonly Attachment[]){return a.map(f=>({filename:sanitizeFilename(f.filename),sizeBytes:f.sizeBytes,sha256:f.sha256})).sort((x,y)=>JSON.stringify(x).localeCompare(JSON.stringify(y)));}
const MAX_PACKET_BYTES=2*1024*1024;
const boundedBody=(i:TerminalResetIngress)=>Buffer.byteLength(i.body)<=MAX_PACKET_BYTES&&Buffer.byteLength(i.bodyHtml??"")<=MAX_PACKET_BYTES;
const normalize=(v:string)=>v.replace(/\r\n/g,"\n").trim();
function packetEnvelope(m:TerminalResetReceipt,i:TerminalResetIngress,raw=false){return m.organizationId===i.organizationId&&m.externalMessageId===i.externalMessageId&&(raw?i.rawComplete===true:i.complete)&&!i.providerAuthFailed&&!!i.connectionId&&!!i.nativeId&&!!i.internetMessageId&&i.internetMessageId===m.externalMessageId&&i.threadId===m.threadId&&!!i.providerReceivedAt&&i.providerReceivedAt.valueOf()===i.receivedAt.valueOf()&&i.receivedAt.toISOString()===m.receivedAt&&parseEmailAddress(i.from)===m.from&&(i.subject??null)===m.subject&&boundedBody(i);}
/** Raw bytes never become supported product documents. Only a complete inert
 * provider manifest may bind the explicitly recovered terminal source. */
function rawManifest(i:TerminalResetIngress){
 const valid=(f:Attachment)=>!!f&&typeof f.filename==="string"&&!!f.filename.trim()&&Number.isSafeInteger(f.sizeBytes)&&f.sizeBytes>0&&digest.safeParse(f.sha256).success;
 if(i.rawComplete!==true||!Array.isArray(i.rawAttachments)||!i.rawAttachments.length||i.rawAttachments.length>10||i.rawAttachments.some(f=>!valid(f))||!Array.isArray(i.attachments)||i.attachments.some(f=>!valid(f))||i.rawAttachments.reduce((sum,f)=>sum+f.sizeBytes,0)>20*1024*1024)return null;
 const raw=manifest(i.rawAttachments),accepted=manifest(i.attachments),unused=raw.slice();
 for(const f of accepted){const at=unused.findIndex(a=>JSON.stringify(a)===JSON.stringify(f));if(at<0)return null;unused.splice(at,1);}
 if(i.complete&&unused.length)return null;
 return raw;
}
async function retainedBody(plain:string,html:string|null|undefined,limit?:number){let body=limit===undefined?plain:plain.slice(0,limit);let tables:string|null=null;if(html){const p=await parseInboundBody({plain:body,html});if(!body.trim()&&p.text)body=limit===undefined?p.text:p.text.slice(0,limit);if(p.tables.length)tables=JSON.stringify(p.tables);}return {body,tableHash:tables?sha(tables):null};}
/** Snapshot the complete previous envelope before deleting operational rows.
 * Legacy sources with no proven role are explicitly bound to the authorized
 * mailbox set, never backfilled as Sales or Procurement. Incomplete originals
 * receive an audited conflict marker, not a suppression authorization. */
export function terminalResetMarker(row:TerminalResetSource,mailboxScopes:readonly TerminalResetMailboxScope[],resetRef:string):TerminalResetReceipt|null{
 if(row.channel!=="EMAIL"||row.direction!=="INBOUND"||row.conversation.organizationId!==row.organizationId||mailboxScopes.some(b=>b.organizationId!==row.organizationId))return null;
 const meta=object(row.rawMeta), from=parseEmailAddress(row.fromAddress), toAddress=row.toAddress?parseEmailAddress(row.toAddress):null;
 let boxes=mailboxScopes.map(mailbox).filter((b):b is NonNullable<typeof b>=>!!b).sort((a,b)=>a.role.localeCompare(b.role));
 if(boxes.length!==mailboxScopes.length||new Set(boxes.map(b=>b.role)).size!==boxes.length||new Set(boxes.map(b=>b.address)).size!==boxes.length||!from||row.toAddress&&!toAddress||!row.conversation.externalId||!row.bodyHash)return null;
 const origin=meta?.nativeSalesOrigin as Record<string,unknown>|undefined, observation=meta?.nativeBuyerObservation as Record<string,unknown>|undefined, parked=meta?.parkedProcurementReceipt as Record<string,unknown>|undefined;
 let native:TerminalResetReceipt["native"]=null;
 if(origin){const exact=boxes.find(b=>b.role==="SALES"&&b.id===origin.connectionId&&b.provider===origin.provider&&b.address===origin.address);if(!exact)return null;boxes=[exact];
  if(observation){if(observation.connectionId!==exact.id||observation.provider!==exact.provider||observation.identity!==exact.accountDigest||observation.internetId!==row.externalMessageId||observation.threadId!==row.conversation.externalId||typeof observation.nativeId!=="string"||typeof observation.plain!=="string"||!(typeof observation.html==="string"||observation.html===null))return null;native={id:observation.nativeId,connectionId:exact.id,plainHash:observation.plain,htmlHash:observation.html};}
 }
 if(parked&&(parked.connectionId||parked.mailboxRole||parked.nativeId)){
  const exact=boxes.find(b=>b.id===parked.connectionId&&b.role===parked.mailboxRole&&b.provider===parked.provider&&b.address===parked.mailboxAddress);
  if(!exact||parked.internetMessageId!==row.externalMessageId||parked.providerThreadId!==row.conversation.externalId)return null;
  boxes=[exact];if(typeof parked.nativeId==="string"){if(native&&(native.id!==parked.nativeId||native.connectionId!==exact.id))return null;native=native??{id:parked.nativeId,connectionId:exact.id};}
 }
 if(toAddress){boxes=boxes.filter(b=>b.address===toAddress);if(!boxes.length)return null;}
 const complete=!!meta&&row.bodyRetained&&row.body!==null&&sha(row.body)===row.bodyHash&&row.body.length<20000&&!meta.bodyTruncated&&!meta.attachmentFetchIncomplete&&!meta.authoredInlineAttachmentAmbiguous&&!meta.excludedCategory&&parked?.packetComplete!==false;
 const parsed=markerSchema.safeParse({version:1,organizationId:row.organizationId,resetRef,sourceId:row.id,externalMessageId:row.externalMessageId,conversationId:row.conversationId,threadId:row.conversation.externalId,from,toAddress,subject:row.subject,bodyHash:row.bodyHash,tableHash:row.bodyTablesJson?sha(row.bodyTablesJson):null,receivedAt:row.receivedAt.toISOString(),mailboxes:boxes,native,files:manifest(row.attachments),complete});return parsed.success?parsed.data:null;
}

/** Explicit recovery of one incomplete old source. ONLY accepts a complete
 * packet collected independently from its exact authenticated mailbox/provider
 * resource. The old retained prefix/hash and historical attachment metadata are
 * never replaced or upgraded by inference. Every recovered byte is now bound. */
export async function terminalResetRecoveredMarker(row:TerminalResetSource,mailboxScopes:readonly TerminalResetMailboxScope[],resetRef:string,p:TerminalResetIngress):Promise<TerminalResetReceipt|null>{
 const old=terminalResetMarker(row,mailboxScopes,resetRef),meta=object(row.rawMeta),raw=!p.complete;
 if(!old||old.complete||!meta||!row.bodyRetained||row.body===null||sha(row.body)!==old.bodyHash||meta.excludedCategory||meta.authoredInlineAttachmentAmbiguous||!packetEnvelope(old,p,raw))return null;
 const truncated=meta.bodyTruncated===true,partial=meta.attachmentFetchIncomplete===true;
 if(!truncated&&!partial||truncated&&row.body.length!==20000||!truncated&&row.body.length>=20000)return null;
 const exact=old.mailboxes.find(b=>b.id===p.connectionId&&b.role===p.role&&b.provider===p.provider&&b.address===parseEmailAddress(p.mailboxAddress));
 const recipient=p.toAddress?parseEmailAddress(p.toAddress):null;
 if(!exact||p.toAddress&&!recipient||old.toAddress&&recipient!==old.toAddress||recipient&&recipient!==exact.address||old.native&&(old.native.id!==p.nativeId||old.native.connectionId!==exact.id))return null;
 if(old.native?.plainHash&&(sha(normalize(p.body))!==old.native.plainHash||(p.bodyHtml?sha(normalize(p.bodyHtml)):null)!==old.native.htmlHash))return null;
 const prior=await retainedBody(p.body,p.bodyHtml,20000),full=await retainedBody(p.body,p.bodyHtml);
 if(prior.body!==row.body||prior.tableHash!==old.tableHash||truncated&&full.body.length<=row.body.length||!truncated&&full.body!==row.body)return null;
 const files=raw?rawManifest(p):manifest(p.attachments);if(!files)return null;const unused=files.slice();for(const original of old.files){const j=unused.findIndex(f=>JSON.stringify(f)===JSON.stringify(original));if(j<0)return null;unused.splice(j,1);}
 if(!partial&&unused.length||partial&&!unused.length)return null;
 const recovered=markerSchema.safeParse({...old,complete:true,mailboxes:[exact],native:{id:p.nativeId,connectionId:exact.id,plainHash:sha(normalize(p.body)),htmlHash:p.bodyHtml?sha(normalize(p.bodyHtml)):null},files,recovered:{plainHash:sha(p.body),htmlHash:p.bodyHtml==null?null:sha(p.bodyHtml),fullBodyHash:sha(full.body),fullTableHash:full.tableHash,observedRecipient:recipient,reason:truncated?(partial?"BODY_AND_ATTACHMENTS_INCOMPLETE":"BODY_TRUNCATED"):"ATTACHMENTS_INCOMPLETE",...(raw?{rawAttachmentProof:true}:{})}});
 return recovered.success?recovered.data:null;
}

/** Read only; caller must supply original packet from its authenticated
 * mailbox-provider adapter, before ANY inbound commercial handling. Absent is
 * the only outcome that permits normal ingestion. Conflict is never a skip. */
export async function readTerminalResetIngress(tx:Pick<Prisma.TransactionClient,"appSetting"|"auditLog"|"mailboxConnection"|"message">,i:TerminalResetIngress):Promise<"none"|"duplicate"|"retry">{
 const key=terminalResetKey(i.externalMessageId), row=await tx.appSetting.findFirst({where:{organizationId:i.organizationId,key},select:{value:true}});
 if(!row){const terminal=await tx.message.findFirst({where:{organizationId:i.organizationId,channel:"EMAIL",externalMessageId:i.externalMessageId,processingStatus:"IGNORED",skipReason:{startsWith:terminalResetReason("")}},select:{id:true}});return terminal?"retry":"none";}
 const parsed=markerSchema.safeParse(object(row.value));if(!parsed.success)return "retry";const m=parsed.data;
 if(!m.complete||!packetEnvelope(m,i,m.recovered?.rawAttachmentProof===true)||!m.recovered&&i.body.length>=20000)return "retry";
 const actual=await tx.mailboxConnection.findFirst({where:{organizationId:i.organizationId,id:i.connectionId,role:i.role,provider:i.provider,status:"CONNECTED"},select:{id:true,organizationId:true,provider:true,role:true,address:true,status:true,configJson:true}});
 const current=actual?mailbox(actual):null,allowed=m.mailboxes.find(b=>b.id===i.connectionId);
 if(!current||!allowed||JSON.stringify(current)!==JSON.stringify(allowed)||current.address!==parseEmailAddress(i.mailboxAddress)||m.native&&(m.native.connectionId!==current.id||m.native.id!==i.nativeId))return "retry";
 const recipient=i.toAddress?parseEmailAddress(i.toAddress):null;if(m.toAddress&&(recipient!==m.toAddress||recipient!==current.address)||recipient&&recipient!==current.address)return "retry";
 const a=await tx.auditLog.findMany({where:{organizationId:i.organizationId,action:TERMINAL_RESET_AUDIT_ACTION,entityType:"Message",entityId:m.sourceId},select:{metaJson:true},take:2});
 if(a.length!==1){return "retry";}const audit=object(a[0].metaJson);if(audit?.key!==key||audit.digest!==terminalResetDigest(m)||audit.resetRef!==m.resetRef)return "retry";
 const source=await tx.message.findFirst({where:{organizationId:i.organizationId,id:m.sourceId,enquiryId:null,processingStatus:"IGNORED",skipReason:terminalResetReason(m.resetRef),channel:"EMAIL",direction:"INBOUND",externalMessageId:m.externalMessageId,conversationId:m.conversationId,bodyHash:m.bodyHash,fromAddress:m.from,subject:m.subject,receivedAt:new Date(m.receivedAt)},select:{id:true}});if(!source)return "retry";
 if(m.native?.plainHash&&(sha(normalize(i.body))!==m.native.plainHash||(i.bodyHtml?sha(normalize(i.bodyHtml)):null)!==m.native.htmlHash))return "retry";
 if(m.recovered){const files=m.recovered.rawAttachmentProof?rawManifest(i):manifest(i.attachments);if(!files||!m.native||m.mailboxes.length!==1||recipient!==m.recovered.observedRecipient||sha(i.body)!==m.recovered.plainHash||(i.bodyHtml==null?null:sha(i.bodyHtml))!==m.recovered.htmlHash||JSON.stringify(files)!==JSON.stringify(m.files))return "retry";const full=await retainedBody(i.body,i.bodyHtml);return sha(full.body)===m.recovered.fullBodyHash&&full.tableHash===m.recovered.fullTableHash?"duplicate":"retry";}
 let body=i.body,tableHash:string|null=null;
 if(i.bodyHtml){const inbound=await parseInboundBody({plain:body,html:i.bodyHtml});if(!body.trim()&&inbound.text)body=inbound.text;else {const rendered=await parseInboundBody({html:i.bodyHtml});if(rendered.text.replace(/\s+/g," ").trim()!==body.replace(/\s+/g," ").trim())return "retry";}if(inbound.tables.length)tableHash=sha(JSON.stringify(inbound.tables));}
 if(body.length>=20000||sha(body)!==m.bodyHash||tableHash!==m.tableHash||JSON.stringify(manifest(i.attachments))!==JSON.stringify(m.files))return "retry";
 return "duplicate";
}
