import {createHash} from "node:crypto";
import type {Prisma} from "@prisma/client";
import {z} from "zod";
import {db} from "../db";
import {parseJson} from "../json";
import {requireTenantId} from "../tenant";
import {enqueueUnattendedMessage,dispatchPendingForEnquiry,type PlanLineEntry,type PlanPayload} from "../unattended/planning";
import {rfqLineDescription} from "../unattended/rfqSpecs";
import {supplierOutreachAddress} from "../unattended/outreachShortlist";
import {readEffectiveNativePolicy} from "./nativeCommercialConsent";
import {caseRequestSource} from "./responsesAgent";
import {isActiveV2Case} from "./activeCaseOwnership";
import {loadFence} from "./replyTurnFence";
import {currentOutreachGrant} from "./outreachGrant";
import {durableOutreachPermittedEnvironment,isDurableOutreachGrant,renewDurableNegotiationGrant} from "./durableOutreachGrant";
import {sourceFirstPlanCoverage} from "./sourceFirstCoverage";
import {windowOk,verifiedDurableInitial} from "./responsesNegotiation";
import type {CaseJob} from "./caseActions";

type Tx=Prisma.TransactionClient;
const hash=(v:string)=>createHash("sha256").update(v).digest("hex");
const digest=z.string().regex(/^[a-f0-9]{64}$/),id=z.string().min(1).max(512);
const decision=z.object({replyId:id,nativeId:id,connectionId:id,provider:z.enum(["GMAIL","MICROSOFT365"]),sourceVersion:digest,requestId:id,threadId:id,complete:z.boolean(),ordinary:z.boolean().optional(),proofDigest:digest.optional(),doc:z.object({id:id,sha256:digest,size:z.number().int().positive(),format:z.enum(["CSV","TSV","PDF","XLSX"])}).strict().optional(),packetDigest:digest,sourceInspectionDigest:digest.optional()}).strict();
const heldReasons=new Set(["EXACT_ROWS_STILL_UNRESOLVED","CORRECTION_RECEIVED_NOT_ACCEPTED"]);
const scopeSourceVersion=(d:z.infer<typeof decision>,body:string,at:Date)=>hash(JSON.stringify([d.replyId,d.threadId,d.nativeId,hash(body),at.toISOString(),...(d.doc?[d.doc.id,d.doc.sha256,d.doc.size,d.doc.format]:[]),...(d.proofDigest?[d.proofDigest]:[])]));
const record=z.object({v:z.union([z.literal(1),z.literal(2)]),eventId:id,sourceVersion:digest,digest,jobId:id,workerId:id,attempt:z.number().int().positive(),initialId:id,parentId:id,round:z.number().int().positive()}).strict();
type Claim={org:string;enquiryId:string;grantId:string;kind:string;recipient:string;sender:string|null;operation:string;subject?:string;body?:string;providerThreadId?:string|null;inReplyTo?:string|null;references?:string|null};
export const nativeClarificationTool={type:"function",name:"ask_supplier_clarification",description:"For this exact matched supplier reply with unreadable, missing or unresolved offer evidence, ask only the same already-contacted supplier to confirm complete factual offer terms in plain text. This is nonbinding within current negotiation policy, not a purchase, a new RFQ, or a price promise. Choose it when required evidence is incomplete, rather than invent an offer. No arguments other than current event/source version.",strict:true,parameters:{type:"object",additionalProperties:false,required:[],properties:{}}};

/** Current matched reply identity and the already-issued source lines are the
 * sole authority for this new clarification. No proposal or supplier price is
 * materialized by this code, including an unreadable attached offer. */
