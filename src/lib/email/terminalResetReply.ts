import {createHash} from "node:crypto";
import {z} from "zod";
import {db} from "../db";
import {requireTenantId} from "../tenant";
import {parseJson} from "../json";
import {parseEmailAddress} from "../intake/identity";
import {readMailboxSetupState} from "../onboarding/readiness";
import {assertAllowedUpload,keyBelongsToOrganization,readAttachment,saveAttachmentForOrganization} from "../storage";
import {retainParkedProcurementMail,retainedSourceDigest} from "../procurement/retiredInbound";
import type {SupplierReplyInput} from "../workflow/supplierReply";

const prefix="procurement.operational-reset.v1:";
const reason="Terminal reset correspondence: original evidence only. No procurement case, offer, order or sending action was executed.";
const sha=(v:string|Buffer)=>createHash("sha256").update(v).digest("hex");
const s=z.string().min(1).max(512),nullable=s.nullable(),date=z.string().datetime().nullable();
const thread=z.object({id:s,enquiryId:s,correlationToken:s,token:s,providerThreadId:nullable,providerMessageId:nullable,supplierEmail:s}).strict();
const sourcing=z.object({id:s,enquiryId:s,threadId:nullable,operationKey:s,outboundMessageId:nullable,status:s,providerThreadId:nullable,providerMessageId:nullable,recipient:s,kind:s,sentAt:date,mailboxRole:nullable,senderAddress:nullable}).strict();
const outbound=z.object({id:s,operationKey:s,status:s,relatedType:nullable,relatedId:nullable,providerThreadId:nullable,providerMessageId:nullable,recipient:s,kind:s,sentAt:date}).strict();
const schema=z.object({version:z.literal(1),organizationId:s,resetRef:z.string().uuid(),cutoffUtc:z.string().datetime(),enquiryIds:z.array(s).max(10000),threads:z.array(thread).max(10000),sourcing:z.array(sourcing).max(20000),outbound:z.array(outbound).max(20000)}).strict();
type Manifest=z.infer<typeof schema>;type Thread=z.infer<typeof thread>;type Sourcing=z.infer<typeof sourcing>;type Outbound=z.infer<typeof outbound>;
type Parent={resetRef:string;enquiryId:string|null;threadId:string|null;sourcingId:string|null;outboundId:string};
type Match={recognized:boolean;parent:Parent|null};
type ResetMarker={v:1;packetDigest:string;parent:Parent|null;packetFile:string|null};
type Meta={parkedProcurementReceipt?:{provider?:string;nativeId?:string;connectionId?:string;packetDigest?:string;packetComplete?:boolean;relatedEnquiryId?:string|null;reason?:string};terminalResetReplyV1?:ResetMarker;attachmentFetchIncomplete?:boolean;bodyTruncated?:boolean};
const sorted=(values:string[])=>new Set(values).size===values.length&&values.every((v,i)=>i===0||values[i-1]<=v);
function validManifest(m:Manifest,key:string,org:string){
 return m.organizationId===org&&key===prefix+m.resetRef&&Date.parse(m.cutoffUtc)<=Date.now()&&sorted(m.enquiryIds)&&sorted(m.threads.map(t=>t.id))&&sorted(m.sourcing.map(t=>t.id))&&sorted(m.outbound.map(t=>t.id))&&m.threads.every(t=>m.enquiryIds.includes(t.enquiryId))&&m.sourcing.every(r=>m.enquiryIds.includes(r.enquiryId));
}
const tokenPattern=/\[ARGUS-RFQ:([a-f0-9]{16,64})\]/gi;
function locators(i:SupplierReplyInput){
 const tokens=new Set([...(`${i.subject??""}\n${i.body.slice(0,20000)}`).matchAll(tokenPattern)].map(x=>x[1].toLowerCase()));
 const references=new Set<string>();for(const header of [i.inReplyTo,i.references])if(header&&header.length<=8192)for(const ref of header.trim().split(/\s+/))if(ref&&ref.length<=512)references.add(ref);
 return {tokens,references,providerThreadId:i.providerThreadId&&i.providerThreadId.length<=512?i.providerThreadId:null};
}
type Locators=ReturnType<typeof locators>;
const tokenMatch=(t:Thread,l:Locators)=>l.tokens.has(t.correlationToken.toLowerCase())||l.tokens.has(t.token.toLowerCase());
const headerMatch=(r:{providerMessageId:string|null;providerThreadId:string|null},l:Locators)=>!!(r.providerMessageId&&l.references.has(r.providerMessageId)||r.providerThreadId&&l.providerThreadId===r.providerThreadId);
const directParent=(r:{providerMessageId:string|null},i:SupplierReplyInput)=>!!r.providerMessageId&&i.inReplyTo?.trim()===r.providerMessageId;
const dateMatch=(a:Date|null,b:string|null)=>(a?.toISOString()??null)===b;
const statusMatch=(actual:string,prior:string)=>actual===prior||["QUEUED","FAILED_SAFE","PENDING"].includes(prior)&&actual==="CANCELLED";
const actualThread=async(org:string,t:Thread)=>{
 const m=await db.supplierThread.findFirst({where:{organizationId:org,id:t.id,enquiryId:t.enquiryId,status:"CLOSED"},select:{id:true,enquiryId:true,correlationToken:true,token:true,providerThreadId:true,providerMessageId:true,supplierEmail:true}});
 return !!m&&m.id===t.id&&m.enquiryId===t.enquiryId&&m.correlationToken===t.correlationToken&&m.token===t.token&&m.providerThreadId===t.providerThreadId&&m.providerMessageId===t.providerMessageId&&m.supplierEmail===t.supplierEmail&&!await db.enquiry.count({where:{organizationId:org,id:t.enquiryId}});
};
async function actualSourcing(org:string,r:Sourcing){
 const m=await db.sourcingMessage.findFirst({where:{organizationId:org,id:r.id,enquiryId:r.enquiryId},select:{id:true,enquiryId:true,threadId:true,operationKey:true,outboundMessageId:true,status:true,providerThreadId:true,providerMessageId:true,recipient:true,kind:true,sentAt:true,mailboxRole:true,senderAddress:true}});
 return !!m&&m.id===r.id&&m.enquiryId===r.enquiryId&&m.threadId===r.threadId&&m.operationKey===r.operationKey&&m.outboundMessageId===r.outboundMessageId&&statusMatch(m.status,r.status)&&m.providerThreadId===r.providerThreadId&&m.providerMessageId===r.providerMessageId&&m.recipient===r.recipient&&m.kind===r.kind&&dateMatch(m.sentAt,r.sentAt)&&m.mailboxRole===r.mailboxRole&&m.senderAddress===r.senderAddress&&!await db.enquiry.count({where:{organizationId:org,id:r.enquiryId}});
}
async function actualOutbound(org:string,r:Outbound){
 const m=await db.outboundMessage.findFirst({where:{organizationId:org,id:r.id,operationKey:r.operationKey,channel:"EMAIL"},select:{id:true,operationKey:true,status:true,relatedType:true,relatedId:true,providerThreadId:true,providerMessageId:true,recipient:true,kind:true,sentAt:true,metadataJson:true}});
 return m&&statusMatch(m.status,r.status)&&m.relatedType===r.relatedType&&m.relatedId===r.relatedId&&m.providerThreadId===r.providerThreadId&&m.providerMessageId===r.providerMessageId&&m.recipient===r.recipient&&m.kind===r.kind&&dateMatch(m.sentAt,r.sentAt)?m:null;
}
/** A live current case's exact provider locator takes precedence over an old
 * token mentioned in quoted mail. A conflict of old and new strong provider
 * locators is never resolved into a commercial parent. */
