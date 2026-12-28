import {procurementRequestSourceVersion} from "./requestSourceVersion";
import {createHash} from "node:crypto";
import type {Prisma} from "@prisma/client";
import {z} from "zod";
import {db} from "../db";
import {parseEmailAddress} from "../intake/identity";
import {parseJson} from "../json";
import {calculateCoveredStockPlan} from "./responsesStockCost";
import {requiresStandaloneWorkbookStockProof,verifiedAttachmentOnlyStockSource} from "./attachmentStockSource";
import {readEffectiveNativePolicyJson} from "./nativeCommercialConsent";
import {readCurrentNativeBuyerRecipient} from "./nativeBuyerRecipient";

type Tx=Prisma.TransactionClient;
const h=(s:string)=>createHash("sha256").update(s).digest("hex");
const sourceKey=(id:string)=>"procurement.stock.quote.v1:"+id;
const digest=z.string().regex(/^[a-f0-9]{64}$/);
const args=z.object({planDigest:digest}).strict();
const clause=z.string().min(3).max(280).regex(/^[^\x00-\x1f<>@]+$/);
const termsShape=z.object({paymentTerms:clause,deliveryTerms:clause,collectionLocation:clause,readyInDays:z.number().int().min(0).max(31),validDays:z.number().int().min(1).max(90)}).strict();
type Anchor={org:string;enquiryId:string;quoteId:string;sourceId:string;sourceVersion:string;planDigest:string;lineIds:string[];buyer:string;termsHash:string;salesBoxId:string};
const normalize=(s:string|null|undefined)=>s?.trim().toLowerCase()??"";
async function currentPolicy(c:Tx,org:string){
 const policy=await c.sourcingPolicy.findFirst({where:{organizationId:org},select:{pausedAt:true,commercialWorkflow:true}});
 const p=parseJson<{enabled?:boolean;processor?:string;allowSalesText?:boolean;allowCommercialData?:boolean;mailbox?:string;stockQuotationTerms?:unknown}>(await readEffectiveNativePolicyJson(c,org),{});
 const t=termsShape.safeParse(p.stockQuotationTerms);
 if(!p.enabled||p.processor!=="OPENAI_RESPONSES"||!p.allowCommercialData||!p.allowSalesText||!t.success||!p.mailbox||policy?.pausedAt||policy?.commercialWorkflow!=="OWNER_APPROVAL")return null;
 const box=await c.mailboxConnection.findFirst({where:{organizationId:org,role:"SALES",status:"CONNECTED",address:{equals:p.mailbox,mode:"insensitive"}},select:{id:true,address:true}});
 return box?{box,terms:t.data,hash:h(JSON.stringify(t.data))}:null;
}
const no=(code:string)=>({ok:false,code,data:null,recordIds:[] as string[],evidenceRefs:[] as string[],retryable:false});
export async function prepareStockQuotation(tx:Tx,org:string,enquiryId:string,src:{sourceId:string;sourceVersion:string;allowCommercialData:boolean},input:unknown,pinned:string|undefined){
 const q=args.safeParse(input),p=await currentPolicy(tx,org);
 if(!p||!q.success||q.data.planDigest!==pinned)return no("CURRENT_STOCK_PLAN_AND_APPROVED_TERMS_REQUIRED");
 const e=await tx.enquiry.findFirst({where:{id:enquiryId,organizationId:org,archivedAt:null},select:{contactId:true,customerEmail:true,customerName:true}});
 const m=await tx.message.findFirst({where:{id:src.sourceId,organizationId:org,enquiryId,direction:"INBOUND",channel:"EMAIL"},select:{fromAddress:true,body:true,subject:true,attachments:{select:{mimeType:true}}}});
 const buyer=normalize(parseEmailAddress(m?.fromAddress??""));if(!e?.contactId||!buyer||buyer!==normalize(e.customerEmail))return no("CUSTOMER_RECIPIENT_NOT_VERIFIED");
 if(!m||m.body===null||(requiresStandaloneWorkbookStockProof(m.body,m.subject,m.attachments)&&!await verifiedAttachmentOnlyStockSource(tx,org,enquiryId,src.sourceId,src.sourceVersion)))return no("STOCK_ORIGINAL_SOURCE_NOT_VERIFIED");
 const contact=await tx.contact.findFirst({where:{id:e.contactId,organizationId:org,email:{equals:buyer,mode:"insensitive"},kind:"CUSTOMER"},select:{name:true,companyName:true}});
 const firstContact=!contact&&await readCurrentNativeBuyerRecipient(tx,org,enquiryId,src.sourceId)===buyer;
 const customerName=contact?.companyName?.trim()||contact?.name?.trim()||(firstContact?buyer:null);if(!customerName)return no("CUSTOMER_IDENTITY_NOT_VERIFIED");
 const owner=await tx.user.findFirst({where:{organizationId:org,role:"OWNER",isActive:true},select:{id:true},orderBy:{createdAt:"asc"}});if(!owner)return no("NO_AUTHORIZED_OWNER");
 const lineIds=(await tx.enquiryItem.findMany({where:{organizationId:org,enquiryId,retiredAt:null},orderBy:{lineNo:"asc"},select:{id:true}})).map(l=>l.id);
 const plan=await calculateCoveredStockPlan(tx,org,enquiryId,src,{lineIds},false);
 if(!plan.ok||!("digest" in plan.data)||plan.data.digest!==pinned||!plan.data.sellingSubtotal||!plan.data.tax||!plan.data.sellingTotal||plan.data.pricingState!=="PRICED")return no("STOCK_PLAN_CHANGED_OR_UNPRICED");
 const existing=await tx.customerQuotation.findFirst({where:{organizationId:org,enquiryId},orderBy:{version:"desc"}});
 if(existing&&existing.status!=="SUPERSEDED"){const a=parseJson<Anchor|null>((await tx.appSetting.findFirst({where:{organizationId:org,key:sourceKey(existing.id)}}))?.value??null,null);if(a?.planDigest!==pinned||a.termsHash!==p.hash||a.buyer!==buyer||a.salesBoxId!==p.box.id||existing.status!=="AWAITING_APPROVAL")return no("PREVIOUS_QUOTATION_REQUIRES_VERSION_RECHECK");
  return {ok:true,code:"STOCK_DRAFT_NEEDS_BINDING",recordIds:[existing.id],evidenceRefs:[src.sourceId],data:{status:existing.status},retryable:false};}
 const prices=new Map(plan.data.lines.map(l=>[l.id,{productId:l.productId,unitCost:l.unitCost,unitSellingPrice:l.unitSellingPrice!,quantity:l.quantity,expires:l.expires}]));
 const d=await import("../workflow/quotations");
 const validUntil=new Date(Math.min(Date.now()+p.terms.validDays*86400000,...plan.data.lines.map(l=>Date.parse(l.expires))));
 const result=await d.createQuotationDraft({enquiryId,userId:owner.id,actorLabel:"Procurement worker (draft only)",paymentTerms:p.terms.paymentTerms,deliveryTerms:p.terms.deliveryTerms,deliveryAddress:p.terms.collectionLocation,requireCompleteCommercialPricing:true,stockDraft:{tx,prices,readyInDays:p.terms.readyInDays,validUntil,customerName,subtotal:plan.data.sellingSubtotal,tax:plan.data.tax,total:plan.data.sellingTotal,cost:plan.data.costTotal}});
 if(!result.ok)return no("STOCK_QUOTATION_VALIDATION_FAILED");
 const a:Anchor={org,enquiryId,quoteId:result.quotationId,sourceId:src.sourceId,sourceVersion:src.sourceVersion,planDigest:pinned,lineIds,buyer,termsHash:p.hash,salesBoxId:p.box.id};
 await tx.appSetting.create({data:{organizationId:org,key:sourceKey(result.quotationId),value:JSON.stringify(a)}});
 return {ok:true,code:"STOCK_DRAFT_NEEDS_BINDING",recordIds:[result.quotationId],evidenceRefs:[src.sourceId,...plan.evidenceRefs],data:{status:"AWAITING_APPROVAL"},retryable:false};
}
/** Recheck both stock and proposal authority in the locked dispatch transaction. */
export async function stockQuoteDispatchBlock(c:Tx,input:{organizationId:string;enquiryId:string;quoteId:string;ownerWorkflow:boolean;offerIds:readonly (string|null)[]}){
 const {organizationId:org,enquiryId,quoteId}=input;
 const marker=await c.appSetting.findFirst({where:{organizationId:org,key:sourceKey(quoteId)},select:{key:true}});
 if(!marker&&await c.appSetting.findFirst({where:{organizationId:org,key:"procurement.partner.quote.v1:"+quoteId},select:{key:true}}))return (await import('./partnerQuote')).partnerQuoteDispatchBlock(c,input);
 const reason=await stockQuoteBlock(c,org,enquiryId,quoteId);
 return reason??(await import('../commercial/proposalDispatchEvidence')).commercialProposalBlock(c,input);
}
export async function stockQuoteBlock(c:Tx,org:string,enquiryId:string,quoteId:string,acceptedAt?:Date){
 const hold="The stock valuation, available quantity, commercial terms or recipient changed. Prepare a current quotation before sending.";
 const marker=await c.appSetting.findFirst({where:{organizationId:org,key:sourceKey(quoteId)}});
 if(!marker){const partner=await c.appSetting.findFirst({where:{organizationId:org,key:"procurement.partner.quote.v1:"+quoteId},select:{key:true}});return partner?await(await import("./partnerQuote")).partnerQuoteBlock(c,org,enquiryId,quoteId,acceptedAt):await c.customerQuotationItem.count({where:{organizationId:org,quotationId:quoteId,stockUnitCost:{not:null}}})?hold:null;}
 const a=parseJson<Anchor|null>(marker.value,null),p=await currentPolicy(c,org);
 if(!a||a.org!==org||a.enquiryId!==enquiryId||a.quoteId!==quoteId||!p||p.hash!==a.termsHash||p.box.id!==a.salesBoxId)return hold;
 const current=await c.customerQuotation.findFirst({where:{id:quoteId,organizationId:org,enquiryId},include:{items:true,enquiry:{select:{customerEmail:true,contactId:true}}}});
 const q=current?await(await import("./ownerNativeQuoteEdit")).ownerQuoteBasis(c,current,acceptedAt):null;
 if(!q||!q.validityDate||(acceptedAt?q.validityDate<acceptedAt:q.validityDate<=new Date())||!q.internalCostComplete||normalize(q.customerEmail)!==a.buyer||normalize(q.enquiry.customerEmail)!==a.buyer)return hold;
 const m=await c.message.findFirst({where:{id:a.sourceId,organizationId:org,enquiryId,direction:"INBOUND",channel:"EMAIL"},select:{id:true,body:true,bodyHash:true,subject:true,rawMeta:true,bodyTablesJson:true,fromAddress:true,attachments:{select:{id:true,sha256:true,sizeBytes:true,mimeType:true},orderBy:{id:"asc"}}}});
 if(!m||m.body===null||h(m.body)!==m.bodyHash||normalize(parseEmailAddress(m.fromAddress))!==a.buyer||procurementRequestSourceVersion(m)!==a.sourceVersion)return hold;
 const known=q.enquiry.contactId&&await c.contact.findFirst({where:{organizationId:org,id:q.enquiry.contactId,kind:"CUSTOMER",email:{equals:a.buyer,mode:"insensitive"}},select:{id:true}});
 if(!known&&await readCurrentNativeBuyerRecipient(c,org,enquiryId,a.sourceId)!==a.buyer)return hold;
 if(requiresStandaloneWorkbookStockProof(m.body,m.subject,m.attachments)&&!await verifiedAttachmentOnlyStockSource(c,org,enquiryId,a.sourceId,a.sourceVersion))return hold;
 const v=await calculateCoveredStockPlan(c,org,enquiryId,{sourceId:a.sourceId,sourceVersion:a.sourceVersion,allowCommercialData:true},{lineIds:a.lineIds},false,q.status==="SENT"?q.id:undefined);
 if(!v.ok||!("digest" in v.data)||v.data.digest!==a.planDigest||v.data.currency!==q.currency||v.data.sellingSubtotal!==Number(q.subtotal).toFixed(2)||v.data.tax!==Number(q.taxAmount).toFixed(2)||v.data.sellingTotal!==Number(q.total).toFixed(2)||v.data.costTotal!==Number(q.internalCostTotal).toFixed(2)||v.data.lines.length!==q.items.length)return hold;
 for(const l of v.data.lines){const row=q.items.find(i=>i.enquiryItemId===l.id);if(!row||row.quantity!==l.quantity||row.stockQuantity!==l.quantity||row.procureQuantity!==0||Number(row.stockUnitCost).toFixed(4)!==l.unitCost||Number(row.unitPrice).toFixed(2)!==l.unitSellingPrice)return hold;}
 return null;
}
export async function invalidateChangedStockDraft(org:string,enquiryId:string,quoteId:string,approvalId:string){
 const tracked=await db.appSetting.findFirst({where:{organizationId:org,key:sourceKey(quoteId)},select:{key:true}});if(!tracked)return (await import("./partnerQuote")).invalidatePartnerQuote(org,enquiryId,quoteId,approvalId);
 return db.$transaction(async tx=>{
  await (await import("../commercial/enquiryLock")).lockCommercialEnquiry(tx,enquiryId);
  const q=await tx.customerQuotation.findFirst({where:{id:quoteId,organizationId:org,enquiryId,sentAt:null,status:{in:["AWAITING_APPROVAL","APPROVED"]}},select:{id:true}});if(!q)return null;
  const reason=await stockQuoteBlock(tx,org,enquiryId,quoteId);if(!reason)return null;
  const changed=await tx.approval.updateMany({where:{id:approvalId,organizationId:org,entityId:quoteId,enquiryId,type:"CUSTOMER_QUOTATION",status:{in:["PENDING","APPROVED"]},invalidatedAt:null},data:{status:"CHANGES_REQUESTED",invalidatedAt:new Date(),invalidatedReason:reason}});
  if(changed.count){
   await tx.customerQuotation.updateMany({where:{id:quoteId,organizationId:org,enquiryId,sentAt:null},data:{status:"SUPERSEDED"}});
   const key="procurement.agent.run.v1:"+enquiryId;const row=await tx.appSetting.findFirst({where:{organizationId:org,key}});
   const state=parseJson<Record<string,unknown>|null>(row?.value??null,null);
   if(state?.boundStockDraft===quoteId){delete state.boundStockDraft;delete state.pendingStockDraft;delete state.pricedStock;state.phase="INVENTORY_OBSERVED";state.lastCode="STOCK_DRAFT_INVALIDATED";await tx.appSetting.update({where:{organizationId_key:{organizationId:org,key}},data:{value:JSON.stringify(state)}});await (await import("../workflow/jobs")).enqueueJob({type:"EXTRACT_ENQUIRY",payload:{enquiryId},idempotencyKey:"proc-agent-stock-reprice:"+approvalId},tx);}
  }
  return reason;
 });
}
export async function bindStockDraft(quoteId:string,org:string,enquiryId:string){
 const block=await stockQuoteBlock(db,org,enquiryId,quoteId);if(block)return no("STOCK_QUOTATION_RECHECK_REQUIRED");
 const r=await (await import("../commercial/sendFlow")).bindQuotationApproval(quoteId);
 if(!r.ok||!r.approvalId)return no("STOCK_QUOTATION_BINDING_FAILED");
 const a=await db.approval.findFirst({where:{id:r.approvalId,organizationId:org,enquiryId,entityId:quoteId,type:"CUSTOMER_QUOTATION",status:"PENDING",contentHash:{not:null},invalidatedAt:null,boundMailboxRole:"SALES"}});
 return a?{ok:true,code:"CUSTOMER_DRAFT_BOUND_FOR_OWNER",data:{status:"AWAITING_APPROVAL",version:a.documentVersion},recordIds:[quoteId,a.id],evidenceRefs:[a.id],retryable:false}:no("STOCK_QUOTATION_BINDING_FAILED");
}