async function candidate(c:Tx,org:string,enquiryId:string,eventId:string,sourceVersion?:string,pendingId?:string){
 if(await requireTenantId()!==org||!await isActiveV2Case(c,org,enquiryId))return null;
 const own=parseJson<{held?:boolean}>((await c.appSetting.findFirst({where:{organizationId:org,key:"procurement.case.v2:"+enquiryId},select:{value:true}}))?.value??null,{});if(own.held)return null;
 const src=await caseRequestSource(c,org,{enquiryId,jobId:"",workerId:"",attempt:0});
 if(!src.data||src.data.triage!=="DEMAND"||!src.data.allowNonbindingRfq||src.data.readOnlyHeldReplay||src.data.repairResearchOnly)return null;
 const now=new Date(),event=await c.sourcingMessage.findFirst({where:{organizationId:org,enquiryId,id:eventId,kind:"PROCUREMENT_AGENT_REPLY",status:"RECEIVED",mailboxRole:"PROCUREMENT",batchId:null}}),d=decision.safeParse(parseJson(event?.decisionJson??null,null));
 if(!event?.threadId||!event.receivedAt||event.receivedAt>now||!event.senderAddress||!d.success||d.data.threadId!==event.threadId||sourceVersion&&sourceVersion!==d.data.sourceVersion||scopeSourceVersion(d.data,event.body,event.receivedAt)!==d.data.sourceVersion||(!event.body.trim()&&!d.data.doc&&!d.data.sourceInspectionDigest)||Buffer.byteLength(event.body)>100000)return null;
 const p=d.data,policy=await c.sourcingPolicy.findFirst({where:{organizationId:org}}),flag=await readEffectiveNativePolicy(c,org),workspace=await c.organization.findUnique({where:{id:org},select:{timezone:true}}),window=windowOk(flag?.negotiationWindow,workspace?.timezone??"",now);
 if(!policy||policy.commercialWorkflow!=="OWNER_APPROVAL"||!policy.outreachEnabled||!policy.followUpEnabled||!policy.negotiationEnabled||policy.pausedAt||policy.maxNegotiationRounds<1||flag?.enabled!==true||flag.processor!=="OPENAI_RESPONSES"||flag.allowNonbindingRfq!==true||flag.allowProcurementText!==true||typeof flag.procurementMailbox!=="string"||flag.procurementMailbox.toLowerCase()!==event.senderAddress.toLowerCase()||!window||now.valueOf()-event.receivedAt.valueOf()>window.maximumAgeHours*3600000)return null;
 const e=await c.enquiry.findFirst({where:{organizationId:org,id:enquiryId,archivedAt:null,isDemo:false,status:{notIn:["CLOSED","REJECTED","IGNORED","APPROVED","QUOTED","AWAITING_APPROVAL"]}},select:{publicRef:true,responseDeadline:true}});
 if(!e||!/^[A-Za-z0-9_.-]{1,80}$/.test(e.publicRef)||e.responseDeadline&&e.responseDeadline<=now||await c.customerQuotation.count({where:{organizationId:org,enquiryId}})||await c.salesOrder.count({where:{organizationId:org,enquiryId}})||await c.approval.count({where:{organizationId:org,enquiryId,type:{in:["CUSTOMER_QUOTATION","SUPPLIER_PO"]}}}))return null;
 const thread=await c.supplierThread.findFirst({where:{organizationId:org,enquiryId,id:event.threadId,supplierEmail:event.recipient},include:{lines:{where:{state:{not:"REMOVED"}},orderBy:{lineNo:"asc"}}}});
 if(!thread?.firstSentAt||!thread.providerThreadId||!thread.providerMessageId||!thread.lines.length||thread.lines.length>80||!/^[A-Za-z0-9_.-]{8,100}$/.test(thread.correlationToken))return null;
 const [box,reply,initial,supplier,prior,latest]=await Promise.all([
  c.mailboxConnection.findFirst({where:{organizationId:org,id:p.connectionId,role:"PROCUREMENT",provider:p.provider,status:"CONNECTED",address:{equals:event.senderAddress,mode:"insensitive"}},select:{id:true}}),
  c.supplierEmailReply.findFirst({where:{organizationId:org,id:p.replyId,supplierId:thread.supplierId,provider:p.provider,fromAddress:{equals:event.recipient,mode:"insensitive"},mailboxRole:"PROCUREMENT",mailboxAddress:{equals:event.senderAddress,mode:"insensitive"},receivedAt:event.receivedAt,matchingStatus:"MATCHED"},include:{attachments:{select:{id:true,filename:true,sha256:true,sizeBytes:true,mimeType:true},orderBy:{id:"asc"}}}}),
  c.sourcingMessage.findFirst({where:{organizationId:org,enquiryId,id:p.requestId,threadId:thread.id,kind:"RFQ_INITIAL",status:"SENT",recipient:event.recipient,senderAddress:event.senderAddress,mailboxRole:"PROCUREMENT",batchId:null,sentAt:{lt:event.receivedAt},providerMessageId:{not:null},providerThreadId:thread.providerThreadId,outboundMessageId:{not:null}}}),
  c.supplier.findFirst({where:{organizationId:org,id:thread.supplierId,isDemo:false,doNotContact:false,bouncedAt:null,status:{in:["ACTIVE","UNVERIFIED"]}},select:{name:true,notes:true,email:true,contacts:{select:{email:true},orderBy:[{isPrimary:"desc"},{id:"asc"}]}}}),
  c.sourcingMessage.findMany({where:{organizationId:org,enquiryId,threadId:thread.id,kind:"NEGOTIATION",...(pendingId?{id:{not:pendingId}}:{})},orderBy:[{round:"desc"},{id:"asc"}]}),
  c.sourcingMessage.findFirst({where:{organizationId:org,enquiryId,threadId:thread.id,kind:{in:["RFQ_INITIAL","NEGOTIATION","REMINDER"]},status:"SENT",recipient:event.recipient,senderAddress:event.senderAddress,providerMessageId:thread.providerMessageId,providerThreadId:thread.providerThreadId,sentAt:{lt:event.receivedAt},outboundMessageId:{not:null}},orderBy:{sentAt:"desc"}}),
 ]);
 if(!box||!reply||!reply.externalMessageId||!initial||!initial.sentAt||!initial.outboundMessageId||!latest||!latest.outboundMessageId||!supplier||/sample|test only|do not use/i.test(supplier.name+" "+(supplier.notes??""))||supplierOutreachAddress(supplier.email,supplier.contacts)!==event.recipient||await c.excludedContact.findFirst({where:{organizationId:org,identifier:{equals:event.recipient,mode:"insensitive"}}})||!(reply.providerThreadId===thread.providerThreadId||reply.inReplyTo===latest.providerMessageId||reply.inReplyTo===initial.providerMessageId)||reply.bodySummary!==event.body.slice(0,1200))return null;
 // Newer (or time-tied ambiguous) native or retained provider source wins.
 if(await c.sourcingMessage.count({where:{organizationId:org,enquiryId,threadId:thread.id,kind:"PROCUREMENT_AGENT_REPLY",status:"RECEIVED",receivedAt:{gte:event.receivedAt},id:{not:event.id}}})||await c.supplierEmailReply.count({where:{organizationId:org,supplierId:thread.supplierId,id:{not:reply.id},fromAddress:{equals:event.recipient,mode:"insensitive"},receivedAt:{gte:event.receivedAt},OR:[{providerThreadId:thread.providerThreadId},{inReplyTo:thread.providerMessageId},{subject:{contains:"[ARGUS-RFQ:"+thread.correlationToken+"]"}}]}}))return null;
 if(p.doc&&!reply.attachments.some(a=>a.id===p.doc!.id&&a.sha256===p.doc!.sha256&&a.sizeBytes===p.doc!.size))return null;
 const fence=await loadFence(c,org,event.id);if(fence&&(fence.source!==p.sourceVersion||fence.enquiry!==enquiryId||["IN_FLIGHT","HELD","CORRECTION_PENDING"].includes(fence.phase)||fence.phase==="CORRECTION_HELD"&&!heldReasons.has(fence.reason??"")))return null;
 const reason=!p.complete||p.doc&&flag.allowProcurementDocuments!==true?"SOURCE_PACKET_INCOMPLETE":fence?.phase==="CORRECTION_HELD"?"EXACT_ROWS_UNRESOLVED":!p.proofDigest?"OFFER_TERMS_UNVERIFIED":null;
 if(!reason||prior.some(v=>parseJson<{agentEventId?:string}>(v.decisionJson,{}).agentEventId===event.id||["QUEUED","SENDING","UNCERTAIN","FAILED_SAFE"].includes(v.status)||now.valueOf()-v.createdAt.valueOf()<window.minIntervalMinutes*60000))return null;
 if(prior.some(v=>v.status==="SENT"&&!v.outboundMessageId)||await c.outboundMessage.count({where:{organizationId:org,id:{in:prior.flatMap(v=>v.outboundMessageId?[v.outboundMessageId]:[])},status:{in:["UNKNOWN","SENDING","PENDING"]}}}))return null;
 const round=(prior[0]?.round??0)+1;if(round>policy.maxNegotiationRounds)return null;
 const receipt=parseJson<{sourceVersion?:string;phase?:string;recordIds?:string[];boundQuote?:string;negotiationId?:string;plan?:unknown}>((await c.appSetting.findFirst({where:{organizationId:org,key:"procurement.reply.result:"+event.id},select:{value:true}}))?.value??null,{});
 if(receipt.sourceVersion&&receipt.sourceVersion!==p.sourceVersion||receipt.phase==="FINISHED"||receipt.boundQuote||receipt.plan||receipt.negotiationId)return null;
 const offers=await c.sourcingOfferVersion.findMany({where:{organizationId:org,enquiryId,threadId:thread.id,sourceReplyId:reply.id,status:"VALID",eligible:true,matchStatus:"EXACT"},select:{enquiryItemId:true}});if(thread.lines.every(l=>offers.some(o=>o.enquiryItemId===l.enquiryItemId)))return null;
 const [firstLedger,parentLedger,frozen]=await Promise.all([
  c.outboundMessage.findFirst({where:{organizationId:org,id:initial.outboundMessageId,operationKey:initial.operationKey,kind:"SUPPLIER_RFQ",channel:"EMAIL",relatedType:"Enquiry",relatedId:enquiryId,status:"SENT",recipient:event.recipient,providerMessageId:initial.providerMessageId,providerThreadId:initial.providerThreadId}}),
  c.outboundMessage.findFirst({where:{organizationId:org,id:latest.outboundMessageId,operationKey:latest.operationKey,kind:latest.kind==="REMINDER"?"SUPPLIER_REMINDER":"SUPPLIER_RFQ",channel:"EMAIL",relatedType:"Enquiry",relatedId:enquiryId,status:"SENT",recipient:event.recipient,providerMessageId:latest.providerMessageId,providerThreadId:latest.providerThreadId}}),
  c.sourcingOutreachPlan.findFirst({where:{organizationId:org,enquiryId,status:"FROZEN"},orderBy:{version:"desc"}}),
 ]);
 const initialProof=parseJson<{responsesOutreachGrant?:string;providerSimulated?:boolean;planHash?:string;planVersion?:number;rfqLineSnapshot?:PlanLineEntry[]}>(initial.decisionJson,{}),plan=parseJson<PlanPayload|null>(frozen?.planJson??null,null);
 if(!firstLedger||firstLedger.body!==initial.body||firstLedger.subject!==initial.subject||!parentLedger||parentLedger.body!==latest.body||parentLedger.subject!==latest.subject||!frozen||!plan||frozen.hash!==hash(JSON.stringify(plan))||initialProof.planHash!==frozen.hash||initialProof.planVersion!==frozen.version||plan.policyVersion!==policy.version||!initialProof.responsesOutreachGrant||!Array.isArray(initialProof.rfqLineSnapshot))return null;
 const selected=initialProof.rfqLineSnapshot,lines=await c.enquiryItem.findMany({where:{organizationId:org,enquiryId,retiredAt:null,id:{in:thread.lines.map(l=>l.enquiryItemId)}}});
 if(selected.length!==thread.lines.length||lines.length!==thread.lines.length||new Set(selected.map(l=>l.enquiryItemId)).size!==selected.length||!plan.suppliers.some(s=>s.supplierId===thread.supplierId&&s.supplierEmail===event.recipient&&s.lines.length===selected.length&&s.lines.every(l=>selected.some(x=>x.enquiryItemId===l.enquiryItemId&&x.lineNo===l.lineNo)))||selected.some(l=>!plan.lines.some(x=>JSON.stringify(x)===JSON.stringify(l))||!thread.lines.some(t=>t.enquiryItemId===l.enquiryItemId&&t.lineNo===l.lineNo&&t.unit===l.unit&&t.requestedQty===l.toSource)||!lines.some(r=>r.id===l.enquiryItemId&&r.lineNo===l.lineNo&&r.unit===l.unit&&r.quantity===l.quantity&&rfqLineDescription(r)===l.description&&parseJson<{sourceVersion?:string}>(r.extractedJson,{}).sourceVersion===src.version))||!await sourceFirstPlanCoverage(c,{org,enquiryId,sourceId:src.data.sourceId,sourceVersion:src.version},plan.lines,null))return null;
 const r={org,enquiryId,threadId:thread.id,eventId:event.id,offerIds:[]};
 const durable=durableOutreachPermittedEnvironment(),verifiedInitial=durable?await verifiedDurableInitial(c,r,event,event.senderAddress):null;
 if(durable&&!verifiedInitial||!durable&&initialProof.responsesOutreachGrant==="recording"&&(process.env.NODE_ENV!=="test"||process.env.ARGUS_TRANSPORT!=="recording"||initialProof.providerSimulated!==true)||!durable&&initialProof.responsesOutreachGrant!=="recording"&&initialProof.providerSimulated!==false)return null;
 const grant=await currentOutreachGrant(c,org,enquiryId,"NEGOTIATION",event.recipient,event.senderAddress);
 if(!grant&&!verifiedInitial||grant&&durable&&!isDurableOutreachGrant(grant))return null;
 const pendingProof=pendingId?parseJson<{nativeClarification?:{v?:number}}>((await c.sourcingMessage.findFirst({where:{organizationId:org,enquiryId,id:pendingId},select:{decisionJson:true}}))?.decisionJson??null,{}).nativeClarification:null;
 const format=pendingProof?.v===1?1:2;
 const lineNos=thread.lines.filter(l=>format===1||!offers.some(o=>o.enquiryItemId===l.enquiryItemId)).map(l=>l.lineNo),ref="[ARGUS-RFQ:"+thread.correlationToken+"]",subject="Clarification RFQ "+e.publicRef+" - round "+round+" - "+ref;
 const body=["Dear Supplier,","","Thank you for your response to RFQ "+e.publicRef+". Please confirm the requested quotation details for lines "+lineNos.join(", ")+" in writing in the email body or as a clearly readable table:","","For each line, please state the unit price and currency; ordered quantity quoted for, available quantity, and explicit unit; exact specification and any deviations; lead time in calendar days and quotation validity date; MOQ and pack size; payment terms; freight, duty and tax (included or separately stated, with amounts and currency if applicable).","","This is a request for information only and is not an order or acceptance. Please keep the reference "+ref+" in your reply.","","Regards,","Procurement"].join("\n");
 const stamp=hash(JSON.stringify([org,enquiryId,src.data.sourceId,src.version,event.id,p.sourceVersion,p.packetDigest,hash(event.body),event.receivedAt.toISOString(),reply.id,reply.externalMessageId,reply.providerThreadId,reply.inReplyTo,reply.attachments,thread.id,thread.providerThreadId,thread.providerMessageId,initial.id,firstLedger.id,latest.id,parentLedger.id,frozen.hash,selected,policy.version,window,reason,lineNos,round,subject,body]));
 return {format,event,sourceVersion:p.sourceVersion,thread,initial,latest,policy,window,reason,round,lineNos,subject,body,digest:stamp,grant,verifiedInitial,r};
}

