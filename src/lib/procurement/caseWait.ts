import {createHash} from "node:crypto";
import type {Prisma} from "@prisma/client";
import {parseJson} from "../json";
export type WaitProof={dependencyId:string;wakeOn:"WAREHOUSE_JOB_DUE"|"SUPPLIER_REPLY_RECEIVED"|"SUPPLIER_FOLLOWUP_DUE"|"OWNER_DECISION_RECORDED"|"CUSTOMER_ACCEPTANCE_RECEIVED"|"BUYER_CLARIFICATION_RECEIVED";dueAt?:string};
/** A timestamp bound is a wake/review policy, not a rejection of late evidence or permission to send. */
export const SUPPLIER_RESPONSE_WAIT_MS=72*3600000;
export function boundedSupplierResponseDeadline(sentAt:Date,caseDeadline?:Date|null){
 const sent=sentAt.getTime(),explicit=caseDeadline?.getTime();if(!Number.isFinite(sent)||explicit!==undefined&&!Number.isFinite(explicit))throw Error("CASE_SUPPLIER_WAIT_INVALID_DEADLINE");
 return new Date(Math.min(sent+SUPPLIER_RESPONSE_WAIT_MS,explicit??Infinity));
}
const hash=(s:string)=>createHash("sha256").update(s).digest("hex");
/** One dependency per actual outstanding supplier conversation. A reply from
 * A never answers B/C merely because its timestamp follows their sends. Bind
 * current provider receipt, unique thread, pinned recipient and underlying
 * retained inbound identity; this is wait evidence only, not offer authority. */
