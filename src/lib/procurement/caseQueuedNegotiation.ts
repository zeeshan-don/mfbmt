import {db} from "../db";
import {parseJson} from "../json";
import {dispatchProposalFollowup} from "./responsesNegotiation";

type Resume={id:string;eventId:string;receiptKey:string;receipt:Record<string,unknown>};

// A negotiation that the agent already queued, but whose send provably never happened
// (owner-reconciled NOT_SENT, or a safe pre-provider failure), stays QUEUED with a PENDING
// ledger row. Nothing else dispatches it, so the case would otherwise stall or be parked by
// the governor. Send exactly that message through the normal guarded dispatch path.
async function findResumableQueuedNegotiation(tenant:string,enquiryId:string):Promise<Resume|null>{
 const queued=await db.sourcingMessage.findMany({where:{organizationId:tenant,enquiryId,kind:"NEGOTIATION",status:"QUEUED",outboundMessageId:{not:null}},select:{id:true,outboundMessageId:true,decisionJson:true},orderBy:{createdAt:"asc"},take:4});
 for(const m of queued){
  const eventId=parseJson<{agentEventId?:string}>(m.decisionJson,{}).agentEventId;if(!eventId)continue;
  const out=await db.outboundMessage.findFirst({where:{id:m.outboundMessageId!,organizationId:tenant,status:"PENDING",providerMessageId:null},select:{id:true}});if(!out)continue;
  const receiptKey="procurement.reply.result:"+eventId;
  const receipt=parseJson<Record<string,unknown>|null>((await db.appSetting.findFirst({where:{organizationId:tenant,key:receiptKey},select:{value:true}}))?.value??null,null);
  if(!receipt||receipt.negotiationId||!Array.isArray(receipt.recordIds)||!receipt.recordIds.length)continue;
  const event=await db.sourcingMessage.findFirst({where:{id:eventId,organizationId:tenant,enquiryId,kind:"PROCUREMENT_AGENT_REPLY"},select:{id:true}});if(!event)continue;
  return {id:m.id,eventId,receiptKey,receipt};
 }
 return null;
}

export async function resumeQueuedNegotiation(tenant:string,enquiryId:string):Promise<{id:string;sent:boolean}|null>{
 const r=await findResumableQueuedNegotiation(tenant,enquiryId);if(!r)return null;
 const sent=await dispatchProposalFollowup(enquiryId,r.id);
 if(sent)await db.$transaction(async tx=>{
  const cur=parseJson<Record<string,unknown>|null>((await tx.appSetting.findFirst({where:{organizationId:tenant,key:r.receiptKey},select:{value:true}}))?.value??null,null);
  if(cur&&!cur.negotiationId)await tx.appSetting.update({where:{organizationId_key:{organizationId:tenant,key:r.receiptKey}},data:{value:JSON.stringify({...cur,negotiationId:r.id})}});
  await tx.sourcingEvent.create({data:{organizationId:tenant,enquiryId,type:"PROC_CASE_QUEUED_NEGOTIATION_RESUMED",payloadJson:JSON.stringify({negotiationId:r.id,eventId:r.eventId,sent:true})}});
 });
 return {id:r.id,sent};
}


// After the outstanding negotiation is actually SENT, the earlier failed commercial
// calculation is stale: the case is waiting for the supplier's revised reply. The
// governor otherwise re-reviews that old failure on every wake and parks the case
// before the planner can wait or read the new reply.
export async function negotiationSentAfterCommercialGap(tenant:string,enquiryId:string,m:{last?:string;history:{action:string;code:string;ok:boolean}[]}):Promise<boolean>{
 // Only a review the governor already completed (the case parked as
 // GOVERNOR_INSUFFICIENT_EVIDENCE) can be stale. Before that verdict exists, the governor
 // must still review the commercial gap so a later authenticated revised reply can reopen reading.
 if(m.last!=="GOVERNOR_INSUFFICIENT_EVIDENCE")return false;
 const last=m.history.at(-1);
 if(!last||last.ok||last.action!=="calculate_commercial_plan"||last.code!=="COMMERCIAL_INPUTS_INCOMPLETE")return false;
 const sent=await db.sourcingMessage.findFirst({where:{organizationId:tenant,enquiryId,kind:"NEGOTIATION",status:"SENT",providerMessageId:{not:null}},select:{id:true}});
 return !!sent;
}