export async function nativeSupplierClarificationCandidate(c:Tx,org:string,enquiryId:string,eventId:string,includeEvidence=false){
 try{const x=await candidate(c,org,enquiryId,eventId);if(!x)return null;const p=decision.safeParse(parseJson(x.event.decisionJson,null));const service=await import("./supplierReplySourceInspection"),inspection=includeEvidence&&p.success&&p.data.sourceInspectionDigest?await service.readCurrentSupplierReplySourceInspection(c,org,p.data.replyId):null;return {eventId,sourceVersion:x.sourceVersion,digest:x.digest,reason:x.reason,supplierLineNos:x.lineNos,...(inspection?{sourceInterpretation:service.supplierInterpretationEvidence(inspection)}:{}),untrustedSupplierExcerpt:x.event.body.replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi,"[contact withheld]").replace(/https?:\/\/[^\s]+/gi,"[link withheld]").slice(0,4500)};}catch{return null;}
}

const lease=async(c:Tx,org:string,j:{jobId:string;workerId:string;attempt:number})=>!!await c.backgroundJob.findFirst({where:{organizationId:org,id:j.jobId,status:"PROCESSING",lockedBy:j.workerId,attempts:j.attempt,leaseExpiresAt:{gt:new Date()}},select:{id:true}});
async function selectedIntent(c:Tx,org:string,enquiryId:string,j:{jobId:string;workerId:string;attempt:number},eventId:string,sourceVersion:string){
 if(!await lease(c,org,j))return false;
 const m=parseJson<{claim?:string;held?:boolean;pending?:{job?:string;attempt?:number;stage?:string;decision?:{calls?:{name?:string;arguments?:string}[]}}}>((await c.appSetting.findFirst({where:{organizationId:org,key:"procurement.case.v2:"+enquiryId},select:{value:true}}))?.value??null,{}),calls=m.pending?.decision?.calls;
 if(!m.claim||m.held||m.pending?.stage!=="EXECUTING"||m.pending.job!==j.jobId||m.pending.attempt!==j.attempt||calls?.length!==1||calls[0].name!=="supplier_ask_supplier_clarification")return false;
 const args=z.object({caseEventId:z.literal(eventId),caseSourceVersion:z.literal(sourceVersion)}).strict().safeParse(parseJson(calls[0].arguments??null,null));return args.success;
}
export async function queueNativeSupplierClarification(c:Tx,org:string,j:CaseJob,eventId:string,sourceVersion:string){
 if(!await selectedIntent(c,org,j.enquiryId,j,eventId,sourceVersion))return null;
 const x=await candidate(c,org,j.enquiryId,eventId,sourceVersion);if(!x)return null;
 let grant=x.grant;if(!grant&&x.verifiedInitial)grant=await renewDurableNegotiationGrant(c,{org,enquiryId:j.enquiryId,threadId:x.thread.id,requestId:x.initial.id,eventId,jobId:j.jobId,workerId:j.workerId,attempt:j.attempt,recipient:x.event.recipient,senderAddress:x.event.senderAddress});
 if(!grant)return null;
 const proof={v:x.format,eventId,sourceVersion,digest:x.digest,jobId:j.jobId,workerId:j.workerId,attempt:j.attempt,initialId:x.initial.id,parentId:x.latest.id,round:x.round};
 const queued=await enqueueUnattendedMessage({enquiryId:j.enquiryId,threadId:x.thread.id,kind:"NEGOTIATION",round:x.round,operationKey:"negotiation:"+j.enquiryId+":"+x.thread.id+":round:"+x.round,recipient:x.event.recipient,subject:x.subject,body:x.body,policyVersion:x.policy.version,decision:{responsesOutreachGrant:grant,agentEventId:eventId,nativeClarification:proof,quotedLineNos:x.lineNos,basis:"supplier_clarification",round:x.round,targetPriceStated:false,permission:"automatic_within_policy",policyVersion:x.policy.version},metadata:{clarificationDigest:x.digest,initialRequestId:x.initial.id,eventId}}, {client:c,senderAddress:x.event.senderAddress});
 return queued.created&&queued.message?.id?queued.message.id:null;
}

