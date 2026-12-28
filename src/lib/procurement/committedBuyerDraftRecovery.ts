import "server-only";
import type {Prisma} from "@prisma/client";
import {z} from "zod";
import {parseJson} from "../json";
import {caseBuyerScope,exactCommittedIssuedBuyerEvidence} from "./buyerEvent";
import {buildCaseFrame,type CaseJob,type Memory} from "./caseActions";
import {bindChoice,type Scope,type Pick} from "./casePlanner";

type Tx=Prisma.TransactionClient;
const argsShape=z.object({caseEventId:z.string().min(1),caseSourceVersion:z.string().regex(/^[a-f0-9]{64}$/),reviewId:z.string().min(1)}).strict();
const exact=(x:unknown,y:unknown)=>Number(x)===Number(y);
export const committedBuyerRecoveryKey=(intent:string)=>"procurement.case.committed-buyer-recovery.v1:"+intent;
/** No general hold release. Prove that the ONE already-executed buyer draft
 * operation committed the exact accepted order but created no purchase at all.
 * The leased native adapter still owns every subsequent effect and guard. */
export async function committedBuyerRecoveryCandidate(tx:Tx,sc:Scope,j:CaseJob,m:Memory,requireOldLeaseDead:boolean):Promise<{pick:Pick;orderId:string;oldClaim:string;markerKey:string;recoveryKey:string}|null>{
 const p=m.pending,claim=m.claim;
 if(!m.held||!["TOOL_UNCERTAIN","EFFECT_RECONCILIATION_REQUIRED"].includes(m.last)||!claim||p?.stage!=="EXECUTING"||p.decision?.issue!==null||p.decision.calls.length!==1||!p.decision.id||p.decision.returnedModel!=="gpt-6.2-sol"||p.proof!==m.eventFingerprint)return null;
 if(requireOldLeaseDead&&await tx.backgroundJob.count({where:{id:p.job,organizationId:sc.tenant,status:"PROCESSING",attempts:p.attempt,leaseExpiresAt:{gt:new Date()}}}))return null;
 if(!requireOldLeaseDead&&(p.job!==j.jobId||p.attempt!==j.attempt))return null;
 const call=p.decision.calls[0],arg=argsShape.safeParse(parseJson(call.arguments,null));if(call.name!=="buyer_prepare_purchase_approval"||!arg.success)return null;
 const a=arg.data;
 if(m.reads?.[a.caseEventId]!==a.caseSourceVersion||!m.history.some(x=>x.ok&&x.event===a.caseEventId&&x.version===a.caseSourceVersion&&x.action==="record_issued_quote_acceptance"&&x.code==="EXACT_BUYER_ACCEPTANCE_RECORDED"&&x.refs.length===1&&x.refs[0]===a.reviewId))return null;
 const frame=await buildCaseFrame(tx,sc,j,m);if(!frame)return null;
 const pick=bindChoice(sc,frame,call);if(!pick||pick.event.lane!=="buyer"||pick.operation.spec.name!=="prepare_purchase_approval")return null;
 const markerKey="procurement.case.effect.v2:"+pick.intent,recoveryKey=committedBuyerRecoveryKey(pick.intent);
 const [marker,already,intents,results,usage,scope]=await Promise.all([
 tx.appSetting.findFirst({where:{organizationId:sc.tenant,key:markerKey},select:{value:true}}),
 tx.appSetting.findFirst({where:{organizationId:sc.tenant,key:recoveryKey},select:{key:true}}),
 tx.sourcingEvent.findMany({where:{organizationId:sc.tenant,enquiryId:sc.enquiry,type:"PROC_CASE_TOOL_INTENT"},select:{payloadJson:true}}),
 tx.sourcingEvent.findMany({where:{organizationId:sc.tenant,enquiryId:sc.enquiry,type:"PROC_CASE_MODEL_RESULT",payloadJson:{contains:claim}},select:{payloadJson:true}}),
 tx.aiUsage.findMany({where:{organizationId:sc.tenant,enquiryId:sc.enquiry,traceId:claim,model:"gpt-6.2-sol",jobType:"procurement.case.case_planner",success:true},select:{inputTokens:true,outputTokens:true}}),
 caseBuyerScope(tx,sc.tenant,{...j,eventId:a.caseEventId,expectedVersion:a.caseSourceVersion}),
 ]);
 const mark=parseJson<{claim?:string;done?:boolean}>(marker?.value??null,{});if(already||mark.claim!==claim||mark.done!==false||!scope||!exactCommittedIssuedBuyerEvidence(scope)||scope.review.id!==a.reviewId||scope.review.status!=="CONVERTED"||!scope.review.salesOrderId)return null;
 const intended=intents.filter(v=>{const x=parseJson<Record<string,unknown>>(v.payloadJson,{});return x.claim===claim&&x.event===a.caseEventId&&x.sourceVersion===a.caseSourceVersion&&x.tool===call.name&&x.intent===pick.intent;});
 const metered=results.filter(v=>{const x=parseJson<Record<string,unknown>>(v.payloadJson,{});return x.claim===claim&&x.providerId===p.decision!.id&&x.requestedModel==="gpt-6.2-sol"&&x.returnedModel===p.decision!.returnedModel&&x.issue===null&&Array.isArray(x.tools)&&x.tools.length===1&&x.tools[0]===call.name&&usage.some(u=>u.inputTokens===x.inputTokens&&u.outputTokens===x.outputTokens);});if(intended.length!==1||metered.length!==1||usage.length!==1)return null;
 const [order,state,orders,pos,approvals,reservations,sm]=await Promise.all([
 tx.salesOrder.findFirst({where:{organizationId:sc.tenant,enquiryId:sc.enquiry,id:scope.review.salesOrderId,quotationId:scope.q.id,quotationVersion:scope.q.version,status:"PROCUREMENT_IN_PROGRESS",idempotencyKey:"procurement.native.accepted:"+scope.q.id+":v"+scope.q.version,acceptanceSource:"EMAIL_ACCEPTANCE",customerPoNumber:null},include:{lines:true}}),
 tx.appSetting.findFirst({where:{organizationId:sc.tenant,key:"procurement.buyer.action.v1:"+a.caseEventId},select:{value:true}}),
 tx.salesOrder.count({where:{organizationId:sc.tenant,enquiryId:sc.enquiry}}),
 tx.purchaseOrder.count({where:{organizationId:sc.tenant,salesOrder:{enquiryId:sc.enquiry}}}),
 tx.approval.count({where:{organizationId:sc.tenant,enquiryId:sc.enquiry,type:"SUPPLIER_PO"}}),
 tx.stockReservation.findMany({where:{organizationId:sc.tenant,quotationId:scope.q.id,status:{in:["ACTIVE","COMMITTED"]}}}),
 tx.sourcingMessage.findMany({where:{organizationId:sc.tenant,enquiryId:sc.enquiry},select:{status:true,outboundMessageId:true}}),
 ]);
 const st=parseJson<{phase?:string;email?:boolean;terminal?:unknown;counter?:unknown}>(state?.value??null,{});
 if(!order||orders!==1||pos!==0||approvals!==0||st.phase!=="ACCEPTED"||st.email!==true||st.terminal||st.counter||sm.some(x=>["UNKNOWN","UNCERTAIN","SENDING","UNKNOWN_DELIVERY"].includes(x.status)))return null;
 if(await tx.outboundMessage.count({where:{organizationId:sc.tenant,status:{in:["UNKNOWN","SENDING"]},OR:[{relatedType:"Enquiry",relatedId:sc.enquiry},{id:{in:sm.flatMap(x=>x.outboundMessageId?[x.outboundMessageId]:[])}}]}}))return null;
 const e=parseJson<Record<string,unknown>>(order.acceptanceEvidenceJson,{});
 if(e.acceptanceReviewId!==a.reviewId||e.sourceEventId!==a.caseEventId||e.sourceVersion!==a.caseSourceVersion||e.externalMessageId!==scope.s.external||e.acceptedAsIssued!==true||e.quotationVersion!==scope.q.version||!exact(order.total,scope.q.total)||!exact(order.taxAmount,scope.q.taxAmount)||order.currency!==scope.q.currency||order.paymentTerms!==scope.q.paymentTerms||order.deliveryTerms!==scope.q.deliveryTerms||order.deliveryAddress!==scope.q.deliveryAddress||order.lines.length!==scope.q.items.length)return null;
 for(const q of scope.q.items){
  const line=order.lines.filter(l=>l.customerQuotationItemId===q.id);
  if(line.length!==1||line[0].enquiryItemId!==q.enquiryItemId||line[0].description!==q.description||line[0].unit!==q.unit||line[0].specs!==q.specs||!exact(line[0].quantity,q.quantity)||!exact(line[0].unitPrice,q.unitPrice)||!exact(line[0].stockQuantity,q.stockQuantity)||!exact(line[0].procureQuantity,q.procureQuantity)||!exact(line[0].lineTotal,q.lineTotal)||line[0].supplierOfferId!==q.supplierOfferId)return null;
  const holds=reservations.filter(r=>r.quotationItemId===q.id);
  if(q.stockQuantity>0?(holds.length!==1||holds[0].status!=="COMMITTED"||holds[0].enquiryItemId!==q.enquiryItemId||!exact(holds[0].quantity,q.stockQuantity)):holds.length!==0)return null;
 }
 if(reservations.length!==scope.q.items.filter(q=>q.stockQuantity>0).length||!scope.q.items.some(q=>q.procureQuantity>0))return null;
 return {pick,orderId:order.id,oldClaim:claim,markerKey,recoveryKey};
}
