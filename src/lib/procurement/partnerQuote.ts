import {readEffectiveNativePolicyJson} from "./nativeCommercialConsent";
import {readCurrentNativeBuyerRecipient} from "./nativeBuyerRecipient";
import {Prisma} from "@prisma/client";
import {createHash} from "node:crypto";
import {z} from "zod";
import {counterBasis,type RevisionProof} from "./counterBasis";
import {parseJson} from "../json";
import {parseEmailAddress} from "../intake/identity";
import {releaseAllocationPlan,computeAllocationCandidate} from "../unattended/allocation";
import {createQuotationDraft} from "../workflow/quotations";
import {partnerAuthorityState} from "./signedOfferAuthority";
import {exactBlendedPrice,exactMixedAllocation,mixedStockValuation} from "./mixedStockValuation";
import {resolvePricingRule} from "../pricing/rules";
import {releaseQuotationReservationsInTransaction} from "../inventory/reservations";
import {withOrdinaryWorkbookSnapshot,withOrdinaryWorkbookRead} from "./ordinaryWorkbookSource";
type Tx=Prisma.TransactionClient;
const h=(s:unknown)=>createHash("sha256").update(JSON.stringify(s)).digest("hex");
const clause=z.string().min(3).max(280).regex(/^[^\x00-\x1f<>@]+$/);
const terms=z.object({payment:clause,delivery:clause,location:clause,extraDays:z.number().int().min(0).max(30),validHours:z.number().int().min(1).max(2160)}).strict();
type Anchor={org:string;enquiryId:string;eventId:string;quoteId:string;boxId:string;buyer:string;planId:string;planHash:string;policyHash:string;versions:string[];priceKey:string;revision?:RevisionProof;amountDigest:string;mixed?:{proofDigest:string;stockCostTotal:string;amountDigest:string}};
const financial=(q:{currency:string;subtotal:number;taxAmount:number;total:number;internalCostTotal:number|null;items:Array<{enquiryItemId:string|null;quantity:number;unit:string;unitPrice:number|null;lineTotal:number|null;costPrice:number|null;supplierOfferId:string|null}>})=>h([q.currency,q.subtotal,q.taxAmount,q.total,q.internalCostTotal,q.items.map(l=>[l.enquiryItemId,l.quantity,l.unit,l.unitPrice,l.lineTotal,l.costPrice,l.supplierOfferId]).sort((a,b)=>String(a[0]).localeCompare(String(b[0])))]);
const mixedFinancial=(q:{items:Array<{enquiryItemId:string|null;stockQuantity:number;procureQuantity:number;stockUnitCost:number|null;procureUnitCost:number|null;leadTimeDays:number|null;validityDate:Date|null}>})=>h(q.items.map(l=>[l.enquiryItemId,l.stockQuantity,l.procureQuantity,l.stockUnitCost,l.procureUnitCost,l.leadTimeDays,l.validityDate?.toISOString()??null]).sort((a,b)=>String(a[0]).localeCompare(String(b[0]))));
const key=(id:string)=>"procurement.partner.quote.v1:"+id;
const hold="Supplier evidence, customer pricing, stock, terms, mailbox or allocated quantities changed. Prepare a current quotation.";
const buyerDelivery=(text:string,mixed=false)=>text+(mixed?" Supplier-sourced lead times start when our purchase order is received by the supplier. Stock-only readiness is shown separately; a partially stocked line uses the longer of its stock readiness and supplier lead time.":" Lead times start when our purchase order is received by the supplier.");
const normalize=(v:string|null|undefined)=>String(v??"").trim().toLowerCase();
async function readTerms(tx:Tx,org:string,enquiryId:string){
 const p=parseJson<{enabled?:boolean;processor?:string;allowCommercialData?:boolean;allowFirmCommercialEvidence?:boolean;mailbox?:string;customerQuoteTerms?:unknown}|null>(await readEffectiveNativePolicyJson(tx,org),null),t=terms.safeParse(p?.customerQuoteTerms);
 if(!t.success||!p?.enabled||p.processor!=="OPENAI_RESPONSES"||!p.allowCommercialData||!p.allowFirmCommercialEvidence||!p.mailbox)return null;
 const original=await (await import("./responsesAgent")).caseRequestSource(tx,org,{enquiryId,jobId:"",workerId:"",attempt:0});if(!original.data)return null;
 const [enq,m,box,policy,rules]=await Promise.all([tx.enquiry.findFirst({where:{id:enquiryId,organizationId:org,archivedAt:null},select:{contactId:true,customerEmail:true,organization:{select:{defaultCurrency:true,minMarginPct:true,taxEnabled:true,taxRatePct:true}},customer:{select:{tier:true}}}}),tx.message.findFirst({where:{id:original.data.sourceId,enquiryId,organizationId:org,channel:"EMAIL",direction:"INBOUND"},select:{id:true,fromAddress:true,bodyHash:true}}),tx.mailboxConnection.findFirst({where:{organizationId:org,role:"SALES",status:"CONNECTED",address:{equals:p.mailbox,mode:"insensitive"}},select:{id:true,address:true}}),tx.sourcingPolicy.findFirst({where:{organizationId:org},select:{commercialWorkflow:true,pausedAt:true}}),tx.pricingRule.findMany({where:{organizationId:org,isActive:true},orderBy:{id:"asc"},select:{id:true,updatedAt:true,type:true,value:true,scope:true}})]);
 const buyer=normalize(m?.fromAddress?parseEmailAddress(m.fromAddress):null);
 if(!enq?.contactId||!m||!buyer||!box||!rules.length||buyer!==normalize(enq.customerEmail)||policy?.commercialWorkflow!=="OWNER_APPROVAL"||policy.pausedAt)return null;
 const contact=await tx.contact.findFirst({where:{organizationId:org,id:enq.contactId,email:buyer,kind:"CUSTOMER"},select:{name:true,companyName:true}});
 const firstContact=!contact&&await readCurrentNativeBuyerRecipient(tx,org,enquiryId,m.id)===buyer;
 if(!firstContact&&!contact?.name&&!contact?.companyName)return null;
 return {buyer,name:contact?.companyName||contact?.name||buyer,box,terms:t.data,termsKey:h([t.data,m.id,m.bodyHash,contact,...(firstContact?["CASE_SCOPED_AUTHENTICATED_SENDER",buyer]:[])]),priceKey:h([rules,enq.organization,enq.customer?.tier??"STANDARD"])};
}
export async function draftPartnerQuote(tx:Tx,org:string,enquiryId:string,eventId:string,planId:string,planHash:string){
 return withOrdinaryWorkbookSnapshot(tx,()=>draftPartnerQuoteInner(tx,org,enquiryId,eventId,planId,planHash));
}
async function draftPartnerQuoteInner(tx:Tx,org:string,enquiryId:string,eventId:string,planId:string,planHash:string){
 const t=await readTerms(tx,org,enquiryId);if(!t)return null;
 const plan=await tx.sourcingAllocationPlan.findFirst({where:{id:planId,organizationId:org,enquiryId,inputHash:planHash,status:{in:["CANDIDATE","RELEASED"]}},include:{lines:true}});
 if(!plan||!plan.standardTotal||plan.currency!=="AED"||!plan.lines.length)return null;
 const mixed=exactMixedAllocation(plan.lines),awarded=plan.lines.filter(l=>l.status==="AWARDED");
 if(!mixed&&plan.lines.some(l=>l.status!=="AWARDED"||!l.offerVersionId||l.stockQty!==0||l.purchaseQty!==l.requestedQty))return null;
 const versions=await tx.sourcingOfferVersion.findMany({where:{organizationId:org,enquiryId,id:{in:plan.lines.flatMap(l=>l.offerVersionId?[l.offerVersionId]:[])}},orderBy:{id:"asc"}});
 if(!versions.length||versions.length!==awarded.length)return null;
 for(const v of versions){if(await partnerAuthorityState(tx,v)!=="VERIFIED")return null;}
 const preview=await computeAllocationCandidate(enquiryId,{client:tx,preview:true});
 if(preview.summary.inputHash!==planHash||preview.summary.coverage.complete!==true||preview.summary.standardTotal!==Number(plan.standardTotal))return null;
 const existing=await tx.customerQuotation.findFirst({where:{organizationId:org,enquiryId,status:{in:["AWAITING_APPROVAL","DRAFT","APPROVED","SENT"]}},orderBy:{version:"desc"}});
 if(existing){const a=parseJson<Anchor|null>((await tx.appSetting.findFirst({where:{organizationId:org,key:key(existing.id)}}))?.value??null,null);return a?.planId===plan.id&&a.planHash===planHash&&existing.status==="AWAITING_APPROVAL"&&!(await partnerQuoteBlock(tx,org,enquiryId,existing.id))?existing.id:null;}
 const stock=mixed?await mixedStockValuation(tx,org,enquiryId,plan.currency,plan.lines,t.terms):null;if(mixed&&!stock)return null;
 const release=await releaseAllocationPlan({enquiryId,actorLabel:"Procurement worker (verified allocation only)",locked:{client:tx,planId, inputHash:planHash,...(stock?{nativeDraftStock:{digest:stock.digest,customerTerms:{payment:t.terms.payment,delivery:t.terms.delivery,location:t.terms.location}}}:{})}});if(!release.released||release.planId!==planId)return null;
 const deadline=new Date(Math.min(Date.now()+t.terms.validHours*3600000,...versions.map(v=>v.validityDate!.getTime()),...(stock?[Date.now()+stock.terms.validDays*86400000,...stock.lines.map(v=>Date.parse(v.expires))]:[])));
 const d=await createQuotationDraft({enquiryId,userId:"system-procurement",actorLabel:"Procurement worker (draft only)",requireCompleteCommercialPricing:true,paymentTerms:t.terms.payment,deliveryTerms:buyerDelivery(t.terms.delivery,!!stock),deliveryAddress:t.terms.location,partnerDraft:{tx,customerName:t.name,validUntil:deadline,extraDays:t.terms.extraDays,...(stock?{mixedStock:{prices:new Map(stock.lines.map(l=>[l.id,l])),readyInDays:stock.terms.readyInDays,stockCostTotal:stock.stockCostTotal,purchaseCostTotal:plan.standardTotal.toString()}}:{})}});
 if(!d.ok){if(stock)throw Error("The mixed draft could not reconcile its verified costs; no allocation was committed.");return null;}
 const q=await tx.customerQuotation.findFirst({where:{id:d.quotationId,organizationId:org,enquiryId,status:"AWAITING_APPROVAL"},include:{items:true}});
 const expected=new Prisma.Decimal(plan.standardTotal).plus(stock?.stockCostTotal??0);
 if(!q||q.currency!==plan.currency||q.internalCostTotal==null||!new Prisma.Decimal(String(q.internalCostTotal)).equals(expected)||!q.internalCostComplete||!q.total||q.items.length!==plan.lines.length||q.items.some(l=>l.priceStatus!=="PRICED"||l.leadTimeDays==null||!plan.lines.some(p=>p.enquiryItemId===l.enquiryItemId&&p.requestedQty===l.quantity&&p.stockQty===l.stockQuantity&&p.purchaseQty===l.procureQuantity&&(p.status==="AWARDED"?!!l.supplierOfferId:p.status==="STOCK"&&!!stock&&!l.supplierOfferId&&l.stockUnitCost!=null))))throw Error("Partner quotation failed cost and quantity reconciliation");
 const a:Anchor={org,enquiryId,eventId,quoteId:q.id,boxId:t.box.id,buyer:t.buyer,planId,planHash,policyHash:t.termsKey,priceKey:t.priceKey,amountDigest:financial(q),versions:versions.map(v=>v.id),...(stock?{mixed:{proofDigest:stock.digest,stockCostTotal:stock.stockCostTotal,amountDigest:mixedFinancial(q)}}:{})};
 await tx.appSetting.create({data:{organizationId:org,key:key(q.id),value:JSON.stringify(a)}});return q.id;
}
export async function draftCounterQuote(tx:Tx,org:string,enquiryId:string,rev:RevisionProof){
 const b=await counterBasis(tx,org,enquiryId,rev);if(!b||b.decision==="UNSUPPORTED")return null;if(b.decision==="OUTSIDE")return {outside:true as const};
 const src=b.q,prev=parseJson<Anchor|null>((await tx.appSetting.findFirst({where:{organizationId:org,key:key(src.id)}}))?.value??null,null),t=await readTerms(tx,org,enquiryId);
 if(!prev||prev.revision||prev.mixed||!t||await partnerQuoteBlock(tx,org,enquiryId,src.id)||await tx.salesOrder.findFirst({where:{organizationId:org,enquiryId,status:{not:"CANCELLED"}}}))return null;
 const next=await tx.customerQuotation.findFirst({where:{organizationId:org,enquiryId,version:{gt:src.version}},orderBy:{version:"desc"}});
 if(next){const a=parseJson<Anchor|null>((await tx.appSetting.findFirst({where:{organizationId:org,key:key(next.id)}}))?.value??null,null);return a?.revision?.eventId===rev.eventId&&next.status==="AWAITING_APPROVAL"&&!(await partnerQuoteBlock(tx,org,enquiryId,next.id))?{id:next.id}:null;}
 const made=await createQuotationDraft({enquiryId,userId:"system-procurement",actorLabel:"Procurement worker (buyer counteroffer draft only)",requireCompleteCommercialPricing:true,paymentTerms:t.terms.payment,deliveryTerms:buyerDelivery(t.terms.delivery),deliveryAddress:t.terms.location,partnerDraft:{tx,customerName:t.name,validUntil:src.validityDate!,extraDays:t.terms.extraDays}});
 if(!made.ok)return null;const q=await tx.customerQuotation.findFirstOrThrow({where:{organizationId:org,id:made.quotationId,enquiryId},include:{items:true}});
 if(q.version!==src.version+1||q.validityDate?.valueOf()!==src.validityDate?.valueOf()||q.currency!==src.currency||q.taxAmount!==0||q.internalCostTotal!==src.internalCostTotal||q.items.length!==b.lines.length)throw Error("Counteroffer base no longer matches original");
 for(const l of q.items){const x=b.lines.find(v=>v.id===l.enquiryItemId);if(!x||x.qty!==l.quantity||x.seller!==l.supplierOfferId)throw Error("Counteroffer allocation no longer matches original");await tx.customerQuotationItem.update({where:{id:l.id},data:{unitPrice:x.unit,lineTotal:x.total,pricingSource:"RULE"}});}
 await tx.customerQuotation.update({where:{id:q.id},data:{subtotal:b.total,total:b.total,changeSummary:"Buyer-requested "+rev.discountPct+"% unit discount on issued version "+src.version+". Verified against current cost and tenant pricing limits; a new approval is required."}});
 const final=await tx.customerQuotation.findFirstOrThrow({where:{id:q.id,organizationId:org,enquiryId},include:{items:true}});const anchor:Anchor={...prev,quoteId:q.id,amountDigest:financial(final),revision:{...rev,policy:b.policyKey}};
 await tx.appSetting.create({data:{organizationId:org,key:key(q.id),value:JSON.stringify(anchor)}});return {id:q.id};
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
   if(a.mixed)await releaseQuotationReservationsInTransaction(tx,{organizationId:org,quotationId:quoteId,reason});
   await(await import("../unattended/allocation")).invalidatePlan(a.planId,reason,tx);const rk="procurement.reply.result:"+a.eventId;
   const r=parseJson<Record<string,unknown>|null>((await tx.appSetting.findFirst({where:{organizationId:org,key:rk}}))?.value??null,null);
   if(r?.boundQuote===quoteId){delete r.plan;delete r.boundQuote;delete r.approvalId;delete r.pendingQuote;r.phase="OFFERS_RECORDED";await tx.appSetting.update({where:{organizationId_key:{organizationId:org,key:rk}},data:{value:JSON.stringify(r)}});
    await(await import("../workflow/jobs")).enqueueJob({type:"PROCUREMENT_AGENT_REPLY",payload:{enquiryId,eventId:a.eventId},idempotencyKey:"procurement.partner.reprice:"+approvalId},tx);}
  }return reason;
 },{timeout:25000});
}

