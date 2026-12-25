import {db} from "../db";
import {requireTenantId} from "../tenant";
import {readMailboxSetupState} from "../onboarding/readiness";
import type {SupplierReplyInput} from "../workflow/supplierReply";

/** This decides no commercial facts. A first message from a previously
 * unknown sender to Sales without any possible existing commercial parent is
 * intake, not a supplier offer to run through an unrelated legacy extractor.
 * The normal native intake still classifies it (including non-enquiries),
 * checks its own permissions and retains its original attachments. */
export async function isUnlinkedNativeSalesMail(i:SupplierReplyInput){
 const sender=i.from.trim().toLowerCase(),boxAddress=i.mailboxAddress?.trim().toLowerCase(),ts=i.providerReceivedAt?.getTime();
 if(!i.nativeConnectionId||!i.providerNativeReplyId||!boxAddress||!sender||!i.providerThreadId||!i.internetMessageId||i.internetMessageId!==i.externalMessageId||i.mailboxRole!=="SALES"||!["GMAIL","MICROSOFT365"].includes(i.provider)||i.inReplyTo||i.references||!ts||ts!==i.receivedAt?.getTime()||ts>Date.now()||i.providerAuthFailed)return false;
 // A reference in the original can identify an existing business event even
 // if a forwarded message is on a new provider thread.
 if(/(?:\bARGUS[-:][A-Z]|\b(?:QTN|RFQ|QUOTE|QT|PO|ENQ|CASE)[#:-]\s*[A-Z0-9]|\b(?:purchase order|invoice|delivery note|acknowledg(?:e)?ment|returned mail|delivery status notification)\b)/i.test((i.subject??"")+"\n"+i.body+(i.bodyHtml??"")))return false;
 const org=await requireTenantId(),box=await db.mailboxConnection.findFirst({where:{organizationId:org,id:i.nativeConnectionId,role:"SALES",provider:i.provider,status:"CONNECTED",address:{equals:boxAddress,mode:"insensitive"}}});
 if(!box||!(await readMailboxSetupState(box)).connected)return false;
 const email={equals:sender,mode:"insensitive" as const},thread=i.providerThreadId;
 const refs=await Promise.all([
  db.supplier.findFirst({where:{organizationId:org,OR:[{email},{contacts:{some:{email}}}]},select:{id:true}}),
  db.contact.findFirst({where:{organizationId:org,email},select:{id:true}}),
  db.supplierThread.findFirst({where:{organizationId:org,OR:[{providerThreadId:thread},{supplierEmail:email}]},select:{id:true}}),
  db.supplierQuote.findFirst({where:{organizationId:org,OR:[{providerThreadId:thread},{sentTo:email}]},select:{id:true}}),
  db.customerQuotation.findFirst({where:{organizationId:org,OR:[{providerThreadId:thread},{customerEmail:email},{sentTo:email}]},select:{id:true}}),
  db.purchaseOrder.findFirst({where:{organizationId:org,providerThreadId:thread},select:{id:true}}),
  db.sourcingBatch.findFirst({where:{organizationId:org,supplierEmail:email},select:{id:true}}),
  db.outboundMessage.findFirst({where:{organizationId:org,OR:[{providerThreadId:thread},{recipient:email}]},select:{id:true}}),
  db.supplierEmailReply.findFirst({where:{organizationId:org,provider:i.provider,externalMessageId:i.externalMessageId},select:{id:true}}),
 ]);
 return refs.every(v=>v===null);
}
