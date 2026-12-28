import type {Prisma} from "@prisma/client";
import {partnerAuthorityState} from "./signedOfferAuthority";
import {computeAllocationCandidate} from "../unattended/allocation";
type Tx=Prisma.TransactionClient;
/** Scope a cost trigger to a current independently verified offer from this
 * precise event. The allocator still compares all case offers, not just this set. */
export async function currentSupplierCostOfferIds(tx:Tx,a:{org:string;enquiryId:string;threadId:string;replyId:string;recordIds:string[]}){
 const {org,enquiryId,threadId,replyId,recordIds}=a;
 if(!recordIds.length)return [];
 const rows=await tx.sourcingOfferVersion.findMany({where:{organizationId:org,enquiryId,threadId,sourceReplyId:replyId,id:{in:recordIds},status:"VALID",eligible:true,matchStatus:"EXACT"}});
 const latest=await tx.sourcingOfferVersion.findMany({where:{organizationId:org,enquiryId,threadId,enquiryItemId:{in:rows.map(r=>r.enquiryItemId)}},distinct:["enquiryItemId"],orderBy:[{enquiryItemId:"asc"},{version:"desc"}],select:{id:true}});
 const ids:string[]=[];for(const row of rows)if(latest.some(r=>r.id===row.id)&&await partnerAuthorityState(tx,row)==="VERIFIED")ids.push(row.id);
 return ids.slice(0,50);
}
/** Read-only actual allocation preview; same current eligibility/FX/stock rules
 * as the committing tool, but creates no plan/reservation or approval. */
export async function currentSupplierCommercialPreview(tx:Tx,org:string,enquiryId:string){
 const plan=await tx.sourcingAllocationPlan.findFirst({where:{organizationId:org,enquiryId},orderBy:{version:"desc"},select:{id:true,inputHash:true,status:true}});
 if(plan?.status==="RELEASED")return null;
 const result=await computeAllocationCandidate(enquiryId,{client:tx,preview:true});
 const p=result.preview,s=result.summary;
 if(!p?.feasible||s.coverage.complete!==true||typeof s.standardTotal!=="number"||!Number.isFinite(s.standardTotal)||s.standardTotal<0)return null;
 return {inputHash:s.inputHash,plan:plan?.status==="CANDIDATE"&&plan.inputHash===s.inputHash?{id:plan.id,hash:plan.inputHash}:null};
}

/** Reproject only the already independently validated current candidate and
 * its same-event durable cost receipt. A fresh planner slice has no transient
 * tool history; these opaque scoped IDs are evidence, not new permission. */
export function currentSupplierDraftPlanPacket(input:{eventId:string;sourceVersion:string;receiptPlan:unknown;currentPlan:{id:string;hash:string}|null|undefined;hasCurrentOffers:boolean;boundQuote?:string}){
 const plan=input.currentPlan;
 if(!input.hasCurrentOffers||input.boundQuote||!plan||JSON.stringify(input.receiptPlan)!==JSON.stringify(plan))return null;
 return {eventId:input.eventId,sourceVersion:input.sourceVersion,planId:plan.id,inputHash:plan.hash};
}
