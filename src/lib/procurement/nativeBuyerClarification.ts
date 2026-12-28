import {createHash} from "node:crypto";
import type {Prisma} from "@prisma/client";
import {db} from "../db";
import {requireTenantId} from "../tenant";
import {parseJson} from "../json";
import {buyerClarificationFieldsForRow} from "./nativeBuyerClarificationReply";

import {readBuyerClarificationPermission} from "./buyerClarificationPermission";
import {readCurrentNativeBuyerRecipient} from "./nativeBuyerRecipient";
import {caseRequestSource} from "./responsesAgent";
import {isActiveV2Case} from "./activeCaseOwnership";
import {lockCommercialEnquiry} from "../commercial/enquiryLock";
import {sendOutboundOnce} from "../outbound/messages";
import {deliverThroughTransport,isRecordingTransport} from "../unattended/transport";
import {verifyOutboundDraft,outboundGovernorDigest} from "../unattended/outboundGovernor";
import {nativeOutboundReviewer,nativeOutboundReviewerTag} from "./nativeOutboundGovernor";
type Tx=Prisma.TransactionClient;
type Job={enquiryId:string;jobId:string;workerId:string;attempt:number};
type Line={id:string;lineNo:number;description:string;quantity:number|null;unit:string|null;fields:string[]};
type Receipt={version:1;sourceId:string;sourceVersion:string;permissionGeneration:string;expiresAt:string;lines:Line[]};
const hash=(v:unknown)=>createHash("sha256").update(JSON.stringify(v)).digest("hex");
const op=(id:string)=>"native-buyer-clarification:"+id;
const no=(code:string)=>({ok:false,code,recordIds:[] as string[]});
/** A verified authored row + current unknown stock + genuine missing industrial fields.
 * Similar catalogue stock is never treated as a match; optional attributes are not requested. */