async function currentProviderLocator(org:string,l:Locators){
 const ors=[...(l.providerThreadId?[{providerThreadId:l.providerThreadId}]:[]),...(l.references.size?[{providerMessageId:{in:[...l.references]}}]:[])];
 if(!ors.length)return false;
 const rows=await db.supplierThread.findMany({where:{organizationId:org,status:{not:"CLOSED"},OR:ors},select:{enquiryId:true},take:12});
 const sent=await db.sourcingMessage.findMany({where:{organizationId:org,status:"SENT",OR:ors},select:{enquiryId:true},take:12});
 const ids=[...new Set([...rows,...sent].map(r=>r.enquiryId))];
 return !!ids.length&&!!await db.enquiry.count({where:{organizationId:org,id:{in:ids},archivedAt:null,status:{notIn:["CLOSED","REJECTED","IGNORED"]}}});
}

// A malformed manifest cannot establish a parent, but an actual closed old
// database tombstone with an exact locator is still unsafe to process afresh.
// Only actual rows also named by the malformed local reset record qualify.
async function malformedOldLocator(org:string,raw:unknown,l:Locators){
 const r=raw as {organizationId?:unknown;enquiryIds?:unknown;threads?:unknown;outbound?:unknown}|null;
 if(!r||typeof r!=="object"||r.organizationId!==org||!Array.isArray(r.enquiryIds))return {recognized:false,strong:false};
 const ids=r.enquiryIds.filter((v):v is string=>typeof v==="string").slice(0,10000),threadIds=Array.isArray(r.threads)?r.threads.flatMap(t=>t&&typeof t.id==="string"?[t.id]:[]).slice(0,10000):[],outIds=Array.isArray(r.outbound)?r.outbound.flatMap(o=>o&&typeof o.id==="string"?[o.id]:[]).slice(0,20000):[];
 const providerOr=[...(l.providerThreadId?[{providerThreadId:l.providerThreadId}]:[]),...(l.references.size?[{providerMessageId:{in:[...l.references]}}]:[])],tokenOr=l.tokens.size?[{correlationToken:{in:[...l.tokens]}},{token:{in:[...l.tokens]}}]:[];
 if(!ids.length)return {recognized:false,strong:false};
 const ts=threadIds.length&&(providerOr.length||tokenOr.length)?await db.supplierThread.findMany({where:{organizationId:org,status:"CLOSED",id:{in:threadIds},enquiryId:{in:ids},OR:[...providerOr,...tokenOr]},select:{id:true,enquiryId:true,providerMessageId:true,providerThreadId:true},take:50}):[];
 const os=outIds.length&&providerOr.length?await db.outboundMessage.findMany({where:{organizationId:org,channel:"EMAIL",id:{in:outIds},relatedType:"Enquiry",relatedId:{in:ids},OR:providerOr},select:{id:true,relatedId:true,providerMessageId:true,providerThreadId:true},take:50}):[];
 let recognized=false,strong=false;
 for(const t of ts)if(!await db.enquiry.count({where:{organizationId:org,id:t.enquiryId}})){recognized=true;if(headerMatch(t,l))strong=true;}
 for(const o of os)if(o.relatedId&&!await db.enquiry.count({where:{organizationId:org,id:o.relatedId}})){recognized=true;strong=true;}
 return {recognized,strong};
}

