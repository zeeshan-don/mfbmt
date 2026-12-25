import "server-only";
import {createHash} from "node:crypto";
import {simpleParser} from "mailparser";
import {z} from "zod";
import type {Prisma} from "@prisma/client";
import {db} from "../db";
import {requireTenantId} from "../tenant";
import {parseJson} from "../json";
import {parseEmailAddress} from "../intake/identity";
import {hasRecordedEmailAuthenticationFailure} from "../workflow/unknownSenderImageHold";
import {getMailboxAccessToken,getMailboxConfig} from "../email/mailboxes";
import {keyBelongsToOrganization,readAttachment} from "../storage";
import {lockCommercialEnquiry} from "../commercial/enquiryLock";
import {caseRequestSource} from "./responsesAgent";
import {readCaseTriage} from "./caseTriage";
import {authorizeCaseOriginalSelection} from "./caseOriginalEvidence";
import {attachmentRequestSubject} from "./defaultIntakePolicy";
import {readVerifiedNativeBusinessConsent} from "./existingTenantIntakePolicy";
import {readEffectiveNativePolicy} from "./nativeCommercialConsent";
import {fetchOriginalMime,verifyBuyerRequestDomainMail} from "./ordinaryMail";
import {currentCustomerDeliveryLocation,currentCustomerQuoteCurrency,rfqCustomerTermSourceSelect} from "../unattended/rfqCustomerTerms";
import type {IngestInput} from "../workflow/enquiry";
import type {CaseJob} from "./caseActions";

type Tx=Prisma.TransactionClient;
const sha=(v:string|Buffer)=>createHash("sha256").update(v).digest("hex");
const norm=(v:string)=>v.replace(/\r\n/g,"\n").trim();
const digest=z.string().regex(/^[a-f0-9]{64}$/),id=z.string().regex(/^[A-Za-z0-9_.:@/+=-]{1,512}$/),addr=z.string().email().max(254);
const fileReceipt=z.object({name:z.string().min(1).max(180),size:z.number().int().positive().max(131072),sha256:digest}).strict();
const observation=z.object({v:z.literal(1),provider:z.enum(["GMAIL","MICROSOFT365"]),connectionId:id,identity:digest,nativeId:id,threadId:id,internetId:z.string().regex(/^<[^<>\x00-\x20\x7f]{3,400}>$/),at:z.string().datetime(),from:addr,to:addr,subject:digest,plain:digest,html:digest.nullable(),files:z.array(fileReceipt).max(1)}).strict();
export type NativeBuyerObservation=z.infer<typeof observation>;
const issued=new WeakSet<object>();
const manifest=(attachments:readonly {filename:string;buffer:Buffer}[])=>attachments.map(a=>({name:a.filename,size:a.buffer.length,sha256:sha(a.buffer)}));
type BoxIdentity={id:string;provider:string;address:string;configJson:string};
async function accountIdentity(b:BoxIdentity){
 const cfg=await getMailboxConfig(b),address=parseEmailAddress(b.address),account=parseEmailAddress(cfg.accountEmail);
 const subject=b.provider==="GMAIL"?cfg.googleSubject:cfg.graphUserId;
 if(!address||account!==address||typeof subject!=="string"||!subject.trim())return null;
 return {subject,hash:sha(JSON.stringify([b.id,b.provider,address,subject,b.provider==="MICROSOFT365"?cfg.tenantId??null:null])),address};
}

/** Provider observation, not sender authorization. Called only by the actual
 * connected Sales poll when it has already verified its mailbox and packet.
 * No additional fetch, DNS, body storage or AI here; excluded contacts never
 * retain the observation through ingestion. A real DEMAND is required later. */
