import {readEffectiveNativePolicyJson} from "./nativeCommercialConsent";
import type {Prisma,SupplierAcknowledgement} from "@prisma/client";
import {createHash} from "node:crypto";
import {simpleParser} from "mailparser";
import {db} from "../db";
import {requireTenantId} from "../tenant";
import {parseJson} from "../json";
import {readMailboxSetupState} from "../onboarding/readiness";
import {isSenderExcluded} from "../workflow/enquiry";
import {purchaseOrderContentHash} from "../commercial/approvalBinding";
import {isActiveV2Case} from "./activeCaseOwnership";
import {currentPurchaseShipment} from "./partnerPurchase";
import {retainedSourceDigest} from "./retiredInbound";
import {verifySupplierAcknowledgementDomainMail} from "./ordinaryMail";
import type {SupplierReplyInput,SupplierReplyResult} from "../workflow/supplierReply";

type Tx=Prisma.TransactionClient;
const sha=(s:string|Buffer)=>createHash("sha256").update(s).digest("hex");
const addr=(s:string|null|undefined)=>(s??"").trim().toLowerCase();
const digest=(v:unknown):v is string=>typeof v==="string"&&/^[a-f0-9]{64}$/.test(v);
const rfc=(s:string|null|undefined)=>typeof s==="string"&&/^<[^<>\s@]+@[^<>\s@]+>$/.test(s);
const norm=(s:string)=>s.replace(/\r\n/g,"\n").trim();
const receiptKind="NATIVE_PO_ACKNOWLEDGEMENT_V1";
const safeReason="Exact supplier acknowledgement retained for explicit owner review. The purchase order is unchanged.";
const failed=(id?:string):SupplierReplyResult=>({handled:true,status:"NEEDS_REVIEW",replyId:id,enqueueFailed:true,reason:"The previously retained supplier acknowledgement or original provider receipt changed. No purchase action was made."});
const recordedMode=()=>process.env.NODE_ENV==="test"&&process.env.ARGUS_TRANSPORT==="recording"&&process.env.NODE_OPTIONS?.includes("integration-net-fence")===true&&new URL(process.env.DATABASE_URL??"invalid://local").hostname==="127.0.0.1";
const sentence=(po:{poNumber:string;version:number},body:string)=>new RegExp("^we acknowledge purchase order "+po.poNumber.replace(/[.*+?^${}()|[\]\\]/g,"\\$&")+" v"+po.version+" in full as issued[.]?$","i").test(body.trim());

type Input=Pick<SupplierReplyInput,"provider"|"nativeConnectionId"|"providerNativeReplyId"|"externalMessageId"|"internetMessageId"|"providerThreadId"|"mailboxRole"|"mailboxAddress"|"from"|"subject"|"body"|"inReplyTo"|"references"|"receivedAt"|"providerReceivedAt"|"providerAuthFailed">;
/** Already-issued document proof, NOT permission to send or create an order.
 * The bound approval was valid at actual issuance; an expired commercial quote
 * today is not grounds to rewrite a historical sent purchase. */
