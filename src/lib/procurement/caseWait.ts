import {createHash} from "node:crypto";
import type {Prisma} from "@prisma/client";
export type WaitProof={dependencyId:string;wakeOn:"WAREHOUSE_JOB_DUE"|"SUPPLIER_REPLY_RECEIVED"|"SUPPLIER_FOLLOWUP_DUE"|"OWNER_DECISION_RECORDED"|"CUSTOMER_ACCEPTANCE_RECEIVED";dueAt?:string};
const hash=(s:string)=>createHash("sha256").update(s).digest("hex");
export async function caseWaitProofs(tx:Prisma.TransactionClient,tenant:string,enquiry:string,version:string,probe:unknown,reminders:readonly {requestId:string;dueAt:string;digest:string}[]=[]):Promise<WaitProof[]>{
 const out:WaitProof[]=[];const add=(wakeOn:WaitProof["wakeOn"],id:string,due?:Date)=>out.push({dependencyId:"dep_"+hash(JSON.stringify([tenant,enquiry,version,wakeOn,id,due?.toISOString()])).slice(0,24),wakeOn,...(due?{dueAt:due.toISOString()}:{})});
 const p=probe as {round?:number;cursor?:string}|null;if(p&&Number.isSafeInteger(p.round)&&typeof p.cursor==="string"){const k="procurement.stock.recheck:"+hash([enquiry,version,p.round,p.cursor].join("|"));const job=await tx.backgroundJob.findFirst({where:{organizationId:tenant,idempotencyKey:k,type:"PROCUREMENT_STOCK_RECHECK",status:"QUEUED"},select:{id:true,runAfter:true}});if(job)add("WAREHOUSE_JOB_DUE",job.id,job.runAfter)}
 const approvals=await tx.approval.findMany({where:{organizationId:tenant,enquiryId:enquiry,type:{in:["CUSTOMER_QUOTATION","SUPPLIER_PO"]},status:"PENDING",invalidatedAt:null,contentHash:{not:null},boundRecipient:{not:null}},select:{id:true,contentHash:true},orderBy:{id:"asc"},take:4});for(const a of approvals)add("OWNER_DECISION_RECORDED",a.id+":"+a.contentHash);
 const latest=await tx.sourcingMessage.findFirst({where:{organizationId:tenant,enquiryId:enquiry,kind:{in:["RFQ_INITIAL","NEGOTIATION"]},status:"SENT",providerMessageId:{not:null},threadId:{not:null},sentAt:{not:null}},select:{id:true,sentAt:true},orderBy:[{sentAt:"desc"},{id:"asc"}]});
 if(latest?.sentAt){const reply=await tx.sourcingMessage.findFirst({where:{organizationId:tenant,enquiryId:enquiry,kind:"PROCUREMENT_AGENT_REPLY",status:"RECEIVED",receivedAt:{gte:latest.sentAt}},select:{id:true}});if(!reply&&!approvals.length)add("SUPPLIER_REPLY_RECEIVED",latest.id)}
 if(!approvals.length)for(const r of reminders){const due=new Date(r.dueAt);if(Number.isFinite(+due)&&+due>Date.now())add("SUPPLIER_FOLLOWUP_DUE",r.requestId+":"+r.digest,due);}
 const q=await tx.customerQuotation.findFirst({where:{organizationId:tenant,enquiryId:enquiry,status:"SENT",providerMessageId:{not:null},sentAt:{not:null}},select:{id:true,version:true,sentAt:true},orderBy:{version:"desc"}});if(q?.sentAt&&!approvals.length){const b=await tx.sourcingMessage.findFirst({where:{organizationId:tenant,enquiryId:enquiry,kind:"PROCUREMENT_AGENT_BUYER",status:"RECEIVED",receivedAt:{gte:q.sentAt}},select:{id:true}});if(!b)add("CUSTOMER_ACCEPTANCE_RECEIVED",q.id+":"+q.version)}
 return out;
}
// Once a bound owner approval for a supplier purchase order is pending and the only
// remaining case operations are re-reads of the unchanged buyer request, the case has no
// autonomous work left: the next step is the owner's decision. Withdraw those re-reads and
// expose the gate so the runtime parks as WAITING on the listed owner dependency instead of
// letting the planner re-read until the call budget is exhausted. Any other offered
// operation (buyer, supplier, write or outbound work) leaves the frame untouched.
export function parkForPendingOwnerDecision(f:{operations:{spec:{name:string};effect:string}[];waits?:WaitProof[];facts:Record<string,unknown>},pendingSupplierPurchaseApprovals:number):boolean{
 const owner=(f.waits??[]).filter(d=>d.wakeOn==="OWNER_DECISION_RECORDED");
 if(pendingSupplierPurchaseApprovals<1)return false;
 if(!owner.length||!f.operations.length||!f.operations.every(o=>o.effect==="read"&&o.spec.name==="read_request"))return false;
 f.operations=[];f.facts={...f.facts,pendingOwnerApproval:{status:"PENDING",next:"WAIT_FOR_OWNER_DECISION",dependencies:owner.map(d=>d.dependencyId)}};
 return true;
}