export async function observeNativeBuyerProvider(input:{connectionId:string;provider:"GMAIL"|"MICROSOFT365";address:string;nativeId:string;threadId:string|null|undefined;internetId:string|null|undefined;providerAt:Date|undefined|null;from:string;to:string|null;subject:string|null;plain:string;html?:string|null;attachments:readonly {filename:string;buffer:Buffer}[];complete:boolean;negativeAuth:boolean;inReplyTo?:string|null;references?:string|null}){
 if(!input.complete||input.negativeAuth||input.inReplyTo||input.references||!input.providerAt||input.providerAt>new Date()||!input.subject||input.subject.length>300||input.plain.length>20_000||!input.plain.trim()&&!(input.attachments.length===1&&!input.html&&attachmentRequestSubject(input.subject))||input.attachments.length>1||input.html&&(input.attachments.length||input.html.length>128_000)||/^(?:\s*(?:re|fw|fwd)\s*:)/i.test(input.subject))return undefined;
 const org=await requireTenantId(),address=parseEmailAddress(input.address),sender=parseEmailAddress(input.from),recipient=parseEmailAddress(input.to);
 if(!sender||sender===address||recipient!==address||input.to!==address)return undefined;
 const box=await db.mailboxConnection.findFirst({where:{organizationId:org,id:input.connectionId,role:"SALES",provider:input.provider,status:"CONNECTED",address:{equals:address,mode:"insensitive"}},select:{id:true,provider:true,address:true,configJson:true}});
 const actual=box&&await accountIdentity(box);if(!actual)return undefined;
 const p=observation.safeParse({v:1,provider:input.provider,connectionId:input.connectionId,identity:actual.hash,nativeId:input.nativeId,threadId:input.threadId,internetId:input.internetId,at:input.providerAt.toISOString(),from:sender,to:recipient,subject:sha(input.subject),plain:sha(norm(input.plain)),html:input.html?sha(norm(input.html)):null,files:manifest(input.attachments)});
 if(!p.success)return undefined;issued.add(p.data);return p.data;
}

/** The poll's metadata cannot be injected through a model, a user attachment or
 * public/body input. Bind it to the exact accepted provider envelope at insert. */
export function retainNativeBuyerObservation(input:IngestInput){
 const o=input.nativeBuyerObservation;
 if(!o||!issued.has(o)||input.channel!=="EMAIL"||input.parkedProcurementReceipt||input.parkedManualSource||input.attachmentFetchIncomplete||input.authoredInlineAttachmentAmbiguous||input.nativeSalesOrigin?.connectionId!==o.connectionId||input.nativeSalesOrigin?.provider!==o.provider||parseEmailAddress(input.nativeSalesOrigin?.address)!==o.to||input.externalMessageId!==o.internetId||input.conversationExternalId!==o.threadId||parseEmailAddress(input.from)!==o.from||input.to!==o.to||!input.receivedAt||input.receivedAt.toISOString()!==o.at||sha(input.subject??"")!==o.subject||sha(norm(input.body))!==o.plain||(input.bodyHtml?sha(norm(input.bodyHtml)):null)!==o.html||JSON.stringify(manifest(input.attachments??[]))!==JSON.stringify(o.files)||hasRecordedEmailAuthenticationFailure(input.headers))return undefined;
 return o;
}

const receiptKey=(enquiry:string)=>"procurement.buyer-recipient.v1:"+enquiry;
const receipt=z.object({v:z.literal(1),organizationId:id,enquiryId:id,sourceId:id,sourceVersion:digest,observationHash:digest,recipient:addr,identity:digest,rawDigest:digest,attachmentHash:digest,authoredTermsDigest:digest}).strict();
type Receipt=z.infer<typeof receipt>;
const receiptAudit="procurement.native_buyer_recipient_verified";

