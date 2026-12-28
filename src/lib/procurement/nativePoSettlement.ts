import {createHash} from "node:crypto";
import type {Prisma,SourcingMessage} from "@prisma/client";
import {db} from "../db";
import {parseJson} from "../json";
import {purchaseOrderContentHash} from "../commercial/approvalBinding";
import {lockCommercialEnquiry} from "../commercial/enquiryLock";
import {outboundGovernorDigest,outboundVerdict} from "../unattended/outboundGovernor";
import {nativeOutboundReviewerTag} from "./nativeOutboundGovernor";
import {preliminaryRecordingEnvironment} from "./durableOutreachGrant";

type Tx=Prisma.TransactionClient;
type Attachment={filename:string;sha256:string;size:number};
export type NativePurchasePreparedReceipt={approval:{id:string|null;type:string;entityId:string;hash:string};html:string|null;attachmentHashes:Attachment[];governorEvidence:Record<string,unknown>;issuedShipmentAuthority?:{digest:string;snapshot:unknown}};
type Receipt={providerMessageId:string;providerThreadId:string;sentAt:Date;simulated:boolean;detail?:string};
const sha=(v:string)=>createHash("sha256").update(v).digest("hex");
const digest=(v:unknown):v is string=>typeof v==="string"&&/^[a-f0-9]{64}$/.test(v);
const nativeId=(v:unknown):v is string=>typeof v==="string"&&/^[A-Za-z0-9_+=/-]{1,512}$/.test(v);
const addr=(v:string|null|undefined)=>(v??"").trim().toLowerCase();
const isRecording=(m:SourcingMessage)=>preliminaryRecordingEnvironment()&&[m.senderAddress,m.recipient].every(a=>a?.endsWith(".test"));
/** Preserve only the pre-existing synthetic transport-only fixture mode. This
 * never applies to a live identity or to machine-owned receipt recovery. */
export const nativePoTransportOnlyFixture=(m:SourcingMessage)=>isRecording(m)&&process.env.ARGUS_NATIVE_OUTBOUND_REVIEW_RECORDING!=="1";

/** Validate persisted independent semantic review, not a free-text operator assertion. */
export async function nativePoReviewProof(tx:Tx,m:SourcingMessage,p:NativePurchasePreparedReceipt,at:number){
 const d=parseJson<{outboundGovernor?:{digest?:string;reviewer?:string;checkedAt?:number;result?:{ok?:boolean}}}>(m.decisionJson,{}),review=d.outboundGovernor;
 const value=outboundGovernorDigest({enquiryId:m.enquiryId,kind:m.kind,subject:m.subject,body:m.body,html:p.html,attachmentHashes:p.attachmentHashes,evidence:p.governorEvidence});
 if(!review||review.reviewer!==nativeOutboundReviewerTag||review.result?.ok!==true||review.digest!==value||typeof review.checkedAt!=="number"||!Number.isFinite(at)||review.checkedAt>at||at-review.checkedAt>=3600000)return null;
 const row=await tx.appSetting.findFirst({where:{organizationId:m.organizationId,key:"procurement.native.outbound-review.v1:"+sha(m.id)},select:{value:true}}),ledger=parseJson<{v?:number;digest?:string;attempts?:number;startedAt?:number;completedAt?:number;result?:{ok?:boolean;data?:unknown}}>(row?.value??null,{}),verdict=outboundVerdict.safeParse(ledger.result?.data);
 if(ledger.v!==1||ledger.digest!==value||!Number.isInteger(ledger.attempts)||ledger.attempts!<1||ledger.attempts!>3||!Number.isFinite(ledger.startedAt)||!Number.isFinite(ledger.completedAt)||ledger.startedAt!>ledger.completedAt!||ledger.completedAt!>at||ledger.result?.ok!==true||!verdict.success||verdict.data.decision!=="PASS"||verdict.data.issue!=="NONE"||verdict.data.draftExcerpt.trim())return null;
 return value;
}

