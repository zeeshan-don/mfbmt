import type {Prisma,SourcingMessage,SupplierEmailReply} from "@prisma/client";

type Initial=Pick<SourcingMessage,"id"|"organizationId"|"enquiryId"|"threadId"|"recipient"|"senderAddress"|"providerMessageId"|"sentAt">;
type Reply=Pick<SupplierEmailReply,"inReplyTo"|"referencesHeader"|"providerThreadId">;
/** Commercial authority must answer the newest negotiation already sent when the
 * source was received. Never invalidate an earlier legitimate offer because a
 * negotiation happened later. An explicit old parent cannot be rescued by an
 * otherwise matching provider thread. Opaque RFC/native IDs remain supported. */
export async function currentNegotiationReply(tx:Prisma.TransactionClient,initial:Initial,reply:Reply,receivedAt:Date):Promise<boolean>{
 if(!initial.sentAt||!initial.threadId||!initial.providerMessageId||!initial.senderAddress)return false;
 const later=await tx.sourcingMessage.findMany({where:{organizationId:initial.organizationId,enquiryId:initial.enquiryId,threadId:initial.threadId,kind:"NEGOTIATION",status:"SENT",mailboxRole:"PROCUREMENT",recipient:initial.recipient,senderAddress:initial.senderAddress,sentAt:{gt:initial.sentAt,lt:receivedAt}},orderBy:[{sentAt:"desc"},{id:"asc"}],take:33});
 if(later.length>32)return false;
 // The query is scoped to actual sent negotiations. Reject ambiguity rather than
 // selecting an arbitrary latest operation at the same provider timestamp.
 const rounds=later.filter(r=>r.kind==="NEGOTIATION"),latest=rounds[0];
 if(!latest)return true;
 if(!latest.sentAt||!latest.providerMessageId||!latest.outboundMessageId||rounds[1]?.sentAt?.valueOf()===latest.sentAt.valueOf())return false;
 const ledger=await tx.outboundMessage.findFirst({where:{id:latest.outboundMessageId,organizationId:initial.organizationId,operationKey:latest.operationKey,kind:"SUPPLIER_RFQ",channel:"EMAIL",relatedType:"Enquiry",relatedId:initial.enquiryId,status:"SENT",recipient:initial.recipient,providerMessageId:latest.providerMessageId,providerThreadId:latest.providerThreadId,sentAt:latest.sentAt},select:{id:true}});
 if(!ledger)return false;
 const normalize=(v:string|null|undefined)=>(v??"").trim().replace(/^<([^<>]+)>$/,"$1");
 const current=normalize(latest.providerMessageId),parent=normalize(reply.inReplyTo),refs=(reply.referencesHeader??"").split(/\s+/).map(normalize);
 const direct=parent===current||refs.includes(current);
 if(direct)return true;
 if(parent&&[initial.providerMessageId,...rounds.slice(1).map(r=>r.providerMessageId)].map(normalize).includes(parent))return false;
 return !!latest.providerThreadId&&reply.providerThreadId===latest.providerThreadId;
}