/** No guessed token, prior contact directory or receipt content ever grants
 * commercial authority. Exact historical provider parents are provenance only;
 * old unsent or ambiguous locators are always unassigned source retention. */
async function matchReset(org:string,i:SupplierReplyInput):Promise<Match>{
 const l=locators(i);if(!l.tokens.size&&!l.references.size&&!l.providerThreadId)return {recognized:false,parent:null};
 const settings=await db.appSetting.findMany({where:{organizationId:org,key:{startsWith:prefix}},select:{key:true,value:true},orderBy:{key:"asc"}});
 let recognized=false,strong=false;const matchedThreads=new Set<string>(),provenParents:Parent[]=[];
 for(const row of settings){
  if(row.value.length>10_000_000)continue;
  const raw=parseJson(row.value,null),parsed=schema.safeParse(raw);
  if(!parsed.success){const held=await malformedOldLocator(org,raw,l);recognized||=held.recognized;strong||=held.strong;continue;}
  if(parsed.data.organizationId!==org)continue;
  const m=parsed.data,threads=m.threads.filter(t=>tokenMatch(t,l)||headerMatch(t,l)),messages=m.sourcing.filter(r=>headerMatch(r,l)||!!r.threadId&&threads.some(t=>t.id===r.threadId)),outs=m.outbound.filter(r=>headerMatch(r,l)||messages.some(x=>x.outboundMessageId===r.id));
  if(!threads.length&&!messages.length&&!outs.length)continue;
  const audited=validManifest(m,row.key,org)&&await db.auditLog.count({where:{organizationId:org,action:"procurement.operational_reset",entityType:"Organization",entityId:org,metaJson:JSON.stringify({key:row.key,digest:sha(row.value),resetRef:m.resetRef})}})===1;
  const checkedThreads=new Set<string>(),checkedMsgs=new Set<string>(),checkedOuts=new Set<string>();
  for(const t of threads)if(await actualThread(org,t)){recognized=true;checkedThreads.add(t.id);matchedThreads.add(t.id);if(headerMatch(t,l))strong=true;}
  for(const r of messages)if(!r.threadId||checkedThreads.has(r.threadId)||await actualThread(org,m.threads.find(t=>t.id===r.threadId)??{id:"missing",enquiryId:r.enquiryId,correlationToken:"",token:"",providerMessageId:null,providerThreadId:null,supplierEmail:""}))if(await actualSourcing(org,r)){recognized=true;checkedMsgs.add(r.id);if(r.threadId)matchedThreads.add(r.threadId);if(headerMatch(r,l))strong=true;}
  for(const o of outs){const actual=await actualOutbound(org,o);if(actual&&(messages.some(r=>checkedMsgs.has(r.id)&&r.outboundMessageId===o.id)||headerMatch(o,l)&&o.relatedType==="Enquiry"&&!!o.relatedId&&m.enquiryIds.includes(o.relatedId)&&!await db.enquiry.count({where:{organizationId:org,id:o.relatedId}})||audited&&o.relatedType!=="Enquiry"&&headerMatch(o,l))){recognized=true;checkedOuts.add(o.id);if(headerMatch(o,l))strong=true;}}
  if(!checkedThreads.size&&!checkedMsgs.size&&!checkedOuts.size)continue;
  if(!audited||i.providerAuthFailed)continue;
  const received=i.providerReceivedAt?.valueOf()??0,from=parseEmailAddress(i.from),mailbox=parseEmailAddress(i.mailboxAddress),cutoff=Date.parse(m.cutoffUtc);
  if(!from||!mailbox||received<cutoff)continue;
  for(const o of outs){
   if(!checkedOuts.has(o.id)||o.status!=="SENT"||!o.sentAt||!o.providerMessageId||!o.providerThreadId||l.providerThreadId!==o.providerThreadId||Date.parse(o.sentAt)>cutoff||Date.parse(o.sentAt)>=received||parseEmailAddress(o.recipient)!==from)continue;
   // Direct parent wins. A provider thread by itself is provenance only when
   // this exact original message is the unique sent candidate later below.
   const direct=directParent(o,i);if(i.inReplyTo&&!direct)continue;
   const links=messages.filter(r=>r.outboundMessageId===o.id&&checkedMsgs.has(r.id)&&r.status==="SENT"&&r.operationKey===o.operationKey&&r.providerMessageId===o.providerMessageId&&r.providerThreadId===o.providerThreadId&&r.sentAt===o.sentAt&&r.recipient===o.recipient&&r.mailboxRole===i.mailboxRole&&parseEmailAddress(r.senderAddress)===mailbox);
   if(links.length===1){const r=links[0];if(r.threadId&&!matchedThreads.has(r.threadId))continue;provenParents.push({resetRef:m.resetRef,enquiryId:r.enquiryId,threadId:r.threadId,sourcingId:r.id,outboundId:o.id});continue;}
   if(messages.some(r=>r.outboundMessageId===o.id))continue;
   const actual=await actualOutbound(org,o),meta=parseJson<{mailboxRole?:string;senderAddress?:string}>(actual?.metadataJson??null,{});
   if(actual&&meta.mailboxRole===i.mailboxRole&&parseEmailAddress(meta.senderAddress)===mailbox)provenParents.push({resetRef:m.resetRef,enquiryId:o.relatedType==="Enquiry"?o.relatedId:null,threadId:null,sourcingId:null,outboundId:o.id});
  }
 }
 if(!recognized)return {recognized:false,parent:null};
 const active=await currentProviderLocator(org,l);if(active&&!strong)return {recognized:false,parent:null};
 // Different old threads or different exact provider parents are ambiguous.
 const unique=new Map(provenParents.map(p=>[p.outboundId,p]));
 return {recognized:true,parent:!active&&matchedThreads.size<=1&&unique.size===1?[...unique.values()][0]:null};
}