// Read only current case authority. Scope includes the original sole provider
// thread, exact Contact still UNKNOWN (not whitelisted), all retained bytes
// and policy/owner evidence. No recipient comes from a model or display name.
async function currentScope(tx:Tx,org:string,enquiryId:string,sourceId?:string){
 if(await requireTenantId()!==org)return null;
 const source=await caseRequestSource(tx,org,{enquiryId,jobId:"",workerId:"",attempt:0}),src=source.data;
 if(!src||sourceId&&src.sourceId!==sourceId||src.triage!=="DEMAND"||src.hasQuotedHistory||src.readOnlyHeldReplay||src.repairResearchOnly||!src.allowCommercialData)return null;
 const mark=await readCaseTriage(tx,org,enquiryId,src.sourceId);if(!mark||mark.state!=="DEMAND"||mark.sourceVersion!==source.version)return null;
 const [e,m,reading,policy,sourcing]=await Promise.all([
  tx.enquiry.findFirst({where:{organizationId:org,id:enquiryId,channel:"EMAIL",archivedAt:null,isDemo:false},select:{id:true,contactId:true,customerId:true,customerEmail:true,classification:true,status:true,conversationId:true,deliveryLocation:true,currency:true,...rfqCustomerTermSourceSelect}}),
  tx.message.findFirst({where:{organizationId:org,enquiryId,id:src.sourceId,direction:"INBOUND",channel:"EMAIL",bodyRetained:true,skipReason:null},select:{id:true,externalMessageId:true,fromAddress:true,toAddress:true,subject:true,body:true,bodyHash:true,rawMeta:true,receivedAt:true,classificationSource:true,classification:true,conversationId:true,conversation:{select:{organizationId:true,externalId:true,contactId:true}},attachments:{select:{id:true,filename:true,sha256:true,sizeBytes:true,mimeType:true,storagePath:true,organizationId:true,enquiryId:true,messageId:true,supplierReplyId:true,acceptanceReviewId:true},orderBy:{id:"asc"}}}}),
  readVerifiedNativeBusinessConsent(tx,org),readEffectiveNativePolicy(tx,org),tx.sourcingPolicy.findFirst({where:{organizationId:org},select:{pausedAt:true,commercialWorkflow:true}}),
 ]);
 if(!e||!m||!reading||policy?.enabled!==true||policy.processor!=="OPENAI_RESPONSES"||policy.allowSalesText!==true||policy.allowCommercialData!==true||sourcing?.pausedAt||sourcing?.commercialWorkflow!=="OWNER_APPROVAL"||e.classification!=="RFQ"||e.status==="IGNORED"||e.status==="REJECTED"||e.status==="CLOSED"||e.customerId||!e.contactId||m.classificationSource!=="ai"||m.classification!=="RFQ"||m.body===null||m.bodyHash!==sha(m.body)||m.conversationId!==e.conversationId||m.conversation.organizationId!==org||m.conversation.contactId!==e.contactId)return null;
 const meta=parseJson<{nativeBuyerObservation?:unknown;nativeSalesOrigin?:{connectionId:string;provider:string;address:string};emailHeaders?:Record<string,string>;excludedCategory?:unknown;attachmentFetchIncomplete?:boolean;bodyTruncated?:boolean;authoredInlineAttachmentAmbiguous?:boolean}>(m.rawMeta,{}),p=observation.safeParse(meta.nativeBuyerObservation),origin=meta.nativeSalesOrigin;
 if(!p.success||!origin||meta.excludedCategory||meta.attachmentFetchIncomplete||meta.bodyTruncated||meta.authoredInlineAttachmentAmbiguous||hasRecordedEmailAuthenticationFailure(meta.emailHeaders)||Object.entries(meta.emailHeaders??{}).some(([k,v])=>/^list-unsubscribe/i.test(k)||(/^auto-submitted$/i.test(k)&&v.trim().toLowerCase()!=="no")))return null;
 const o=p.data;
 if(origin.connectionId!==o.connectionId||origin.provider!==o.provider||parseEmailAddress(origin.address)!==o.to||reading.sales!==o.to||parseEmailAddress(String(policy.mailbox??""))!==o.to||m.externalMessageId!==o.internetId||m.conversation.externalId!==o.threadId||m.receivedAt.toISOString()!==o.at||m.receivedAt>new Date()||m.fromAddress!==o.from||m.toAddress!==o.to||e.customerEmail&&e.customerEmail!==o.from||sha(m.subject??"")!==o.subject||sha(norm(m.body))!==o.plain||m.attachments.length!==o.files.length||m.attachments.length&&policy.allowSalesDocuments!==true&&policy.allowSalesImages!==true)return null;
 const contacts=await tx.contact.findMany({where:{organizationId:org,email:{equals:o.from,mode:"insensitive"}},select:{id:true,email:true,kind:true},take:2});
 if(contacts.length!==1||contacts[0].id!==e.contactId||contacts[0].kind!=="UNKNOWN"||parseEmailAddress(contacts[0].email)!==o.from)return null;
 const deliveryLocation=currentCustomerDeliveryLocation(e),currency=currentCustomerQuoteCurrency(e);
 if(deliveryLocation&&e.deliveryLocation&&e.deliveryLocation!==deliveryLocation||currency&&e.currency&&e.currency!==currency)return null;
 const authoredTermsDigest=sha(JSON.stringify([deliveryLocation,currency]));
 if(m.attachments.some((f,i)=>f.organizationId!==org||f.enquiryId!==enquiryId||f.messageId!==m.id||f.supplierReplyId||f.acceptanceReviewId||f.filename!==o.files[i].name||f.sha256!==o.files[i].sha256||f.sizeBytes!==o.files[i].size||keyBelongsToOrganization(f.storagePath,org).ownership!=="owned"))return null;
 for(const a of src.attachments)if(!await authorizeCaseOriginalSelection(org,enquiryId,src,a,tx))return null;
 const box=await tx.mailboxConnection.findFirst({where:{organizationId:org,id:o.connectionId,role:"SALES",provider:o.provider,status:"CONNECTED",address:{equals:o.to,mode:"insensitive"}}}),identity=box&&await accountIdentity(box);
 if(!box||!identity||identity.hash!==o.identity)return null;
 const observationHash=sha(JSON.stringify(o)),attachmentHash=sha(JSON.stringify(m.attachments.map(f=>[f.id,f.filename,f.sha256,f.sizeBytes,f.mimeType,f.storagePath]))),stamp=sha(JSON.stringify([org,enquiryId,src.sourceId,source.version,observationHash,attachmentHash,identity.hash,reading.consentDigest,policy,sourcing,m.bodyHash,e.contactId,e.customerEmail,e.deliveryLocation,e.currency,authoredTermsDigest]));
 return {src,version:source.version,e,m,o,box,identity,observationHash,attachmentHash,deliveryLocation,currency,authoredTermsDigest,stamp};
}

