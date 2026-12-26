import {createHash} from "node:crypto";
import type {Prisma} from "@prisma/client";
import {db} from "../db";
import {parseJson} from "../json";
import {requireTenantId} from "../tenant";
import {normalizeOutreachEmail,supplierOutreachAddress} from "../unattended/outreachShortlist";
import type {PlanPayload} from "../unattended/planning";
import {isActiveV2Case} from "./activeCaseOwnership";
import {currentOutreachGrant} from "./outreachGrant";
import {caseRequestSource} from "./responsesAgent";
import {isDurableOutreachGrant} from "./durableOutreachGrant";
type Tx=Prisma.TransactionClient;
type Scope={org:string;enquiryId:string;operation:string;grantId:string;recipient:string;sender:string|null;subject:string;body:string};
export type NativeRfqProviderScope={org:string;enquiryId:string;operation:string;grantId:string;claimToken:string};
const hash=(v:unknown)=>createHash("sha256").update(JSON.stringify(v)).digest("hex");
/** Exact native RFQ, not a new send grant. Re-read mutable supplier and frozen
 * chosen evidence after Governor, under the same transaction as the claim.
 * A standing grant has its own equivalent immutable per-recipient proof. Never
 * substitute a changed supplier, address, source line or approval. */
export async function verifyNativeRfqRecipient(tx:Tx,a:Scope,phase:"queued"|"sending",claimToken?:string){
 if(await requireTenantId()!==a.org||!a.sender||!normalizeOutreachEmail(a.recipient)||!await isActiveV2Case(tx,a.org,a.enquiryId))return false;
 const [m,policy,controls,owner]=await Promise.all([
  tx.sourcingMessage.findFirst({where:{id:a.operation,organizationId:a.org,enquiryId:a.enquiryId,kind:"RFQ_INITIAL",batchId:null,mailboxRole:"PROCUREMENT",recipient:a.recipient,senderAddress:a.sender,subject:a.subject,body:a.body,status:phase==="queued"?{in:["QUEUED","FAILED_SAFE"]}:"SENDING"}}),
  tx.sourcingPolicy.findFirst({where:{organizationId:a.org}}),
  tx.appSetting.findFirst({where:{organizationId:a.org,key:"workspace.automation.controls.v1"},select:{value:true}}),
  tx.appSetting.findUnique({where:{organizationId_key:{organizationId:a.org,key:"procurement.case.v2:"+a.enquiryId}},select:{value:true}}),
 ]);
 const modes=parseJson<{mail?:string}|null>(controls?.value??null,null),version=parseJson<{version?:string}>(owner?.value??null,{}).version;
 if(!m?.threadId||!m.outboundMessageId||m.sentAt||m.providerMessageId||!policy||policy.pausedAt||policy.commercialWorkflow!=="OWNER_APPROVAL"||policy.sourcingMode!=="LEGACY_ENQUIRY"||!policy.outreachEnabled||
  (modes===null?!policy.followUpEnabled:modes.mail!=="auto")||!version)return false;
 const d=parseJson<{responsesOutreachGrant?:string;planHash?:string;rfqLineSnapshot?:unknown}>(m.decisionJson,{});
 if(d.responsesOutreachGrant!==a.grantId||!d.planHash)return false;
 const src=await caseRequestSource(tx,a.org,{enquiryId:a.enquiryId,jobId:"",workerId:"",attempt:0});
 if(src.version!==version||!src.data?.allowNonbindingRfq||src.data.triage!=="DEMAND")return false;
 const thread=await tx.supplierThread.findFirst({where:{id:m.threadId,organizationId:a.org,enquiryId:a.enquiryId,supplierEmail:a.recipient},select:{id:true,supplierId:true,status:true,lines:{where:{organizationId:a.org},select:{enquiryItemId:true,requestedQty:true,lineNo:true,unit:true,state:true}}}});
 if(!thread||["CLOSED","DECLINED"].includes(thread.status)||!thread.lines.length||thread.lines.some(l=>l.state!=="ACTIVE"))return false;
 // Serialize changes of existing supplier, contact and source-evidence rows
 // against the permit. A fresh provider-boundary transaction repeats the check.
 const supplierLocks=await tx.$queryRaw<{id:string}[]>`SELECT id FROM "Supplier" WHERE "organizationId"=${a.org} AND id=${thread.supplierId} FOR SHARE`;
 if(supplierLocks.length!==1)return false;
 await tx.$queryRaw`SELECT id FROM "SupplierContact" WHERE "organizationId"=${a.org} AND "supplierId"=${thread.supplierId} ORDER BY id FOR SHARE`;
 await tx.$queryRaw`SELECT id FROM "SourcingCandidateEvidence" WHERE "organizationId"=${a.org} AND "enquiryId"=${a.enquiryId} AND "supplierId"=${thread.supplierId} ORDER BY id FOR SHARE`;
 const supplier=await tx.supplier.findFirst({where:{organizationId:a.org,id:thread.supplierId,status:{in:["ACTIVE","UNVERIFIED"]},doNotContact:false,bouncedAt:null,isDemo:false},select:{name:true,notes:true,email:true,contacts:{where:{organizationId:a.org},select:{email:true},orderBy:[{isPrimary:"desc"},{id:"asc"}]}}});
 if(!supplier||/sample|test only|do not use/i.test(supplier.name+" "+(supplier.notes??""))||supplierOutreachAddress(supplier.email,supplier.contacts)!==a.recipient)return false;
 const addresses=[a.recipient,supplier.email,...supplier.contacts.map(c=>c.email)].map(normalizeOutreachEmail).filter((v):v is string=>!!v),excluded=await tx.excludedContact.findMany({where:{organizationId:a.org},select:{identifier:true}});
 if(excluded.some(e=>addresses.includes(e.identifier.trim().toLowerCase())))return false;
 const l=await tx.outboundMessage.findFirst({where:{id:m.outboundMessageId,organizationId:a.org,operationKey:m.operationKey,kind:"SUPPLIER_RFQ",channel:"EMAIL",recipient:a.recipient,subject:a.subject,body:a.body,relatedType:"Enquiry",relatedId:a.enquiryId}});
 if(!l||l.sentAt||l.providerMessageId||phase==="sending"&&(!claimToken||l.status!=="SENDING"||l.claimToken!==claimToken||!l.leaseExpiresAt||l.leaseExpiresAt<=new Date()))return false;
 const meta=parseJson<{planId?:string;supplierId?:string;enquiryId?:string;threadId?:string;sourcingKind?:string;mailboxRole?:string;senderAddress?:string}>(l.metadataJson,{});
 if(!meta.planId||meta.supplierId!==thread.supplierId||meta.enquiryId!==a.enquiryId||meta.threadId!==thread.id||meta.sourcingKind!=="RFQ_INITIAL"||meta.mailboxRole!=="PROCUREMENT"||meta.senderAddress!==a.sender||m.operationKey!==`rfq-initial:${meta.planId}:${thread.supplierId}`)return false;
 const plan=await tx.sourcingOutreachPlan.findFirst({where:{organizationId:a.org,enquiryId:a.enquiryId,id:meta.planId,status:"FROZEN"}});
 const p=parseJson<PlanPayload|null>(plan?.planJson??null,null);
 if(!plan||!p||plan.hash!==d.planHash||hash(p)!==plan.hash)return false;
 const group=p.suppliers.find(x=>x.supplierId===thread.supplierId&&x.supplierEmail.toLowerCase()===a.recipient),selected=group&&p.lines.filter(x=>group.lines.some(y=>y.enquiryItemId===x.enquiryItemId));
 if(!group||!selected?.length||selected.length!==thread.lines.length||JSON.stringify(selected)!==JSON.stringify(d.rfqLineSnapshot)||!selected.every(x=>thread.lines.some(y=>y.enquiryItemId===x.enquiryItemId&&y.lineNo===x.lineNo&&y.requestedQty===x.toSource&&y.unit===x.unit)))return false;
 // Both phases must reproduce the exact original frozen content receipt.
 // A concordantly altered source/outbox pair or misleading Governor PASS
 // cannot authorize changed draft bytes on the existing operation.
 const freeze=await import("../unattended/planning"),receipt=await tx.appSetting.findFirst({where:{organizationId:a.org,key:freeze.nativeFreezeReceiptKey(plan.id)},select:{value:true}});
 try{if(!receipt||receipt.value!==await freeze.nativeFrozenDraftProof(tx,a.org,a.enquiryId,plan.id,p,plan.hash,version,a.sender,a.grantId,"content-only"))return false;}catch{return false;}
 if(await currentOutreachGrant(tx,a.org,a.enquiryId,"RFQ_INITIAL",a.recipient,a.sender)!==a.grantId)return false;
 if(isDurableOutreachGrant(a.grantId))return true;
 // Explicit/recording tokens pin scope, not current evidence. Reuse the
 // already selected frozen native shortlist, not a replacement or re-rank.
 // Reserved SENT siblings stay in their original slots during replay.
 try{
  const current=await(await import("./caseShortlist")).projectCaseShortlist(tx,a.org,a.enquiryId,version,p,plan.id);
  const g=current.suppliers.find(x=>x.supplierId===thread.supplierId&&x.supplierEmail.toLowerCase()===a.recipient);
  return !!g&&JSON.stringify(current.lines.filter(x=>g.lines.some(y=>y.enquiryItemId===x.enquiryItemId)))===JSON.stringify(selected);
 }catch{return false;}
}
export async function verifyNativeRfqProviderScope(scope:NativeRfqProviderScope,recipient:string,sender:string|null,subject:string,body:string){
 try{return await db.$transaction(tx=>verifyNativeRfqRecipient(tx,{...scope,recipient,sender,subject,body},"sending",scope.claimToken),{timeout:30000});}catch{return false;}
}
