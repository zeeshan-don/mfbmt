import type {Prisma} from "@prisma/client";
import type {Memory,CaseJob} from "./caseActions";
import type {CaseFrame,Scope} from "./casePlanner";
import {parseJson} from "../json";

export type NewRevisionRead={id:string;version:string;thread:string;reply:string;native:string;request:string;at:Date;recipient:string;box:string;supplier:string;completeRows:boolean};
type T=Prisma.TransactionClient;
const eq=(a:string|null|undefined,b:string|null|undefined)=>!!a&&!!b&&a.trim().toLowerCase()===b.trim().toLowerCase();
// A new authenticated supplier document may reopen *reading*, not prior pricing decisions or effects.
export function revisionMatches(x:NewRevisionRead,old:{id:string;version:string;native:string;request:string;thread:string},sent:{sentAt:Date|null;providerMessageId:string|null;recipient:string;senderAddress:string|null},native:{inReplyTo:string|null;fromAddress:string;mailboxAddress:string|null;receivedAt:Date},now:number){
 return x.completeRows&&x.id!==old.id&&x.version!==old.version&&!!x.native&&x.native!==old.native&&x.request===old.request&&x.thread===old.thread&&!!sent.sentAt&&sent.sentAt.getTime()<x.at.getTime()&&x.at.getTime()<=now&&x.at.getTime()===native.receivedAt.getTime()&&!!sent.providerMessageId&&native.inReplyTo===sent.providerMessageId&&eq(x.recipient,sent.recipient)&&eq(x.recipient,native.fromAddress)&&eq(x.box,sent.senderAddress)&&eq(x.box,native.mailboxAddress);
}
export async function restrictToRevisedRead(tx:T,s:Scope,j:CaseJob,m:Memory,f:CaseFrame,candidates:NewRevisionRead[]){
 const prev=m.history.at(-1);if(m.last!=="GOVERNOR_INSUFFICIENT_EVIDENCE"||!prev||prev.ok||prev.action!=="calculate_commercial_plan"||prev.code!=="COMMERCIAL_INPUTS_INCOMPLETE"||!candidates.length)return;
 const job=await tx.backgroundJob.findFirst({where:{id:j.jobId,organizationId:s.tenant,type:"PROCUREMENT_AGENT_REPLY",status:"PROCESSING",lockedBy:j.workerId,attempts:j.attempt},select:{payloadJson:true}});
 const wake=parseJson<{enquiryId?:string;eventId?:string}>(job?.payloadJson??null,{});const x=candidates.find(c=>c.id===wake.eventId);
 if(!x||wake.enquiryId!==s.enquiry||!f.operations.some(o=>o.eventId===x.id&&o.effect==="read"&&o.spec.name==="read_supplier_reply")||m.history.some(h=>h.event===x.id&&h.version===x.version))return;
 const common={organizationId:s.tenant,enquiryId:s.enquiry,mailboxRole:"PROCUREMENT",threadId:x.thread};
 const old=await tx.sourcingMessage.findFirst({where:{...common,id:prev.event,kind:"PROCUREMENT_AGENT_REPLY",status:"RECEIVED"},select:{id:true,decisionJson:true}});
 const d=parseJson<{sourceVersion?:string;requestId?:string;nativeId?:string}>(old?.decisionJson??null,{});if(!old||d.sourceVersion!==prev.version||!d.nativeId||!d.requestId)return;
 const ack=parseJson<{sourceVersion?:string;negotiationId?:string}>((await tx.appSetting.findFirst({where:{organizationId:s.tenant,key:"procurement.reply.result:"+prev.event},select:{value:true}}))?.value??null,{});
 if(!ack.negotiationId||ack.sourceVersion!==prev.version)return;
 const sent=await tx.sourcingMessage.findFirst({where:{...common,id:ack.negotiationId,kind:"NEGOTIATION",status:"SENT",outboundMessageId:{not:null}},select:{sentAt:true,providerMessageId:true,recipient:true,senderAddress:true,decisionJson:true}});
 if(!sent||parseJson<{agentEventId?:string}>(sent.decisionJson,{}).agentEventId!==prev.event)return;
 const verified=await tx.supplier.findFirst({where:{id:x.supplier,organizationId:s.tenant,identityStatus:"VERIFIED",status:"ACTIVE",doNotContact:false,bouncedAt:null,email:{equals:x.recipient,mode:"insensitive"}},select:{id:true}});
 if(!verified){const original=await tx.sourcingMessage.findFirst({where:{...common,id:x.request,kind:{in:["RFQ_INITIAL","RFQ_AMENDMENT"]},status:"SENT"}});if(!original||!await(await import("./signedOfferAuthority")).ordinaryCaseSupplierContact(tx,{org:s.tenant,enquiryId:s.enquiry,supplierId:x.supplier,seller:x.recipient,request:original,at:x.at}))return;}
 const n=await tx.supplierEmailReply.findFirst({where:{organizationId:s.tenant,id:x.reply,supplierId:x.supplier,matchingStatus:"MATCHED",mailboxRole:"PROCUREMENT"},select:{inReplyTo:true,fromAddress:true,mailboxAddress:true,receivedAt:true}});
 if(!n||!revisionMatches(x,{id:prev.event,version:prev.version,thread:x.thread,native:d.nativeId,request:d.requestId},sent,n,Date.now()))return;
 f.events=f.events.filter(e=>e.id===x.id&&e.version===x.version&&e.lane==="supplier");f.operations=f.operations.filter(o=>o.eventId===x.id&&o.effect==="read"&&o.spec.name==="read_supplier_reply");f.waits=[];f.facts.revisedReplyReadOnly=true;
}