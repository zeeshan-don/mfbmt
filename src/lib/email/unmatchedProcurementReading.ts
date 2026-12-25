import {createHash} from "node:crypto";
import {db} from "../db";
import {requireTenantId} from "../tenant";
import {parseJson} from "../json";
import {parseEmailAddress,isPrivateCategory,canonicalPhone} from "../intake/identity";
import {ruleClassify} from "../ai/classify";
import {nativeIntakeEnabled} from "../procurement/defaultIntakePolicy";
import {readVerifiedPausedSalesConsent} from "../procurement/existingTenantIntakePolicy";
import {boundedBuyerWorkbook} from "../procurement/buyerWorkbookCells";
import {assertAllowedUpload,keyBelongsToOrganization,readAttachment} from "../storage";
import {extractPdf} from "../intake/documents-core";
import type {Prisma} from "@prisma/client";

type Packet={connectionId?:string;address:string;provider:"GMAIL"|"MICROSOFT365";nativeId:string;from:string;subject:string|null;body:string;attachments:Array<{filename:string;buffer:Buffer}>;partial:boolean;headers?:Record<string,string>};
const sha=(v:string|Buffer)=>createHash("sha256").update(v).digest("hex");
type Scope={enabled?:boolean;processor?:string;allowProcurementText?:boolean;procurementMailbox?:string;allowUnmatchedProcurementTriage?:boolean;allowSalesText?:boolean;mailbox?:string;allowSalesDocuments?:boolean;scopedOriginalsAtIntake?:boolean;agentFirst?:{enabled?:boolean;maxUsd?:number;maxCalls?:number}};
type Role="SALES"|"PROCUREMENT";
function permitted(p:Scope|null,address:string,role:Role){
 if(!nativeIntakeEnabled()||p?.enabled!==true||p.processor!=="OPENAI_RESPONSES"||p.agentFirst?.enabled!==true)return false;
 return role==="PROCUREMENT"?p.allowProcurementText===true&&p.allowUnmatchedProcurementTriage===true&&parseEmailAddress(p.procurementMailbox)===address
  :p.allowSalesText===true&&parseEmailAddress(p.mailbox)===address;
}
async function localPauseScope(tx:Prisma.TransactionClient,org:string,role:Role,address:string){
 const pause=(await tx.sourcingPolicy.findFirst({where:{organizationId:org},select:{pausedAt:true}}))?.pausedAt;
 if(!pause)return "UNPAUSED";
 if(role!=="SALES")return null;
 const consent=await readVerifiedPausedSalesConsent(tx,org);
 return consent&&consent.pausedAt===pause.toISOString()&&parseEmailAddress(consent.mailbox)===address?"PAUSED:"+consent.consentDigest:null;
}
async function privateSender(tx:Prisma.TransactionClient,org:string,sender:string,linkedId?:string){
 const contacts=await tx.contact.findMany({where:{organizationId:org,OR:[{email:{equals:sender,mode:"insensitive"}},...(linkedId?[{id:linkedId}]:[])]},select:{kind:true,email:true,phone:true}});
 if(contacts.some(c=>isPrivateCategory(c.kind)))return true;
 const ids=new Set([sender,...contacts.flatMap(c=>[parseEmailAddress(c.email),canonicalPhone(c.phone)])].filter(Boolean));
 return (await tx.excludedContact.findMany({where:{organizationId:org},select:{category:true,identifier:true}})).some(x=>isPrivateCategory(x.category)&&ids.has(parseEmailAddress(x.identifier)||canonicalPhone(x.identifier)));
}
async function inspectAttachment(a:Packet["attachments"][number]){
 const digest=sha(a.buffer),size=a.buffer.length;
 // Passive native parsers only. No loading linked URLs, executing formulae,
 // OCR service, image upload, external AI, or retaining contents in audit.
 const result={digest,size,kind:"UNINSPECTED",certainRows:0,text:"",truncated:false};
 if(size>131072)return {...result,kind:"BOUNDED_LIMIT"};
 try{
  const checked=assertAllowedUpload(a.buffer,a.filename);
  if(!checked.ok||checked.detection?.extensionMismatch)return {...result,kind:"UNSUPPORTED_ATTACHMENT"};
  const format=checked.detection?.format;
  if(format==="XLSX"){
   const proof=await boundedBuyerWorkbook(a.buffer);
   if(!proof)return {...result,kind:"XLSX_UNRESOLVED"};
   // The text is used once by the local classifier; it is never logged.
   const text=proof.map(r=>r.cells.slice(1).join(" ")).join("\n");
   return {...result,kind:"XLSX_ROWS_READ",certainRows:proof.length,text:text.slice(0,12000),truncated:text.length>12000};
  }
  if(format==="CSV"||format==="TSV"){
   const text=new TextDecoder("utf-8",{fatal:true}).decode(a.buffer);
   if(/[\x00-\x08\x0b-\x1f]/.test(text.replace(/\r/g,"")))return {...result,kind:"UNSUPPORTED_TEXT"};
   return {...result,kind:"DELIMITED_TEXT_READ",text:text.slice(0,12000),truncated:text.length>12000};
  }
  if(format==="PDF"){
   const pdf=await extractPdf(a.buffer,{nativeTextOnly:true,pageLimit:5});
   // Native text, not embedded actions or image transcription.
   if(pdf.text?.trim())return {...result,kind:"PDF_NATIVE_TEXT_PARTIAL",text:pdf.text.slice(0,12000)};
  }
 }catch{return {...result,kind:"INSPECTION_FAILED"};}
 return {...result,kind:"UNSUPPORTED_ATTACHMENT"};
}
/** Isolated receipt for unmatched Procurement mail. It is a non-authoritative local
 * triage observation, never a demand or supplier assertion. Existing mailbox routing
 * stays quarantined. A new sender requires no saved-contact approval. No company or
 * message state is changed; no model, send, queue, purchase or approval API is imported. */