export async function outstandingNativeSupplierRequests(tx:Prisma.TransactionClient,tenant:string,enquiry:string):Promise<string[]>{
 const latest=await tx.sourcingMessage.findMany({where:{organizationId:tenant,enquiryId:enquiry,kind:{in:["RFQ_INITIAL","RFQ_AMENDMENT","NEGOTIATION"]},status:"SENT",providerMessageId:{not:null},threadId:{not:null},sentAt:{not:null},mailboxRole:"PROCUREMENT",outboundMessageId:{not:null}},distinct:["threadId"],orderBy:[{sentAt:"desc"},{id:"asc"}],take:13});
 if(latest.length>12)throw Error("CASE_SUPPLIER_WAIT_SCOPE_TOO_LARGE");
 const outstanding:string[]=[];
 for(const request of latest){
  if(!request.threadId||!request.sentAt||!request.providerMessageId||!request.outboundMessageId||!request.senderAddress)continue;
  const thread=await tx.supplierThread.findFirst({where:{organizationId:tenant,enquiryId:enquiry,id:request.threadId,supplierEmail:request.recipient,status:{notIn:["CANCELLED","CLOSED","REJECTED","DECLINED"]}},select:{id:true,supplierId:true,correlationToken:true}});
  const ledger=await tx.outboundMessage.findFirst({where:{id:request.outboundMessageId,organizationId:tenant,operationKey:request.operationKey,kind:"SUPPLIER_RFQ",channel:"EMAIL",relatedType:"Enquiry",relatedId:enquiry,status:"SENT",recipient:request.recipient,providerMessageId:request.providerMessageId,providerThreadId:request.providerThreadId,sentAt:request.sentAt},select:{id:true}});
  if(!thread||!ledger)continue;
  const initial=request.kind!=="NEGOTIATION"?request:await tx.sourcingMessage.findFirst({where:{organizationId:tenant,enquiryId:enquiry,threadId:request.threadId,kind:{in:["RFQ_INITIAL","RFQ_AMENDMENT"]},status:"SENT",recipient:request.recipient,senderAddress:request.senderAddress,mailboxRole:"PROCUREMENT",sentAt:{lt:request.sentAt},providerMessageId:{not:null},outboundMessageId:{not:null}},orderBy:{sentAt:"desc"}});
  if(!initial?.outboundMessageId||!initial.sentAt||!await tx.outboundMessage.findFirst({where:{organizationId:tenant,id:initial.outboundMessageId,operationKey:initial.operationKey,relatedType:"Enquiry",relatedId:enquiry,kind:"SUPPLIER_RFQ",channel:"EMAIL",status:"SENT",recipient:request.recipient,providerMessageId:initial.providerMessageId,providerThreadId:initial.providerThreadId,sentAt:initial.sentAt},select:{id:true}}))continue;
  const replies=await tx.sourcingMessage.findMany({where:{organizationId:tenant,enquiryId:enquiry,threadId:request.threadId,kind:"PROCUREMENT_AGENT_REPLY",status:"RECEIVED",recipient:request.recipient,senderAddress:request.senderAddress,mailboxRole:"PROCUREMENT",receivedAt:{gt:request.sentAt}},select:{id:true,receivedAt:true,decisionJson:true},orderBy:[{receivedAt:"desc"},{id:"asc"}],take:33});
  if(replies.length>32)throw Error("CASE_SUPPLIER_WAIT_REPLY_SCOPE_TOO_LARGE");
  let answered=false;
  for(const event of replies){
   const d=parseJson<{threadId?:string;requestId?:string;replyId?:string;provider?:string;nativeId?:string;connectionId?:string;sourceVersion?:string}>(event.decisionJson,{});
   if(d.threadId!==thread.id||d.requestId!==initial.id||!d.replyId||!d.nativeId||!d.connectionId||!d.sourceVersion||! /^[a-f0-9]{64}$/.test(d.sourceVersion)||!["GMAIL","MICROSOFT365"].includes(d.provider??"")||!event.receivedAt)continue;
   const box=await tx.mailboxConnection.findFirst({where:{organizationId:tenant,id:d.connectionId,role:"PROCUREMENT",status:"CONNECTED",provider:d.provider,address:{equals:request.senderAddress,mode:"insensitive"}},select:{id:true}});if(!box)continue;
   const r=await tx.supplierEmailReply.findFirst({where:{organizationId:tenant,id:d.replyId,supplierId:thread.supplierId,provider:d.provider,fromAddress:{equals:request.recipient,mode:"insensitive"},mailboxRole:"PROCUREMENT",mailboxAddress:{equals:request.senderAddress,mode:"insensitive"},receivedAt:event.receivedAt,matchingStatus:"MATCHED",purchaseOrderId:null},select:{providerThreadId:true,inReplyTo:true,referencesHeader:true,subject:true,externalMessageId:true}});if(!r?.externalMessageId)continue;
   const refs=(r.referencesHeader??"").split(/\s+/),direct=r.inReplyTo===request.providerMessageId||refs.includes(request.providerMessageId),provider=!!request.providerThreadId&&r.providerThreadId===request.providerThreadId;
   // Native reply capture's requestId always names the initial RFQ. A later
   // negotiation needs the actual provider conversation/parent, not simply a
   // newly received event carrying that same initial ID. Explicit reference to
   // the old initial alone is not evidence of answering the latest negotiation.
   const staleParent=request.kind==="NEGOTIATION"&&!!initial.providerMessageId&&r.inReplyTo===initial.providerMessageId&&!direct;
   const token=request.kind==="RFQ_INITIAL"&&!!thread.correlationToken&&!!r.subject?.includes("[ARGUS-RFQ:"+thread.correlationToken+"]");
   if(!staleParent&&(direct||provider||token)){answered=true;break;}
  }
  if(!answered)outstanding.push(request.id);
 }
 return outstanding;
}
export async function caseWaitProofs(tx:Prisma.TransactionClient,tenant:string,enquiry:string,version:string,probe:unknown,reminders:readonly {requestId:string;dueAt:string;digest:string}[]=[],expiredSupplierRequestIds:string[]=[]):Promise<WaitProof[]>{
 const out:WaitProof[]=[];const add=(wakeOn:WaitProof["wakeOn"],id:string,due?:Date)=>out.push({dependencyId:"dep_"+hash(JSON.stringify([tenant,enquiry,version,wakeOn,id,due?.toISOString()])).slice(0,24),wakeOn,...(due?{dueAt:due.toISOString()}:{})});
 const p=probe as {round?:number;cursor?:string}|null;if(p&&Number.isSafeInteger(p.round)&&typeof p.cursor==="string"){const k="procurement.stock.recheck:"+hash([enquiry,version,p.round,p.cursor].join("|"));const job=await tx.backgroundJob.findFirst({where:{organizationId:tenant,idempotencyKey:k,type:"PROCUREMENT_STOCK_RECHECK",status:"QUEUED"},select:{id:true,runAfter:true}});if(job)add("WAREHOUSE_JOB_DUE",job.id,job.runAfter)}
 const approvals=await tx.approval.findMany({where:{organizationId:tenant,enquiryId:enquiry,type:{in:["CUSTOMER_QUOTATION","SUPPLIER_PO"]},status:"PENDING",invalidatedAt:null,contentHash:{not:null},boundRecipient:{not:null}},select:{id:true,contentHash:true},orderBy:{id:"asc"},take:4});for(const a of approvals)add("OWNER_DECISION_RECORDED",a.id+":"+a.contentHash);
 if(!approvals.length){const ids=await outstandingNativeSupplierRequests(tx,tenant,enquiry),enq=await tx.enquiry.findFirst({where:{organizationId:tenant,id:enquiry,archivedAt:null},select:{responseDeadline:true}}),now=Date.now();
  for(const request of await tx.sourcingMessage.findMany({where:{organizationId:tenant,enquiryId:enquiry,id:{in:ids},status:"SENT",sentAt:{not:null}},select:{id:true,sentAt:true}})){const deadline=boundedSupplierResponseDeadline(request.sentAt!,enq?.responseDeadline);if(+deadline<=now)expiredSupplierRequestIds.push(request.id);else add("SUPPLIER_REPLY_RECEIVED",request.id,deadline);}
 }
 if(!approvals.length){
  const prelim=await tx.sourcingMessage.findMany({where:{organizationId:tenant,enquiryId:enquiry,kind:"CLARIFICATION",threadId:null,status:"SENT",providerMessageId:{not:null},sentAt:{not:null},decisionJson:{contains:'"preliminaryOptions":true'}},take:12});
  const evidence=await tx.sourcingEvent.findMany({where:{organizationId:tenant,enquiryId:enquiry,type:"NATIVE_PRELIMINARY_REPLY_SOURCE"},select:{payloadJson:true},take:33});
  const matched=new Set(evidence.flatMap(r=>{try{const v=JSON.parse(r.payloadJson);return v.sourceVersion===version&&typeof v.parentId==="string"?[v.parentId]:[];}catch{return []}}));
  const enq=await tx.enquiry.findFirst({where:{organizationId:tenant,id:enquiry,archivedAt:null},select:{responseDeadline:true}}),now=Date.now();
  for(const r of prelim)if(!matched.has(r.id)&&(await (await import("./nativePreliminaryOptions")).sentPreliminaryParent(tx,tenant,r))?.grant.sourceVersion===version){const deadline=boundedSupplierResponseDeadline(r.sentAt!,enq?.responseDeadline);if(+deadline<=now)expiredSupplierRequestIds.push(r.id);else add("SUPPLIER_REPLY_RECEIVED",r.id,deadline);}
 }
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

/** A real, exactly parented successor may discharge an old incomplete packet.
 * This is a read-only park proof; it does not change or promote any offer. */
async function clarificationSentProof(tx:Prisma.TransactionClient,org:string,enquiry:string,original:{id:string;kind:string;decisionJson:string},history:readonly {event:string;version:string;action:string;code:string;ok:boolean;refs:string[]}[]){
 const d=parseJson<{sourceVersion?:string;threadId?:string;replyId?:string;requestId?:string}>(original.decisionJson,{});
 if(original.kind!=="PROCUREMENT_AGENT_REPLY"||!d.sourceVersion||!d.threadId||!d.replyId||!d.requestId)return null;
 const receipt=history.find(h=>h.event===original.id&&h.version===d.sourceVersion&&h.action==="ask_supplier_clarification"&&h.ok&&h.code==="NONBINDING_SUPPLIER_CLARIFICATION_RECORDED"&&h.refs.length===1);if(!receipt)return null;
 const sent=await tx.sourcingMessage.findFirst({where:{organizationId:org,enquiryId:enquiry,id:receipt.refs[0],threadId:d.threadId,kind:"NEGOTIATION",status:"SENT",providerMessageId:{not:null},providerThreadId:{not:null},sentAt:{not:null},outboundMessageId:{not:null},mailboxRole:"PROCUREMENT"}});if(!sent?.sentAt||!sent.providerMessageId||!sent.providerThreadId||!sent.outboundMessageId||!sent.senderAddress)return null;
 const proof=parseJson<{agentEventId?:string;nativeClarification?:{eventId?:string;sourceVersion?:string;initialId?:string};quotedLineNos?:number[]}>(sent.decisionJson,{});
 if(proof.agentEventId!==original.id||proof.nativeClarification?.eventId!==original.id||proof.nativeClarification.sourceVersion!==d.sourceVersion||proof.nativeClarification.initialId!==d.requestId||!proof.quotedLineNos?.length)return null;
 const ledger=await tx.outboundMessage.findFirst({where:{organizationId:org,id:sent.outboundMessageId,operationKey:sent.operationKey,relatedType:"Enquiry",relatedId:enquiry,kind:"SUPPLIER_RFQ",status:"SENT",providerMessageId:sent.providerMessageId,providerThreadId:sent.providerThreadId,sentAt:sent.sentAt,recipient:sent.recipient},select:{id:true}});if(!ledger)return null;
 const thread=await tx.supplierThread.findFirst({where:{organizationId:org,enquiryId:enquiry,id:d.threadId,supplierEmail:sent.recipient},select:{supplierId:true,lines:{select:{lineNo:true,enquiryItemId:true}}}});if(!thread)return null;
 const required=thread.lines.filter(l=>proof.quotedLineNos!.includes(l.lineNo)).map(l=>l.enquiryItemId);if(required.length!==new Set(proof.quotedLineNos).size)return null;
 return {d:{...d,threadId:d.threadId,requestId:d.requestId},sent:{...sent,sentAt:sent.sentAt,senderAddress:sent.senderAddress,providerMessageId:sent.providerMessageId,providerThreadId:sent.providerThreadId},thread,required};
}
/** Suppress an already-sent clarification source read only after exact durable provider receipt. */
export async function clarificationSent(tx:Prisma.TransactionClient,org:string,enquiry:string,original:{id:string;kind:string;decisionJson:string},history:readonly {event:string;version:string;action:string;code:string;ok:boolean;refs:string[]}[]){return !!await clarificationSentProof(tx,org,enquiry,original,history);}
/** An exact already-issued clarification covers the entire event only when
 * every current requested line was asked about. A partial useful reply stays actionable. */
export async function clarificationCoversUnverifiedEvent(tx:Prisma.TransactionClient,org:string,enquiry:string,original:{id:string;kind:string;decisionJson:string},history:readonly {event:string;version:string;action:string;code:string;ok:boolean;refs:string[]}[],currentLineIds:readonly string[]){
 const d=parseJson<{ordinary?:boolean;proofDigest?:string;replyId?:string}>(original.decisionJson,{});if(d.ordinary!==true||d.proofDigest||!d.replyId||!currentLineIds.length)return false;
 const proof=await clarificationSentProof(tx,org,enquiry,original,history);if(!proof||proof.required.length!==currentLineIds.length||new Set(currentLineIds).size!==currentLineIds.length||currentLineIds.some(id=>!proof.required.includes(id)))return false;
 return !await tx.sourcingOfferVersion.findFirst({where:{organizationId:org,enquiryId:enquiry,threadId:proof.d.threadId,sourceReplyId:d.replyId,status:"VALID",eligible:true},select:{id:true}});
}
async function clarificationAnswered(tx:Prisma.TransactionClient,org:string,enquiry:string,original:{id:string;kind:string;decisionJson:string},sources:readonly {id:string;kind:string;decisionJson:string}[],history:readonly {event:string;version:string;action:string;code:string;ok:boolean;refs:string[]}[]){
 const proof=await clarificationSentProof(tx,org,enquiry,original,history);if(!proof)return false;const {d,sent,thread,required}=proof;
 const parent=(v:string|null|undefined)=>v?.trim().replace(/^<|>$/g,"");
 for(const s of sources){if(s.id===original.id||s.kind!=="PROCUREMENT_AGENT_REPLY")continue;const e=parseJson<{sourceVersion?:string;threadId?:string;requestId?:string;replyId?:string;provider?:string;connectionId?:string}>(s.decisionJson,{});if(!e.sourceVersion||e.threadId!==d.threadId||e.requestId!==d.requestId||!e.replyId||!e.provider||!e.connectionId)continue;
  const h=history.find(h=>h.event===s.id&&h.version===e.sourceVersion&&h.ok&&["record_supplier_offers","record_verified_supplier_offers"].includes(h.action)&&h.refs.length);if(!h)continue;
  const box=await tx.mailboxConnection.findFirst({where:{organizationId:org,id:e.connectionId,role:"PROCUREMENT",status:"CONNECTED",provider:e.provider,address:{equals:sent.senderAddress,mode:"insensitive"}},select:{id:true}});if(!box)continue;
  const reply=await tx.supplierEmailReply.findFirst({where:{organizationId:org,id:e.replyId,supplierId:thread.supplierId,provider:e.provider,providerThreadId:sent.providerThreadId,fromAddress:{equals:sent.recipient,mode:"insensitive"},mailboxAddress:{equals:sent.senderAddress,mode:"insensitive"},mailboxRole:"PROCUREMENT",matchingStatus:"MATCHED",receivedAt:{gt:sent.sentAt}},select:{inReplyTo:true,referencesHeader:true}});if(!reply||parent(reply.inReplyTo)!==parent(sent.providerMessageId)&&!(reply.referencesHeader??"").split(/\s+/).map(parent).includes(parent(sent.providerMessageId)))continue;
  const value=await tx.appSetting.findFirst({where:{organizationId:org,key:"procurement.reply.result:"+s.id},select:{value:true}}),saved=parseJson<{sourceVersion?:string;recordIds?:string[];unansweredLineIds?:string[]}>(value?.value??null,{});if(saved.sourceVersion!==e.sourceVersion||!saved.recordIds?.length||saved.unansweredLineIds?.some(id=>required.includes(id)))continue;
  const current=await tx.sourcingOfferVersion.findMany({where:{organizationId:org,enquiryId:enquiry,threadId:d.threadId,supplierId:thread.supplierId,sourceReplyId:e.replyId,id:{in:saved.recordIds},eligible:true,status:"VALID"},select:{enquiryItemId:true}});
  if(required.every(id=>current.some(v=>v.enquiryItemId===id)))return true;
 }
 return false;
}
/** A newly bound supplier-funded customer draft is ready for the owner's
 * decision, not another model re-read. Reprove the exact durable receipt and
 * current commercial facts; never erase a hold, approve, or remove live work. */
export async function parkForBoundCustomerQuote(
 tx:Prisma.TransactionClient,tenant:string,enquiry:string,version:string,
 f:Parameters<typeof parkForPendingOwnerDecision>[0],
 state:{held?:boolean;last:string;history:readonly {event:string;version:string;action:string;code:string;ok:boolean;refs:string[]}[]},
 sourceComplete:boolean,
){
 const receipt=state.history.at(-1);
 if(state.held||!sourceComplete||!receipt?.ok||state.last!=="CUSTOMER_DRAFT_BOUND_FOR_OWNER"||receipt.action!=="prepare_customer_quotation"||receipt.code!==state.last||receipt.refs.length!==2||!f.operations.every(o=>o.effect==="read"&&o.spec.name==="read_request"))return false;
 const supplierProgress=f.facts.supplierOfferProgress;

 const [qid,originalAid]=receipt.refs,aid=await(await import("./ownerNativeQuoteEdit")).currentOwnerQuoteApprovalId(tx,tenant,enquiry,qid,originalAid);if(!aid)return false;
 const sha=(v:unknown):v is string=>typeof v==="string"&&/^[a-f0-9]{64}$/.test(v),now=Date.now();
 const [q,a,marker,result,sources]=await Promise.all([
  tx.customerQuotation.findFirst({where:{id:qid,organizationId:tenant,enquiryId:enquiry,status:"AWAITING_APPROVAL",sentAt:null},include:{items:{orderBy:{id:"asc"}}}}),
  tx.approval.findFirst({where:{id:aid,organizationId:tenant,enquiryId:enquiry,type:"CUSTOMER_QUOTATION",entityType:"CustomerQuotation",entityId:qid,status:"PENDING",invalidatedAt:null,boundMailboxRole:"SALES"}}),
  tx.appSetting.findFirst({where:{organizationId:tenant,key:"procurement.partner.quote.v1:"+qid},select:{value:true}}),
  tx.appSetting.findFirst({where:{organizationId:tenant,key:"procurement.reply.result:"+receipt.event},select:{value:true}}),
  tx.sourcingMessage.findMany({where:{organizationId:tenant,enquiryId:enquiry,kind:{in:["PROCUREMENT_AGENT_REPLY","PROCUREMENT_AGENT_BUYER"]},status:"RECEIVED"},select:{id:true,kind:true,decisionJson:true},take:33}),
 ]);
 if(!q||!a||!marker||!result||!sha(a.contentHash)||a.documentVersion!=="v"+q.version||!a.boundRecipient||!a.boundSender||a.boundRecipient!==q.customerEmail||!q.validityDate||!a.expiresAt||a.expiresAt.valueOf()!==q.validityDate.valueOf()||a.expiresAt.valueOf()<=now||sources.length>32)return false;
 const {parseJson}=await import("../json");
 const anchor=parseJson<{org?:string;enquiryId?:string;quoteId?:string;eventId?:string;boxId?:string;buyer?:string;revision?:unknown}|null>(marker.value,null);
 const bound=parseJson<{sourceVersion?:string;boundQuote?:string;approvalId?:string}|null>(result.value,null);
 if(!anchor||anchor.org!==tenant||anchor.enquiryId!==enquiry||anchor.quoteId!==qid||anchor.eventId!==receipt.event||!anchor.boxId||anchor.buyer!==a.boundRecipient||anchor.revision||bound?.sourceVersion!==receipt.version||bound.boundQuote!==qid||bound.approvalId!==originalAid)return false;
 // Do not hide a new supplier or buyer packet even if its authorization or
 // capture failure left it with no offered operations. Every other retained
 // supplier packet must have an already successful current offer recording.
 const event=sources.find(s=>s.id===receipt.event&&s.kind==="PROCUREMENT_AGENT_REPLY");
 if(!event||parseJson<{sourceVersion?:string}>(event.decisionJson,{}).sourceVersion!==receipt.version)return false;
 const discharged=new Set<string>();
 for(const s of sources){if(s.kind!=="PROCUREMENT_AGENT_REPLY")return false;if(s.id===event.id||state.history.some(h=>h.event===s.id&&h.version===parseJson<{sourceVersion?:string}>(s.decisionJson,{}).sourceVersion&&["record_supplier_offers","record_verified_supplier_offers"].includes(h.action)&&h.ok))continue;if(!await clarificationAnswered(tx,tenant,enquiry,s,sources,state.history))return false;discharged.add(s.id);}
 if(Array.isArray(supplierProgress)&&supplierProgress.some(p=>!p||typeof p!=="object"||(("code" in p||!Array.isArray(p.pending)||p.pending.length)&&!(typeof p.eventId==="string"&&discharged.has(p.eventId)))))return false;
 if(!await tx.mailboxConnection.findFirst({where:{organizationId:tenant,id:anchor.boxId,role:"SALES",status:"CONNECTED",address:{equals:a.boundSender,mode:"insensitive"}},select:{id:true}}))return false;
 // Bind exact current document content against the original stored attachment
 // digest. The ordinary final approval/send gate independently regenerates and
 // checks the actual PDF; this read-only wait does not authorize any effect.
 const payload=parseJson<{attachmentSha256?:string}>(a.payloadJson,{});
 if(!sha(payload.attachmentSha256))return false;
 const {quotationContentHash}=await import("../commercial/approvalBinding");
 if(quotationContentHash({quotation:{...q,subtotal:Number(q.subtotal),taxAmount:Number(q.taxAmount),total:Number(q.total),internalCostTotal:q.internalCostTotal==null?null:Number(q.internalCostTotal),items:q.items.map(i=>({...i,unitPrice:i.unitPrice==null?null:Number(i.unitPrice),lineTotal:i.lineTotal==null?null:Number(i.lineTotal)}))},recipient:a.boundRecipient,sender:a.boundSender,mailboxRole:"SALES",attachmentHash:payload.attachmentSha256})!==a.contentHash)return false;
 const proof=(f.waits??[]).find(w=>w.wakeOn==="OWNER_DECISION_RECORDED"&&w.dependencyId==="dep_"+hash(JSON.stringify([tenant,enquiry,version,"OWNER_DECISION_RECORDED",aid+":"+a.contentHash,null])).slice(0,24));
 if(!proof||await(await import("./partnerQuote")).partnerQuoteBlock(tx,tenant,enquiry,qid))return false;
 f.operations=[];f.waits=[proof];f.facts={...f.facts,pendingOwnerApproval:{status:"PENDING",next:"WAIT_FOR_OWNER_DECISION",dependencies:[proof.dependencyId]}};
 return true;
}
