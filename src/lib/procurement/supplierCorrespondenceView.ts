import {createHash} from "node:crypto";
import {db} from "../db";
import {requireTenantId} from "../tenant";
import {parseJson} from "../json";

const kinds=["RFQ_INITIAL","RFQ_AMENDMENT","CLARIFICATION","NEGOTIATION","REMINDER"];
const hash=(s:string)=>createHash("sha256").update(s).digest("hex");
const sameAddress=(a:string|null|undefined,b:string|null|undefined)=>!!a&&!!b&&a.trim().toLowerCase()===b.trim().toLowerCase();
async function ownerAllowed(org:string,ownerId:string){
 return await requireTenantId()===org&&!!await db.user.findFirst({where:{organizationId:org,id:ownerId,role:"OWNER",isActive:true},select:{id:true}});
}
export async function readSupplierOutreachTimeline(org:string,ownerId:string,after?:string,enquiryId?:string){
 if(!await ownerAllowed(org,ownerId))return [];
 if(enquiryId&&!await db.enquiry.findFirst({where:{organizationId:org,id:enquiryId},select:{id:true}}))return [];
 const cursor=after&&after.length<=180?await db.sourcingMessage.findFirst({where:{organizationId:org,id:after,kind:{in:kinds},...(enquiryId?{enquiryId}:{})},select:{id:true}}):null;
 const messages=await db.sourcingMessage.findMany({where:{organizationId:org,kind:{in:kinds},...(enquiryId?{enquiryId}:{})},orderBy:[{createdAt:"desc"},{id:"desc"}],take:100,...(cursor?{cursor:{id:cursor.id},skip:1}:{})});
 const [cases,ledgers]=await Promise.all([
  db.enquiry.findMany({where:{organizationId:org,id:{in:[...new Set(messages.map(m=>m.enquiryId))]}},select:{id:true,publicRef:true,archivedAt:true}}),
  db.outboundMessage.findMany({where:{organizationId:org,id:{in:messages.flatMap(m=>m.outboundMessageId?[m.outboundMessageId]:[])},relatedType:"Enquiry",channel:"EMAIL",kind:{in:["SUPPLIER_RFQ","SUPPLIER_REMINDER","SUPPLIER_OPTIONS_REHEARSAL","SUPPLIER_OPTIONS_NEGOTIATION_REHEARSAL"]}},select:{id:true,operationKey:true,relatedId:true,recipient:true,subject:true,body:true,status:true,providerMessageId:true,providerThreadId:true,sentAt:true,attempts:true}})
 ]);
 const seen=new Set<string>();
 return messages.flatMap(m=>{
  const enquiry=cases.find(e=>e.id===m.enquiryId);if(!enquiry)return [];
  const l=ledgers.find(l=>l.id===m.outboundMessageId&&l.relatedId===m.enquiryId&&l.operationKey===m.operationKey&&sameAddress(l.recipient,m.recipient)&&l.subject===m.subject&&l.body===m.body);
  if(l&&seen.has(l.id))return [];if(l)seen.add(l.id);
  const d=parseJson<{preliminaryOptions?:boolean;commercialUse?:boolean;providerSimulated?:boolean}>(m.decisionJson,{});
  const receipt=!!l&&l.status==="SENT"&&l.attempts>0&&!!m.providerMessageId&&l.providerMessageId===m.providerMessageId&&l.providerThreadId===m.providerThreadId&&!!m.sentAt&&l.sentAt?.valueOf()===m.sentAt.valueOf();
  const sent=receipt&&m.status==="SENT"&&d.providerSimulated===false;
  const status=sent?"Provider-confirmed sent":receipt&&(d.providerSimulated===true||m.status==="SIMULATED")?"Recorded test delivery":m.status==="SENT"||l?.status==="SENT"?"Delivery receipt incomplete":m.status==="SENDING"||l?.status==="SENDING"?"Dispatch in progress":m.status==="UNCERTAIN"||l?.status==="UNKNOWN"?"Delivery uncertain":m.status==="FAILED_SAFE"||l?.status==="FAILED_SAFE"?"Delivery failed safely":m.status==="CANCELLED"||l?.status==="CANCELLED"?"Cancelled":"Queued";
  const label=m.kind==="CLARIFICATION"&&d.preliminaryOptions===true&&d.commercialUse===false?"Preliminary supplier options (nonbinding)":m.kind==="RFQ_INITIAL"?"Request for quotation":m.kind==="RFQ_AMENDMENT"?"Revised request for quotation":m.kind==="NEGOTIATION"?"Negotiation":m.kind==="REMINDER"?"Follow-up reminder":"Supplier clarification";
  return [{id:m.id,enquiryId:enquiry.id,caseRef:enquiry.publicRef,archived:!!enquiry.archivedAt,label,recipient:m.recipient,sender:m.senderAddress,subject:m.subject,body:m.body,createdAt:m.createdAt,sentAt:receipt?m.sentAt:null,sent,status}];
 });
}

