import {db} from "../db";
import {requireTenantId} from "../tenant";
import {isActiveV2Case} from "./activeCaseOwnership";
import {readMailboxSetupState} from "../onboarding/readiness";
import {isSenderExcluded} from "../workflow/enquiry";

type Input={provider:string;mailboxRole?:string|null;mailboxAddress?:string|null;nativeConnectionId?:string|null;providerNativeReplyId?:string|null;from:string;externalMessageId:string;internetMessageId?:string|null;providerThreadId?:string|null;inReplyTo?:string|null;providerReceivedAt?:Date;receivedAt?:Date;providerAuthFailed?:boolean};
export type HistoricalParent={side:"SUPPLIER"|"BUYER";enquiryId:string;quoteId:string;version:number|null;parent:string;thread:string;connectionId:string;nativeId:string};
/** Read-only exact correlation for already-issued, inactive correspondence.
 * An association is not acceptance, an approved offer or authority to resend.
 * No guessing from sender, subject, model or broad quotation references. */
export async function readIssuedParentEvidence(i:Input):Promise<HistoricalParent|null>{
 const org=await requireTenantId(),from=i.from.trim().toLowerCase(),address=i.mailboxAddress?.trim().toLowerCase(),parent=i.inReplyTo?.trim(),thread=i.providerThreadId?.trim(),at=i.providerReceivedAt;
 if(!org||!from||!address||!parent||!thread||!i.nativeConnectionId||!i.providerNativeReplyId||!i.externalMessageId||i.externalMessageId!==i.internetMessageId||!at||!Number.isFinite(at.getTime())||at.getTime()!==i.receivedAt?.getTime()||at.getTime()>Date.now()||i.providerAuthFailed||!["GMAIL","MICROSOFT365"].includes(i.provider)||!["SALES","PROCUREMENT"].includes(i.mailboxRole??""))return null;
 if((await isSenderExcluded({channel:"EMAIL",from})).excluded)return null;
 const box=await db.mailboxConnection.findFirst({where:{id:i.nativeConnectionId,organizationId:org,status:"CONNECTED",provider:i.provider,role:i.mailboxRole!,address:{equals:address,mode:"insensitive"}}});
 if(!box||!(await readMailboxSetupState(box)).connected)return null;
 const aliases=await db.contact.findMany({where:{organizationId:org,email:{equals:from,mode:"insensitive"}},take:3,select:{phone:true}});
 for(const a of aliases)if(a.phone&&(await isSenderExcluded({channel:"WHATSAPP",from:a.phone})).excluded)return null;
 const common={organizationId:org,providerThreadId:thread,providerMessageId:parent,sentTo:{equals:from,mode:"insensitive" as const},sentAt:{lt:at}};
 let result:HistoricalParent|null=null;
 const receipt={parent,thread,connectionId:box.id,nativeId:i.providerNativeReplyId};
 if(i.mailboxRole==="SALES"){
  const rows=await db.customerQuotation.findMany({where:{...common,status:"SENT",sentChannel:"EMAIL",customerEmail:{equals:from,mode:"insensitive"}},take:2,select:{id:true,enquiryId:true,version:true}});
  if(rows.length===1)result={...receipt,side:"BUYER",enquiryId:rows[0].enquiryId,quoteId:rows[0].id,version:rows[0].version};
 }else{
  // Do not prefer a historical RFQ just because it was looked up first. A
  // reused provider parent colliding with another issued RFQ/PO is unattached.
  const [rows,pos,groups]=await Promise.all([
   db.supplierQuote.findMany({where:{...common,status:{in:["SENT","RESPONDED"]},supplier:{email:{equals:from,mode:"insensitive"}}},take:2,select:{id:true,enquiryId:true,enquiryItem:{select:{enquiryId:true}}}}),
   db.purchaseOrder.findMany({where:{...common,sentChannel:"EMAIL",supplier:{email:{equals:from,mode:"insensitive"}}},take:2,select:{id:true,sentAt:true,approvedAt:true,salesOrder:{select:{enquiryId:true,quotation:{select:{enquiryId:true}}}}}}),
   db.sourcingMessage.findMany({where:{organizationId:org,recipient:{equals:from,mode:"insensitive"},providerThreadId:thread,providerMessageId:parent,sentAt:{lt:at},status:"SENT",mailboxRole:"PROCUREMENT",kind:{in:["RFQ_INITIAL","RFQ_AMENDMENT","CLARIFICATION","REMINDER","NEGOTIATION"]}},take:2,select:{id:true,enquiryId:true,threadId:true,senderAddress:true,sentAt:true,outboundMessageId:true,operationKey:true}}),
  ]);
  if(rows.length+pos.length+groups.length!==1)return null;
  const q=rows[0],e=q?.enquiryId??q?.enquiryItem?.enquiryId;
  if(q&&e&&(!q.enquiryId||!q.enquiryItem||q.enquiryItem.enquiryId===q.enquiryId))result={...receipt,side:"SUPPLIER",enquiryId:e,quoteId:q.id,version:null};
  const po=pos[0],original=po?.salesOrder.enquiryId;
  if(po&&original&&original===po.salesOrder.quotation.enquiryId&&po.approvedAt&&po.sentAt&&po.approvedAt<=po.sentAt)result={...receipt,side:"SUPPLIER",enquiryId:original,quoteId:po.id,version:null};
  const g=groups[0];
  if(g?.threadId&&g.sentAt&&g.outboundMessageId&&g.senderAddress?.trim().toLowerCase()===address){
   const [sent,sourceThread]=await Promise.all([
    db.outboundMessage.findFirst({where:{organizationId:org,id:g.outboundMessageId,operationKey:g.operationKey,channel:"EMAIL",status:"SENT",recipient:{equals:from,mode:"insensitive"},providerThreadId:thread,providerMessageId:parent,sentAt:g.sentAt},select:{id:true}}),
    db.supplierThread.findFirst({where:{organizationId:org,id:g.threadId,enquiryId:g.enquiryId,supplierEmail:{equals:from,mode:"insensitive"}},select:{id:true}}),
   ]);
   if(sent&&sourceThread)result={...receipt,side:"SUPPLIER",enquiryId:g.enquiryId,quoteId:g.id,version:null};
  }
 }
 if(!result||!await db.enquiry.findFirst({where:{id:result.enquiryId,organizationId:org},select:{id:true}}))return null;
 return result;
}
export async function readHistoricalParent(i:Input):Promise<HistoricalParent|null>{
 const assoc=await readIssuedParentEvidence(i);if(!assoc)return null;
 const org=await requireTenantId();
 if(!await db.enquiry.findFirst({where:{id:assoc.enquiryId,organizationId:org,archivedAt:null},select:{id:true}})||await isActiveV2Case(db,org,assoc.enquiryId))return null;
 return assoc;
}