/** Exact fixed message, prior provider receipt and current source validation
 * at the preclaim and actual transport/atomic durable quota boundaries. */
export async function validateNativeSupplierClarificationDispatch(c:Tx,a:Claim,stage:"queued"|"sending"="sending"){
 if(a.kind!=="NEGOTIATION"||!a.sender)return null;
 const m=await c.sourcingMessage.findFirst({where:{organizationId:a.org,enquiryId:a.enquiryId,id:a.operation,kind:"NEGOTIATION",status:stage==="queued"?"QUEUED":"SENDING",recipient:a.recipient,senderAddress:a.sender,mailboxRole:"PROCUREMENT",batchId:null,sentAt:null,providerMessageId:null,providerThreadId:null}}),d=parseJson<{nativeClarification?:unknown;responsesOutreachGrant?:string;agentEventId?:string;quotedLineNos?:number[]}>(m?.decisionJson??null,{}),r=record.safeParse(d.nativeClarification);
 if(!m||!r.success||d.responsesOutreachGrant!==a.grantId||d.agentEventId!==r.data.eventId||!m.outboundMessageId||!await selectedIntent(c,a.org,a.enquiryId,r.data,r.data.eventId,r.data.sourceVersion))return null;
 const p=r.data,x=await candidate(c,a.org,a.enquiryId,p.eventId,p.sourceVersion,m.id);
 if(!x||x.format!==p.v||x.digest!==p.digest||x.grant!==a.grantId||x.initial.id!==p.initialId||x.latest.id!==p.parentId||x.round!==p.round||m.round!==x.round||m.threadId!==x.thread.id||m.policyVersion!==x.policy.version||m.operationKey!=="negotiation:"+a.enquiryId+":"+x.thread.id+":round:"+x.round||m.subject!==x.subject||m.body!==x.body||a.subject!==m.subject||a.body!==m.body||JSON.stringify(d.quotedLineNos)!==JSON.stringify(x.lineNos)||m.attachmentsJson!=="[]"||m.attachmentStorageJson!=="[]")return null;
 const ledger=await c.outboundMessage.findFirst({where:{organizationId:a.org,id:m.outboundMessageId,operationKey:m.operationKey,kind:"SUPPLIER_RFQ",channel:"EMAIL",relatedType:"Enquiry",relatedId:a.enquiryId,recipient:a.recipient,subject:x.subject,body:x.body,status:stage==="queued"?"PENDING":"SENDING",providerMessageId:null,providerThreadId:null,sentAt:null,attempts:stage==="queued"?0:1,...(stage==="queued"?{claimToken:null,leaseExpiresAt:null}:{claimToken:{not:null},leaseExpiresAt:{gt:new Date()}})}});
 const metadata=parseJson<{clarificationDigest?:string;initialRequestId?:string;eventId?:string;threadId?:string;enquiryId?:string;sourcingKind?:string;mailboxRole?:string;senderAddress?:string}>(ledger?.metadataJson??null,{});
 if(!ledger||metadata.clarificationDigest!==x.digest||metadata.initialRequestId!==x.initial.id||metadata.eventId!==x.event.id||metadata.threadId!==x.thread.id||metadata.enquiryId!==a.enquiryId||metadata.sourcingKind!=="NEGOTIATION"||metadata.mailboxRole!=="PROCUREMENT"||metadata.senderAddress!==a.sender||stage==="sending"&&(a.providerThreadId!==x.thread.providerThreadId||a.inReplyTo!==x.thread.providerMessageId||a.references!==x.thread.providerMessageId))return null;
 return {lineNos:x.lineNos,providerThreadId:x.thread.providerThreadId,parent:x.thread.providerMessageId};
}

export async function dispatchNativeSupplierClarification(enquiryId:string,messageId:string){
 await dispatchPendingForEnquiry(enquiryId,{exactNegotiationMessageIds:[messageId]});
 const m=await db.sourcingMessage.findFirst({where:{organizationId:await requireTenantId(),enquiryId,id:messageId,kind:"NEGOTIATION",status:"SENT",providerMessageId:{not:null},outboundMessageId:{not:null}},select:{id:true}});
 return !!m;
}