/** Known-CUSTOMER identity stays on its established path. This fallback is
 * the exact, previously authenticated sender for this one native enquiry. */
export async function readCurrentNativeBuyerRecipient(tx:Tx,org:string,enquiryId:string,sourceId?:string):Promise<string|null>{
 try{
 const row=await tx.appSetting.findUnique({where:{organizationId_key:{organizationId:org,key:receiptKey(enquiryId)}},select:{value:true}}),r=receipt.safeParse(parseJson(row?.value??null,null));
 if(!r.success||r.data.organizationId!==org||r.data.enquiryId!==enquiryId||sourceId&&r.data.sourceId!==sourceId)return null;
 const c=await currentScope(tx,org,enquiryId,r.data.sourceId);if(!c||c.e.customerEmail!==r.data.recipient||c.version!==r.data.sourceVersion||c.observationHash!==r.data.observationHash||c.attachmentHash!==r.data.attachmentHash||c.identity.hash!==r.data.identity||c.o.from!==r.data.recipient||c.authoredTermsDigest!==r.data.authoredTermsDigest||c.deliveryLocation&&c.e.deliveryLocation!==c.deliveryLocation||c.currency&&c.e.currency!==c.currency)return null;
 const audit=await tx.auditLog.findFirst({where:{organizationId:org,action:receiptAudit,entityType:"Enquiry",entityId:enquiryId,metaJson:row!.value},select:{id:true}});
 return audit?r.data.recipient:null;
 }catch{return null;}
}

const matchesLease=async(tx:Tx,org:string,j:CaseJob)=>await tx.backgroundJob.count({where:{organizationId:org,id:j.jobId,type:"EXTRACT_ENQUIRY",status:"PROCESSING",lockedBy:j.workerId,attempts:j.attempt,leaseExpiresAt:{gt:new Date()}}})===1;
async function recheckMailboxIdentity(c:NonNullable<Awaited<ReturnType<typeof currentScope>>>,token:string){
 if(c.o.provider==="GMAIL"){
  const r=await fetch("https://openidconnect.googleapis.com/v1/userinfo",{headers:{Authorization:"Bearer "+token},cache:"no-store",redirect:"error",signal:AbortSignal.timeout(7000)});if(!r.ok)return false;
  const p=await r.json() as {sub?:unknown;email?:unknown;email_verified?:unknown};return p.sub===c.identity.subject&&typeof p.email==="string"&&parseEmailAddress(p.email)===c.o.to&&p.email_verified===true;
 }
 const r=await fetch("https://graph.microsoft.com/v1.0/me?$select=id,mail,userPrincipalName",{headers:{Authorization:"Bearer "+token},cache:"no-store",redirect:"error",signal:AbortSignal.timeout(7000)});if(!r.ok)return false;
 const p=await r.json() as {id?:unknown;mail?:string;userPrincipalName?:string};return p.id===c.identity.subject&&parseEmailAddress(p.mail??p.userPrincipalName)===c.o.to;
}

/** Invoked only after a native Sol DEMAND disposition has committed. Every
 * network read is bounded and the exact case/lease/policy is checked again
 * before raw fetch and before the local receipt commit. Failure is not a
 * reason to invalidate genuine extraction or authorize any commercial effect. */