export async function buyerClarificationSnapshot(tx:Tx,org:string,enquiryId:string,sourceId:string,version:string){
 const p=await readBuyerClarificationPermission(tx,org);
 if(!p||!await isActiveV2Case(tx,org,enquiryId))return null;
 const existing=await tx.outboundMessage.findFirst({where:{organizationId:org,operationKey:op(enquiryId)}});
 if(existing){const message=await tx.sourcingMessage.findFirst({where:{organizationId:org,enquiryId,kind:"BUYER_CLARIFICATION",outboundMessageId:existing.id,status:"BUYER_CLARIFICATION_PENDING"}});const c=message&&existing.status==="PENDING"&&existing.attempts===0?await current(tx,{org,enquiryId,outboundId:existing.id,messageId:message.id}):null;if(!c||c.r.sourceId!==sourceId||c.r.sourceVersion!==version)return null;return {recipient:c.out.recipient,p,lines:c.r.lines,snapshot:hash([sourceId,version,p.generation,c.out.recipient,c.r.lines]),pendingMessageId:message!.id};}
 const s=await caseRequestSource(tx,org,{enquiryId,jobId:"",workerId:"",attempt:0});
 if(!s.data||s.version!==version||s.data.sourceId!==sourceId||s.data.triage!=="DEMAND"||s.data.readOnlyHeldReplay||s.data.repairResearchOnly||!s.data.allowCommercialData)return null;
 const recipient=await readCurrentNativeBuyerRecipient(tx,org,enquiryId,sourceId);if(!recipient||recipient===p.mailboxAddress)return null;
 // Never amend an already issued quotation or order. Fully authorized unrelated lines can still be researched.
 if(await tx.customerQuotation.count({where:{organizationId:org,enquiryId,status:{not:"SUPERSEDED"}}})||await tx.salesOrder.count({where:{organizationId:org,enquiryId}}))return null;
 const rows=await tx.enquiryItem.findMany({where:{organizationId:org,enquiryId,retiredAt:null,sourceKey:{startsWith:"responses:"+sourceId+":"}},orderBy:{lineNo:"asc"},take:81});
 if(!rows.length||rows.length>80)return null;
 const lines:Line[]=[];
 for(const r of rows){
  const e=parseJson<{sourceVersion?:string}>(r.extractedJson,{}),stock=parseJson<{sourceVersion?:string;coverage?:{status?:string}}>(r.matchedStockJson,{});
  if(e.sourceVersion!==version||stock.sourceVersion!==version||stock.coverage?.status!=="UNKNOWN"||!r.description.trim())continue;
  const fields=buyerClarificationFieldsForRow(r);
  if(fields.length&&r.description.length<=1000)lines.push({id:r.id,lineNo:r.lineNo,description:r.description,quantity:r.quantity,unit:r.unit,fields:[...new Set(fields)]});
 }
 if(!lines.length||lines.length>20)return null;
 return {recipient,p,lines,snapshot:hash([sourceId,version,p.generation,recipient,lines])};
}
export const buyerClarificationTool=(s:{snapshot:string})=>({type:"function",name:"send_buyer_clarification",description:"Ask the originally authenticated buyer once for only currently missing product facts needed to establish exact stock/specification. Server composes the grouped questions from verified rows. Never substitutes supplier evidence for buyer requirements or sends commitments.",strict:true,parameters:{type:"object",properties:{snapshot:{type:"string",enum:[s.snapshot]}},required:["snapshot"],additionalProperties:false}});
function bodyFor(lines:Line[]){return ["Dear Customer,","","To confirm the exact items requested, could you please clarify the following details?","",...lines.flatMap(l=>["Line "+l.lineNo+": "+l.description,...l.fields.map(f=>"Line "+l.lineNo+" | "+f+": [please confirm]"),""]),"Please reply to this email using the line and field labels above, one answer per line. Thank you.","Procurement Team"].join("\n");}
export async function queueBuyerClarification(tx:Tx,org:string,j:Job,sourceId:string,version:string,args:Record<string,unknown>){
 const s=await buyerClarificationSnapshot(tx,org,j.enquiryId,sourceId,version);if(!s||Object.keys(args).length!==1||args.snapshot!==s.snapshot)return no("BUYER_CLARIFICATION_SCOPE_CHANGED");
 if("pendingMessageId" in s&&s.pendingMessageId)return {ok:true,code:"BUYER_CLARIFICATION_QUEUED",recordIds:[s.pendingMessageId]};
 const token=hash([org,j.enquiryId,sourceId,version,s.snapshot]).slice(0,32),subject="Clarification needed for your quotation request [ARGUS-CLARIFY:"+token+"]",body=bodyFor(s.lines),operationKey=op(j.enquiryId);
 const receipt:Receipt={version:1,sourceId,sourceVersion:version,permissionGeneration:s.p.generation,expiresAt:new Date(Date.now()+s.p.replyDeadlineHours*3600000).toISOString(),lines:s.lines};
 const metadata={buyerClarification:receipt,senderAddress:s.p.mailboxAddress,mailboxRole:"SALES"};
 const out=await tx.outboundMessage.create({data:{organizationId:org,operationKey,kind:"BUYER_CLARIFICATION",channel:"EMAIL",recipient:s.recipient,subject,body,relatedType:"Enquiry",relatedId:j.enquiryId,status:"PENDING",maxAttempts:1,metadataJson:JSON.stringify(metadata)}});
 const message=await tx.sourcingMessage.create({data:{organizationId:org,enquiryId:j.enquiryId,kind:"BUYER_CLARIFICATION",operationKey,status:"BUYER_CLARIFICATION_PENDING",recipient:s.recipient,subject,body,mailboxRole:"SALES",senderAddress:s.p.mailboxAddress,outboundMessageId:out.id,decisionJson:JSON.stringify(metadata)}});
 return {ok:true,code:"BUYER_CLARIFICATION_QUEUED",recordIds:[message.id]};
}
export type BuyerClarificationProviderScope={org:string;enquiryId:string;outboundId:string;messageId:string};
async function current(tx:Tx,x:BuyerClarificationProviderScope){
 const [out,msg,p]=await Promise.all([tx.outboundMessage.findFirst({where:{organizationId:x.org,id:x.outboundId,kind:"BUYER_CLARIFICATION",operationKey:op(x.enquiryId),relatedType:"Enquiry",relatedId:x.enquiryId}}),tx.sourcingMessage.findFirst({where:{organizationId:x.org,enquiryId:x.enquiryId,id:x.messageId,kind:"BUYER_CLARIFICATION",operationKey:op(x.enquiryId),outboundMessageId:x.outboundId}}),readBuyerClarificationPermission(tx,x.org)]);
 const meta=parseJson<{buyerClarification?:Receipt;senderAddress?:string;mailboxRole?:string}>(out?.metadataJson??null,{}),r=meta.buyerClarification;
 if(!p||!out||!msg||!r||r.version!==1||r.permissionGeneration!==p.generation||Date.parse(r.expiresAt)<=Date.now()||meta.senderAddress!==p.mailboxAddress||meta.mailboxRole!=="SALES"||msg.senderAddress!==p.mailboxAddress||msg.mailboxRole!=="SALES"||out.recipient!==msg.recipient||out.subject!==msg.subject||out.body!==msg.body||out.body!==bodyFor(r.lines)||!await isActiveV2Case(tx,x.org,x.enquiryId))return null;
 const src=await caseRequestSource(tx,x.org,{enquiryId:x.enquiryId,jobId:"",workerId:"",attempt:0});
 if(!src.data||src.version!==r.sourceVersion||src.data.sourceId!==r.sourceId||src.data.triage!=="DEMAND"||src.data.readOnlyHeldReplay||await readCurrentNativeBuyerRecipient(tx,x.org,x.enquiryId,r.sourceId)!==out.recipient)return null;
 const rows=await tx.enquiryItem.findMany({where:{organizationId:x.org,enquiryId:x.enquiryId,id:{in:r.lines.map(l=>l.id)},retiredAt:null}});
 if(rows.length!==r.lines.length||r.lines.some(l=>!rows.some(row=>row.id===l.id&&row.lineNo===l.lineNo&&row.description===l.description&&row.quantity===l.quantity&&row.unit===l.unit)))return null;
 return {out,msg,p,r,meta};
}
export async function verifyNativeBuyerClarificationProviderScope(x:BuyerClarificationProviderScope,to:string,from:string|null,subject:string,body:string){
 if(await requireTenantId()!==x.org)return false;
 const c=await current(db,x);if(!c||c.out.status!=="SENDING"||c.out.attempts!==1||!c.out.claimToken||!c.out.leaseExpiresAt||c.out.leaseExpiresAt<=new Date()||c.out.recipient!==to||c.p.mailboxAddress!==from||c.out.subject!==subject||c.out.body!==body)return false;
 const d=parseJson<{outboundGovernor?:{digest:string;reviewer:string;result:{ok:boolean}}}>(c.msg.decisionJson,{}).outboundGovernor;
 return d?.reviewer===nativeOutboundReviewerTag&&d.result?.ok===true&&d.digest===outboundGovernorDigest(reviewInput(c));
}
const reviewInput=(c:NonNullable<Awaited<ReturnType<typeof current>>>)=>({enquiryId:c.msg.enquiryId,kind:"BUYER_CLARIFICATION",subject:c.out.subject,body:c.out.body,html:null,attachmentHashes:[],evidence:{sourceId:c.r.sourceId,sourceVersion:c.r.sourceVersion,requestedMissingFields:c.r.lines,nonbinding:true}});
export async function dispatchBuyerClarification(org:string,enquiryId:string,messageId:string){
 const msg=await db.sourcingMessage.findFirst({where:{id:messageId,organizationId:org,enquiryId,kind:"BUYER_CLARIFICATION"}});
 if(!msg?.outboundMessageId)return no("BUYER_CLARIFICATION_SCOPE_CHANGED");
 const x={org,enquiryId,messageId,outboundId:msg.outboundMessageId},c=await current(db,x);
 if(!c||c.out.status!=="PENDING"||c.out.attempts!==0)return no("BUYER_CLARIFICATION_SCOPE_CHANGED");
 const input=reviewInput(c),verdict=await verifyOutboundDraft(input,nativeOutboundReviewer(c.msg,input));
 if(!verdict.ok)return no("BUYER_CLARIFICATION_GOVERNOR_HELD");
 const claimReview=await db.sourcingMessage.updateMany({where:{organizationId:org,id:msg.id,status:"BUYER_CLARIFICATION_PENDING",updatedAt:msg.updatedAt},data:{decisionJson:JSON.stringify({...c.meta,outboundGovernor:{digest:outboundGovernorDigest(input),reviewer:nativeOutboundReviewerTag,result:verdict}})}});
 if(claimReview.count!==1)return no("BUYER_CLARIFICATION_SCOPE_CHANGED");
 const result=await sendOutboundOnce({operationKey:c.out.operationKey,kind:c.out.kind,channel:"EMAIL",recipient:c.out.recipient,subject:c.out.subject,body:c.out.body,relatedType:"Enquiry",relatedId:enquiryId,metadata:c.meta,maxAttempts:1},async()=>{
  if(!await verifyNativeBuyerClarificationProviderScope(x,c.out.recipient,c.p.mailboxAddress,c.out.subject!,c.out.body))return {outcome:"FAILED_SAFE",error:"Buyer clarification authorization changed"};
  const sent=await deliverThroughTransport({kind:"BUYER_CLARIFICATION",mailboxRole:"SALES",nativeBuyerClarificationOperation:x,to:c.out.recipient,from:c.p.mailboxAddress,subject:c.out.subject!,text:c.out.body});
  if(sent.outcome==="SENT"&&(!sent.providerMessageId||!sent.providerThreadId||sent.simulated&&!isRecordingTransport()))return {outcome:"UNKNOWN",error:"Buyer clarification provider receipt incomplete"};
  return sent;
 });
 const o=await db.outboundMessage.findFirst({where:{id:x.outboundId,organizationId:org}});
 if(o?.status==="SENT"&&o.providerMessageId&&o.providerThreadId){await db.sourcingMessage.updateMany({where:{id:messageId,organizationId:org},data:{status:"SENT",providerMessageId:o.providerMessageId,providerThreadId:o.providerThreadId,sentAt:o.sentAt}});return {ok:true,code:"BUYER_CLARIFICATION_SENT",recordIds:[messageId]};}
 return no("BUYER_CLARIFICATION_"+result.status);
}




