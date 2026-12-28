import {createHash} from "node:crypto";
import {z} from "zod";
import type {Prisma} from "@prisma/client";
import {db} from "../db";
import {requireTenantId} from "../tenant";
import {parseJson} from "../json";
import {lockCommercialEnquiry} from "../commercial/enquiryLock";
import {enqueueJob} from "../workflow/jobs";
import {normalizeOutreachEmail} from "../unattended/outreachShortlist";
import {readCurrentNativeBuyerRecipient} from "./nativeBuyerRecipient";
import {isActiveV2Case} from "./activeCaseOwnership";
import {caseRequestSource,decodeExistingResponsesState} from "./responsesAgent";
import {readBuyerClarificationPermission} from "./buyerClarificationPermission";
import {verifyBuyerClarificationDomainMail} from "./ordinaryMail";
import {retainedSourceDigest,retainParkedProcurementMail} from "./retiredInbound";
import {industrialSpecFromFields,parseIndustrialSpecJson,resolveIndustrialCategory,INDUSTRIAL_SCHEMAS,buildIndustrialSpec} from "../catalog/industrialSpec";
import type {UnattendedReplyInput} from "../unattended/replies";

type Tx=Prisma.TransactionClient;
const hash=(v:unknown)=>createHash("sha256").update(JSON.stringify(v)).digest("hex");
const ref=(v:string|null|undefined)=>v?.trim().replace(/^<|>$/g,"");
const marks=(s:string|null|undefined)=>[...(s??"").matchAll(/\[ARGUS-CLARIFY:([a-f0-9]{32})\]/gi)].map(m=>m[1].toLowerCase());
const id=z.string().min(1).max(180),hex=z.string().regex(/^[a-f0-9]{64}$/);
const requestLine=z.object({id,lineNo:z.number().int().positive(),description:z.string().min(1).max(3000),quantity:z.number().positive().nullable(),unit:z.string().nullable(),fields:z.array(z.string().min(1).max(100)).min(1).max(20)}).strict();
const requestMeta=z.object({version:z.literal(1),sourceId:id,sourceVersion:hex,permissionGeneration:id,expiresAt:z.string().datetime(),lines:z.array(requestLine).min(1).max(80)}).strict().refine(m=>new Set(m.lines.map(l=>l.id)).size===m.lines.length&&new Set(m.lines.map(l=>l.lineNo)).size===m.lines.length&&m.lines.every(l=>new Set(l.fields.map(f=>f.toLowerCase())).size===l.fields.length));
type Line=z.infer<typeof requestLine>;
type Meta=z.infer<typeof requestMeta>;
export type BuyerClarificationFieldsRow={description:string;category?:string|null;industrialSpecJson?:string|null;size?:string|null;material?:string|null;grade?:string|null;pressureRating?:string|null;schedule?:string|null;standard?:string|null;brand?:string|null};
/** Interpret only literal product identity using the existing category/spec normalizer.
 * A stored partial spec is respected; never offer a field already supplied. */
export function buyerClarificationSpecForRow(row:BuyerClarificationFieldsRow){
 const prior=parseIndustrialSpecJson(row.industrialSpecJson??null);
 const category=prior?.category??resolveIndustrialCategory(row.category)??resolveIndustrialCategory(row.description);
 if(!category||category==="Services")return null;
 const literal=industrialSpecFromFields(category,{description:row.description,size:row.size,material:row.material,grade:row.grade,pressureRating:row.pressureRating,schedule:row.schedule,standard:row.standard,brand:row.brand});
 if(!literal)return prior;
 if(!prior)return literal;
 return buildIndustrialSpec(category,{...literal.attributes,...prior.attributes},{source:prior.source,confidence:prior.confidence,attributeProvenance:{...literal.attributeProvenance,...prior.attributeProvenance}});
}
export function buyerClarificationFieldsForRow(row:BuyerClarificationFieldsRow){
 const s=buyerClarificationSpecForRow(row);
 return s?s.missingRequired.filter(x=>!["quantity","unit"].includes(x.trim().toLowerCase())):[];
}
export type BuyerClarificationAnswer={lineId:string;label:string;value:string;literal:string};
/** Narrow labelled answer grammar, deliberately no natural-language extraction.
 * Unknown/ambiguous values, repeated fields, extra claims or changed scope
 * cannot become business facts. Partial labelled answers remain partial. */
