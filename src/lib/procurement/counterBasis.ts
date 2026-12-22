import {Decimal} from "@prisma/client/runtime/library";
import {z} from "zod";
import type {Prisma} from "@prisma/client";
import {parseJson} from "../json";
type Tx=Prisma.TransactionClient;
export const discountPolicy=z.object({maxDiscountPct:z.number().min(0).max(50),minimumMarginPct:z.number().min(0).lt(100)}).strict();
export const discountArgs=z.object({sourceVersion:z.string().regex(/^[a-f0-9]{64}$/),quoteVersion:z.number().int().positive(),discountPct:z.number().int().min(1).max(99)}).strict();
export type RevisionProof={originalId:string;eventId:string;sourceVersion:string;reviewId:string;discountPct:number;policy:string};
const cash=(d:Decimal)=>d.toDecimalPlaces(2,Decimal.ROUND_HALF_UP);
export async function counterBasis(tx:Tx,org:string,enquiryId:string,r:RevisionProof){
 const [q,e,p,company,review]=await Promise.all([tx.customerQuotation.findFirst({where:{organizationId:org,id:r.originalId,enquiryId,status:"SENT",sentAt:{not:null}},include:{items:true}}),tx.sourcingMessage.findFirst({where:{organizationId:org,enquiryId,id:r.eventId,kind:"PROCUREMENT_AGENT_BUYER",status:"RECEIVED",mailboxRole:"SALES"}}),tx.appSetting.findFirst({where:{organizationId:org,key:"procurement.agent.v1"}}),tx.organization.findUnique({where:{id:org},select:{minMarginPct:true,taxEnabled:true}}),tx.customerAcceptanceReview.findFirst({where:{organizationId:org,id:r.reviewId,quotationId:r.originalId,mailboxRole:"SALES"}})]);
 if(!q||!e?.receivedAt||!company||!review||q.validityDate==null||q.validityDate<=new Date()||q.sentAt!>=e.receivedAt||!q.providerMessageId||!q.sentTo||q.sentTo!==e.recipient||q.customerEmail!==e.recipient||!e.senderAddress)return null;
 const source=parseJson<{review?:string;quote?:string;version?:number;hash?:string;parent?:string;external?:string}|null>(e.decisionJson,null);
 if(!source||source.hash!==r.sourceVersion||source.review!==r.reviewId||source.quote!==q.id||source.version!==q.version||source.parent!==q.providerMessageId||review.externalMessageId!==source.external||review.fromAddress!==q.sentTo||review.mailboxAddress!==e.senderAddress||review.quotationVersion!==q.version)return null;
 const expected="Please revise quotation "+q.quoteNumber+" v"+q.version+" with a "+r.discountPct+"% discount on all unit prices. All other terms unchanged.";
 if(e.body.trim().toLowerCase()!==expected.toLowerCase()||!await tx.outboundMessage.findFirst({where:{organizationId:org,kind:"CUSTOMER_QUOTATION",relatedType:"Enquiry",relatedId:enquiryId,recipient:q.sentTo,providerMessageId:source.parent,status:"SENT"}})||!await tx.approval.findFirst({where:{organizationId:org,enquiryId,entityId:q.id,type:"CUSTOMER_QUOTATION",status:"APPROVED",documentVersion:"v"+q.version,boundRecipient:q.sentTo,boundSender:e.senderAddress,boundMailboxRole:"SALES",invalidatedAt:null,contentHash:{not:null}}}))return null;
 const config=parseJson<{counterofferPolicy?:unknown}>(p?.value??null,{}),policy=discountPolicy.safeParse(config.counterofferPolicy);
 if(!policy.success||!q.internalCostComplete||q.internalCostTotal==null||q.internalCostTotal<=0||q.taxAmount!==0||company.taxEnabled||!q.items.length||q.items.some(l=>!l.enquiryItemId||l.unitPrice==null||l.unitPrice<=0||l.costIncomplete||l.lineTotal==null||l.stockQuantity!==0||!l.supplierOfferId))return {decision:"UNSUPPORTED" as const};
 const policyKey=JSON.stringify([policy.data.maxDiscountPct,policy.data.minimumMarginPct,company.minMarginPct]);if(r.policy&&policyKey!==r.policy)return null;
 const lines=q.items.map(l=>{const unit=cash(new Decimal(l.unitPrice!).mul(100-r.discountPct).div(100)),total=cash(unit.mul(l.quantity));return {id:l.enquiryItemId!,qty:l.quantity,seller:l.supplierOfferId,unit:unit.toNumber(),total:total.toNumber()};});
 const sum=lines.reduce((n,l)=>n.plus(l.total),new Decimal(0)),marginFloor=Math.max(policy.data.minimumMarginPct,company.minMarginPct??0);
 if(r.discountPct>policy.data.maxDiscountPct||sum.lte(0)||sum.minus(q.internalCostTotal).mul(100).lt(sum.mul(marginFloor)))return {decision:"OUTSIDE" as const,policyKey};
 return {decision:"PERMITTED" as const,lines,total:sum.toNumber(),q,policyKey};
}