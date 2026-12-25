import { createHash, randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { requireTenantId } from "@/lib/tenant";
import { parseEmailAddress } from "@/lib/intake/identity";
import { readMailboxSetupState } from "@/lib/onboarding/readiness";
import type { ProcurementEmailInput, ProcurementEmailCaptureResult } from "./emailCapture";

const sha=(s:string)=>createHash("sha256").update(s).digest("hex");
const address=(s:string)=>parseEmailAddress(s)?.toLowerCase()??s.trim().toLowerCase();
type Tx=Prisma.TransactionClient;
// The copy is evidence, not authority. A subject, forwarded ID, or sender hit must never
// create a supplier/quote/offer/approval, start a search or authorize a supplier email.
async function existingNativeParent(tx:Tx,org:string,i:ProcurementEmailInput) {
 const p=i.providerOriginal;
 if(i.provider!=="MICROSOFT365"||i.direction!=="OUTBOUND"||!p||!p.connectionId||!p.nativeId||!i.internetMessageId||!i.providerThreadId||
    !i.receivedAt||!Number.isFinite(i.receivedAt.getTime())||p.cc.length||p.bcc.length||/[,;]/.test(i.to))return null;
 const box=await tx.mailboxConnection.findFirst({where:{id:p.connectionId,organizationId:org,role:"PROCUREMENT",provider:"MICROSOFT365",status:"CONNECTED",address:{equals:address(i.from),mode:"insensitive"}}});
 if(!box||!(await readMailboxSetupState(box)).connected)return null;
 const recipient=address(i.to),thread=i.providerThreadId;
 const rows=await tx.sourcingMessage.findMany({where:{organizationId:org,status:"SENT",mailboxRole:"PROCUREMENT",providerThreadId:thread,
  providerMessageId:{in:[i.internetMessageId,p.nativeId]},recipient:{equals:recipient,mode:"insensitive"},senderAddress:{equals:address(i.from),mode:"insensitive"}},take:2});
 const m=rows[0];if(rows.length!==1||!m.threadId||!m.outboundMessageId||!m.sentAt||m.body!==i.body||m.subject!==(i.subject??null))return null;
 const [out,parent]=await Promise.all([
  tx.outboundMessage.findFirst({where:{id:m.outboundMessageId,organizationId:org,status:"SENT",channel:"EMAIL",operationKey:m.operationKey,recipient:{equals:recipient,mode:"insensitive"},
   providerMessageId:m.providerMessageId,providerThreadId:thread,sentAt:m.sentAt,body:i.body,subject:i.subject??null},select:{id:true}}),
  tx.supplierThread.findFirst({where:{id:m.threadId,organizationId:org,enquiryId:m.enquiryId,supplierEmail:{equals:recipient,mode:"insensitive"}},select:{id:true,supplierId:true}})
 ]);
 return out&&parent?{enquiryId:m.enquiryId,supplierId:parent.supplierId,sourcingMessageId:m.id,nativeOutboundId:out.id}:null;
}
export async function retainProcurementCopy(i:ProcurementEmailInput):Promise<ProcurementEmailCaptureResult>{
 const org=await requireTenantId(),p=i.providerOriginal;
 if(!["APPROVED_COPY","MICROSOFT365","GMAIL","ZOHO_MAIL"].includes(i.provider)||!["INBOUND","OUTBOUND"].includes(i.direction)||!i.externalMessageId?.trim()||!i.from?.trim()||!i.to?.trim()||typeof i.body!=="string"||
  (i.receivedAt&&!Number.isFinite(i.receivedAt.getTime())))throw Error("INVALID_PROCUREMENT_COPY_ENVELOPE");
 const original={v:1,provider:i.provider,direction:i.direction,externalId:i.externalMessageId,from:i.from,fromName:i.fromName??null,to:i.to,subject:i.subject??null,body:i.body,
  thread:i.providerThreadId??null,internetId:i.internetMessageId??null,inReplyTo:i.inReplyTo??null,references:i.references??null,reportedAt:i.receivedAt?.toISOString()??null,
  ...(p?{providerOriginal:{connectionId:p.connectionId,nativeId:p.nativeId,bodyType:p.bodyType,rawBody:p.rawBody,cc:p.cc,bcc:p.bcc,hasAttachments:p.hasAttachments,attachmentsCopied:false}}:{}),
  claimedReferences:{enquiry:i.enquiryId??null,item:i.enquiryItemId??null,supplier:i.supplierId??null,buyer:i.buyerId??null,buyerAddress:i.buyerEmail??null,quote:i.supplierQuoteId??null,reply:i.supplierReplyId??null}};
 const fingerprint=sha(JSON.stringify(original)),bodyHash=sha(i.body),from=address(i.from),to=address(i.to),identity={organizationId:org,provider:i.provider,direction:i.direction,externalMessageId:i.externalMessageId};
 return db.$transaction(async tx=>{
  const parent=await existingNativeParent(tx,org,i);
  const id=randomUUID(),why="Original correspondence retained; no commercial action or new sending authority.";
  const row=await tx.procurementEmailMessage.upsert({where:{organizationId_provider_direction_externalMessageId:identity},create:{
   id,...identity,fromAddress:from,toAddress:to,fromName:i.fromName??null,subject:i.subject?.slice(0,300)??null,bodySummary:i.body.slice(0,4000),bodyHash,
   providerThreadId:i.providerThreadId??null,internetMessageId:i.internetMessageId??null,inReplyTo:i.inReplyTo??null,referencesHeader:i.references??null,receivedAt:i.receivedAt??new Date(),
   enquiryId:parent?.enquiryId??null,supplierId:parent?.supplierId??null,status:"SOURCE_ONLY",reason:why,
   evidenceJson:JSON.stringify({kind:"IMMUTABLE_PROCUREMENT_COPY_V1",fingerprint,original,observedAt:i.receivedAt?.toISOString()??null,existingNativeDelivery:parent,commercialAuthority:false})
  },update:{},select:{id:true,status:true,evidenceJson:true,bodyHash:true,fromAddress:true,toAddress:true,subject:true,providerThreadId:true,internetMessageId:true,enquiryId:true,supplierId:true}});
  const duplicate=row.id!==id;
  let exact=row.bodyHash===bodyHash&&row.fromAddress.toLowerCase()===from&&row.toAddress.toLowerCase()===to&&row.subject===(i.subject?.slice(0,300)??null)&&row.providerThreadId===(i.providerThreadId??null)&&row.internetMessageId===(i.internetMessageId??null);
  if(row.status==="SOURCE_ONLY"){try{const e=JSON.parse(row.evidenceJson);exact=exact&&e.kind==="IMMUTABLE_PROCUREMENT_COPY_V1"&&e.fingerprint===fingerprint&&sha(JSON.stringify(e.original))===fingerprint;}catch{exact=false;}}
  if(!exact)return {ok:false,duplicate:false,messageId:row.id,status:"CONFLICT",reason:"An existing original has different evidence. Nothing was replaced or executed."};
  return {ok:true,duplicate,messageId:row.id,status:duplicate&&row.status!=="SOURCE_ONLY"?"DUPLICATE":"SOURCE_ONLY",enquiryId:row.enquiryId,supplierId:row.supplierId,reason:why};
 });
}