async function issued(tx:Tx,org:string,i:Input,poId?:string){
 const sender=addr(i.from),mailbox=addr(i.mailboxAddress),thread=i.providerThreadId,at=i.providerReceivedAt;
 if(!sender||!mailbox||sender===mailbox||!thread||!i.nativeConnectionId||!i.providerNativeReplyId||!i.subject||!i.internetMessageId||i.externalMessageId!==i.internetMessageId||!rfc(i.internetMessageId)||!rfc(i.inReplyTo)||!at||!Number.isFinite(at.valueOf())||at.valueOf()!==i.receivedAt?.valueOf()||at>new Date()||i.providerAuthFailed||i.mailboxRole!=="PROCUREMENT"||!["GMAIL","MICROSOFT365"].includes(i.provider))return null;
 const box=await tx.mailboxConnection.findFirst({where:{organizationId:org,id:i.nativeConnectionId,provider:i.provider,role:"PROCUREMENT",status:"CONNECTED",address:{equals:mailbox,mode:"insensitive"}}});
 if(!box||!(await readMailboxSetupState(box)).connected||(await isSenderExcluded({channel:"EMAIL",from:sender})).excluded)return null;
 const contacts=await tx.contact.findMany({where:{organizationId:org,email:{equals:sender,mode:"insensitive"}},select:{kind:true,phone:true},take:3});
 if(contacts.length>1||contacts.some(c=>c.kind==="CUSTOMER"))return null;
 for(const c of contacts)if(c.phone&&(await isSenderExcluded({channel:"WHATSAPP",from:c.phone})).excluded)return null;
 const policy=parseJson<{enabled?:boolean;processor?:string;allowProcurementText?:boolean;allowCommercialData?:boolean;procurementMailbox?:string}|null>(await readEffectiveNativePolicyJson(tx,org),null);
 const sourcing=await tx.sourcingPolicy.findFirst({where:{organizationId:org},select:{pausedAt:true,commercialWorkflow:true}});
 if(!policy?.enabled||policy.processor!=="OPENAI_RESPONSES"||policy.allowProcurementText!==true||policy.allowCommercialData!==true||addr(policy.procurementMailbox)!==mailbox||!sourcing||sourcing.pausedAt||sourcing.commercialWorkflow!=="OWNER_APPROVAL")return null;
 // Prequalify from the provider thread + exact opaque issued subject and explicit
 // current PO number/version. We do not look up a user-controlled provider ID.
 const candidates=await tx.purchaseOrder.findMany({where:{organizationId:org,status:"SENT",providerThreadId:thread,sentTo:{equals:sender,mode:"insensitive"},sentAt:{lt:at},providerMessageId:{not:null},supplier:{organizationId:org,email:{equals:sender,mode:"insensitive"},status:{in:["ACTIVE","UNVERIFIED"]},doNotContact:false,bouncedAt:null,isDemo:false}},include:{supplier:true,salesOrder:{include:{quotation:true}},lines:{orderBy:{lineNo:"asc"}}},take:3});
 if(candidates.length!==1)return null;
 const po=candidates[0],enquiryId=po.salesOrder.enquiryId;
 if(poId&&po.id!==poId||!enquiryId||po.salesOrder.quotation.enquiryId!==enquiryId||po.salesOrder.organizationId!==org||!po.sentAt||!po.approvedAt||po.approvedAt>po.sentAt||!po.approvedById||!po.providerMessageId||!/^[A-Za-z0-9_+=/-]{1,512}$/.test(po.providerMessageId)||!po.correlationToken||!po.sentSubject||i.subject!=="Re: "+po.sentSubject||!po.sentSubject.includes("[PO-"+po.correlationToken+"]")||!sentence(po,i.body)||!po.lines.length||!await isActiveV2Case(tx,org,enquiryId))return null;
 const sim=po.sentChannel==="DEMO";
 if(sim?!(recordedMode()&&[sender,mailbox].every(x=>x.endsWith(".test"))):po.sentChannel!=="EMAIL")return null;
 const marker=parseJson<{org?:string;enquiryId?:string;purchaseId?:string;salesOrderId?:string;facts?:import("./partnerPurchase").PurchaseFact[]}|null>((await tx.appSetting.findFirst({where:{organizationId:org,key:"procurement.partner.po.v1:"+po.id}}))?.value??null,null);
 if(!marker||marker.org!==org||marker.enquiryId!==enquiryId||marker.purchaseId!==po.id||marker.salesOrderId!==po.salesOrderId||!marker.facts?.length)return null;
 // A new seller may be case-authenticated at the original approved purchase
 // without being a globally enrolled supplier. Do not promote it: only read a
 // factual acknowledgement of this exact already-issued order, after its own
 // approved source/line evidence, provider receipt, and positive MIME proof.
 if(po.supplier.identityStatus!=="VERIFIED"){
  const {lineSpec}=await import("./partnerPurchase");
  if(marker.facts.length!==po.lines.length||new Set(marker.facts.map(f=>f.offerId)).size!==po.lines.length||!marker.facts.every(f=>/^ordinary-case-seller-v1:[a-f0-9]{64}$/.test(f.catalogue)&&digest(f.proof)&&f.currency===po.currency&&po.lines.some(l=>l.supplierOfferId===f.offerId&&l.specs===lineSpec(f)&&l.quantity.equals(f.qty)&&l.unitPrice.equals(f.price))))return null;
 }
 const events=await tx.sourcingEvent.findMany({where:{organizationId:org,enquiryId,type:"PROC_AGENT_BUYER_TOOL"},select:{payloadJson:true},take:100,orderBy:{createdAt:"desc"}});
 let native=false;
 for(const row of events){const p=parseJson<{eventId?:string;code?:string;ids?:string[]}>(row.payloadJson,{});
  if(p.code!=="ACCEPTED_ORDER_AND_PURCHASE_APPROVALS_PREPARED"||!p.eventId||!p.ids?.includes(po.id)||p.ids[0]!==po.salesOrderId)continue;
  const [action,event]=await Promise.all([tx.appSetting.findFirst({where:{organizationId:org,key:"procurement.buyer.action.v1:"+p.eventId},select:{value:true}}),tx.sourcingMessage.findFirst({where:{organizationId:org,enquiryId,id:p.eventId,kind:"PROCUREMENT_AGENT_BUYER",status:"RECEIVED",mailboxRole:"SALES"},select:{id:true}})]);
  const b=parseJson<{phase?:string;ids?:string[]}>(action?.value??null,{});
  if(event&&b.phase==="DRAFTED"&&b.ids?.[0]===po.salesOrderId&&b.ids.includes(po.id)){native=true;break;}
 }
 if(!native)return null;
 const op="supplier-po:"+po.id;
 const sent=await tx.sourcingMessage.findFirst({where:{organizationId:org,enquiryId,operationKey:op,kind:"CUSTOMER_PO",status:"SENT",mailboxRole:"PROCUREMENT",recipient:{equals:sender,mode:"insensitive"},senderAddress:{equals:mailbox,mode:"insensitive"},providerMessageId:po.providerMessageId,providerThreadId:thread,sentAt:po.sentAt,subject:po.sentSubject,threadId:null,batchId:null,outboundMessageId:{not:null}}});
 if(!sent?.outboundMessageId)return null;
 const decision=parseJson<{relatedId?:string;correlationToken?:string;providerSimulated?:boolean;attachmentHashes?:{filename:string;sha256:string;size:number}[];attachmentSha256?:string}>(sent.decisionJson,{});
 const file=decision.attachmentHashes?.[0];
 if(decision.relatedId!==po.id||decision.correlationToken!==po.correlationToken||decision.providerSimulated!==sim||decision.attachmentHashes?.length!==1||!file||file.filename!==po.poNumber+".pdf"||!digest(file.sha256)||decision.attachmentSha256!==file.sha256||!Number.isSafeInteger(file.size)||file.size<=0)return null;
 const outbound=await tx.outboundMessage.findFirst({where:{organizationId:org,id:sent.outboundMessageId,operationKey:op,kind:"PURCHASE_ORDER",channel:"EMAIL",status:"SENT",recipient:{equals:sender,mode:"insensitive"},providerMessageId:po.providerMessageId,providerThreadId:thread,sentAt:po.sentAt,subject:po.sentSubject}});
 if(!outbound||outbound.body!==sent.body||outbound.reconciledAt)return null;
 // No provider resource may be shared by another commercial operation.
 if(await tx.outboundMessage.count({where:{organizationId:org,providerMessageId:po.providerMessageId,providerThreadId:thread,status:"SENT"}})!==1)return null;
 const approvals=await tx.approval.findMany({where:{organizationId:org,enquiryId,type:"SUPPLIER_PO",entityType:"PurchaseOrder",entityId:po.id,documentVersion:"v"+po.version,status:"APPROVED",invalidatedAt:null,boundMailboxRole:"PROCUREMENT",boundSender:{equals:mailbox,mode:"insensitive"},boundRecipient:{equals:sender,mode:"insensitive"},decidedById:po.approvedById,decidedAt:{lte:po.sentAt}},take:2});
 const approval=approvals[0];if(approvals.length!==1||!approval||!digest(approval.contentHash)||!approval.decidedAt||approval.expiresAt&&approval.expiresAt<=po.sentAt||!await tx.user.findFirst({where:{organizationId:org,id:po.approvedById,role:"OWNER"},select:{id:true}}))return null;
 const shipment=await currentPurchaseShipment(tx,org,po);if(!shipment.ok)return null;
 const contentHash=purchaseOrderContentHash({po,recipient:sender,sender:mailbox,mailboxRole:"PROCUREMENT",attachmentHash:file.sha256,shipmentAuthorityDigest:shipment.authorityDigest});
 if(contentHash!==approval.contentHash)return null;
 if(shipment.charge){const s=parseJson<{kind?:string;approvalId?:string;contentHash?:string;providerMessageId?:string;providerThreadId?:string;authority?:{digest?:string}}>(po.sentDocumentJson??null,{});if(s.kind!=="NATIVE_SUPPLIER_SHIPMENT_ISSUED_V1"||s.approvalId!==approval.id||s.contentHash!==contentHash||s.providerMessageId!==po.providerMessageId||s.providerThreadId!==thread||s.authority?.digest!==shipment.authorityDigest)return null;}
 const anchor={kind:receiptKind,org,enquiryId,poId:po.id,poVersion:po.version,contentHash,approvalId:approval.id,operationKey:op,outboundId:outbound.id,sentId:sent.id,providerId:po.providerMessageId,thread,connectionId:box.id,recipient:sender,sender:mailbox,file,lines:po.lines.map(l=>({purchaseOrderLineId:l.id,description:l.description,orderedQuantity:Number(l.quantity),acknowledgedQuantity:Number(l.quantity),revisedUnitPrice:null,promisedDate:null}))};
 if(anchor.lines.some(l=>!Number.isFinite(l.orderedQuantity)||l.orderedQuantity<=0))return null;
 return {anchor,po,body:sent.body,subject:sent.subject!};
}
type Issued=NonNullable<Awaited<ReturnType<typeof issued>>>;