export async function captureNativeBuyerRecipient(j:CaseJob,sourceId:string,sourceVersion:string):Promise<boolean>{
 try{
  const org=await requireTenantId();
  // Existing known-customer and pre-observation cases require no new work.
  // This is only a negative fast path; positive authority is rechecked below.
  const initial=await db.message.findFirst({where:{organizationId:org,id:sourceId,enquiryId:j.enquiryId},select:{rawMeta:true,conversation:{select:{contact:{select:{kind:true}}}}}});
  if(initial?.conversation.contact?.kind!=="UNKNOWN"||!observation.safeParse(parseJson<{nativeBuyerObservation?:unknown}>(initial.rawMeta,{}).nativeBuyerObservation).success)return false;
  const snapshot=async()=>db.$transaction(async tx=>{await lockCommercialEnquiry(tx,j.enquiryId);if(!await matchesLease(tx,org,j))return null;const c=await currentScope(tx,org,j.enquiryId,sourceId);return c?.version===sourceVersion?c:null;});
  const c=await snapshot();if(!c)return false;
  if(c.e.customerEmail)return await db.$transaction(tx=>readCurrentNativeBuyerRecipient(tx,org,j.enquiryId,sourceId))===c.o.from;
  // Never fetch an original against an arbitrary sender or guessed message id.
  const token=await getMailboxAccessToken(c.box);if(!token||!await recheckMailboxIdentity(c,token))return false;
  const files=[] as {filename:string;buffer:Buffer;mimeType:string}[];
  for(const f of c.m.attachments){const buffer=await readAttachment(f.storagePath);if(buffer.length!==f.sizeBytes||sha(buffer)!==f.sha256)return false;files.push({filename:f.filename,buffer,mimeType:f.mimeType});}
  if((await snapshot())?.stamp!==c.stamp)return false;
  const raw=await fetchOriginalMime(c.o.provider,c.o.nativeId,token);if(!raw||raw.length>512000)return false;
  let html:string|null=null;
  if(c.o.html){const parsed=await simpleParser(raw,{skipHtmlToText:true,skipTextToHtml:true,skipImageLinks:true,maxHtmlLengthToParse:512000});if(typeof parsed.html!=="string"||sha(norm(parsed.html))!==c.o.html||sha(norm(parsed.text??""))!==c.o.plain)return false;html=parsed.html;}
  const rawDigest=await verifyBuyerRequestDomainMail(raw,{sender:c.o.from,recipient:c.o.to,domain:c.o.from.split("@")[1]??"",subject:c.m.subject!,internetId:c.o.internetId,body:c.m.body!,attachments:files,rawPlainBody:c.m.body,bodyHtml:html});if(!rawDigest)return false;
  return db.$transaction(async tx=>{
   await lockCommercialEnquiry(tx,j.enquiryId);
   await tx.$queryRaw`SELECT "id" FROM "Organization" WHERE "id"=${org} FOR UPDATE`;
   await tx.$queryRaw`SELECT "organizationId" FROM "SourcingPolicy" WHERE "organizationId"=${org} FOR UPDATE`;
   await tx.$queryRaw`SELECT "key" FROM "AppSetting" WHERE "organizationId"=${org} AND "key" IN ('procurement.agent.v1','procurement.reading-consent.v1','procurement.commercial-consent.v1',${receiptKey(j.enquiryId)}) FOR UPDATE`;
   await tx.$queryRaw`SELECT "id" FROM "Message" WHERE "organizationId"=${org} AND "id"=${sourceId} AND "enquiryId"=${j.enquiryId} FOR UPDATE`;
   await tx.$queryRaw`SELECT "id" FROM "Attachment" WHERE "organizationId"=${org} AND "messageId"=${sourceId} ORDER BY "id" FOR UPDATE`;
   if(!await matchesLease(tx,org,j))return false;
   const current=await currentScope(tx,org,j.enquiryId,sourceId);if(!current||current.stamp!==c.stamp||current.version!==sourceVersion)return false;
   const value:Receipt={v:1,organizationId:org,enquiryId:j.enquiryId,sourceId,sourceVersion,observationHash:c.observationHash,recipient:c.o.from,identity:c.identity.hash,rawDigest,attachmentHash:c.attachmentHash,authoredTermsDigest:c.authoredTermsDigest};
   const serialized=JSON.stringify(value),existing=await tx.appSetting.findUnique({where:{organizationId_key:{organizationId:org,key:receiptKey(j.enquiryId)}},select:{value:true}});
   if(existing)return existing.value===serialized&&await readCurrentNativeBuyerRecipient(tx,org,j.enquiryId,sourceId)===c.o.from;
   const updated=await tx.enquiry.updateMany({where:{organizationId:org,id:j.enquiryId,contactId:c.e.contactId,customerId:null,customerEmail:null,classification:"RFQ",archivedAt:null,deliveryLocation:c.e.deliveryLocation,currency:c.e.currency},data:{customerEmail:c.o.from,deliveryLocation:c.deliveryLocation??undefined,currency:c.currency??undefined}});if(updated.count!==1)return false;
   await tx.appSetting.create({data:{organizationId:org,key:receiptKey(j.enquiryId),value:serialized}});
   await tx.auditLog.create({data:{organizationId:org,actorLabel:"system",action:receiptAudit,entityType:"Enquiry",entityId:j.enquiryId,metaJson:serialized}});
   return true;
  },{isolationLevel:"Serializable",timeout:45000});
 }catch{return false;}
}
