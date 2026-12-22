import type {Prisma} from "@prisma/client";
import {createHash} from "node:crypto";
import {z} from "zod";
import {parseJson} from "../json";
import {parseEmailAddress} from "../intake/identity";
import {releaseAllocationPlan,computeAllocationCandidate} from "../unattended/allocation";
import {createQuotationDraft} from "../workflow/quotations";
import {partnerAuthorityState} from "./signedOfferAuthority";
type Tx=Prisma.TransactionClient;
const h=(s:unknown)=>createHash("sha256").update(JSON.stringify(s)).digest("hex");
const clause=z.string().min(3).max(280).regex(/^[^\x00-\x1f<>@]+$/);
const terms=z.object({payment:clause,delivery:clause,location:clause,extraDays:z.number().int().min(0).max(30),validHours:z.number().int().min(1).max(2160)}).strict();
type Anchor={org:string;enquiryId:string;eventId:string;quoteId:string;boxId:string;buyer:string;planId:string;planHash:string;policyHash:string;versions:string[];priceKey:string};
const key=(id:string)=>"procurement.partner.quote.v1:"+id;
const hold="Supplier evidence, customer pricing, stock, terms, mailbox or allocated quantities changed. Prepare a current quotation.";
const buyerDelivery=(text:string)=>text+" Lead times start when our purchase order is received by the supplier.";
const normalize=(v:string|null|undefined)=>String(v??"").trim().toLowerCase();
async function readTerms(tx:Tx,org:string,enquiryId:string){
 const p=parseJson<{enabled?:boolean;processor?:string;allowCommercialData?:boolean;allowFirmCommercialEvidence?:boolean;mailbox?:string;customerQuoteTerms?:unknown}|null>((await tx.appSetting.findFirst({where:{organizationId:org,key:"procurement.agent.v1"}}))?.value??null,null),t=terms.safeParse(p?.customerQuoteTerms);
 if(!t.success||!p?.enabled||p.processor!=="OPENAI_RESPONSES"||!p.allowCommercialData||!p.allowFirmCommercialEvidence||!p.mailbox)return null;
 const [enq,m,box,policy,rules]=await Promise.all([tx.enquiry.findFirst({where:{id:enquiryId,organizationId:org,archivedAt:null},select:{contactId:true,customerEmail:true,organization:{select:{defaultCurrency:true,minMarginPct:true,taxEnabled:true,taxRatePct:true}},customer:{select:{tier:true}}}}),tx.message.findFirst({where:{enquiryId,organizationId:org,channel:"EMAIL",direction:"INBOUND"},select:{id:true,fromAddress:true,bodyHash:true}}),tx.mailboxConnection.findFirst({where:{organizationId:org,role:"SALES",status:"CONNECTED",address:{equals:p.mailbox,mode:"insensitive"}},select:{id:true,address:true}}),tx.sourcingPolicy.findFirst({where:{organizationId:org},select:{commercialWorkflow:true,pausedAt:true}}),tx.pricingRule.findMany({where:{organizationId:org,isActive:true},orderBy:{id:"asc"},select:{id:true,updatedAt:true,type:true,value:true,scope:true}})]);
 const buyer=normalize(m?.fromAddress?parseEmailAddress(m.fromAddress):null);
 if(!enq?.contactId||!m||!buyer||!box||!rules.length||buyer!==normalize(enq.customerEmail)||policy?.commercialWorkflow!=="OWNER_APPROVAL"||policy.pausedAt)return null;
 const contact=await tx.contact.findFirst({where:{organizationId:org,id:enq.contactId,email:buyer,kind:"CUSTOMER"},select:{name:true,companyName:true}});if(!contact?.name&&!contact?.companyName)return null;
 return {buyer,name:contact.companyName||contact.name!,box,terms:t.data,termsKey:h([t.data,m.id,m.bodyHash,contact]),priceKey:h([rules,enq.organization,enq.customer?.tier??"STANDARD"])};
}
export async function draftPartnerQuote(tx:Tx,org:string,enquiryId:string,eventId:string,planId:string,planHash:string){
 const t=await readTerms(tx,org,enquiryId);if(!t)return null;
 const plan=await tx.sourcingAllocationPlan.findFirst({where:{id:planId,organizationId:org,enquiryId,inputHash:planHash,status:{in:["CANDIDATE","RELEASED"]}},include:{lines:true}});
 if(!plan||!plan.standardTotal||plan.currency!=="AED"||!plan.lines.length||plan.lines.some(l=>l.status!=="AWARDED"||!l.offerVersionId||l.stockQty!==0||l.purchaseQty!==l.requestedQty))return null;
 const versions=await tx.sourcingOfferVersion.findMany({where:{organizationId:org,enquiryId,id:{in:plan.lines.flatMap(l=>l.offerVersionId?[l.offerVersionId]:[])}},orderBy:{id:"asc"}});
 if(versions.length!==plan.lines.length)return null;
 for(const v of versions){if(await partnerAuthorityState(tx,v)!=="VERIFIED")return null;}
 const preview=await computeAllocationCandidate(enquiryId,{client:tx,preview:true});
 if(preview.summary.inputHash!==planHash||preview.summary.coverage.complete!==true||preview.summary.standardTotal!==Number(plan.standardTotal))return null;
 const existing=await tx.customerQuotation.findFirst({where:{organizationId:org,enquiryId,status:{in:["AWAITING_APPROVAL","DRAFT","APPROVED","SENT"]}},orderBy:{version:"desc"}});
 if(existing){const a=parseJson<Anchor|null>((await tx.appSetting.findFirst({where:{organizationId:org,key:key(existing.id)}}))?.value??null,null);return a?.planId===plan.id&&a.planHash===planHash&&existing.status==="AWAITING_APPROVAL"&&!(await partnerQuoteBlock(tx,org,enquiryId,existing.id))?existing.id:null;}
 const release=await releaseAllocationPlan({enquiryId,actorLabel:"Procurement worker (verified allocation only)",locked:{client:tx,planId, inputHash:planHash}});if(!release.released||release.planId!==planId)return null;
 const deadline=new Date(Math.min(Date.now()+t.terms.validHours*3600000,...versions.map(v=>v.validityDate!.getTime())));
 const d=await createQuotationDraft({enquiryId,userId:"system-procurement",actorLabel:"Procurement worker (draft only)",requireCompleteCommercialPricing:true,paymentTerms:t.terms.payment,deliveryTerms:buyerDelivery(t.terms.delivery),deliveryAddress:t.terms.location,partnerDraft:{tx,customerName:t.name,validUntil:deadline,extraDays:t.terms.extraDays}});
 if(!d.ok)return null;
 const q=await tx.customerQuotation.findFirst({where:{id:d.quotationId,organizationId:org,enquiryId,status:"AWAITING_APPROVAL"},include:{items:true}});
 if(!q||q.currency!==plan.currency||q.internalCostTotal==null||Number(q.internalCostTotal)!==Number(plan.standardTotal)||!q.internalCostComplete||!q.total||q.items.length!==versions.length||q.items.some(l=>!l.supplierOfferId||l.priceStatus!=="PRICED"||l.leadTimeDays==null||l.stockQuantity!==0||l.procureQuantity!==l.quantity))throw Error("Partner quotation failed cost and quantity reconciliation");
 const a:Anchor={org,enquiryId,eventId,quoteId:q.id,boxId:t.box.id,buyer:t.buyer,planId,planHash,policyHash:t.termsKey,priceKey:t.priceKey,versions:versions.map(v=>v.id)};
 await tx.appSetting.create({data:{organizationId:org,key:key(q.id),value:JSON.stringify(a)}});return q.id;
}
export async function invalidatePartnerQuote(org:string,enquiryId:string,quoteId:string,approvalId:string){
 const {db}=await import("../db"),raw=await db.appSetting.findFirst({where:{organizationId:org,key:key(quoteId)}});if(!raw)return null;
 return db.$transaction(async tx=>{
  await(await import("../commercial/enquiryLock")).lockCommercialEnquiry(tx,enquiryId);
  const a=parseJson<Anchor|null>(raw.value,null);if(!a||a.org!==org||a.enquiryId!==enquiryId||a.quoteId!==quoteId)return hold;
  const quote=await tx.customerQuotation.findFirst({where:{id:quoteId,organizationId:org,enquiryId,sentAt:null,status:{in:["AWAITING_APPROVAL","APPROVED"]}}});if(!quote)return null;
  const reason=await partnerQuoteBlock(tx,org,enquiryId,quoteId);if(!reason)return null;
  const changed=await tx.approval.updateMany({where:{id:approvalId,organizationId:org,entityId:quoteId,enquiryId,type:"CUSTOMER_QUOTATION",status:{in:["PENDING","APPROVED"]},invalidatedAt:null},data:{status:"CHANGES_REQUESTED",invalidatedAt:new Date(),invalidatedReason:reason}});
  if(changed.count){await tx.customerQuotation.updateMany({where:{id:quoteId,organizationId:org,sentAt:null},data:{status:"SUPERSEDED"}});
   await(await import("../unattended/allocation")).invalidatePlan(a.planId,reason,tx);const rk="procurement.reply.result:"+a.eventId;
   const r=parseJson<Record<string,unknown>|null>((await tx.appSetting.findFirst({where:{organizationId:org,key:rk}}))?.value??null,null);
   if(r?.boundQuote===quoteId){delete r.plan;delete r.boundQuote;delete r.approvalId;delete r.pendingQuote;r.phase="OFFERS_RECORDED";await tx.appSetting.update({where:{organizationId_key:{organizationId:org,key:rk}},data:{value:JSON.stringify(r)}});
    await(await import("../workflow/jobs")).enqueueJob({type:"PROCUREMENT_AGENT_REPLY",payload:{enquiryId,eventId:a.eventId},idempotencyKey:"procurement.partner.reprice:"+approvalId},tx);}
  }return reason;
 },{timeout:25000});
}

