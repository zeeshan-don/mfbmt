import type {Prisma} from "@prisma/client";
import {z} from "zod";
import {feedbackCodes,fieldNames} from "./offerRejection";

export const unknownReplyMessage="Supplier offer interpretation was interrupted after the source was verified. No offer was committed by this turn. Automatic model replay is blocked. Retry only to authorize one retry of this offer-extraction step; subsequent normal workflow usage may also apply.";
export const correctionHeldMessage="The supplier proposal did not match its verified source after one correction opportunity. Accepted rows were preserved. No automatic model replay or commercial approval is permitted for this unresolved event.";
export const correctionInterruptedMessage="The single supplier-offer correction was dispatched, but its outcome is unconfirmed. Accepted earlier rows were preserved. Do not replay the model call or approve unresolved proposals.";
export const fenceKey=(event:string)=>"procurement.reply.interpret.v1:"+event;
type Tx=Prisma.TransactionClient;
const issue=z.object({row:z.number().int().min(0).max(20),lineNo:z.number().int().min(1).nullable(),sourceLine:z.number().int().min(1).max(10000).nullable(),codes:z.array(z.enum(feedbackCodes)).min(1).max(20),fields:z.array(z.enum(fieldNames)).max(9).optional()}).strict();
const shape=z.object({v:z.literal(1),phase:z.enum(["READ_OK","IN_FLIGHT","HELD","SETTLED","CORRECTION_PENDING","CORRECTION_HELD"]),org:z.string(),enquiry:z.string(),event:z.string(),source:z.string(),readDigest:z.string(),job:z.string(),resumes:z.number().int().min(0).max(1),claim:z.string().optional(),corrections:z.number().int().min(0).max(1).optional(),issues:z.array(issue).min(1).max(20).optional(),reason:z.string().optional(),at:z.string()}).strict();
export type ReplyFence=z.infer<typeof shape>;
export async function loadFence(tx:Tx,org:string,event:string){
 const row=await tx.appSetting.findUnique({where:{organizationId_key:{organizationId:org,key:fenceKey(event)}},select:{value:true}});
 if(!row)return null;try{const s=shape.parse(JSON.parse(row.value));if(s.org!==org||s.event!==event)throw Error();return s}catch{throw Error("Invalid reply model checkpoint; no replay permitted")}
}
export async function storeFence(tx:Tx,s:ReplyFence){const key=fenceKey(s.event),value=JSON.stringify(s);await tx.appSetting.upsert({where:{organizationId_key:{organizationId:s.org,key}},create:{organizationId:s.org,key,value},update:{value}})}
// Called only inside the existing owner-initiated failed-job retry transaction.
export async function grantReplyResume(tx:Tx,org:string,job:{id:string;payloadJson:string}){
 const payload=z.object({eventId:z.string(),enquiryId:z.string()}).parse(JSON.parse(job.payloadJson));
 const s=await loadFence(tx,org,payload.eventId);
 if(!s||s.enquiry!==payload.enquiryId||s.job!==job.id||!(s.phase==="HELD"||s.phase==="IN_FLIGHT")||s.resumes!==0||s.corrections===1)
  throw Error("No unused same-event model retry is available; the original job and verified source must match.");
 const old=JSON.stringify(s);const next:ReplyFence={...s,phase:"READ_OK",resumes:1,reason:"EXPLICIT_OWNER_RETRY",at:new Date().toISOString()};
 // Stored property order is not contractual. Compare the literal DB value as read.
 const row=await tx.appSetting.findUniqueOrThrow({where:{organizationId_key:{organizationId:org,key:fenceKey(s.event)}},select:{value:true}});
 if(JSON.stringify(shape.parse(JSON.parse(row.value)))!==old)throw Error("Reply checkpoint changed.");
 const done=await tx.appSetting.updateMany({where:{organizationId:org,key:fenceKey(s.event),value:row.value},data:{value:JSON.stringify(next)}});
 if(done.count!==1)throw Error("Reply checkpoint changed.");
}