export async function partnerQuoteBlock(tx:Tx,org:string,enquiryId:string,quoteId:string,acceptedAt?:Date){
 return withOrdinaryWorkbookRead(tx,c=>partnerQuoteBlockInner(c,org,enquiryId,quoteId,acceptedAt));
}
type VerifiedDispatchLink={itemId:string;versionId:string;linkDigest:string;versionDigest:string};
/** Final dispatch only: the complete partner guard obtains exact same-transaction
 * authority; the generic proposal guard is redundant only for precisely those
 * reread links and versions. No proof is accepted from a caller or reused. */
export async function partnerQuoteDispatchBlock(tx:Tx,input:{organizationId:string;enquiryId:string;quoteId:string;ownerWorkflow:boolean;offerIds:readonly (string|null)[]}):Promise<string|null>{
 const {organizationId:org,enquiryId,quoteId}=input;
 return withOrdinaryWorkbookRead(tx,async c=>{
  const verified=new Map<string,VerifiedDispatchLink>();
  const reason=await partnerQuoteBlockInner(c,org,enquiryId,quoteId,undefined,verified);
  if(reason)return reason;
  const ids=[...new Set(input.offerIds.filter((id):id is string=>!!id))];
  const generic=()=>import('../commercial/proposalDispatchEvidence').then(m=>m.commercialProposalBlock(c,input));
  if(!ids.length||ids.length!==verified.size||ids.some(id=>!verified.has(id)))return generic();
  const [links,versions,quote]=await Promise.all([
   c.supplierOffer.findMany({where:{organizationId:org,id:{in:ids}}}),
   c.sourcingOfferVersion.findMany({where:{organizationId:org,enquiryId,id:{in:[...verified.values()].map(p=>p.versionId)}}}),
   c.customerQuotation.findFirst({where:{organizationId:org,enquiryId,id:quoteId},include:{items:true}})
  ]);
  const currentIds=quote?.items.filter(l=>l.procureQuantity>0).map(l=>l.supplierOfferId);
  if(!currentIds||currentIds.length!==ids.length||currentIds.some(id=>!id||!verified.has(id))||new Set(currentIds).size!==ids.length||links.length!==ids.length||versions.length!==ids.length)return hold;
  for(const l of links){const proof=verified.get(l.id),v=versions.find(x=>x.id===proof?.versionId);if(!proof||!v||l.enquiryItemId!==proof.itemId||l.sourcingOfferVersionId!==proof.versionId||v.enquiryItemId!==proof.itemId||h(l)!==proof.linkDigest||h(v)!==proof.versionDigest)return hold;}
  return null;
 });
}
async function partnerQuoteBlockInner(tx:Tx,org:string,enquiryId:string,quoteId:string,acceptedAt?:Date,verified?:Map<string,VerifiedDispatchLink>):Promise<string|null>{
 const marker=await tx.appSetting.findFirst({where:{organizationId:org,key:key(quoteId)}});if(!marker)return null;
 const a=parseJson<Anchor|null>(marker.value,null),t=await readTerms(tx,org,enquiryId);
 if(!a||!t||a.org!==org||a.enquiryId!==enquiryId||a.quoteId!==quoteId||t.box.id!==a.boxId||t.buyer!==a.buyer||t.termsKey!==a.policyHash||t.priceKey!==a.priceKey)return hold;
 const [current,plan]=await Promise.all([tx.customerQuotation.findFirst({where:{organizationId:org,id:quoteId,enquiryId},include:{items:true}}),tx.sourcingAllocationPlan.findFirst({where:{organizationId:org,id:a.planId,enquiryId,status:"RELEASED",inputHash:a.planHash},include:{lines:true}})]);
 const q=current?await(await import("./ownerNativeQuoteEdit")).ownerQuoteBasis(tx,current,acceptedAt):null;
 if(!q||!plan||!plan.standardTotal||!a.amountDigest||a.amountDigest!==financial(q)||!q.validityDate||(acceptedAt?q.validityDate<acceptedAt:q.validityDate<=new Date())||normalize(q.customerEmail)!==t.buyer||q.paymentTerms!==t.terms.payment||q.deliveryTerms!==buyerDelivery(t.terms.delivery,!!a.mixed)||q.deliveryAddress!==t.terms.location||q.items.length!==plan.lines.length||plan.lines.filter(l=>l.status==="AWARDED").length!==a.versions.length||!q.internalCostComplete||q.internalCostTotal==null)return hold;
 let stock:Awaited<ReturnType<typeof mixedStockValuation>>=null;
 if(a.mixed){
  if(!a.mixed.proofDigest||a.mixed.amountDigest!==mixedFinancial(q)||!exactMixedAllocation(plan.lines)||await tx.stockReservation.count({where:{organizationId:org,idempotencyKey:{startsWith:"sourcing:plan:"+plan.id+":"}}}))return hold;
  stock=await mixedStockValuation(tx,org,enquiryId,plan.currency,plan.lines,t.terms,q);
  if(!stock||stock.digest!==a.mixed.proofDigest||stock.stockCostTotal!==a.mixed.stockCostTotal||!new Prisma.Decimal(String(q.internalCostTotal)).equals(new Prisma.Decimal(plan.standardTotal).plus(stock.stockCostTotal)))return hold;
  for(const l of stock.lines){const row=q.items.find(i=>i.enquiryItemId===l.id);if(!row||row.quantity!==l.requestedQty||row.stockQuantity!==l.quantity||row.procureQuantity!==l.purchaseQty||row.costIncomplete||row.priceStatus!=="PRICED"||row.stockUnitCost==null||!new Prisma.Decimal(String(row.stockUnitCost)).equals(l.unitCost)||row.unitPrice==null||l.purchaseQty===0&&(!!row.supplierOfferId||!new Prisma.Decimal(String(row.unitPrice)).equals(l.unitSellingPrice)||row.leadTimeDays!==stock.terms.readyInDays||row.validityDate?.toISOString()!==l.expires)||l.purchaseQty>0&&!row.supplierOfferId)return hold;}
 }else if(q.items.length!==a.versions.length||plan.lines.length!==a.versions.length||q.internalCostTotal!==Number(plan.standardTotal))return hold;
 if(a.revision){if(a.mixed||a.revision.originalId===q.id)return hold;const orig=parseJson<Anchor|null>((await tx.appSetting.findFirst({where:{organizationId:org,key:key(a.revision.originalId)}}))?.value??null,null);if(!orig||orig.revision||orig.mixed||orig.planHash!==a.planHash||await partnerQuoteBlock(tx,org,enquiryId,a.revision.originalId))return hold;const b=await counterBasis(tx,org,enquiryId,a.revision);if(!b||b.decision!=="PERMITTED"||q.version!==b.q.version+1||q.subtotal!==b.total||q.total!==b.total||q.taxAmount!==0||q.validityDate.valueOf()!==b.q.validityDate?.valueOf()||q.items.some(l=>!b.lines.some(x=>x.id===l.enquiryItemId&&x.seller===l.supplierOfferId&&x.qty===l.quantity&&x.unit===l.unitPrice&&x.total===l.lineTotal)))return hold;}
 const preview=await computeAllocationCandidate(enquiryId,{client:tx,preview:true,quoteId:q.id});if(preview.summary.inputHash!==a.planHash||!preview.summary.coverage.complete)return hold;
 const vs=await tx.sourcingOfferVersion.findMany({where:{organizationId:org,enquiryId,id:{in:a.versions}}});if(vs.length!==a.versions.length)return hold;
 let purchaseCost=new Prisma.Decimal(0);
 for(const v of vs){if(await partnerAuthorityState(tx,v,q.id)!=="VERIFIED")return hold;const row=q.items.find(l=>l.enquiryItemId===v.enquiryItemId);
  const allocated=plan.lines.find(l=>l.enquiryItemId===v.enquiryItemId&&l.offerVersionId===v.id&&l.status==="AWARDED");if(!row||!allocated||row.quantity!==allocated.requestedQty||row.procureQuantity!==allocated.purchaseQty||row.stockQuantity!==allocated.stockQty||row.costIncomplete||v.leadTimeDays==null||!row.supplierOfferId)return hold;
  const linked=await tx.supplierOffer.findFirst({where:{id:row.supplierOfferId,organizationId:org,sourcingOfferVersionId:v.id,isEligible:true}});if(!linked)return hold;
  if(stock){
   const evidence=parseJson<{sourcingPlanId?:string;sourcingEnquiryId?:string;landed?:{currency?:string;total?:number;requestedQuantity?:number;effectiveQuantity?:number;complete?:boolean;missing?:unknown[]}}>(linked.landedCostJson,{}),landed=evidence.landed;
   if(evidence.sourcingPlanId!==plan.id||evidence.sourcingEnquiryId!==enquiryId||landed?.complete!==true||landed.currency!==plan.currency||landed.requestedQuantity!==allocated.purchaseQty||landed.effectiveQuantity!==allocated.purchaseQty||!landed.total||!Number.isFinite(landed.total)||landed.total<=0||landed.missing?.length)return hold;
   purchaseCost=purchaseCost.plus(String(landed.total));
   if(allocated.stockQty>0){
    const st=stock.lines.find(l=>l.id===allocated.enquiryItemId);if(!st||row.unitPrice==null||row.costPrice==null||row.validityDate?.valueOf()!==Math.min(Date.parse(st.expires),v.validityDate!.valueOf())||row.leadTimeDays!==Math.max(stock.terms.readyInDays,v.leadTimeDays+t.terms.extraDays))return hold;
    const [rules,enquiry,item]=await Promise.all([tx.pricingRule.findMany({where:{organizationId:org,isActive:true}}),tx.enquiry.findFirst({where:{organizationId:org,id:enquiryId},select:{customer:{select:{tier:true}},organization:{select:{minMarginPct:true}}}}),tx.enquiryItem.findFirst({where:{organizationId:org,enquiryId,id:allocated.enquiryItemId},select:{category:true}})]);if(!enquiry||!item)return hold;
    const blended=exactBlendedPrice(st.cost,String(landed.total),allocated.requestedQty,resolvePricingRule(rules,item.category,enquiry.customer?.tier??"STANDARD"),enquiry.organization.minMarginPct);
    if(!blended||!new Prisma.Decimal(String(row.unitPrice)).equals(blended.unitSellingPrice)||!new Prisma.Decimal(String(row.costPrice)).equals(String(blended.unitCost)))return hold;
   }else if(row.leadTimeDays!==v.leadTimeDays+t.terms.extraDays)return hold;
  }else if(row.stockQuantity!==0||row.leadTimeDays!==v.leadTimeDays+t.terms.extraDays)return hold;
  verified?.set(linked.id,{itemId:v.enquiryItemId,versionId:v.id,linkDigest:h(linked),versionDigest:h(v)});
 }
 if(stock&&!purchaseCost.equals(plan.standardTotal))return hold;
 return null;
}