async function authenticated(org:string,i:SupplierReplyInput){
 if(!["GMAIL","MICROSOFT365"].includes(i.provider)||!["PROCUREMENT","SALES"].includes(i.mailboxRole??"")||!i.nativeConnectionId||!i.providerNativeReplyId||!i.mailboxAddress||!i.externalMessageId||i.externalMessageId!==i.internetMessageId||!i.receivedAt||!i.providerReceivedAt||!Number.isFinite(i.receivedAt.valueOf())||i.receivedAt.valueOf()!==i.providerReceivedAt.valueOf()||i.receivedAt>new Date()||!parseEmailAddress(i.from))return false;
 const box=await db.mailboxConnection.findFirst({where:{organizationId:org,id:i.nativeConnectionId,provider:i.provider,role:i.mailboxRole!,status:"CONNECTED",address:{equals:i.mailboxAddress,mode:"insensitive"}}});
 return !!box&&(await readMailboxSetupState(box)).connected;
}

/** Exact provider redelivery can verify/repair only missing copies of the same
 * complete original. A rich body is saved as inert data, not executed HTML. */
async function retain(i:SupplierReplyInput,org:string,parent:Parent|null):Promise<"retained"|"duplicate"|"retry">{
 if(!await authenticated(org,i)||i.sourcePacketComplete!==true||i.attachmentFetchIncomplete||i.body.length>20000||(i.bodyHtml?.length??0)>=2*1024*1024||(i.attachments??[]).length>12||(i.attachments??[]).reduce((n,f)=>n+f.buffer.length,0)>20_000_000)return "retry";
 const original=i.attachments??[],packet=i.bodyHtml?Buffer.from(JSON.stringify({kind:"TERMINAL_RESET_ORIGINAL_V1",body:i.body,bodyHtml:i.bodyHtml,subject:i.subject??null,files:original.map(f=>({filename:f.filename,bytes:f.buffer.length,sha256:sha(f.buffer)}))}),"utf8"):null,packetFile=packet?"reset-original-"+sha(packet)+".json":null;
 if(packetFile&&original.some(f=>f.filename.toLowerCase()===packetFile))return "retry";
 const source={...i,attachments:[...original,...(packet&&packetFile?[{filename:packetFile,buffer:packet}]:[])]};
 const wanted=source.attachments.map(f=>({...f,digest:sha(f.buffer),check:assertAllowedUpload(f.buffer,f.filename,{allowUnsupported:true})}));
 if(wanted.some(f=>!f.check.ok)||new Set(wanted.map(f=>f.digest)).size!==wanted.length)return "retry";
 const digest=retainedSourceDigest(source);
 return db.$transaction(async tx=>{
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${"terminal-reset-reply:"+org+":"+i.externalMessageId}))::text AS held`;
  const r=await retainParkedProcurementMail(source,null,reason);
  const m=await tx.message.findFirst({where:{organizationId:org,id:r.messageId,channel:"EMAIL",direction:"INBOUND",externalMessageId:i.externalMessageId,enquiryId:null},include:{attachments:true}});
  // Existing privacy exclusions take precedence over original content retention.
  if(r.ignored&&m?.processingStatus==="IGNORED"&&!m.bodyRetained&&!m.attachments.length)return r.duplicate?"duplicate":"retained";
  const raw=parseJson<Meta>(m?.rawMeta??null,{}),p=raw.parkedProcurementReceipt,old=raw.terminalResetReplyV1;
  if(!m||m.skipReason!==reason||m.processingStatus!=="NEEDS_REVIEW"||!m.bodyRetained||m.body===null||m.bodyHash!==sha(m.body)||!i.bodyHtml&&m.body!==i.body||m.subject!==(i.subject??null)||m.fromAddress!==parseEmailAddress(i.from)||m.receivedAt.valueOf()!==i.receivedAt!.valueOf()||!p||p.reason!==reason||p.packetDigest!==digest||p.provider!==i.provider||p.nativeId!==i.providerNativeReplyId||p.connectionId!==i.nativeConnectionId||p.relatedEnquiryId!==null||p.packetComplete!==!i.providerAuthFailed||raw.bodyTruncated||old&&old.packetDigest!==digest||m.attachments.some(a=>!wanted.some(f=>f.digest===a.sha256))||new Set(m.attachments.map(a=>a.sha256)).size!==m.attachments.length)return "retry";
  for(const w of wanted){
   if(!w.check.ok)return "retry";
   const matches=m.attachments.filter(a=>a.sha256===w.digest);if(matches.length>1)return "retry";
   if(matches.length){const a=matches[0];if(a.organizationId!==org||a.filename!==w.check.filename||a.sizeBytes!==w.buffer.length||!keyBelongsToOrganization(a.storagePath,org).ok||sha(await readAttachment(a.storagePath))!==w.digest)return "retry";continue;}
   if(!raw.attachmentFetchIncomplete)return "retry";
   const f=await saveAttachmentForOrganization(w.buffer,w.check.filename,org);if(f.sha256!==w.digest||f.sizeBytes!==w.buffer.length||!keyBelongsToOrganization(f.storagePath,org).ok||sha(await readAttachment(f.storagePath))!==w.digest)throw Error("TERMINAL_RESET_ORIGINAL_STORAGE_CHANGED");
   await tx.attachment.create({data:{organizationId:org,messageId:m.id,filename:w.check.filename,mimeType:w.check.mime,detectedMime:w.check.mime,storedName:f.storedName,storagePath:f.storagePath,sizeBytes:f.sizeBytes,sha256:f.sha256}});
  }
  if(!old||raw.attachmentFetchIncomplete){const marker:ResetMarker=old??{v:1,packetDigest:digest,parent,packetFile};const changed=await tx.message.updateMany({where:{organizationId:org,id:m.id,enquiryId:null,rawMeta:m.rawMeta,processingStatus:"NEEDS_REVIEW"},data:{rawMeta:JSON.stringify({...raw,attachmentFetchIncomplete:false,terminalResetReplyV1:marker})}});if(changed.count!==1)throw Error("TERMINAL_RESET_RECEIPT_CHANGED");}
  return r.duplicate?"duplicate":"retained";
 },{timeout:60000});
}

export async function readTerminalResetReply(i:SupplierReplyInput):Promise<"none"|"retained"|"duplicate"|"retry">{
 const org=await requireTenantId();
 try{
  // Exact terminal provider duplicates stay non-executable even if a later
  // reset changed old manifest availability. Conflicting duplicate packets
  // require re-reading the original rather than assigning it to a new case.
  const retained=i.externalMessageId?await db.message.findFirst({where:{organizationId:org,channel:"EMAIL",direction:"INBOUND",externalMessageId:i.externalMessageId,enquiryId:null,skipReason:reason},select:{rawMeta:true}}):null;
  if(retained){const m=parseJson<Meta>(retained.rawMeta,{});return await retain(i,org,m.terminalResetReplyV1?.parent??null);}
  const matched=await matchReset(org,i);if(!matched.recognized)return "none";
  return await retain(i,org,matched.parent);
 }catch{return "retry";}
}