/** Reconcile only an authoritative, claim-settled delivery for the exact saved intent.
 * This never invokes a transport, reissues a review or widens a permission. */
export async function recoverConfirmedBuyerClarification(tx:Tx,org:string,enquiryId:string,sourceId:string,version:string,snapshot:string){
 const out=await tx.outboundMessage.findFirst({where:{organizationId:org,operationKey:op(enquiryId),kind:"BUYER_CLARIFICATION",channel:"EMAIL",relatedType:"Enquiry",relatedId:enquiryId}});
 if(!out||out.status!=="SENT"||out.attempts!==1||out.maxAttempts!==1||out.claimToken||out.leaseExpiresAt||out.reconciledAt||out.lastError||!out.providerMessageId?.trim()||!out.providerThreadId?.trim()||!out.sentAt)return null;
 const msg=await tx.sourcingMessage.findFirst({where:{organizationId:org,enquiryId,kind:"BUYER_CLARIFICATION",operationKey:op(enquiryId),outboundMessageId:out.id}});
 if(!msg||!["BUYER_CLARIFICATION_PENDING","SENT"].includes(msg.status))return null;
 const c=await current(tx,{org,enquiryId,outboundId:out.id,messageId:msg.id});
 if(!c||c.r.sourceId!==sourceId||c.r.sourceVersion!==version||snapshot!==hash([sourceId,version,c.p.generation,out.recipient,c.r.lines]))return null;
 const token=hash([org,enquiryId,sourceId,version,snapshot]).slice(0,32);
 if(out.subject!=="Clarification needed for your quotation request [ARGUS-CLARIFY:"+token+"]"||out.sentAt<out.createdAt||out.sentAt>=new Date(c.r.expiresAt))return null;
 const d=parseJson<typeof c.meta & {outboundGovernor?:{digest:string;reviewer:string;result:{ok:boolean}}}>(msg.decisionJson,{});
 if(JSON.stringify(d.buyerClarification)!==JSON.stringify(c.r)||d.senderAddress!==c.p.mailboxAddress||d.mailboxRole!=="SALES"||d.outboundGovernor?.reviewer!==nativeOutboundReviewerTag||d.outboundGovernor.result?.ok!==true||d.outboundGovernor.digest!==outboundGovernorDigest(reviewInput(c)))return null;
 if(await tx.outboundMessage.count({where:{organizationId:org,providerMessageId:out.providerMessageId,id:{not:out.id}}}))return null;
 if(msg.status==="SENT"&&(msg.providerMessageId!==out.providerMessageId||msg.providerThreadId!==out.providerThreadId||msg.sentAt?.getTime()!==out.sentAt.getTime()))return null;
 if(msg.status==="BUYER_CLARIFICATION_PENDING"){
  if(msg.providerMessageId||msg.providerThreadId||msg.sentAt)return null;
  const changed=await tx.sourcingMessage.updateMany({where:{organizationId:org,enquiryId,id:msg.id,status:"BUYER_CLARIFICATION_PENDING",updatedAt:msg.updatedAt},data:{status:"SENT",providerMessageId:out.providerMessageId,providerThreadId:out.providerThreadId,sentAt:out.sentAt}});
  if(changed.count!==1)throw Error("BUYER_CLARIFICATION_RECOVERY_CHANGED");
 }
 return msg.id;
}
/** Waiting proof does not authorize transmission. Partial authenticated evidence
 * leaves only unresolved fields pending until the original deadline. */