/** The owner's read-only source view uses both the actual linked reply and its
 * immutable original receipt. It never calls the provider or a procurement tool. */
export async function readNativePreliminaryCorrespondence(org:string,ownerId:string,replyId:string){
 if(!await ownerAllowed(org,ownerId))return null;
 const reply=await db.supplierEmailReply.findFirst({where:{organizationId:org,id:replyId,matchingStatus:"MATCHED",extractionStatus:"SOURCE_ONLY",mailboxRole:"PROCUREMENT"}});
 if(!reply)return null;
 const d=parseJson<{purpose?:string;commerciallyUsable?:boolean;enquiryId?:string;parentId?:string;outboundId?:string;sourceMessageId?:string;sourceVersion?:string;sourceId?:string;groupId?:string;bodyDigest?:string;nativeOriginal?:string;providerNativeReplyId?:string;providerThreadId?:string;providerParentId?:string;providerReceivedAt?:string;lineIds?:string[]}>(reply.correlationJson,{});
 if(d.purpose!=="NATIVE_PRELIMINARY_OPTIONS_ONLY"||d.commerciallyUsable!==false||!d.enquiryId||!d.parentId||!d.outboundId||!d.sourceMessageId||!d.nativeOriginal||!d.providerNativeReplyId||d.providerReceivedAt!==reply.receivedAt.toISOString())return null;
 const [enquiry,parent,source]=await Promise.all([
  db.enquiry.findFirst({where:{organizationId:org,id:d.enquiryId,archivedAt:null},select:{id:true,publicRef:true}}),
  db.sourcingMessage.findFirst({where:{organizationId:org,enquiryId:d.enquiryId,id:d.parentId,kind:"CLARIFICATION",threadId:null}}),
  db.message.findFirst({where:{organizationId:org,id:d.sourceMessageId,channel:"EMAIL",direction:"INBOUND",externalMessageId:reply.externalMessageId,bodyRetained:true},select:{id:true,body:true,rawMeta:true,subject:true,fromAddress:true,receivedAt:true,attachments:{where:{organizationId:org},select:{id:true,filename:true,sha256:true,sizeBytes:true}}}})
 ]);
 if(!enquiry||!parent||!source||!sameAddress(source.fromAddress,reply.fromAddress)||!sameAddress(parent.recipient,reply.fromAddress)||!sameAddress(parent.senderAddress,reply.mailboxAddress)||source.receivedAt.valueOf()!==reply.receivedAt.valueOf()||!parent.sentAt||parent.sentAt>=reply.receivedAt||hash(JSON.stringify(source.body))!==d.bodyDigest)return null;
 const {sentPreliminaryParent}=await import("./nativePreliminaryOptions");const sent=await sentPreliminaryParent(db,org,parent);
 if(!sent||sent.outboundId!==d.outboundId||sent.grant.sourceId!==d.sourceId||sent.grant.sourceVersion!==d.sourceVersion||sent.group.groupId!==d.groupId||JSON.stringify(sent.group.lineIds)!==JSON.stringify(d.lineIds)||parent.providerThreadId!==reply.providerThreadId||d.providerThreadId!==reply.providerThreadId||parent.providerMessageId!==d.providerParentId)return null;
 const p=parseJson<{parkedProcurementReceipt?:{provider?:string;connectionId?:string;nativeId?:string;mailboxRole?:string;mailboxAddress?:string;relatedEnquiryId?:string;packetDigest?:string;packetComplete?:boolean};bodyTruncated?:boolean;attachmentFetchIncomplete?:boolean}>(source.rawMeta,{});
 const meta=p.parkedProcurementReceipt;
 if(!meta?.packetComplete||meta.packetDigest!==d.nativeOriginal||meta.relatedEnquiryId!==enquiry.id||meta.provider!==reply.provider||meta.connectionId!==sent.grant.mailboxConnectionId||meta.nativeId!==d.providerNativeReplyId||meta.mailboxRole!=="PROCUREMENT"||!sameAddress(meta.mailboxAddress,reply.mailboxAddress)||p.bodyTruncated||p.attachmentFetchIncomplete)return null;
 const eventId="preliminary_reply_"+hash(JSON.stringify([org,meta.connectionId,reply.provider,meta.nativeId]));
 const event=await db.sourcingEvent.findFirst({where:{organizationId:org,enquiryId:enquiry.id,id:eventId,type:"NATIVE_PRELIMINARY_REPLY_SOURCE"},select:{payloadJson:true}});
 if(event?.payloadJson!==JSON.stringify({...d,replyId:reply.id}))return null;
 const box=await db.mailboxConnection.findFirst({where:{organizationId:org,id:meta.connectionId,provider:reply.provider,role:"PROCUREMENT",status:"CONNECTED",address:{equals:reply.mailboxAddress!,mode:"insensitive"}}});
 if(!box||!(await(await import("../onboarding/readiness")).readMailboxSetupState(box)).connected)return null;
 const {isSenderExcluded}=await import("../workflow/enquiry");if((await isSenderExcluded({channel:"EMAIL",from:reply.fromAddress})).excluded)return null;
 const aliases=await db.contact.findMany({where:{organizationId:org,email:{equals:reply.fromAddress,mode:"insensitive"}},select:{phone:true},take:2});for(const a of aliases)if(a.phone&&(await isSenderExcluded({channel:"WHATSAPP",from:a.phone})).excluded)return null;
 return {id:source.id,enquiryId:enquiry.id,caseRef:enquiry.publicRef,subject:source.subject,body:source.body,attachments:source.attachments};
}