// A committed buyer-derived revision has reached a real pending owner decision.
// Require its exact current signed buyer event, review, immutable quotation and
// approval. This projects a wait only; never approves or clears a safety hold.
export async function parkForVerifiedCounterRevision(tx:Prisma.TransactionClient,tenant:string,enquiry:string,version:string,f:Parameters<typeof parkForPendingOwnerDecision>[0],receipt:{event:string;version:string;action:string;code:string;ok:boolean;refs:string[]}|undefined){
 if(!receipt?.ok||receipt.action!=="prepare_counteroffer_revision"||receipt.code!=="COUNTEROFFER_REVISION_AWAITING_APPROVAL"||receipt.refs.length!==3||!f.operations.every(o=>o.effect==="read"&&o.spec.name==="read_request"))return false;
 const [reviewId,quoteId,approvalId]=receipt.refs;
 const [event,review,q,a,marker]=await Promise.all([
  tx.sourcingMessage.findFirst({where:{organizationId:tenant,enquiryId:enquiry,id:receipt.event,kind:"PROCUREMENT_AGENT_BUYER",status:"RECEIVED",mailboxRole:"SALES"}}),
  tx.customerAcceptanceReview.findFirst({where:{organizationId:tenant,id:reviewId,status:"REVISION_AWAITING_APPROVAL",mailboxRole:"SALES"}}),
  tx.customerQuotation.findFirst({where:{organizationId:tenant,enquiryId:enquiry,id:quoteId,status:"AWAITING_APPROVAL",sentAt:null}}),
  tx.approval.findFirst({where:{organizationId:tenant,enquiryId:enquiry,id:approvalId,entityId:quoteId,entityType:"CustomerQuotation",type:"CUSTOMER_QUOTATION",status:"PENDING",invalidatedAt:null,contentHash:{not:null},boundMailboxRole:"SALES",boundRecipient:{not:null}}}),
  tx.appSetting.findFirst({where:{organizationId:tenant,key:"procurement.partner.quote.v1:"+quoteId},select:{value:true}}),
 ]);
 if(!event||!review||!q||!a||!marker||a.expiresAt&&a.expiresAt<=new Date())return false;
 const source=(await import("./buyerEvent")).currentBuyerSenderProof(event);
 const {parseJson}=await import("../json");
 const revision=parseJson<{revision?:{originalId?:string;eventId?:string;sourceVersion?:string;reviewId?:string}}>(marker.value,{}).revision;
 if(!source||source.hash!==receipt.version||source.review!==reviewId||source.quote!==review.quotationId||source.version!==review.quotationVersion||source.external!==review.externalMessageId||review.fromAddress!==event.recipient||review.mailboxAddress!==event.senderAddress||revision?.eventId!==receipt.event||revision.sourceVersion!==receipt.version||revision.originalId!==source.quote||revision.reviewId!==reviewId||q.version!==source.version+1||a.documentVersion!=="v"+q.version||a.boundRecipient!==event.recipient||a.boundSender!==event.senderAddress)return false;
 const proof=(f.waits??[]).find(w=>w.wakeOn==="OWNER_DECISION_RECORDED"&&w.dependencyId==="dep_"+hash(JSON.stringify([tenant,enquiry,version,"OWNER_DECISION_RECORDED",approvalId+":"+a.contentHash,null])).slice(0,24));
 if(!proof||await(await import("./partnerQuote")).partnerQuoteBlock(tx,tenant,enquiry,quoteId))return false;
 f.operations=[];f.facts={...f.facts,pendingOwnerApproval:{status:"PENDING",next:"WAIT_FOR_OWNER_DECISION",dependencies:[proof.dependencyId]}};
 // The planner's zero-action branch selects the exact revision owner's proof.
 f.waits=[proof];return true;
}