export async function buyerClarificationWaitState(tx:Tx,org:string,enquiryId:string,sourceVersion:string){
 const out=await tx.outboundMessage.findFirst({where:{organizationId:org,operationKey:op(enquiryId),kind:"BUYER_CLARIFICATION",relatedType:"Enquiry",relatedId:enquiryId}});if(!out)return null;
 const meta=parseJson<{buyerClarification?:Receipt}>(out.metadataJson,{}),r=meta.buyerClarification;if(!r||r.version!==1||r.sourceVersion!==sourceVersion)return null;
 if(out.status!=="SENT"||!out.providerMessageId||!out.providerThreadId||!out.sentAt)return {status:out.status,dependency:null,unresolved:[] as string[]};
 const rows=await tx.enquiryItem.findMany({where:{organizationId:org,enquiryId,id:{in:r.lines.map(l=>l.id)},retiredAt:null}});
 const unresolved=r.lines.flatMap(l=>{const row=rows.find(v=>v.id===l.id);return !row?l.fields.map(f=>"Line "+l.lineNo+" | "+f):buyerClarificationFieldsForRow(row).filter(f=>l.fields.includes(f)).map(f=>"Line "+l.lineNo+" | "+f);});
 if(!unresolved.length)return {status:"ANSWERED",dependency:null,unresolved};
 const p=await readBuyerClarificationPermission(tx,org);if(!p||p.generation!==r.permissionGeneration)return {status:"AUTHORIZATION_CHANGED",dependency:null,unresolved};
 if(Date.parse(r.expiresAt)<=Date.now())return {status:"EXPIRED",dependency:null,unresolved};
 return {status:"WAITING",dependency:{dependencyId:"dep_"+hash([org,enquiryId,sourceVersion,out.id,r.expiresAt]).slice(0,24),wakeOn:"BUYER_CLARIFICATION_RECEIVED" as const,dueAt:r.expiresAt},unresolved};
}
