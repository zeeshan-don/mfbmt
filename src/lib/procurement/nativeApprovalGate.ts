import {readEffectiveNativePolicyJson} from "./nativeCommercialConsent";
import type {Prisma,Approval} from "@prisma/client";
import {parseJson} from "../json";
import {isActiveV2Case} from "./activeCaseOwnership";
import {RETIRED_PROCUREMENT_REASON} from "./retiredWorkflow";

const digest=(v:unknown):v is string=>typeof v==="string"&&/^[a-f0-9]{64}$/.test(v);
const canonical=(v:string|null|undefined)=>v?.trim().toLowerCase()??"";
const ownerTypes=["CUSTOMER_QUOTATION","SUPPLIER_PO"] as const;
export const retiredProcurementApprovalTypes=["SOURCING","SUPPLIER_QUOTE_SEND","SUPPLIER_REMINDER"] as const;

/**
 * Admission to the existing immutable approved-document workflow. This is not
 * an approval or a send; it proves that a current active V2 case authored this
 * exact commercial draft. The existing stock/offer, content hash, reservation,
 * recipient and duplicate-dispatch checks still run at decision and send.
 */
export async function nativeApprovalBlock(tx:Prisma.TransactionClient,input:{organizationId:string;type:string;entityId:string;approvalId?:string;stage:"APPROVE"|"REJECT"|"SEND";actorId?:string}):Promise<string|null>{
 if(retiredProcurementApprovalTypes.some(t=>t===input.type))return RETIRED_PROCUREMENT_REASON;
 if(!ownerTypes.some(t=>t===input.type))return null; // Invoice/billing approvals are not procurement execution.
 const org=input.organizationId;
 const approval=await tx.approval.findFirst({where:{organizationId:org,type:input.type,entityId:input.entityId},orderBy:[{createdAt:"desc"},{id:"desc"}]});
 const role=input.type==="CUSTOMER_QUOTATION"?"SALES":"PROCUREMENT";
 if(!approval?.enquiryId||input.approvalId&&approval.id!==input.approvalId||!digest(approval.contentHash)||approval.boundMailboxRole!==role||!canonical(approval.boundRecipient)||!canonical(approval.boundSender)||approval.invalidatedAt||!approval.documentVersion||!await isActiveV2Case(tx,org,approval.enquiryId))return RETIRED_PROCUREMENT_REASON;
 if(input.stage!=="REJECT"&&!await(await import("./caseRasterRows")).nativeDeclaredRasterApprovalSource(tx,org,approval.enquiryId))return "The current named table or its original source proof changed. Review the original before releasing this document.";
 if(input.stage!=="REJECT"&&!await(await import("./nativeSingleCardDemand")).nativeCardApprovalSource(tx,org,approval.enquiryId))return "The current named card or its original source proof changed. Review the original before releasing this document.";
 if(input.stage==="SEND"&&approval.status!=="APPROVED"||input.stage!=="SEND"&&approval.status!=="PENDING")return "Review the current bound owner approval before releasing this document.";
 const actor=input.stage==="SEND"?approval.decidedById:input.actorId;
 if(!actor||!await tx.user.findFirst({where:{organizationId:org,id:actor,role:"OWNER",isActive:true},select:{id:true}}))return "An active owner must decide the exact current commercial approval.";
 if(input.type==="CUSTOMER_QUOTATION"){
  const q=await tx.customerQuotation.findFirst({where:{organizationId:org,id:input.entityId,enquiryId:approval.enquiryId},select:{id:true,version:true,customerEmail:true,status:true,sentAt:true}});
  if(!q||approval.entityType!=="CustomerQuotation"||approval.documentVersion!=="v"+q.version||canonical(q.customerEmail)!==canonical(approval.boundRecipient))return RETIRED_PROCUREMENT_REASON;
  const markers=await tx.appSetting.findMany({where:{organizationId:org,key:{in:["procurement.stock.quote.v1:"+q.id,"procurement.partner.quote.v1:"+q.id]}},select:{value:true}});
  if(markers.length!==1)return RETIRED_PROCUREMENT_REASON;
  const a=parseJson<{org?:string;enquiryId?:string;quoteId?:string}|null>(markers[0].value,null);
  if(!a||a.org!==org||a.enquiryId!==approval.enquiryId||a.quoteId!==q.id)return RETIRED_PROCUREMENT_REASON;
 }else{
  const po=await tx.purchaseOrder.findFirst({where:{organizationId:org,id:input.entityId,salesOrder:{organizationId:org,enquiryId:approval.enquiryId}},select:{id:true,version:true,salesOrderId:true,salesOrder:{select:{quotationId:true,quotationVersion:true}},supplier:{select:{organizationId:true,email:true}}}});
  if(!po||po.supplier.organizationId!==org||approval.entityType!=="PurchaseOrder"||approval.documentVersion!=="v"+po.version||canonical(po.supplier.email)!==canonical(approval.boundRecipient))return RETIRED_PROCUREMENT_REASON;
  const marker=await tx.appSetting.findFirst({where:{organizationId:org,key:"procurement.partner.po.v1:"+po.id},select:{value:true}});
  const a=parseJson<{org?:string;enquiryId?:string;purchaseId?:string;salesOrderId?:string;facts?:unknown[]}|null>(marker?.value,null);
  if(!a||a.org!==org||a.enquiryId!==approval.enquiryId||a.purchaseId!==po.id||a.salesOrderId!==po.salesOrderId||!Array.isArray(a.facts)||!a.facts.length)return RETIRED_PROCUREMENT_REASON;
  const receipts=await tx.sourcingEvent.findMany({where:{organizationId:org,enquiryId:approval.enquiryId,type:"PROC_AGENT_BUYER_TOOL"},select:{payloadJson:true},orderBy:{createdAt:"desc"},take:100});
  let match=false,unverifiedBuyer=false;
  for(const r of receipts){
   const p=parseJson<{eventId?:string;code?:string;ids?:string[]}>(r.payloadJson,{});
   if(p.code!=="ACCEPTED_ORDER_AND_PURCHASE_APPROVALS_PREPARED"||!p.eventId||!Array.isArray(p.ids)||!p.ids.includes(po.id)||p.ids[0]!==po.salesOrderId)continue;
   const [action,event]=await Promise.all([
    tx.appSetting.findFirst({where:{organizationId:org,key:"procurement.buyer.action.v1:"+p.eventId},select:{value:true}}),
    tx.sourcingMessage.findFirst({where:{organizationId:org,enquiryId:approval.enquiryId,id:p.eventId,kind:"PROCUREMENT_AGENT_BUYER",status:"RECEIVED",mailboxRole:"SALES"},select:{id:true,decisionJson:true,receivedAt:true,body:true,recipient:true,senderAddress:true}}),
   ]);
   const b=parseJson<{phase?:string;ids?:string[]}|null>(action?.value,null);
   if(event&&b?.phase==="DRAFTED"&&Array.isArray(b.ids)&&b.ids[0]===po.salesOrderId&&b.ids.includes(po.id)){
    if(input.stage!=="REJECT"){
     const source=(await import("./buyerEvent")).currentBuyerSenderProof(event);
     if(!source||!await (await import("./buyerEvent")).currentIssuedQuoteContext(tx,org,approval.enquiryId,source)||source.purchaseDocument&&(!(parseJson<{allowSalesDocuments?:boolean}>(await readEffectiveNativePolicyJson(tx,org),{}).allowSalesDocuments===true)||!await (await import("./buyerPurchaseDocument")).readCurrentBuyerPurchaseDocument(tx,org,source.review,source.purchaseDocument))||source.quote!==po.salesOrder.quotationId||source.version!==po.salesOrder.quotationVersion||!await tx.customerAcceptanceReview.findFirst({where:{organizationId:org,id:source.review,quotationId:source.quote,quotationVersion:source.version,externalMessageId:source.external,provider:source.provider,fromAddress:event.recipient,mailboxRole:"SALES",mailboxAddress:event.senderAddress,status:"CONVERTED",salesOrderId:po.salesOrderId},select:{id:true}})){unverifiedBuyer=true;continue;}
    }
    match=true;break;
   }
  }
  if(!match)return unverifiedBuyer?"Positive aligned buyer sender evidence is not established for this purchase. No purchase document was released.":RETIRED_PROCUREMENT_REASON;
 }
 if(input.stage==="REJECT")return null; // A native owner may decline a draft even during a pause.
 const [policy,settings,box,owner]=await Promise.all([
  tx.sourcingPolicy.findFirst({where:{organizationId:org},select:{commercialWorkflow:true,pausedAt:true}}),
  readEffectiveNativePolicyJson(tx,org),
  tx.mailboxConnection.findFirst({where:{organizationId:org,role,address:{equals:canonical(approval.boundSender),mode:"insensitive"},status:"CONNECTED"},select:{id:true}}),
  tx.appSetting.findFirst({where:{organizationId:org,key:"procurement.case.v2:"+approval.enquiryId},select:{value:true}}),
 ]);
 const p=parseJson<{enabled?:boolean;processor?:string;allowCommercialData?:boolean}|null>(settings,null);
 const m=parseJson<{held?:boolean;last?:string}|null>(owner?.value,null);
 if(policy?.commercialWorkflow!=="OWNER_APPROVAL"||policy.pausedAt||!p?.enabled||p.processor!=="OPENAI_RESPONSES"||p.allowCommercialData!==true||!box||!m||m.held||/SAFETY_REVIEW_REQUIRED|RECONCILIATION_REQUIRED/.test(m.last??""))return "The native procurement case is paused, held, or lacks current commercial authorization. No document was released.";
 if(approval.expiresAt&&approval.expiresAt<=new Date())return "The approved document has expired. Review a current draft.";
 return null;
}

export const isProcurementDocumentApproval=(a:Pick<Approval,"type">)=>ownerTypes.some(t=>t===a.type);