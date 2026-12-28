import type {Prisma} from "@prisma/client";
import {readEffectiveNativePolicyJson} from "./nativeCommercialConsent";
import {partnerAuthorityState} from "./signedOfferAuthority";
import {db} from "../db";
import {parseJson} from "../json";
import {enqueueUnattendedMessage,dispatchPendingForEnquiry} from "../unattended/planning";
import {SUPPLIER_NEGOTIATION_TERMS} from "../unattended/commercialWording";
import {currentOutreachGrant} from "./outreachGrant";
import {durableOutreachPermittedEnvironment,isDurableOutreachGrant,renewDurableNegotiationGrant,canRenewDurableNegotiationGrant} from "./durableOutreachGrant";
type Client=Prisma.TransactionClient;
type R={org:string;enquiryId:string;threadId:string;eventId:string;offerIds:string[]};
type Window={startHour:number;endHour:number;minIntervalMinutes:number;maximumAgeHours:number};
export function windowOk(raw:unknown,tz:string,now:Date){
 if(!raw||typeof raw!=="object")return null;const v=raw as Window;
 if(![v.startHour,v.endHour,v.minIntervalMinutes,v.maximumAgeHours].every(Number.isInteger)||v.startHour<0||v.endHour>24||v.startHour>=v.endHour||v.minIntervalMinutes<1||v.minIntervalMinutes>43200||v.maximumAgeHours<1||v.maximumAgeHours>168)return null;
 try{const h=Number(new Intl.DateTimeFormat("en-GB",{timeZone:tz,hour:"2-digit",hourCycle:"h23"}).format(now));return h>=v.startHour&&h<v.endHour?v:null}catch{return null}
}
export async function verifiedProposalNegotiation(c:Client,r:R,now=new Date()){
 if(!r.offerIds.length||r.offerIds.length>50||r.offerIds.length!==new Set(r.offerIds).size)return null;
 const event=await c.sourcingMessage.findFirst({where:{id:r.eventId,organizationId:r.org,enquiryId:r.enquiryId,threadId:r.threadId,kind:"PROCUREMENT_AGENT_REPLY",status:"RECEIVED"}});
 const d=parseJson<{replyId?:string;sourceVersion?:string}|null>(event?.decisionJson??null,null);
 if(!event?.receivedAt||!d?.replyId||!d.sourceVersion)return null;
 const policy=await c.sourcingPolicy.findFirst({where:{organizationId:r.org}});
 const flag=parseJson<{enabled?:boolean;allowNonbindingRfq?:boolean;allowProcurementText?:boolean;negotiationWindow?:Window}|null>(await readEffectiveNativePolicyJson(c,r.org),null);
 const org=await c.organization.findFirst({where:{id:r.org},select:{timezone:true}});
 if(!flag?.enabled||!flag.allowNonbindingRfq||!flag.allowProcurementText||policy?.commercialWorkflow!=="OWNER_APPROVAL"||!policy.outreachEnabled||!policy.followUpEnabled||!policy.negotiationEnabled||policy.pausedAt||policy.maxNegotiationRounds<1)return null;
 const window=windowOk(flag.negotiationWindow,org?.timezone??"",now);
 if(!window||event.receivedAt>now||now.getTime()-event.receivedAt.getTime()>window.maximumAgeHours*3600000)return null;
 const enq=await c.enquiry.findFirst({where:{id:r.enquiryId,organizationId:r.org,archivedAt:null},select:{publicRef:true,responseDeadline:true}});
 if(!enq||(enq.responseDeadline&&enq.responseDeadline<=now)||await c.customerQuotation.findFirst({where:{organizationId:r.org,enquiryId:r.enquiryId,status:{in:["DRAFT","AWAITING_APPROVAL","APPROVED","SENT"]}},select:{id:true}}))return null;
 const rows=await c.sourcingOfferVersion.findMany({where:{organizationId:r.org,enquiryId:r.enquiryId,threadId:r.threadId,id:{in:r.offerIds},responseStatus:"QUOTED",OR:[{status:"PROPOSED",eligible:false},{status:"VALID",eligible:true,matchStatus:"EXACT"}],sourceReplyId:d.replyId},orderBy:{enquiryItemId:"asc"}});
 if(rows.length!==r.offerIds.length)return null;
 const details=[];
 for(const o of rows){
  const proof=parseJson<{sourceVersion?:string}>(o.evidenceJson,{});
  const latest=await c.sourcingOfferVersion.findFirst({where:{organizationId:r.org,enquiryId:r.enquiryId,threadId:r.threadId,enquiryItemId:o.enquiryItemId},orderBy:{version:"desc"},select:{id:true}});
  const line=await c.supplierThreadLine.findFirst({where:{organizationId:r.org,threadId:r.threadId,enquiryItemId:o.enquiryItemId,state:{not:"REMOVED"}},select:{lineNo:true}});
  if(!line||latest?.id!==o.id||!o.unitPrice||!o.currency||proof.sourceVersion!==d.sourceVersion||o.status==="VALID"&&await partnerAuthorityState(c,o)!=="VERIFIED")return null;
  details.push(line.lineNo);
 }
 return {lineNos:details.sort((a,b)=>a-b),enq,policy,window,event};
}
type ReplyLease={jobId:string;workerId:string;attempt:number};
export async function verifiedDurableInitial(tx:Prisma.TransactionClient,r:R,event:{decisionJson:string;recipient:string;senderAddress:string|null;receivedAt:Date|null},senderAddress:string){
 const d=parseJson<{requestId?:string}>(event.decisionJson,{});
 if(!d.requestId||!event.receivedAt||event.senderAddress!==senderAddress)return null;
 const request=await tx.sourcingMessage.findFirst({where:{id:d.requestId,organizationId:r.org,enquiryId:r.enquiryId,threadId:r.threadId,kind:"RFQ_INITIAL",status:"SENT",recipient:event.recipient,senderAddress,mailboxRole:"PROCUREMENT",sentAt:{lt:event.receivedAt},providerMessageId:{not:null},providerThreadId:{not:null},outboundMessageId:{not:null}}});
 if(!request?.providerMessageId||!request.providerThreadId||!request.outboundMessageId)return null;
 const proof=parseJson<{responsesOutreachGrant?:string;providerSimulated?:boolean}>(request.decisionJson,{});
 if(!proof.responsesOutreachGrant||!isDurableOutreachGrant(proof.responsesOutreachGrant)||proof.providerSimulated!==false)return null;
 const [thread,outbound]=await Promise.all([
  tx.supplierThread.findFirst({where:{id:r.threadId,organizationId:r.org,enquiryId:r.enquiryId,supplierEmail:event.recipient,providerThreadId:request.providerThreadId,firstSentAt:{not:null}},select:{id:true}}),
  tx.outboundMessage.findFirst({where:{id:request.outboundMessageId,organizationId:r.org,operationKey:request.operationKey,kind:"SUPPLIER_RFQ",status:"SENT",recipient:event.recipient,providerMessageId:request.providerMessageId,providerThreadId:request.providerThreadId},select:{id:true}}),
 ]);
 return thread&&outbound?{requestId:request.id,grant:proof.responsesOutreachGrant}:null;
}
/** Pin only currently admissible offer IDs for the planner. Read-only; queueProposalFollowup still revalidates all authority and quotas. */
export async function negotiationEligibleOfferIds(tx:Client,r:R,senderAddress:string|null,lease:ReplyLease){
 if(!senderAddress||!r.offerIds.length)return [];
 const checked=await verifiedProposalNegotiation(tx,r);let ids=r.offerIds;
 if(!checked){ids=[];for(const id of r.offerIds)if(await verifiedProposalNegotiation(tx,{...r,offerIds:[id]}))ids.push(id);}
 if(!ids.length)return [];
 const v=checked??await verifiedProposalNegotiation(tx,{...r,offerIds:ids.slice(0,50)});if(!v)return [];
 const {event,policy,window}=v;
 const previous=await tx.sourcingMessage.findMany({where:{organizationId:r.org,enquiryId:r.enquiryId,threadId:r.threadId,kind:"NEGOTIATION"},orderBy:{round:"desc"}});
 if(previous.some(m=>parseJson<{agentEventId?:string}>(m.decisionJson,{}).agentEventId===r.eventId)||(previous[0]?.round??0)+1>policy.maxNegotiationRounds||previous.some(m=>Date.now()-m.createdAt.getTime()<window.minIntervalMinutes*60000))return [];
 const grant=await currentOutreachGrant(tx,r.org,r.enquiryId,"NEGOTIATION",event.recipient,senderAddress);
 if(!durableOutreachPermittedEnvironment())return grant?ids.slice(0,50):[];
 const prior=await verifiedDurableInitial(tx,r,event,senderAddress);if(!prior)return [];
 if(grant)return isDurableOutreachGrant(grant)?ids.slice(0,50):[];
 return await canRenewDurableNegotiationGrant(tx,{org:r.org,enquiryId:r.enquiryId,threadId:r.threadId,requestId:prior.requestId,eventId:r.eventId,...lease,recipient:event.recipient,senderAddress})?ids.slice(0,50):[];
}
export async function queueProposalFollowup(tx:Prisma.TransactionClient,r:R,correlationToken:string,senderAddress:string|null,lease?:ReplyLease){
 if(!senderAddress)return null;
 const checked=await verifiedProposalNegotiation(tx,r);if(!checked)return null;
 const {event,policy,window,enq,lineNos}=checked;
 let grant=await currentOutreachGrant(tx,r.org,r.enquiryId,"NEGOTIATION",event.recipient,senderAddress);
 const previous=await tx.sourcingMessage.findMany({where:{organizationId:r.org,enquiryId:r.enquiryId,threadId:r.threadId,kind:"NEGOTIATION"},orderBy:{round:"desc"}});
 const duplicate=previous.find(v=>parseJson<{agentEventId?:string}>(v.decisionJson,{}).agentEventId===r.eventId);
 if(duplicate)return grant?duplicate.id:null;
 if(durableOutreachPermittedEnvironment()){
  const prior=await verifiedDurableInitial(tx,r,event,senderAddress);if(!prior)return null;
  if(!grant&&lease)grant=await renewDurableNegotiationGrant(tx,{org:r.org,enquiryId:r.enquiryId,threadId:r.threadId,requestId:prior.requestId,eventId:r.eventId,jobId:lease.jobId,workerId:lease.workerId,attempt:lease.attempt,recipient:event.recipient,senderAddress});
  if(!grant||!isDurableOutreachGrant(grant))return null;
 }
 if(!grant)return null;
 const round=(previous[0]?.round??0)+1;
 if(round>policy.maxNegotiationRounds||previous.some(v=>Date.now()-v.createdAt.getTime()<window.minIntervalMinutes*60000))return null;
 const queued=await enqueueUnattendedMessage({enquiryId:r.enquiryId,threadId:r.threadId,round,kind:"NEGOTIATION",operationKey:"negotiation:"+r.enquiryId+":"+r.threadId+":round:"+round,recipient:event.recipient,subject:"Negotiation RFQ "+enq.publicRef+" - round "+round+" - [ARGUS-RFQ:"+correlationToken+"]",body:["Dear Supplier,","","Thank you for your quotation for RFQ "+enq.publicRef+".","Please review your quotation and confirm your best and final unit price.","","Lines under review: "+lineNos.join(", "),"",SUPPLIER_NEGOTIATION_TERMS,"","Please reply to this email and keep the reference in the subject.","","Regards,","Procurement"].join("\n"),policyVersion:policy.version,decision:{responsesOutreachGrant:grant,round,quotedLineNos:lineNos,basis:"supplier_review",competingLineNos:[],competingEvidence:[],targetPriceStated:false,permission:"automatic_within_policy",policyVersion:policy.version,agentEventId:r.eventId,agentOfferIds:r.offerIds}}, {client:tx,senderAddress});
 return queued.message?.id??null;
}
export const dispatchProposalFollowup=async(enquiryId:string,id:string)=>{
 const m=await db.sourcingMessage.findFirst({where:{id,enquiryId,kind:"NEGOTIATION"}});if(!m)return false;
 const grant=await currentOutreachGrant(db,m.organizationId,enquiryId,m.kind,m.recipient,m.senderAddress);if(!grant||parseJson<{responsesOutreachGrant?:string}>(m.decisionJson,{}).responsesOutreachGrant!==grant)return false;
 await dispatchPendingForEnquiry(enquiryId,{exactNegotiationMessageIds:[id]});
 const receipt=await db.sourcingMessage.findFirst({where:{id,enquiryId,kind:"NEGOTIATION",status:"SENT",outboundMessageId:{not:null},providerMessageId:{not:null}},select:{id:true,decisionJson:true}});
 return !!receipt&&(grant==="recording"||parseJson<{providerSimulated?:boolean}>(receipt.decisionJson,{}).providerSimulated===false);
};