async function proveSentOriginal(bytes:Buffer,p:Issued,expectedParent:string){
 if(!bytes.length||bytes.length>720000)return null;
 try{const m=await simpleParser(bytes,{skipHtmlToText:true,skipTextToHtml:true,skipImageLinks:true,maxHtmlLengthToParse:512000});
  const h=m.headerLines.map(x=>x.key.toLowerCase());
  if(["from","to","subject","message-id"].some(k=>h.filter(x=>x===k).length!==1)||h.some(k=>["cc","bcc","resent-from","resent-to","resent-sender"].includes(k))||m.html||m.from?.value.length!==1||addr(m.from.value[0].address)!==p.anchor.sender||Array.isArray(m.to)||m.to?.value.length!==1||addr(m.to.value[0].address)!==p.anchor.recipient||m.subject!==p.subject||m.messageId!==expectedParent||norm(m.text??"")!==norm(p.body)||m.attachments.length!==1)return null;
  const file=m.attachments[0];return file.filename===p.anchor.file.filename&&file.contentType==="application/pdf"&&file.content.length===p.anchor.file.size&&sha(file.content)===p.anchor.file.sha256?sha(bytes):null;
 }catch{return null;}
}
export async function captureNativePurchaseAcknowledgement(i:SupplierReplyInput):Promise<SupplierReplyResult|null>{
 if(i.mailboxRole!=="PROCUREMENT"||!i.nativeConnectionId||!i.providerNativeReplyId)return null;
 const org=await requireTenantId(),existing=await db.supplierEmailReply.findFirst({where:{organizationId:org,provider:i.provider,externalMessageId:i.externalMessageId},include:{acknowledgement:true}});
 if(existing){const e=parseJson<{kind?:string;packetDigest?:string;nativeId?:string}>(existing.correlationJson,{});if(e.kind!==receiptKind)return null;return e.packetDigest===retainedSourceDigest(i)&&e.nativeId===i.providerNativeReplyId&&existing.acknowledgement?.source===receiptKind?{handled:true,status:"NEEDS_REVIEW",duplicate:true,replyId:existing.id,reason:safeReason}:failed(existing.id);}
 if(i.sourcePacketComplete!==true||i.attachmentFetchIncomplete!==false||i.bodyHtml||i.attachments?.length||!i.loadOriginalMime||!i.loadSentOriginalMime||!rfc(i.inReplyTo)||!i.body||i.body.length>260)return null;
 // Existing retained/unlinked resources never acquire commercial meaning on a later replay.
 if(await db.message.findFirst({where:{organizationId:org,channel:"EMAIL",externalMessageId:i.externalMessageId},select:{id:true}}))return null;
 const scope=await issued(db,org,i);if(!scope)return null;
 const mime=await i.loadOriginalMime().catch(()=>null);if(!mime)return null;
 const domain=scope.anchor.recipient.split("@")[1];if(!domain)return null;
 const incomingDigest=await verifySupplierAcknowledgementDomainMail(mime,{sender:scope.anchor.recipient,recipient:scope.anchor.sender,subject:i.subject!,internetId:i.internetMessageId!,body:i.body,attachments:[],domain,parent:i.inReplyTo!});
 if(!incomingDigest)return null;
 const sentBytes=await i.loadSentOriginalMime(scope.anchor.providerId!).catch(()=>null);if(!sentBytes)return null;
 const sentDigest=await proveSentOriginal(sentBytes,scope,i.inReplyTo!);if(!sentDigest)return null;
 const proof={...scope.anchor,packetDigest:retainedSourceDigest(i),incomingDigest,sentDigest,nativeId:i.providerNativeReplyId,externalId:i.externalMessageId,parent:i.inReplyTo,receivedAt:i.receivedAt!.toISOString()};
 return db.$transaction(async tx=>{
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${"native-po-ack:"+org+":"+i.provider+":"+i.externalMessageId}))::text AS held`;
  await tx.$queryRaw`SELECT id FROM "PurchaseOrder" WHERE id=${scope.po.id} AND "organizationId"=${org} FOR UPDATE`;
  const prior=await tx.supplierEmailReply.findFirst({where:{organizationId:org,provider:i.provider,externalMessageId:i.externalMessageId},include:{acknowledgement:true}});
  if(prior)return prior.correlationJson===JSON.stringify(proof)&&prior.acknowledgement?.source===receiptKind?{handled:true,status:"NEEDS_REVIEW",duplicate:true,replyId:prior.id,reason:safeReason}:failed(prior.id);
  const current=await issued(tx,org,i,scope.po.id);
  if(!current||JSON.stringify(current.anchor)!==JSON.stringify(scope.anchor)||await tx.message.findFirst({where:{organizationId:org,channel:"EMAIL",externalMessageId:i.externalMessageId},select:{id:true}}))return null;
  // One outstanding exact acknowledgement per issued PO. A different message
  // remains original source-only; it cannot double-apply the same commitment.
  if(await tx.supplierAcknowledgement.findFirst({where:{organizationId:org,purchaseOrderId:scope.po.id,reviewStatus:{in:["PENDING","APPROVED"]}}}))return null;
  const reply=await tx.supplierEmailReply.create({data:{organizationId:org,provider:i.provider,externalMessageId:i.externalMessageId,providerThreadId:i.providerThreadId,internetMessageId:i.internetMessageId,inReplyTo:i.inReplyTo,referencesHeader:i.references,fromAddress:i.from,subject:i.subject,bodySummary:i.body,receivedAt:i.receivedAt,mailboxRole:"PROCUREMENT",mailboxAddress:i.mailboxAddress,supplierId:scope.po.supplierId,purchaseOrderId:scope.po.id,matchingStatus:"MATCHED",extractionStatus:"EXTRACTED",reviewStatus:"PENDING",correlationJson:JSON.stringify(proof)}});
  await tx.supplierAcknowledgement.create({data:{organizationId:org,purchaseOrderId:scope.po.id,supplierReplyId:reply.id,source:receiptKind,outcome:"ACKNOWLEDGED",reviewStatus:"PENDING",linesJson:JSON.stringify(scope.anchor.lines),deviationsJson:"[]",notes:i.body,evidenceJson:JSON.stringify(proof),receivedAt:i.receivedAt}});
  return {handled:true,status:"NEEDS_REVIEW",replyId:reply.id,reason:safeReason};
 },{timeout:30000});
}
/** Only the explicitly authenticated owner can accept these exact retained terms.
 * No provider access, model call, or automatic commercial mutation occurs here. */
export async function nativeAcknowledgementReviewBlock(tx:Tx,a:SupplierAcknowledgement,actorId:string){
 if(a.source!==receiptKind)return null;
 const blocked="The exact issued native acknowledgement or current owner authority changed; no purchase action was made.";
 const p=parseJson<(Issued["anchor"]&{packetDigest:string;incomingDigest:string;sentDigest:string;nativeId:string;externalId:string;parent:string;receivedAt:string})|null>(a.evidenceJson,null);
 if(!p||p.kind!==receiptKind||!a.supplierReplyId||!digest(p.packetDigest)||!digest(p.incomingDigest)||!digest(p.sentDigest)||!await tx.user.findFirst({where:{organizationId:a.organizationId,id:actorId,role:"OWNER",isActive:true},select:{id:true}}))return blocked;
 const r=await tx.supplierEmailReply.findFirst({where:{organizationId:a.organizationId,id:a.supplierReplyId,purchaseOrderId:a.purchaseOrderId,matchingStatus:"MATCHED",extractionStatus:"EXTRACTED",reviewStatus:"PENDING"},select:{provider:true,externalMessageId:true,internetMessageId:true,inReplyTo:true,referencesHeader:true,providerThreadId:true,mailboxRole:true,mailboxAddress:true,fromAddress:true,subject:true,bodySummary:true,receivedAt:true,correlationJson:true}});
 if(!r||r.correlationJson!==a.evidenceJson||!r.bodySummary||r.bodySummary!==a.notes||a.outcome!=="ACKNOWLEDGED"||a.promisedDate||a.deviationsJson!=="[]"||a.linesJson!==JSON.stringify(p.lines)||r.externalMessageId!==p.externalId||r.inReplyTo!==p.parent||r.receivedAt.toISOString()!==p.receivedAt||a.receivedAt.valueOf()!==r.receivedAt.valueOf()) return blocked;
 const input={provider:r.provider as SupplierReplyInput["provider"],externalMessageId:r.externalMessageId,internetMessageId:r.internetMessageId,inReplyTo:r.inReplyTo,providerThreadId:r.providerThreadId,from:r.fromAddress,subject:r.subject,body:r.bodySummary,bodyHtml:null,receivedAt:r.receivedAt,providerReceivedAt:r.receivedAt,mailboxRole:r.mailboxRole,mailboxAddress:r.mailboxAddress,nativeConnectionId:p.connectionId,providerNativeReplyId:p.nativeId,references:r.referencesHeader,attachments:[]};
 if(retainedSourceDigest(input)!==p.packetDigest)return blocked;
 const current=await issued(tx,a.organizationId,input,a.purchaseOrderId);if(!current||JSON.stringify(current.anchor)!==JSON.stringify(Object.fromEntries(Object.keys(current.anchor).map(k=>[k,p[k as keyof typeof p]]))))return blocked;
 return null;
}