/** One receipt, one atomic PO/Sourcing/Outbound settlement. For an interrupted
 * old non-atomic ledger, only a durable machine-owned SENT receipt is admissible.
 * UNKNOWN, owner notes, and test instrumentation output are not provider proof. */
export async function settleNativePurchaseReceipt(input:{message:SourcingMessage;prepared:NativePurchasePreparedReceipt;receipt:Receipt;claimToken?:string;claimAttempt?:number;recover?:boolean;actorId?:string;actorLabel?:string}){
 const {message:m,prepared:p,receipt:r}=input,org=m.organizationId,related=p.approval.entityId;
 if(m.kind!=="CUSTOMER_PO"||m.operationKey!=="supplier-po:"+related||!m.outboundMessageId||!m.subject||!m.senderAddress||m.mailboxRole!=="PROCUREMENT"||m.threadId||m.batchId||p.approval.type!=="SUPPLIER_PO"||!p.approval.id||!digest(p.approval.hash)||p.attachmentHashes.length!==1||p.html!==null||!nativeId(r.providerMessageId)||!nativeId(r.providerThreadId)||!Number.isFinite(r.sentAt.valueOf())||r.sentAt.valueOf()>Date.now()+60000||r.simulated!==isRecording(m))return false;
 const file=p.attachmentHashes[0];if(!digest(file.sha256)||!Number.isSafeInteger(file.size)||file.size<=0)return false;
 return db.$transaction(async tx=>{
  await lockCommercialEnquiry(tx,m.enquiryId);
  await tx.$queryRaw`SELECT "id" FROM "PurchaseOrder" WHERE "organizationId"=${org} AND id=${related} FOR UPDATE`;
  await tx.$queryRaw`SELECT "id" FROM "OutboundMessage" WHERE "organizationId"=${org} AND id=${m.outboundMessageId} FOR UPDATE`;
  await tx.$queryRaw`SELECT "id" FROM "SourcingMessage" WHERE "organizationId"=${org} AND id=${m.id} FOR UPDATE`;
  const current=await tx.sourcingMessage.findFirst({where:{organizationId:org,enquiryId:m.enquiryId,id:m.id,kind:m.kind,operationKey:m.operationKey,outboundMessageId:m.outboundMessageId,recipient:m.recipient,senderAddress:m.senderAddress,mailboxRole:"PROCUREMENT",subject:m.subject,body:m.body,threadId:null,batchId:null}});
  const out=await tx.outboundMessage.findFirst({where:{organizationId:org,id:m.outboundMessageId!,operationKey:m.operationKey,kind:"PURCHASE_ORDER",channel:"EMAIL",recipient:m.recipient,subject:m.subject,body:m.body,relatedType:"Enquiry",relatedId:m.enquiryId}});
  const po=await tx.purchaseOrder.findFirst({where:{organizationId:org,id:related,salesOrder:{organizationId:org,enquiryId:m.enquiryId}},include:{lines:{orderBy:{lineNo:"asc"}},supplier:true}});
  if(!current||!out||!po||!po.lines.length||po.supplier.organizationId!==org||addr(po.supplier.email)!==addr(m.recipient)||!po.correlationToken||file.filename!==po.poNumber+".pdf"||m.subject!==`Purchase Order ${po.poNumber} [PO-${po.correlationToken}]`)return false;
  const approval=await tx.approval.findFirst({where:{organizationId:org,enquiryId:m.enquiryId,id:p.approval.id!,entityId:related,entityType:"PurchaseOrder",type:"SUPPLIER_PO",status:"APPROVED",invalidatedAt:null,documentVersion:"v"+po.version,contentHash:p.approval.hash,boundRecipient:m.recipient,boundSender:m.senderAddress,boundMailboxRole:"PROCUREMENT"}});
  if(!approval||!approval.decidedAt||approval.decidedAt>r.sentAt||approval.expiresAt&&approval.expiresAt<=r.sentAt||!po.approvedById||po.approvedById!==approval.decidedById||!po.approvedAt||po.approvedAt>r.sentAt||!await tx.user.findFirst({where:{organizationId:org,id:po.approvedById,role:"OWNER"},select:{id:true}}))return false;
  if(purchaseOrderContentHash({po,recipient:m.recipient,sender:m.senderAddress!,mailboxRole:"PROCUREMENT",attachmentHash:file.sha256,shipmentAuthorityDigest:p.issuedShipmentAuthority?.digest})!==approval.contentHash)return false;
  const meta=parseJson<{purchaseOrderId?:string;poNumber?:string;supplierId?:string;correlationToken?:string;enquiryId?:string;threadId?:string|null;batchId?:string|null;sourcingKind?:string;mailboxRole?:string;senderAddress?:string;attachmentStorage?:Array<{filename:string;contentType:string;sha256:string;sizeBytes:number}>;html?:unknown}>(out.metadataJson,{}),stored=meta.attachmentStorage?.[0];
  if(meta.purchaseOrderId!==po.id||meta.poNumber!==po.poNumber||meta.supplierId!==po.supplierId||meta.correlationToken!==po.correlationToken||meta.enquiryId!==m.enquiryId||meta.threadId!==null||meta.batchId!==null||meta.sourcingKind!==m.kind||meta.mailboxRole!==m.mailboxRole||meta.senderAddress!==m.senderAddress||meta.html!==null||meta.attachmentStorage?.length!==1||!stored||stored.contentType!=="application/pdf"||stored.filename!==file.filename||stored.sha256!==file.sha256||stored.sizeBytes!==file.size)return false;
  const decision=parseJson<{relatedId?:string;correlationToken?:string;attachmentSha256?:string}>(m.decisionJson,{});
  if(decision.relatedId!==po.id||decision.correlationToken!==po.correlationToken||decision.attachmentSha256!==file.sha256||out.attempts<1||out.attempts>out.maxAttempts||current.createdAt>r.sentAt||await tx.outboundMessage.count({where:{organizationId:org,id:{not:out.id},providerMessageId:r.providerMessageId}}))return false;
  const reviewDigest=await nativePoReviewProof(tx,m,p,r.sentAt.valueOf());if(!reviewDigest&&(input.recover||!nativePoTransportOnlyFixture(m)))return false;
  const issued={kind:p.issuedShipmentAuthority?"NATIVE_SUPPLIER_SHIPMENT_ISSUED_V1":"NATIVE_PURCHASE_ISSUED_V1",...(p.issuedShipmentAuthority?{authority:p.issuedShipmentAuthority}:{}),approvalId:approval.id,contentHash:approval.contentHash,attachments:p.attachmentHashes,recipient:m.recipient,sender:m.senderAddress,subject:m.subject,bodyDigest:sha(m.body),reviewDigest,...(!reviewDigest?{reviewMode:"RECORDED_TRANSPORT_ONLY"}:{}),sentAt:r.sentAt.toISOString(),providerMessageId:r.providerMessageId,providerThreadId:r.providerThreadId};
  const issuedJson=JSON.stringify(issued),delivery={status:"SENT",sentAt:r.sentAt,sentChannel:r.simulated?"DEMO":"EMAIL",sentTo:m.recipient,sentSubject:m.subject,providerMessageId:r.providerMessageId,providerThreadId:r.providerThreadId,lastError:null,sentDocumentJson:issuedJson};
  if(current.status==="SENT"&&out.status==="SENT"&&po.status==="SENT")return !!(current.providerMessageId===r.providerMessageId&&current.providerThreadId===r.providerThreadId&&current.sentAt?.valueOf()===r.sentAt.valueOf()&&out.providerMessageId===r.providerMessageId&&out.providerThreadId===r.providerThreadId&&out.sentAt?.valueOf()===r.sentAt.valueOf()&&po.sentDocumentJson===issuedJson&&po.providerMessageId===r.providerMessageId&&po.providerThreadId===r.providerThreadId&&po.sentAt?.valueOf()===r.sentAt.valueOf());
  if(current.decisionJson!==m.decisionJson||!(input.recover?["SENDING","UNCERTAIN"]:["SENDING"]).includes(current.status)||current.providerMessageId||current.providerThreadId||current.sentAt||po.status!=="APPROVED"||po.sentAt||po.providerMessageId||po.providerThreadId||po.sentDocumentJson)return false;
  if(input.recover&&input.actorId&&!await tx.user.findFirst({where:{organizationId:org,id:input.actorId,role:"OWNER",isActive:true},select:{id:true}}))return false;
  if(input.recover){if(out.status!=="SENT"||out.reconciledAt||out.claimToken||out.leaseExpiresAt||out.lastError||out.providerMessageId!==r.providerMessageId||out.providerThreadId!==r.providerThreadId||out.sentAt?.valueOf()!==r.sentAt.valueOf())return false;}
  else if(out.status!=="SENDING"||!input.claimToken||out.claimToken!==input.claimToken||out.attempts!==input.claimAttempt||out.providerMessageId||out.providerThreadId||out.sentAt||out.reconciledAt)return false;
  // Every comparison is on the same transaction and current exact row version.
  // Any lost conditional write rolls the entire settlement back.
  if(!input.recover){const updated=await tx.outboundMessage.updateMany({where:{organizationId:org,id:out.id,status:"SENDING",claimToken:input.claimToken,attempts:input.claimAttempt,providerMessageId:null,providerThreadId:null,sentAt:null},data:{status:"SENT",providerMessageId:r.providerMessageId,providerThreadId:r.providerThreadId,sentAt:r.sentAt,lastError:null,claimToken:null,leaseExpiresAt:null}});if(updated.count!==1)throw Error("NATIVE_PO_RECEIPT_CLAIM_CHANGED");}
  const changed=await tx.sourcingMessage.updateMany({where:{id:current.id,organizationId:org,status:current.status,decisionJson:m.decisionJson,providerMessageId:null,providerThreadId:null,sentAt:null},data:{status:"SENT",sentAt:r.sentAt,providerMessageId:r.providerMessageId,providerThreadId:r.providerThreadId,error:null,decisionJson:JSON.stringify({...parseJson<Record<string,unknown>>(m.decisionJson,{}),providerDetail:r.detail??null,providerSimulated:r.simulated,sentAt:r.sentAt.toISOString(),attachmentHashes:p.attachmentHashes,threadIdUsed:null,inReplyToUsed:null})}});if(changed.count!==1)throw Error("NATIVE_PO_RECEIPT_SOURCE_CHANGED");
  const updatedPo=await tx.purchaseOrder.updateMany({where:{organizationId:org,id:po.id,status:"APPROVED",version:po.version,sentAt:null,providerMessageId:null,providerThreadId:null,sentDocumentJson:null},data:delivery});if(updatedPo.count!==1)throw Error("NATIVE_PO_RECEIPT_DOCUMENT_CHANGED");
  await tx.sourcingEvent.create({data:{organizationId:org,enquiryId:m.enquiryId,type:"message.sent",payloadJson:JSON.stringify({messageId:m.id,operationKey:m.operationKey,kind:m.kind,threadId:null,providerMessageId:r.providerMessageId,receivedFromDurableLedger:input.recover===true})}});
  if(input.recover)await tx.auditLog.create({data:{organizationId:org,actorId:input.actorId??null,actorLabel:input.actorLabel??"System exact PO receipt recovery",action:"sourcing_message.reconciled",entityType:"SourcingMessage",entityId:m.id,metaJson:JSON.stringify({resolution:"CONFIRMED_SENT",operationKey:m.operationKey,providerMessageId:r.providerMessageId,receiptSource:"DURABLE_OWNED_SENT_LEDGER"})}});
  return true;
 },{timeout:30000});
}