export async function readNativeOrdinaryCorrespondence(org:string,ownerId:string,replyId:string){
 if(!await ownerAllowed(org,ownerId))return null;
 const reply=await db.supplierEmailReply.findFirst({where:{organizationId:org,id:replyId,matchingStatus:"MATCHED",mailboxRole:"PROCUREMENT",supplierId:{not:null},purchaseOrderId:null},select:{id:true,fromAddress:true,mailboxAddress:true,provider:true,supplierId:true,receivedAt:true,attachments:{where:{organizationId:org},select:{id:true,filename:true,sha256:true,sizeBytes:true}}}});
 if(!reply)return null;
 const candidates=await db.sourcingMessage.findMany({where:{organizationId:org,kind:"PROCUREMENT_AGENT_REPLY",status:"RECEIVED",mailboxRole:"PROCUREMENT",receivedAt:reply.receivedAt,decisionJson:{contains:JSON.stringify({replyId}).slice(1,-1)}},take:3});
 const linked=candidates.filter(e=>parseJson<{replyId?:string}>(e.decisionJson,{}).replyId===replyId);if(linked.length!==1)return null;
 const e=linked[0],d=parseJson<{threadId?:string;requestId?:string;replyId?:string;nativeId?:string;connectionId?:string;provider?:string;sourceVersion?:string;doc?:{id:string;sha256:string;size:number;format:string};proofDigest?:string}>(e.decisionJson,{});
 if(!e.threadId||d.threadId!==e.threadId||!d.requestId||!d.nativeId||!d.connectionId||d.provider!==reply.provider||e.operationKey!=="proc-agent:reply:"+hash(JSON.stringify([org,d.connectionId,d.provider,d.nativeId]))||!sameAddress(e.recipient,reply.fromAddress)||!sameAddress(e.senderAddress,reply.mailboxAddress)||d.sourceVersion!==hash(JSON.stringify([replyId,e.threadId,d.nativeId,hash(e.body),reply.receivedAt.toISOString(),...(d.doc?[d.doc.id,d.doc.sha256,d.doc.size,d.doc.format]:[]),...(d.proofDigest?[d.proofDigest]:[])])))return null;
 const [enquiry,thread,parent]=await Promise.all([
  db.enquiry.findFirst({where:{organizationId:org,id:e.enquiryId},select:{id:true,publicRef:true}}),
  db.supplierThread.findFirst({where:{organizationId:org,enquiryId:e.enquiryId,id:e.threadId,supplierId:reply.supplierId!,supplierEmail:{equals:reply.fromAddress,mode:"insensitive"}},select:{id:true}}),
  db.sourcingMessage.findFirst({where:{organizationId:org,enquiryId:e.enquiryId,threadId:e.threadId,id:d.requestId,kind:{in:["RFQ_INITIAL","RFQ_AMENDMENT"]},status:"SENT",providerMessageId:{not:null},outboundMessageId:{not:null},sentAt:{lt:reply.receivedAt},recipient:{equals:reply.fromAddress,mode:"insensitive"}}})
 ]);
 if(!enquiry||!thread||!parent||!await db.outboundMessage.findFirst({where:{organizationId:org,id:parent.outboundMessageId!,operationKey:parent.operationKey,relatedType:"Enquiry",relatedId:enquiry.id,kind:"SUPPLIER_RFQ",status:"SENT",providerMessageId:parent.providerMessageId,recipient:parent.recipient},select:{id:true}}))return null;
 return {enquiryId:enquiry.id,caseRef:enquiry.publicRef,body:e.body,attachments:reply.attachments};
}