export async function partnerQuoteBlock(tx:Tx,org:string,enquiryId:string,quoteId:string){
 const marker=await tx.appSetting.findFirst({where:{organizationId:org,key:key(quoteId)}});if(!marker)return null;
 const a=parseJson<Anchor|null>(marker.value,null),t=await readTerms(tx,org,enquiryId);
 if(!a||!t||a.org!==org||a.enquiryId!==enquiryId||a.quoteId!==quoteId||t.box.id!==a.boxId||t.buyer!==a.buyer||t.termsKey!==a.policyHash||t.priceKey!==a.priceKey)return hold;
 const [q,plan]=await Promise.all([tx.customerQuotation.findFirst({where:{organizationId:org,id:quoteId,enquiryId},include:{items:true}}),tx.sourcingAllocationPlan.findFirst({where:{organizationId:org,id:a.planId,enquiryId,status:"RELEASED",inputHash:a.planHash},include:{lines:true}})]);
 if(!q||!plan||!q.validityDate||q.validityDate<=new Date()||normalize(q.customerEmail)!==t.buyer||q.paymentTerms!==t.terms.payment||q.deliveryTerms!==buyerDelivery(t.terms.delivery)||q.deliveryAddress!==t.terms.location||q.items.length!==a.versions.length||plan.lines.length!==a.versions.length||!q.internalCostComplete||q.internalCostTotal!==Number(plan.standardTotal))return hold;
 const preview=await computeAllocationCandidate(enquiryId,{client:tx,preview:true});if(preview.summary.inputHash!==a.planHash||!preview.summary.coverage.complete)return hold;
 const vs=await tx.sourcingOfferVersion.findMany({where:{organizationId:org,enquiryId,id:{in:a.versions}}});if(vs.length!==a.versions.length)return hold;
 for(const v of vs){if(await partnerAuthorityState(tx,v)!=="VERIFIED")return hold;const row=q.items.find(l=>l.enquiryItemId===v.enquiryItemId);
  const allocated=plan.lines.find(l=>l.enquiryItemId===v.enquiryItemId&&l.offerVersionId===v.id&&l.status==="AWARDED");if(!row||!allocated||row.quantity!==allocated.requestedQty||row.procureQuantity!==allocated.purchaseQty||row.stockQuantity!==0||row.costIncomplete||row.leadTimeDays!==v.leadTimeDays!+t.terms.extraDays||!row.supplierOfferId||!await tx.supplierOffer.findFirst({where:{id:row.supplierOfferId,organizationId:org,sourcingOfferVersionId:v.id,isEligible:true}}))return hold;
 }
 return null;
}