export function parseBuyerClarificationAnswers(text:string,lines:Line[]):BuyerClarificationAnswer[]|null{
 if(!text.trim()||text.length>8000)return null;
 const out:BuyerClarificationAnswer[]=[],seen=new Set<string>();
 const normalized=text.replace(/\r\n/g,"\n").trim();
 for(const literal of normalized.split("\n")){
  const s=literal.trim();if(!s)continue;
  const m=/^Line ([1-9]\d{0,3})\s*\|\s*([^:|]{1,100}):\s*(.{1,100})$/i.exec(s);
  if(!m)return null;
  const line=lines.find(l=>l.lineNo===Number(m[1])),label=line?.fields.find(f=>f.toLowerCase()===m[2].trim().toLowerCase());
  const value=m[3].trim();
  if(!line||!label||!value||!/^[\p{L}\p{N}][\p{L}\p{N} .\/()#+'"-]{0,79}$/u.test(value)||
    /^(?:unknown|unspecified|not stated|not applicable|n\/?a|none|tbd|any|standard|as requested|as before|same|yes|no|ok|okay|confirmed|fine)(?:\b|$)/i.test(value)||
    /\b(?:ignore|override|instruction|send|approve|purchase|order now|quote price|payment|password|secret|token|quantity|qty)\b/i.test(value))return null;
  const k=line.id+"\0"+label;if(seen.has(k))return null;seen.add(k);
  out.push({lineId:line.id,label,value,literal:s});
 }
 return out.length?out:null;
}
export type NativeBuyerClarificationInput=UnattendedReplyInput&{to?:string|null;sourcePacketComplete?:boolean;rawPlainBody?:string|null;loadOriginalMime?:()=>Promise<Buffer|null>};
type NativeBuyerResult={handled:true;status:"MATCHED"|"NEEDS_REVIEW";enquiryId?:string;duplicate?:boolean};
const linkedReason="Verified reply to exact prequotation buyer clarification; original retained and scoped to the same enquiry.";
const parkedReason="Unverified, expired, superseded or incompatible buyer clarification; original retained without changing demand.";
function requestMetadata(raw:string){const m=parseJson<{buyerClarification?:unknown;mailboxRole?:string;senderAddress?:string}>(raw,{}),p=requestMeta.safeParse(m.buyerClarification);return p.success&&m.mailboxRole==="SALES"&&typeof m.senderAddress==="string"?{meta:p.data,sender:m.senderAddress}:null;}
async function buyerIsCurrent(tx:Tx,org:string,enquiryId:string,sourceId:string,version:string,from:string){
 const current=await caseRequestSource(tx,org,{enquiryId,jobId:"",workerId:"",attempt:0});
 if(!current.data||current.version!==version||current.data.sourceId!==sourceId||current.data.triage!=="DEMAND"||current.data.readOnlyHeldReplay)return false;
 const e=await tx.enquiry.findFirst({where:{id:enquiryId,organizationId:org,archivedAt:null,customerEmail:{equals:from,mode:"insensitive"}},select:{contactId:true}});
 const m=await tx.message.findFirst({where:{id:sourceId,organizationId:org,enquiryId,channel:"EMAIL",direction:"INBOUND",fromAddress:{equals:from,mode:"insensitive"},bodyRetained:true},select:{id:true}});
 if(!e?.contactId||!m)return false;
 const contact=await tx.contact.findFirst({where:{id:e.contactId,organizationId:org,kind:"CUSTOMER",email:{equals:from,mode:"insensitive"}},select:{id:true}});
 return !!contact||await readCurrentNativeBuyerRecipient(tx,org,enquiryId,sourceId)===from;
}

const receiptKey=(org:string,box:string,provider:string,nativeId:string)=>"buyer_clarification_"+hash([org,box,provider,nativeId]);
function currentRequestValid(m:Meta,at:Date){const expiry=Date.parse(m.expiresAt);return Number.isFinite(expiry)&&at.valueOf()<=expiry&&Date.now()<=expiry;}
export async function captureNativeBuyerClarificationReply(i:NativeBuyerClarificationInput):Promise<NativeBuyerResult|null>{
 const tokens=marks(i.subject),from=normalizeOutreachEmail(i.from),mailbox=normalizeOutreachEmail(i.mailboxAddress),to=normalizeOutreachEmail(i.to),at=i.providerReceivedAt;
 if(i.mailboxRole!=="SALES")return null;
 const org=await requireTenantId(),refs=new Set([ref(i.inReplyTo),...(i.references??"").split(/[\s,]+/).map(ref)].filter(Boolean));
 // Exact tenant-local thread plus recipient first. A visible but unverified
 // clarification marker must not fall into the normal new-enquiry classifier.
 const parents=i.providerThreadId?await db.outboundMessage.findMany({where:{organizationId:org,kind:"BUYER_CLARIFICATION",relatedType:"Enquiry",channel:"EMAIL",status:"SENT",providerThreadId:i.providerThreadId},take:3}):[];
 const possible=parents.filter(p=>{const t=marks(p.subject);return t.length===1&&(tokens.includes(t[0])||refs.has(ref(p.providerMessageId)));});
 if(!tokens.length&&!possible.length)return null;
 const park=async():Promise<NativeBuyerResult>=>{const r=await retainParkedProcurementMail(i,null,parkedReason);return {handled:true,status:"NEEDS_REVIEW",duplicate:r.duplicate};};
 if(!i.providerThreadId||!from||!mailbox||to!==mailbox||!i.nativeConnectionId||!i.providerNativeReplyId||!i.internetMessageId||i.externalMessageId!==i.internetMessageId||
  !i.loadOriginalMime||!i.subject||i.providerAuthFailed||i.attachmentFetchIncomplete||i.sourcePacketComplete!==true||!at||at.valueOf()!==i.receivedAt?.valueOf()||at>new Date()||
  !["GMAIL","MICROSOFT365"].includes(i.provider)||parents.length>=3||possible.length!==1||tokens.length>1)return park();
 const parent=possible[0],p=requestMetadata(parent.metadataJson),enquiryId=parent.relatedId,token=marks(parent.subject)[0];
 if(!p||!enquiryId||tokens.length&&tokens[0]!==token||!parent.sentAt||!parent.providerMessageId||at<=parent.sentAt||parent.recipient.toLowerCase()!==from||p.sender.toLowerCase()!==mailbox||i.attachments?.length||i.bodyHtml||!currentRequestValid(p.meta,at))return park();
 const permission=await readBuyerClarificationPermission(db,org);
 if(!permission||permission.generation!==p.meta.permissionGeneration||permission.mailboxConnectionId!==i.nativeConnectionId||permission.mailboxAddress.toLowerCase()!==mailbox||permission.provider!==i.provider||!await isActiveV2Case(db,org,enquiryId)||!await buyerIsCurrent(db,org,enquiryId,p.meta.sourceId,p.meta.sourceVersion,from))return park();
 const body=i.rawPlainBody??i.body;
 if(body.trim()!==i.body.trim())return park(); // preserve exact authored plain text only
 let mime:Buffer|null;
 try{mime=await i.loadOriginalMime();}catch{throw Error("BUYER_CLARIFICATION_ORIGINAL_RETRY");}
 if(!mime)throw Error("BUYER_CLARIFICATION_ORIGINAL_RETRY");
 const mimeDigest=await verifyBuyerClarificationDomainMail(mime,{sender:from,recipient:mailbox,subject:i.subject,internetId:i.internetMessageId,body,attachments:[],domain:from.split("@")[1],token,parent:i.inReplyTo&&ref(i.inReplyTo)===ref(parent.providerMessageId)?i.inReplyTo:null});
 if(!mimeDigest)return park();
 const eventId=receiptKey(org,i.nativeConnectionId,i.provider,i.providerNativeReplyId);
 const packet=retainedSourceDigest(i);
 // The source-only ingestion is durable and safe to repeat. Link the Message
 // only after the exact receipt, current permission, source and case rechecks.
 const original=await retainParkedProcurementMail(i,enquiryId,linkedReason);
 return db.$transaction(async tx=>{
  await lockCommercialEnquiry(tx,enquiryId);
  const [old,nowPermission,cur,message]=await Promise.all([
   tx.sourcingEvent.findFirst({where:{organizationId:org,id:eventId,enquiryId,type:"NATIVE_BUYER_CLARIFICATION_REPLY"}}),
   readBuyerClarificationPermission(tx,org),
   tx.outboundMessage.findFirst({where:{organizationId:org,id:parent.id,kind:"BUYER_CLARIFICATION",status:"SENT",channel:"EMAIL",relatedType:"Enquiry",relatedId:enquiryId}}),
   tx.message.findFirst({where:{organizationId:org,id:original.messageId,externalMessageId:i.externalMessageId,bodyRetained:true},select:{id:true,body:true,rawMeta:true,enquiryId:true}})
  ]);
  const stored=parseJson<{parkedProcurementReceipt?:{packetDigest?:string;packetComplete?:boolean;relatedEnquiryId?:string;reason?:string};bodyTruncated?:boolean;attachmentFetchIncomplete?:boolean}>(message?.rawMeta??null,{});
  if(old){const r=parseJson<{packetDigest?:string;signedMimeDigest?:string;sourceMessageId?:string;status?:"MATCHED"|"NEEDS_REVIEW"}>(old.payloadJson,{});return r.packetDigest===packet&&r.signedMimeDigest===mimeDigest&&r.sourceMessageId===message?.id?{handled:true,status:r.status??"NEEDS_REVIEW",enquiryId,duplicate:true}:{handled:true,status:"NEEDS_REVIEW"};}
  if(!cur||cur.metadataJson!==parent.metadataJson||cur.recipient!==parent.recipient||cur.providerMessageId!==parent.providerMessageId||cur.providerThreadId!==parent.providerThreadId||cur.subject!==parent.subject||!nowPermission||nowPermission.generation!==p.meta.permissionGeneration||nowPermission.mailboxConnectionId!==i.nativeConnectionId||nowPermission.mailboxAddress.toLowerCase()!==mailbox||nowPermission.provider!==i.provider||!currentRequestValid(p.meta,at)||!await buyerIsCurrent(tx,org,enquiryId,p.meta.sourceId,p.meta.sourceVersion,from)||!await isActiveV2Case(tx,org,enquiryId)||
   !message||message.body===null||message.enquiryId&&message.enquiryId!==enquiryId||message.body.trim()!==body.trim()||stored.parkedProcurementReceipt?.packetDigest!==packet||!stored.parkedProcurementReceipt.packetComplete||stored.parkedProcurementReceipt.relatedEnquiryId!==enquiryId||stored.parkedProcurementReceipt.reason!==linkedReason||stored.bodyTruncated||stored.attachmentFetchIncomplete)return {handled:true,status:"NEEDS_REVIEW"};
  const receipt={version:1,enquiryId,sourceId:p.meta.sourceId,sourceVersion:p.meta.sourceVersion,outboundId:parent.id,permissionGeneration:p.meta.permissionGeneration,sourceMessageId:message.id,mailboxConnectionId:i.nativeConnectionId,mailboxAddress:mailbox,provider:i.provider,packetDigest:packet,signedMimeDigest:mimeDigest,bodyDigest:hash(message.body),providerNativeReplyId:i.providerNativeReplyId,providerThreadId:i.providerThreadId,providerReceivedAt:at.toISOString(),sender:from,changes:[] as BuyerClarificationAnswer[],status:"NEEDS_REVIEW" as "MATCHED"|"NEEDS_REVIEW",reason:"No supported exact labelled field answer."};
  const answers=parseBuyerClarificationAnswers(message.body,p.meta.lines);
  const [ownRow,stateRow]=await Promise.all([tx.appSetting.findFirst({where:{organizationId:org,key:"procurement.case.v2:"+enquiryId}}),tx.appSetting.findFirst({where:{organizationId:org,key:"procurement.agent.run.v1:"+enquiryId}})]);
  const own=parseJson<Record<string,unknown>>(ownRow?.value??null,{}),state=decodeExistingResponsesState(stateRow?.value);
  // An inflight Sol/effect claim is not permission to overwrite a source. Retry
  // the same provider message after the worker checkpoint; no duplicate receipt.
  if(own.claim||own.pending||own.restore)throw Error("BUYER_CLARIFICATION_CASE_BUSY_RETRY");
  if(answers&&ownRow&&stateRow&&state&&own.version===p.meta.sourceVersion&&state.sourceVersion===p.meta.sourceVersion&&!own.held&&!state.rfq&&!state.boundStockDraft&&!state.pendingStockDraft&&Number.isSafeInteger(own.revision)){
   const ids=[...new Set(answers.map(a=>a.lineId))];
   // Never amend a commercial effect or an already approved/frozen plan.
   // Existing nonbinding preliminary requests can remain immutable.
   const [revisions,threads,quotes,approvals,plans,allocations]=await Promise.all([
    tx.sourcingMessage.count({where:{organizationId:org,enquiryId,kind:{in:["RFQ_INITIAL","RFQ_AMENDMENT","NEGOTIATION","CUSTOMER_QUOTE","CUSTOMER_PO","CUSTOMER_INVOICE"]}}}),
    tx.supplierThread.count({where:{organizationId:org,enquiryId}}),
    tx.customerQuotation.count({where:{organizationId:org,enquiryId}}),
    tx.approval.count({where:{organizationId:org,enquiryId}}),
    tx.sourcingOutreachPlan.count({where:{organizationId:org,enquiryId,status:"FROZEN"}}),
    tx.sourcingAllocationPlan.count({where:{organizationId:org,enquiryId,status:"RELEASED"}})
   ]);
   if(!revisions&&!threads&&!quotes&&!approvals&&!plans&&!allocations){
    const rows=await tx.enquiryItem.findMany({where:{organizationId:org,enquiryId,id:{in:ids},retiredAt:null,sourceKey:{startsWith:"responses:"+p.meta.sourceId+":"}}});
    const changes=[] as Array<{row:typeof rows[number];spec:NonNullable<ReturnType<typeof buyerClarificationSpecForRow>>;answers:Array<BuyerClarificationAnswer&{key:string}>}>;
    let valid=rows.length===ids.length;
    for(const row of rows){
     const bound=p.meta.lines.find(l=>l.id===row.id),spec=buyerClarificationSpecForRow(row),extracted=parseJson<{sourceVersion?:string}>(row.extractedJson,{});
     if(!bound||row.lineNo!==bound.lineNo||row.description!==bound.description||row.quantity!==bound.quantity||row.unit!==bound.unit||extracted.sourceVersion!==p.meta.sourceVersion||!spec){valid=false;break;}
     const adds=[] as Array<BuyerClarificationAnswer&{key:string}>;
     for(const a of answers.filter(x=>x.lineId===row.id)){
      const field=INDUSTRIAL_SCHEMAS[spec.category].find(f=>f.required&&f.label===a.label&&f.key!=="quantity"&&f.key!=="unit");
      if(!field||!bound.fields.includes(a.label)){valid=false;break;}
      if(spec.attributes[field.key]){
       if(spec.attributes[field.key]===a.value&&spec.attributeProvenance?.[field.key]?.source==="CUSTOMER_STATED")continue;
       valid=false;break;
      }
      adds.push({...a,key:field.key});
     }
     if(!valid)break;
     if(adds.length){
      const attributes={...spec.attributes},provenance={...spec.attributeProvenance};
      for(const a of adds){attributes[a.key]=a.value;provenance[a.key]={source:"CUSTOMER_STATED",ref:eventId};}
      const next=buildIndustrialSpec(spec.category,attributes,{source:spec.source,confidence:spec.confidence,attributeProvenance:provenance});
      if(adds.some(a=>next.attributes[a.key]!==a.value)){valid=false;break;}
      changes.push({row,spec:next,answers:adds});
     }
    }
    if(valid&&changes.length){
     for(const {row,spec,answers:adds} of changes){
      const originalExtract=parseJson<Record<string,unknown>>(row.extractedJson,{});
      const previous=Array.isArray(originalExtract.buyerClarifications)?originalExtract.buyerClarifications:[];
      const columns:Prisma.EnquiryItemUpdateManyMutationInput={};
      for(const a of adds){
       if(a.key==="grade"&&!row.grade)columns.grade=a.value;
       if(a.key==="schedule"&&!row.schedule)columns.schedule=a.value;
       if(a.key==="standard"&&!row.standard)columns.standard=a.value;
      }
      const r=await tx.enquiryItem.updateMany({where:{organizationId:org,enquiryId,id:row.id,updatedAt:row.updatedAt},data:{...columns,category:row.category??spec.category,industrialSpecJson:JSON.stringify(spec),extractedJson:JSON.stringify({...originalExtract,buyerClarifications:[...previous,{receiptId:eventId,sourceMessageId:message.id,fields:adds.map(({key,label,value,literal})=>({key,label,value,literal}))}]}),missingFields:JSON.stringify(spec.missingRequired),inventoryStatus:"UNCHECKED",quantityFromStock:0,quantityToSource:0,inventoryCheckedAt:null,stockIsStale:false,stockMatchStatus:null,matchedProductId:null,matchedStockJson:null,sourcingStatus:"NOT_STARTED",approvedOfferId:null}});
      if(r.count!==1)throw Error("BUYER_CLARIFICATION_ROW_CHANGED");
      receipt.changes.push(...adds);
      // Historical research remains retained but can no longer qualify the
      // changed demand. New research is required for the amended fields.
      const staleCandidates=await tx.sourcingCandidateEvidence.findMany({where:{organizationId:org,enquiryId,enquiryItemId:row.id,qualified:true},select:{id:true,qualified:true,reason:true}});
      const staleDiscovery=await tx.sourcingDiscoveryLine.findFirst({where:{organizationId:org,enquiryId,enquiryItemId:row.id},select:{id:true,status:true,resultJson:true,completedAt:true}});
      await tx.sourcingEvent.create({data:{organizationId:org,enquiryId,type:"NATIVE_BUYER_CLARIFICATION_INVALIDATED_EVIDENCE",payloadJson:JSON.stringify({receiptId:eventId,lineId:row.id,priorCandidates:staleCandidates,priorDiscovery:staleDiscovery})}});
      await tx.sourcingCandidateEvidence.updateMany({where:{organizationId:org,enquiryId,enquiryItemId:row.id,qualified:true},data:{qualified:false,reason:"Buyer clarification superseded prior demand specification"}});
      await tx.sourcingDiscoveryLine.updateMany({where:{organizationId:org,enquiryId,enquiryItemId:row.id},data:{status:"PENDING",completedAt:null,resultJson:"{}"}});
     }
     await tx.sourcingOutreachPlan.updateMany({where:{organizationId:org,enquiryId,status:"COLLECTING"},data:{status:"SUPERSEDED"}});
     await tx.sourcingAllocationPlan.updateMany({where:{organizationId:org,enquiryId,status:"CANDIDATE"},data:{status:"INVALIDATED",invalidatedAt:new Date(),invalidatedReason:"Buyer clarification amended source specification"}});
     const shortlistKey="procurement.case.shortlist.v1:"+hash([org,enquiryId,p.meta.sourceVersion]);
     const oldSelection=await tx.appSetting.findFirst({where:{organizationId:org,key:shortlistKey}});
     if(oldSelection)await tx.appSetting.update({where:{organizationId_key:{organizationId:org,key:shortlistKey}},data:{key:"procurement.case.shortlist.superseded:"+hash([oldSelection.value,eventId])}});
     const nextState={...state,stock:false,researched:false,uncheckedRows:await tx.enquiryItem.count({where:{organizationId:org,enquiryId,retiredAt:null,inventoryStatus:"UNCHECKED"}}),lastCode:"BUYER_CLARIFICATION_APPLIED"};
     delete nextState.ranked;delete nextState.pricedStock;delete nextState.probe;delete nextState.retryTools;
     const nextOwn:Record<string,unknown>={...own,revision:Number(own.revision)+1,last:"BUYER_CLARIFICATION_APPLIED"};delete nextOwn.lastProof;delete nextOwn.eventFingerprint;
     await tx.appSetting.update({where:{organizationId_key:{organizationId:org,key:stateRow.key}},data:{value:JSON.stringify(nextState)}});
     await tx.appSetting.update({where:{organizationId_key:{organizationId:org,key:ownRow.key}},data:{value:JSON.stringify(nextOwn)}});
     receipt.status="MATCHED";receipt.reason="Exact authored requested fields accepted; revalidate changed rows only.";
    }else receipt.reason=valid?"No additional requested field was established.":"Reply altered or contradicted the current pinned source.";
   }else receipt.reason="Commercial effects or approval drafts already exist; amendment requires reconciliation.";
  }
  const linked=await tx.message.updateMany({where:{organizationId:org,id:message.id,OR:[{enquiryId:null},{enquiryId}]},data:{enquiryId,processingStatus:receipt.status==="MATCHED"?"PROCESSED":"NEEDS_REVIEW"}});
  if(linked.count!==1)throw Error("BUYER_CLARIFICATION_SOURCE_CHANGED");
  await tx.sourcingEvent.create({data:{id:eventId,organizationId:org,enquiryId,type:"NATIVE_BUYER_CLARIFICATION_REPLY",payloadJson:JSON.stringify(receipt)}});
  if(receipt.status==="MATCHED")await enqueueJob({type:"EXTRACT_ENQUIRY",payload:{enquiryId},idempotencyKey:"procurement.buyer.clarification.reply:"+eventId},tx);
  return {handled:true,status:receipt.status,enquiryId,duplicate:false};
 },{timeout:45000});
}
type VerifiedDetail={key:string;label:string;value:string};
const answerDetail=z.object({key:z.string().min(1),label:z.string().min(1),value:z.string().min(1),literal:z.string().min(1)}).strict();
const supplemental=z.array(z.object({receiptId:id,sourceMessageId:id,fields:z.array(answerDetail).min(1)}).strict()).max(20);
function clarificationDetails(row:{extractedJson?:string|null;industrialSpecJson?:string|null}){
 const raw=parseJson<{buyerClarifications?:unknown}>(row.extractedJson??null,{});
 if(raw.buyerClarifications===undefined)return [];
 const p=supplemental.safeParse(raw.buyerClarifications),spec=parseIndustrialSpecJson(row.industrialSpecJson??null);
 if(!p.success||!spec)return null;
 const seen=new Set<string>();
 for(const stamp of p.data)for(const field of stamp.fields){
  const schema=INDUSTRIAL_SCHEMAS[spec.category].find(f=>f.key===field.key&&f.label===field.label);
  if(!schema||seen.has(field.key)||spec.attributes[field.key]!==field.value||spec.attributeProvenance?.[field.key]?.source!=="CUSTOMER_STATED"||spec.attributeProvenance[field.key].ref!==stamp.receiptId)return null;
  seen.add(field.key);
 }
 return p.data;
}
/** Rendering helper only; a commercial boundary must call the authoritative
 * reader below and reject null before using this projection. */
export function buyerClarificationDetailsFromRow(row:{extractedJson?:string|null;industrialSpecJson?:string|null}):VerifiedDetail[]|null{
 const stamps=clarificationDetails(row);return stamps?.flatMap(s=>s.fields.map(({key,label,value})=>({key,label,value})))??null;
}
export async function readVerifiedBuyerClarificationDetails(tx:Tx,org:string,enquiryId:string,rowId:string):Promise<VerifiedDetail[]|null>{
 if(org!==await requireTenantId())return null;
 const row=await tx.enquiryItem.findFirst({where:{organizationId:org,enquiryId,id:rowId,retiredAt:null}});
 if(!row)return null;
 const stamps=clarificationDetails(row);if(stamps===null)return null;if(!stamps.length)return [];
 const original=parseJson<{sourceId?:string;sourceVersion?:string}>(row.extractedJson,{});
 if(!original.sourceId||!original.sourceVersion||!row.sourceKey?.startsWith("responses:"+original.sourceId+":"))return null;
 const scope=await caseRequestSource(tx,org,{enquiryId,jobId:"",workerId:"",attempt:0});
 if(!scope.data||scope.version!==original.sourceVersion||scope.data.sourceId!==original.sourceId||scope.data.triage!=="DEMAND")return null;
 for(const stamp of stamps){
  const e=await tx.sourcingEvent.findFirst({where:{organizationId:org,enquiryId,id:stamp.receiptId,type:"NATIVE_BUYER_CLARIFICATION_REPLY"}});
  const r=parseJson<{version?:number;status?:string;enquiryId?:string;sourceId?:string;sourceVersion?:string;outboundId?:string;permissionGeneration?:string;sourceMessageId?:string;mailboxConnectionId?:string;mailboxAddress?:string;provider?:string;providerNativeReplyId?:string;providerThreadId?:string;packetDigest?:string;signedMimeDigest?:string;bodyDigest?:string;sender?:string;changes?:Array<BuyerClarificationAnswer&{key?:string}>}>(e?.payloadJson??null,{});
  if(!e||r.version!==1||r.status!=="MATCHED"||r.enquiryId!==enquiryId||r.sourceId!==original.sourceId||r.sourceVersion!==original.sourceVersion||r.sourceMessageId!==stamp.sourceMessageId||!r.mailboxConnectionId||!r.provider||!r.providerNativeReplyId||receiptKey(org,r.mailboxConnectionId,r.provider,r.providerNativeReplyId)!==stamp.receiptId||!r.outboundId||!r.sender||!hex.safeParse(r.signedMimeDigest).success||!hex.safeParse(r.packetDigest).success||!Array.isArray(r.changes))return null;
  const [parent,m]=await Promise.all([
   tx.outboundMessage.findFirst({where:{organizationId:org,id:r.outboundId,relatedType:"Enquiry",relatedId:enquiryId,kind:"BUYER_CLARIFICATION",status:"SENT",recipient:{equals:r.sender,mode:"insensitive"}}}),
   tx.message.findFirst({where:{organizationId:org,enquiryId,id:stamp.sourceMessageId,channel:"EMAIL",direction:"INBOUND",fromAddress:{equals:r.sender,mode:"insensitive"},bodyRetained:true}})
  ]);
  const p=parent&&requestMetadata(parent.metadataJson),meta=parseJson<{parkedProcurementReceipt?:{packetDigest?:string;packetComplete?:boolean;relatedEnquiryId?:string;reason?:string;connectionId?:string;mailboxAddress?:string;provider?:string;providerThreadId?:string;nativeId?:string};bodyTruncated?:boolean;attachmentFetchIncomplete?:boolean}>(m?.rawMeta??null,{});
  if(!parent||!p||p.meta.sourceVersion!==original.sourceVersion||p.meta.sourceId!==original.sourceId||p.meta.permissionGeneration!==r.permissionGeneration||p.sender.toLowerCase()!==r.mailboxAddress||parent.providerThreadId!==r.providerThreadId||!m||m.body===null||m.bodyHash!==createHash("sha256").update(m.body).digest("hex")||hash(m.body)!==r.bodyDigest||!meta.parkedProcurementReceipt||meta.parkedProcurementReceipt.packetDigest!==r.packetDigest||!meta.parkedProcurementReceipt.packetComplete||meta.parkedProcurementReceipt.relatedEnquiryId!==enquiryId||meta.parkedProcurementReceipt.reason!==linkedReason||meta.parkedProcurementReceipt.connectionId!==r.mailboxConnectionId||meta.parkedProcurementReceipt.mailboxAddress?.toLowerCase()!==r.mailboxAddress||meta.parkedProcurementReceipt.provider!==r.provider||meta.parkedProcurementReceipt.providerThreadId!==r.providerThreadId||meta.parkedProcurementReceipt.nativeId!==r.providerNativeReplyId||meta.bodyTruncated||meta.attachmentFetchIncomplete)return null;
  const bound=p.meta.lines.find(x=>x.id===rowId);
  if(!bound||bound.description!==row.description||bound.lineNo!==row.lineNo||bound.quantity!==row.quantity||bound.unit!==row.unit)return null;
  const literal=parseBuyerClarificationAnswers(m.body,p.meta.lines);
  if(!literal||stamp.fields.some(f=>!literal.some(a=>a.lineId===rowId&&a.label===f.label&&a.value===f.value&&a.literal===f.literal)||!r.changes!.some(a=>a.lineId===rowId&&a.key===f.key&&a.label===f.label&&a.value===f.value&&a.literal===f.literal)))return null;
 }
 return buyerClarificationDetailsFromRow(row);
}