export async function readUnmatchedProcurementMail(packet:Packet){
 return readNoncommercial(packet,"PROCUREMENT");
}
const readHeldSource=(tx:Prisma.TransactionClient,org:string,id:string)=>tx.message.findFirst({where:{id,organizationId:org,direction:"INBOUND",channel:"EMAIL",enquiryId:null,processingStatus:"NEEDS_REVIEW",classificationSource:null,bodyRetained:true,skipReason:null},include:{conversation:{select:{organizationId:true,contactId:true}},attachments:{orderBy:{id:"asc"}}}});
type Held=NonNullable<Awaited<ReturnType<typeof readHeldSource>>>;
type Origin={nativeSalesOrigin?:{provider:string;connectionId:string;address:string};emailHeaders?:Record<string,string>;bodyTruncated?:boolean;attachmentFetchIncomplete?:boolean;authoredInlineAttachmentAmbiguous?:boolean;excludedCategory?:unknown};
const sourceStamp=(m:Held)=>sha(JSON.stringify([m.id,m.bodyHash,m.subject,m.fromAddress,m.rawMeta,m.externalMessageId,m.conversation.organizationId,m.conversation.contactId,m.attachments.map(a=>[a.id,a.organizationId,a.messageId,a.enquiryId,a.sha256,a.sizeBytes,a.storagePath,a.filename,a.mimeType])]));
const heldValid=(m:Held,org:string)=>m.conversation.organizationId===org&&typeof m.body==="string"&&sha(m.body)===m.bodyHash&&m.classificationReason==="Agent-first inspection held: channel, contact, source or permission not verified."&&m.attachments.every(a=>a.organizationId===org&&a.messageId===m.id&&!a.enquiryId);
export async function readHeldSalesMail(messageId:string){
 const org=await requireTenantId(),m=await db.$transaction(tx=>readHeldSource(tx,org,messageId));
 if(!m||!heldValid(m,org))return "HELD" as const;
 const meta=parseJson<Origin|null>(m.rawMeta,null),origin=meta?.nativeSalesOrigin;
 if(!origin||meta?.excludedCategory||!["GMAIL","MICROSOFT365"].includes(origin.provider))return "HELD" as const;
 return readNoncommercial({connectionId:origin.connectionId,address:origin.address,provider:origin.provider as Packet["provider"],nativeId:m.externalMessageId,from:m.fromAddress,subject:m.subject,body:m.body??"",attachments:[],headers:meta?.emailHeaders,partial:!!(meta?.bodyTruncated||meta?.attachmentFetchIncomplete||meta?.authoredInlineAttachmentAmbiguous)},"SALES",m);
}
async function readNoncommercial(packet:Packet,role:Role,held?:Held){
 const org=await requireTenantId(),address=parseEmailAddress(packet.address),sender=parseEmailAddress(packet.from);
 if(!packet.connectionId||!packet.nativeId||!address||!sender||role==="SALES"&&!held)return "HELD" as const;
 const where={organizationId:org,id:packet.connectionId,role,status:"CONNECTED",provider:packet.provider,address:{equals:address,mode:"insensitive" as const}};
 const key=(role==="SALES"?"procurement.held-sales-reading.v1:":"procurement.unmatched-reading.v1:")+sha(JSON.stringify([packet.connectionId,packet.provider,packet.nativeId]));
 const unchanged=async(tx:Prisma.TransactionClient)=>{if(!held)return true;const current=await readHeldSource(tx,org,held.id);return !!current&&heldValid(current,org)&&sourceStamp(current)===sourceStamp(held)};
 const initial=await db.$transaction(async tx=>{
  if((await tx.appSetting.findFirst({where:{organizationId:org,key},select:{key:true}})))return "ALREADY_READ" as const;
  const p=await tx.appSetting.findFirst({where:{organizationId:org,key:"procurement.agent.v1"},select:{value:true}}),box=await tx.mailboxConnection.findFirst({where,select:{id:true}}),policy=parseJson<Scope|null>(p?.value??null,null);
  if(!box||!p||!permitted(policy,address,role)||!await unchanged(tx)||await privateSender(tx,org,sender,held?.conversation.contactId??undefined))return null;
  const pauseScope=await localPauseScope(tx,org,role,address);if(!pauseScope)return null;
  return {policy:p.value,pauseScope,allowOriginals:role==="PROCUREMENT"||(policy?.allowSalesDocuments===true&&policy?.scopedOriginalsAtIntake===true)};
 });
 if(initial==="ALREADY_READ"||!initial)return initial??"HELD";
 let sourcePartial=packet.partial;
 const evidence=[];
 if(held){
  if(held.attachments.length>6)sourcePartial=true;
  for(const a of held.attachments.slice(0,6)){
   if(!initial.allowOriginals||a.sizeBytes>131072||!/^[a-f0-9]{64}$/.test(a.sha256)||keyBelongsToOrganization(a.storagePath,org).ownership!=="owned"){sourcePartial=true;continue;}
   try{const raw=await readAttachment(a.storagePath);if(raw.length!==a.sizeBytes||sha(raw)!==a.sha256){sourcePartial=true;continue;}evidence.push(await inspectAttachment({filename:a.filename,buffer:raw}));}catch{sourcePartial=true;}
  }
 }else for(const a of packet.attachments.slice(0,6))evidence.push(await inspectAttachment(a));
 const current=[packet.body.slice(0,20_000),...evidence.map(a=>a.text)].join("\n");
 const partial=sourcePartial||packet.attachments.length>6||packet.body.length>20_000||current.length>36000||evidence.some(a=>a.truncated||!["XLSX_ROWS_READ","DELIMITED_TEXT_READ"].includes(a.kind));
 const inferred=ruleClassify({channel:"EMAIL",subject:packet.subject?.slice(0,400),text:current.slice(0,36000),hasAttachments:!!(held?.attachments.length||packet.attachments.length),from:packet.from,headers:packet.headers,allowAi:false});
 const receipt={v:1,scope:role==="SALES"?"HELD_SALES_READ_ONLY":"UNMATCHED_PROCUREMENT_READ_ONLY",classification:inferred.classification,partial,certainty:"UNVERIFIED_LOCAL_OBSERVATION",bodyDigest:sha(packet.body),attachments:evidence.map(({digest,size,kind,certainRows})=>({digest,size,kind,certainRows})),sendAllowed:false,commercialUse:false};
 return db.$transaction(async tx=>{
  await tx.$queryRaw`SELECT "id" FROM "Organization" WHERE "id"=${org} FOR UPDATE`;
  await tx.$queryRaw`SELECT "organizationId" FROM "SourcingPolicy" WHERE "organizationId"=${org} FOR UPDATE`;
  await tx.$queryRaw`SELECT "id" FROM "MailboxConnection" WHERE "id"=${packet.connectionId} AND "organizationId"=${org} FOR UPDATE`;
  if(held)await tx.$queryRaw`SELECT "id" FROM "Message" WHERE "id"=${held.id} AND "organizationId"=${org} FOR UPDATE`;
  const p=await tx.appSetting.findFirst({where:{organizationId:org,key:"procurement.agent.v1"},select:{value:true}});
  if(!p||p.value!==initial.policy||!permitted(parseJson<Scope|null>(p.value,null),address,role)||!await tx.mailboxConnection.findFirst({where,select:{id:true}})||!await unchanged(tx)||await localPauseScope(tx,org,role,address)!==initial.pauseScope||await privateSender(tx,org,sender,held?.conversation.contactId??undefined))return "HELD" as const;
  const inserted=await tx.appSetting.createMany({data:[{organizationId:org,key,value:JSON.stringify(receipt)}],skipDuplicates:true});
  if(inserted.count!==1)return "ALREADY_READ" as const;
  await tx.auditLog.create({data:{organizationId:org,actorLabel:"system",action:role==="SALES"?"email.held_sales_read":"email.unmatched_procurement_read",entityType:"MailboxConnection",entityId:packet.connectionId,metaJson:JSON.stringify({key,classification:receipt.classification,partial,sendAllowed:false,commercialUse:false})}});
  return "READ" as const;
 },{isolationLevel:"Serializable"});
}
