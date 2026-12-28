import {issuedBuyerReceiptInValidity} from "./issuedQuoteStock";
import {buyerPurchaseDeclarations} from "./buyerPurchaseDeclarations";
import {buyerPurchaseCover,captureBuyerPurchaseDocument,readCurrentBuyerPurchaseDocument,type BuyerPurchaseDocument} from "./buyerPurchaseDocument";
import {wholeIssuedQuoteAcceptance} from "./buyerAcceptanceIntent";
import {readEffectiveNativePolicyJson} from "./nativeCommercialConsent";
import {nativeTurn,hasRegisteredCaseStep,enterNativeCaseStep,type CaseStep} from "./caseStep";
import {createHash} from "node:crypto";
import type {Prisma} from "@prisma/client";
import {z} from "zod";
import {db} from "../db";
import {requireTenantId} from "../tenant";
import {parseJson} from "../json";
import {lockCommercialEnquiry} from "../commercial/enquiryLock";
import {enqueueJob} from "../workflow/jobs";
import {extractCorrelationTokens} from "../orders/tokens";
import {parseInboundBody} from "../email/inboundBody";
import {mfbmtTrackOnly,nativeSpendTrackOnly,nativeBudgetAllows} from "./nativeSpend";
import {aiBudgetStatus} from "../limits";
import {responsesTurn,AgentWireError} from "./responsesWire";
import {exactConfirmationSourceRows} from "../orders/customerOrderConfirmationSource";
import {CustomerPurchaseOrderSchema} from "../ai/customerPo";
import {stockQuoteBlock} from "./stockDraftEvidence";
import {discountArgs} from "./counterBasis";
import {draftCounterQuote,partnerQuoteBlock} from "./partnerQuote";
import type {ExtractedTable} from "../intake/documents-core";
type Tx=Prisma.TransactionClient;
const hash=(v:unknown)=>createHash("sha256").update(JSON.stringify(v)).digest("hex");
const key=(id:string)=>"procurement.buyer.action.v1:"+id;
type Capture={providerAuthFailed?:boolean;loadOriginalMime?:()=>Promise<Buffer|null>;subject?:string|null;internetMessageId?:string|null;provider:"GMAIL"|"MICROSOFT365"|"ZOHO_MAIL";externalMessageId:string;providerThreadId?:string|null;inReplyTo?:string|null;from:string;body:string;bodyHtml?:string|null;rawPlainBody?:string|null;receivedAt?:Date;providerReceivedAt?:Date;sourcePacketComplete?:boolean;attachments?:{filename:string;buffer:Buffer}[];mailboxRole?:string|null;mailboxAddress?:string|null};
type IssuedQuoteContext={outboundId:string;subjectHash:string;token:string;providerThreadId:string};
type Source={domainProof?:string;sourcePacket?:string;directQuoteParent?:boolean;issuedQuoteContext?:IssuedQuoteContext;purchaseDocument?:BuyerPurchaseDocument;review:string;quote:string;version:number;box:string;provider:"GMAIL"|"MICROSOFT365";external:string;parent:string;thread:string|null;hash:string;tables:ExtractedTable[]};
/** Same immutable sender-evidence binding for the worker and final PO gate. */
export function currentBuyerSenderProof(event:{decisionJson:string|null;receivedAt:Date|null;body:string}){
 const s=parseJson<Source|null>(event.decisionJson,null);
 return s&&event.receivedAt&&/^[a-f0-9]{64}$/.test(s.domainProof??"")&&/^[a-f0-9]{64}$/.test(s.sourcePacket??"")&&s.hash===hash([s.review,s.quote,s.version,s.external,event.receivedAt.toISOString(),event.body,s.tables,s.domainProof,s.sourcePacket,...(s.directQuoteParent!==undefined?[s.directQuoteParent]:[]),...(s.issuedQuoteContext?[s.issuedQuoteContext]:[]),...(s.purchaseDocument?[s.purchaseDocument]:[])])?s:null;
}
export const BUYER_DOMAIN_PROOF_REQUIRED="Positive aligned sender evidence is not established for this buyer response. Original evidence retained; no purchase or order was authorized.";
const BUYER_COMMERCIAL_READING_HELD="Current procurement is paused or lacks commercial reading authority. Buyer source retained without progressing a purchase or order.";
export async function captureBuyerEvent(review:string,enquiry:string,quote:string,i:Capture,attachments:number,failed:boolean){
 const org=await requireTenantId(),now=new Date(),c=await parseInboundBody({plain:i.body,html:i.bodyHtml,authoredReplyOnly:true});
 if(!await (await import("./activeCaseOwnership")).isActiveV2Case(db,org,enquiry))return false;
 const q=await db.customerQuotation.findFirst({where:{id:quote,organizationId:org,enquiryId:enquiry,status:"SENT"}});
 const box=await db.mailboxConnection.findFirst({where:{organizationId:org,role:"SALES",status:"CONNECTED",provider:i.provider,address:{equals:i.mailboxAddress??"",mode:"insensitive"}},select:{id:true}});
 const p=parseJson<{enabled?:boolean;processor?:string;mailbox?:string;allowSalesText?:boolean;allowCommercialData?:boolean;allowSalesDocuments?:boolean}|null>(await readEffectiveNativePolicyJson(db,org),null);
 const at=i.providerReceivedAt,addr=i.from.trim().toLowerCase(),mail=i.mailboxAddress?.trim().toLowerCase(),prior=await db.customerAcceptanceReview.findFirst({where:{id:review,organizationId:org,quotationId:quote,externalMessageId:i.externalMessageId}});
 if(!prior)return false;
 const receipt=!i.providerAuthFailed&&!!q?.sentAt&&!!q.providerMessageId&&q.sentTo?.toLowerCase()===addr&&q.customerEmail?.toLowerCase()===addr&&q.sentAt<at!&&at&&at<=now&&i.receivedAt?.valueOf()===at.valueOf()&&!!box&&mail===p?.mailbox?.toLowerCase()&&i.mailboxRole==="SALES"&&(i.provider==="GMAIL"||i.provider==="MICROSOFT365")&&
 ((!!i.inReplyTo&&i.inReplyTo===q.providerMessageId)||(!!i.providerThreadId&&i.providerThreadId===q.providerThreadId))&&i.sourcePacketComplete&&!failed;
 const commercial=await db.sourcingPolicy.findFirst({where:{organizationId:org},select:{commercialWorkflow:true,pausedAt:true}});
 const document=receipt&&commercial?.commercialWorkflow==="OWNER_APPROVAL"&&!commercial.pausedAt&&attachments===1&&i.attachments?.length===1&&p?.enabled&&p.processor==="OPENAI_RESPONSES"&&p.allowSalesText===true&&p.allowCommercialData===true&&p.allowSalesDocuments===true&&buyerPurchaseCover(c.text)&&!c.tables.length?await captureBuyerPurchaseDocument(db,org,review,i.attachments[0]):null;
 const reason=!receipt?"Sales mailbox, buyer, or exact previously issued quotation receipt is not established.":!p?.enabled||p.processor!=="OPENAI_RESPONSES"||!p.allowSalesText||!p.allowCommercialData?"Current Sales text and commercial processing are not permitted.":(attachments&&!document)||(!c.text&&!document)||Buffer.byteLength(c.text)>24000?"Buyer originals retained; this packet requires a supported document reader or bounded body.":null;
 if(reason||!q||!q.providerMessageId||!at||!box||!mail||(i.provider!=="GMAIL"&&i.provider!=="MICROSOFT365")){await db.customerAcceptanceReview.updateMany({where:{id:review,organizationId:org,status:"PENDING"},data:{status:"WAITING_FOR_COMPLETE_BUYER_ACCEPTANCE",reviewNote:reason??"Current acceptance scope incomplete."}});return false;}
 // Provider identity/recipient/thread alone is not a positive sender proof.
 // Ordinary signed email needs no customer-installed or custom signature: reuse
 // the existing domain-aligned MIME verifier. Unsupported or unverified source
 // remains in its existing acceptance review, without a commercial event.
 const op="procurement:buyer:"+hash([org,box.id,i.externalMessageId]);
 const sourcePacket=hash([review,quote,q.version,box.id,i.provider,i.externalMessageId,i.internetMessageId??null,i.inReplyTo??null,i.providerThreadId??null,i.subject??null,addr,mail,at.toISOString(),i.body,i.bodyHtml??null,i.rawPlainBody??null,c.text,c.tables,...(document?[document]:[])]);
 const oldEvent=await db.sourcingMessage.findFirst({where:{organizationId:org,operationKey:op}}),oldSource=parseJson<Source|null>(oldEvent?.decisionJson??null,null);
 // A broad pause or absent current purchasing authorization is not lifted by
 // a new message. Retain it; no raw provider/DNS proof fetch solely for commerce.
 if(!commercial||commercial.pausedAt||commercial.commercialWorkflow!=="OWNER_APPROVAL"){
  if(!oldEvent)await db.customerAcceptanceReview.updateMany({where:{id:review,organizationId:org,status:"PENDING"},data:{status:"WAITING_FOR_COMPLETE_BUYER_ACCEPTANCE",reviewNote:BUYER_COMMERCIAL_READING_HELD,extractionJson:JSON.stringify({status:"BUYER_SOURCE_ONLY_PAUSED",sourcePacket})}});
  return false;
 }
 let domainProof:string|null=null;
 // Reuse only an already verified, exact current packet on a provider replay.
 if(oldEvent?.kind==="PROCUREMENT_AGENT_BUYER"&&oldSource?.sourcePacket===sourcePacket&&/^[a-f0-9]{64}$/.test(oldSource.domainProof??"")&&oldSource.review===review&&oldSource.quote===quote&&oldSource.version===q.version&&oldSource.box===box.id&&oldSource.provider===i.provider&&oldSource.parent===q.providerMessageId&&oldSource.thread===q.providerThreadId&&oldEvent.body===c.text&&oldEvent.receivedAt?.valueOf()===at.valueOf())domainProof=oldSource.domainProof!;
 else if((!i.bodyHtml||i.rawPlainBody)&&i.loadOriginalMime&&i.subject&&i.internetMessageId&&i.externalMessageId===i.internetMessageId){
  const raw=await i.loadOriginalMime().catch(()=>null);
  if(raw)domainProof=await(await import("./ordinaryMail")).verifyBuyerDomainMail(raw,{sender:addr,recipient:mail,subject:i.subject,internetId:i.internetMessageId,body:i.body,attachments:document?i.attachments??[]:[],domain:addr.split("@")[1]??"",observedInReplyTo:i.inReplyTo,rawPlainBody:i.rawPlainBody,bodyHtml:i.bodyHtml});
 }
 if(!domainProof){
  if(!oldEvent)await db.customerAcceptanceReview.updateMany({where:{id:review,organizationId:org,status:"PENDING"},data:{status:"WAITING_FOR_COMPLETE_BUYER_ACCEPTANCE",reviewNote:BUYER_DOMAIN_PROOF_REQUIRED,extractionJson:JSON.stringify({status:"BUYER_SOURCE_ONLY_UNVERIFIED",sourcePacket})}});
  return false;
 }
 const directQuoteParent=oldEvent?oldSource?.directQuoteParent:!!i.inReplyTo&&i.inReplyTo===q.providerMessageId;
 // Gmail/Graph native message IDs and the RFC In-Reply-To header need not be
 // the same string. A signed response to the exact issued subject, unique
 // per-version quotation token and same provider thread can independently
 // establish the specific quote context, never a thread-only keyword match.
 let issuedQuoteContext=oldEvent?oldSource?.issuedQuoteContext:undefined;
 if(!oldEvent&&!directQuoteParent&&q.correlationToken&&q.providerThreadId&&i.providerThreadId===q.providerThreadId&&i.subject){
  const sent=await db.outboundMessage.findFirst({where:{organizationId:org,relatedType:"Enquiry",relatedId:enquiry,operationKey:"customer-quote:"+q.id+":v"+q.version,kind:"CUSTOMER_QUOTATION",status:"SENT",providerMessageId:q.providerMessageId,providerThreadId:q.providerThreadId,recipient:addr},select:{id:true,subject:true}});
  const tokens=extractCorrelationTokens("QTN",i.subject),sourceSubject=i.subject.trim().replace(/^(?:re:\s*)+/i,"");
  if(sent?.subject&&tokens.length===1&&tokens[0]===q.correlationToken.toUpperCase()&&sourceSubject===sent.subject.trim()&&extractCorrelationTokens("QTN",sent.subject).length===1&&extractCorrelationTokens("QTN",sent.subject)[0]===tokens[0])
   issuedQuoteContext={outboundId:sent.id,subjectHash:hash(sent.subject),token:tokens[0],providerThreadId:q.providerThreadId};
 }
 const s:Source={domainProof,sourcePacket,directQuoteParent,...(issuedQuoteContext?{issuedQuoteContext}:{}),...(document?{purchaseDocument:document}:{}),review,quote,version:q.version,box:box.id,provider:i.provider,external:i.externalMessageId,parent:q.providerMessageId,thread:q.providerThreadId,hash:hash([review,quote,q.version,i.externalMessageId,at.toISOString(),c.text,c.tables,domainProof,sourcePacket,...(directQuoteParent!==undefined?[directQuoteParent]:[]),...(issuedQuoteContext?[issuedQuoteContext]:[]),...(document?[document]:[])]),tables:c.tables};
 return db.$transaction(async tx=>{await lockCommercialEnquiry(tx,enquiry);if(!await (await import("./activeCaseOwnership")).isActiveV2Case(tx,org,enquiry))return false;const prev=await tx.sourcingMessage.findFirst({where:{organizationId:org,operationKey:op}});
 if(prev&&(prev.kind!=="PROCUREMENT_AGENT_BUYER"||parseJson<Source|null>(prev.decisionJson,null)?.hash!==s.hash))return false;
 if(!prev){const r=await tx.customerAcceptanceReview.findFirst({where:{organizationId:org,id:review,quotationId:quote,externalMessageId:i.externalMessageId}});if(!r)return false;
  if(r.status!=="PENDING"){
   const stored=parseJson<{status?:string;sourcePacket?:string}>(r.extractionJson,{});
   if(r.status!=="WAITING_FOR_COMPLETE_BUYER_ACCEPTANCE"||!((r.reviewNote===BUYER_DOMAIN_PROOF_REQUIRED&&stored.status==="BUYER_SOURCE_ONLY_UNVERIFIED")||(r.reviewNote===BUYER_COMMERCIAL_READING_HELD&&stored.status==="BUYER_SOURCE_ONLY_PAUSED"))||stored.sourcePacket!==sourcePacket)return false;
   // The same original can gain positive evidence on a later exact replay.
   if((await tx.customerAcceptanceReview.updateMany({where:{organizationId:org,id:review,status:r.status,reviewNote:r.reviewNote,extractionJson:r.extractionJson},data:{status:"PENDING",reviewNote:null,extractionJson:JSON.stringify({status:"PENDING",sourcePacket})}})).count!==1)return false;
  }
 }
 const e=prev??await tx.sourcingMessage.create({data:{organizationId:org,enquiryId:enquiry,operationKey:op,kind:"PROCUREMENT_AGENT_BUYER",status:"RECEIVED",mailboxRole:"SALES",senderAddress:mail,recipient:addr,body:c.text,receivedAt:at,decisionJson:JSON.stringify(s)}});
 await enqueueJob({type:"PROCUREMENT_AGENT_BUYER",payload:{enquiryId:enquiry,eventId:e.id},idempotencyKey:op,maxAttempts:5},tx);return true;});
}
type ValidScope=NonNullable<Awaited<ReturnType<typeof scope>>>;
const field=(type:string)=>({type}),ss=field("string"),nn=field("number");
const spec=(name:string,description:string,properties:Record<string,unknown>)=>({type:"function",name,description,strict:true,parameters:{type:"object",additionalProperties:false,properties,required:Object.keys(properties)}});
const read=spec("read_customer_acceptance","Read this scoped current buyer reply and the exact issued quote version. Return source references only. Never approve or send an order.",{});
const lineFields={lineRef:ss,description:ss,quantity:nn,unit:ss,unitPrice:nn};
const save=spec("record_customer_acceptance","Record a buyer's current exact partial or full PO only with source-backed line quantities, unit prices, currency and terms. A reminder or counteroffer is not a confirmed order.",{sourceVersion:ss,poNumber:ss,quoteNumber:ss,quoteVersion:field("integer"),currency:ss,payment:ss,delivery:ss,address:ss,taxAmount:nn,lines:{type:"array",items:{type:"object",properties:lineFields,additionalProperties:false,required:Object.keys(lineFields)}}});
const explicit=spec("record_issued_quote_acceptance","Record an unconditional full written acceptance of the exact issued quotation, not a buyer purchase order. A new condition, vague acknowledgement, or partial acceptance is not sufficient. If no quotation number/version is written, only a clear unconditional full response in the exact authenticated issued-quotation context can qualify; the server checks the complete authored response and the exact sent parent or subject/version token/thread receipt.",{sourceVersion:ss,quoteNumber:ss,quoteVersion:field("integer")});
const counter=spec("prepare_counteroffer_revision","Evaluate a buyer-authored whole-quotation unit discount against verified current cost, explicit company limits and the issued version. Only a new approval-bound draft is possible. A counteroffer is not an order.",{sourceVersion:ss,quoteVersion:field("integer"),discountPct:field("integer")});
const prepare=spec("prepare_purchase_approval","After verified acceptance, use the current accepted order and allocation to create only the required supplier purchase approval drafts. This cannot approve or send a purchase.",{reviewId:ss});
const literal=z.string().min(1).max(600),args=z.object({sourceVersion:z.string().regex(/^[a-f0-9]{64}$/),poNumber:z.string().min(1).max(80),quoteNumber:literal,quoteVersion:z.number().int().positive(),currency:z.string().regex(/^[A-Z]{3}$/),payment:literal,delivery:literal,address:literal,taxAmount:z.number().nonnegative(),lines:z.array(z.object({lineRef:z.string().regex(/^QT-ITEM-[1-9]\d*$/),description:literal,quantity:z.number().positive(),unit:literal,unitPrice:z.number().positive()}).strict()).min(1).max(100)}).strict();
function nativePurchase(s:ValidScope,raw:unknown){
 const p=args.safeParse(raw);if(!p.success)return null;const x=p.data,q=s.q,body=s.purchaseDocument?.text??s.event.body;
 if(x.sourceVersion!==s.s.hash||x.quoteVersion!==q.version||x.quoteNumber!==q.quoteNumber||x.currency!==q.currency||x.payment!==q.paymentTerms||x.delivery!==q.deliveryTerms||x.address!==q.deliveryAddress||x.taxAmount!==q.taxAmount||x.lines.length>q.items.length||new Set(x.lines.map(l=>l.lineRef)).size!==x.lines.length)return null;
 const exact=x.lines.length===q.items.length&&x.lines.every(l=>q.items[Number(l.lineRef.substring(8))-1]?.quantity===l.quantity);
 // This adapter prices no unaccounted buyer condition. Other legitimate prose
 // remains readable and visible but is not a commitment until separately bound.
 const supplied=buyerPurchaseDeclarations(body);if(!supplied)return null;
 const explicitAcceptance=supplied.includes("We accept this quotation as issued.");
 const formalOrder=/^\s*Purchase order\s*(?:\r?\n)/i.test(body);if(!explicitAcceptance&&!formalOrder)return null;
 // A signed, source-complete PO may genuinely cover a subset or different
 // quantity. Preserve that discrepancy as an unanswered commercial revision,
 // never as authority to purchase. Changed scope with an explicit full-
 // acceptance claim or tax recomputation remains unsupported.
 if(!exact&&(!formalOrder||explicitAcceptance||q.taxAmount!==0||x.lines.some(l=>{const item=q.items[Number(l.lineRef.substring(8))-1];return item&&l.quantity!==item.quantity&&Math.abs(l.quantity-item.quantity)<=0.0001;})))return null;
 const headers=["PO Number: "+x.poNumber,"Quotation: "+q.quoteNumber+" v"+q.version,"Currency: "+x.currency,"Payment terms: "+x.payment,"Delivery terms: "+x.delivery,"Delivery address: "+x.address,"Tax: "+x.currency+" "+x.taxAmount.toFixed(2),...(explicitAcceptance?["We accept this quotation as issued."]:[])];
 const rows=x.lines.map(l=>{const row=q.items[Number(l.lineRef.substring(8))-1];return row&&row.description===l.description&&row.unit.toLowerCase()===l.unit.toLowerCase()&&row.unitPrice===l.unitPrice?["Item: "+l.description,"Quantity: "+l.quantity+" "+l.unit,"Unit price: "+x.currency+" "+l.unitPrice.toFixed(2)]:null;});
 if(rows.some(r=>!r))return null;const expectedRaw=[...headers,...rows.flatMap(r=>r??[])],expected=buyerPurchaseDeclarations(expectedRaw.join("\n"))?.sort(),actual=buyerPurchaseDeclarations(body)?.sort();
 if(!expected||!actual||expected.length!==actual.length||expected.some((v,i)=>v!==actual[i]))return null;
 const po=CustomerPurchaseOrderSchema.parse({is_purchase_order:true,po_number:x.poNumber,currency:x.currency,payment_terms:x.payment,delivery_terms:x.delivery,delivery_address:x.address,tax_amount:x.taxAmount,lines:x.lines.map(l=>({description:l.description,quantity:l.quantity,unit:l.unit,unit_price:l.unitPrice,quoted_item_ref:l.lineRef,evidence:[{source:s.s.purchaseDocument?.filename??"CURRENT_NATIVE_BODY",quote:body.split(/\r?\n/).find(raw=>buyerPurchaseDeclarations(raw)?.[0]==="Item: "+l.description)??""}]}))});
 const normalizedSource=buyerPurchaseDeclarations(body);if(!normalizedSource||!exactConfirmationSourceRows(normalizedSource.join("\n"),s.s.tables,po.lines,po.currency!))return null;
 return {po,exact};
}
function explicitWholeQuote(s:ValidScope){return s.q.internalCostComplete&&s.q.total>0&&Number.isFinite(s.q.taxAmount)&&s.q.taxAmount>=0&&!s.s.tables.length&&!s.s.purchaseDocument&&wholeIssuedQuoteAcceptance(s.event.body,s.q.quoteNumber,s.q.version,s.s.directQuoteParent===true||!!s.s.issuedQuoteContext);}
// For reopening a stale commercial hold only. Reading this packet cannot attest anyone beyond the authenticated domain.
export function exactRecoveryBuyerEvidence(s:ValidScope){
 if(!/^[a-f0-9]{64}$/.test(s.s.domainProof??"")||s.review.status!=="PENDING")return false;
 if(explicitWholeQuote(s))return true;
 const nums=(buyerPurchaseDeclarations(s.purchaseDocument?.text??s.event.body)??[]).filter(l=>l.startsWith("PO Number: "));
 if(nums.length!==1)return false;const q=s.q;
 return nativePurchase(s,{sourceVersion:s.s.hash,quoteVersion:q.version,quoteNumber:q.quoteNumber,poNumber:nums[0].slice(11),currency:q.currency,payment:q.paymentTerms,delivery:q.deliveryTerms,address:q.deliveryAddress,taxAmount:q.taxAmount,lines:q.items.map((l,i)=>({lineRef:"QT-ITEM-"+(i+1),description:l.description,quantity:l.quantity,unit:l.unit,unitPrice:l.unitPrice}))})?.exact===true;
}
/** Only a previously converted exact issued-email acceptance with its own committed SO link is eligible for the dedicated local draft recovery. The pending stale-hold predicate above is unchanged. */
export function exactCommittedIssuedBuyerEvidence(s:ValidScope){return s.review.status==="CONVERTED"&&!!s.review.salesOrderId&&/^[a-f0-9]{64}$/.test(s.s.domainProof??"")&&explicitWholeQuote(s);}
type State={email?:boolean;phase:"NEW"|"ACCEPTED"|"DRAFTED"|"COUNTER";counter?:{id?:string;call:string;args:string;code:string};calls:number;ids:string[];terminal?:{id?:string;call:string;review:string}};
export const caseBuyerTools=[read,save,explicit,counter,prepare];
/** Same scope-bound redacted packet used by explicit read and subsequent verified-read frames. */
export function currentBuyerSourcePacket(s:ValidScope){return ({sourceVersion:s.s.hash,body:s.event.body.replace(/[\w.+-]+@[\w.-]+/g,"[contact withheld]"),directQuoteParent:s.s.directQuoteParent===true,exactIssuedQuoteContext:s.s.directQuoteParent===true||!!s.s.issuedQuoteContext,...(s.purchaseDocument?{purchaseDocument:{filename:s.s.purchaseDocument?.filename,sourceDigest:s.s.purchaseDocument?.textDigest,text:s.purchaseDocument.text.replace(/[\w.+-]+@[\w.-]+/g,"[contact withheld]")}}:{}),quote:{number:s.q.quoteNumber,version:s.q.version,currency:s.q.currency,payment:s.q.paymentTerms,delivery:s.q.deliveryTerms,address:s.q.deliveryAddress,tax:s.q.taxAmount,lines:s.q.items.map((l,i)=>({ref:"QT-ITEM-"+(i+1),description:l.description,quantity:l.quantity,unit:l.unit,unitPrice:l.unitPrice}))}});}
export {scope as caseBuyerScope};
export async function runResponsesBuyer(j:Job,step?:CaseStep){
 if(!hasRegisteredCaseStep(step))return {ok:true,message:"PROCUREMENT_V1_EXECUTION_RETIRED: Native buyer event worker required."};
 const org=await requireTenantId();if(!await enterNativeCaseStep(step,org,j,"buyer"))return {ok:true,message:"NATIVE_CASE_STEP_NOT_CURRENT"};const wire=step.config;
 const k=key(j.eventId);let history:Record<string,unknown>[]=[{role:"user",content:"Evaluate this incoming buyer response. Read the current business packet before using the offered transaction tools."}],readBefore=step?.readProven===true,restored=false;
 async function leased<T>(fn:(tx:Tx,s:ValidScope,state:State)=>Promise<T>){return db.$transaction(async tx=>{const s=await scope(tx,org,j);if(!s)return null;
  const row=await tx.appSetting.findFirst({where:{organizationId:org,key:k}}),state=parseJson<State>(row?.value??null,{phase:"NEW",calls:0,ids:[]});const result=await fn(tx,s,state),value=JSON.stringify(state);
  await tx.appSetting.upsert({where:{organizationId_key:{organizationId:org,key:k}},create:{organizationId:org,key:k,value},update:{value}});return result;},{timeout:30000});}
 async function explicitOrder(actor:string){
  const src=await leased(async(tx,s,state)=>{if(!state.email||!explicitWholeQuote(s)||!["PENDING","CONVERTED"].includes(s.review.status))return null;return {id:s.q.id,version:s.q.version,review:s.review.id,source:s.s.hash,external:s.s.external,amount:s.q.total,quoteNumber:s.q.quoteNumber,currency:s.q.currency,payment:s.q.paymentTerms,delivery:s.q.deliveryTerms,address:s.q.deliveryAddress,taxAmount:s.q.taxAmount,rows:s.q.items.map(l=>({quotationItemId:l.id,quantity:l.quantity,unit:l.unit,unitPrice:l.unitPrice}))};});
  if(!src)return null;
  const result=await(await import("../orders/salesOrder")).createSalesOrderFromAcceptance({quotationId:src.id,source:"EMAIL_ACCEPTANCE",customerPoNumber:null,currency:src.currency,paymentTerms:src.payment,deliveryTerms:src.delivery,deliveryAddress:src.address,taxAmount:src.taxAmount,lines:src.rows,evidence:{acceptanceReviewId:src.review,sourceEventId:j.eventId,sourceVersion:src.source,externalMessageId:src.external,acceptedAsIssued:true},idempotencyKey:"procurement.native.accepted:"+src.id+":v"+src.version,userId:actor,actorLabel:"Procurement worker (explicit issued-quote acceptance)",verifyNativeEmailBeforeInsert:async tx=>{const s=await scope(tx,org,j);if(!s||s.review.id!==src.review||s.review.status!=="PENDING"||s.s.hash!==src.source||!explicitWholeQuote(s)||s.q.total!==src.amount||s.q.taxAmount!==src.taxAmount||s.q.version!==src.version)return null;return await tx.salesOrder.findFirst({where:{organizationId:org,quotationId:src.id,status:{not:"CANCELLED"}}})?null:s.event.receivedAt;},finalizeNativeEmailAfterInsert:async(tx,orderId)=>{const s=await scope(tx,org,j);if(!s||s.review.id!==src.review||s.review.status!=="PENDING"||s.s.hash!==src.source||!explicitWholeQuote(s)||s.q.total!==src.amount||s.q.taxAmount!==src.taxAmount||s.q.version!==src.version)return false;const order=await tx.salesOrder.findFirst({where:{id:orderId,organizationId:org,enquiryId:j.enquiryId,quotationId:src.id,quotationVersion:src.version,acceptanceSource:"EMAIL_ACCEPTANCE",customerPoNumber:null,status:{not:"CANCELLED"}}});if(!order||Number(order.total)!==src.amount||parseJson<{sourceEventId?:string;acceptanceReviewId?:string;sourceVersion?:string}>(order.acceptanceEvidenceJson,{}).sourceEventId!==j.eventId)return false;const evidence=parseJson<{acceptanceReviewId?:string;sourceVersion?:string}>(order.acceptanceEvidenceJson,{});if(evidence.acceptanceReviewId!==src.review||evidence.sourceVersion!==src.source)return false;const changed=await tx.customerAcceptanceReview.updateMany({where:{id:src.review,organizationId:org,quotationId:src.id,quotationVersion:src.version,status:"PENDING",salesOrderId:null},data:{status:"CONVERTED",salesOrderId:orderId,reviewedAt:new Date(),reviewedById:actor,reviewNote:"Buyer accepted the full issued quotation as written. No buyer purchase-order number was supplied."}});return changed.count===1;}});
  if(!result.ok)return null;
  const converted=await leased(async(tx,s)=>{if(!explicitWholeQuote(s)||src.source!==s.s.hash)return false;const order=await tx.salesOrder.findFirst({where:{id:result.salesOrderId,organizationId:org,enquiryId:j.enquiryId,quotationId:src.id,quotationVersion:src.version,acceptanceSource:"EMAIL_ACCEPTANCE",customerPoNumber:null}});if(!order||Number(order.total)!==src.amount||parseJson<{sourceEventId?:string}>(order.acceptanceEvidenceJson,{}).sourceEventId!==j.eventId)return false;
   if(s.review.status==="CONVERTED")return s.review.salesOrderId===order.id;const change=await tx.customerAcceptanceReview.updateMany({where:{id:src.review,organizationId:org,quotationId:src.id,quotationVersion:src.version,status:"PENDING"},data:{status:"CONVERTED",salesOrderId:order.id,reviewedAt:new Date(),reviewedById:actor,reviewNote:"Buyer accepted the full issued quotation as written. No buyer purchase-order number was supplied."}});return change.count===1;});
  if(!converted)return null;await(await import("../unattended/resale")).ensurePurchaseOrdersForSalesOrder(result.salesOrderId,{actorId:actor,actorLabel:"Procurement worker (customer-accepted draft only)",draftOnly:true});return {ok:true,salesOrderId:result.salesOrderId};
 }
 for(let turn=0;turn<5;turn++){
  const pre=await leased(async(tx,s,state)=>{if((state.phase==="DRAFTED"&&!state.terminal)||(state.phase==="COUNTER"&&!state.counter))return {done:true};if(!Number.isInteger(state.calls)||state.calls>=12)return {limit:true};state.calls++;return {phase:state.phase,review:s.s.review,email:state.email,terminal:state.terminal,counter:state.counter,ids:state.ids};});
  if(!pre||pre.limit)return {ok:false,message:"Buyer evidence scope or call budget unavailable."};if(pre.done)return {ok:true,message:"Verified buyer response and its recorded disposition already exist."};
  if(pre.phase==="ACCEPTED"&&!readBefore&&!restored){restored=true;history=[{role:"user",content:"Resume the verified current buyer acceptance. Current review ID: "+pre.review}];}
  if(pre.counter){const t=pre.counter;history=[{role:"user",content:"Acknowledge this recorded counteroffer outcome. No actions are available."},{type:"function_call",id:t.id,call_id:t.call,name:"prepare_counteroffer_revision",arguments:t.args},{type:"function_call_output",call_id:t.call,output:JSON.stringify({ok:true,code:t.code,recordIds:pre.ids})}];}
  if(pre.terminal){const t=pre.terminal;history=[{role:"user",content:"Acknowledge the stored approved-draft preparation result. No actions are available."},{type:"function_call",id:t.id,call_id:t.call,name:"prepare_purchase_approval",arguments:JSON.stringify({reviewId:t.review})},{type:"function_call_output",call_id:t.call,output:JSON.stringify({ok:true,code:"ACCEPTED_ORDER_AND_PURCHASE_APPROVALS_PREPARED",recordIds:pre.ids})}];}
  if(!nativeBudgetAllows(await aiBudgetStatus(),nativeSpendTrackOnly(org)||await mfbmtTrackOnly(db,org)))return {ok:false,message:"Buyer interpretation budget unavailable."};
  let turnOut:Awaited<ReturnType<typeof responsesTurn>>;try{turnOut=await nativeTurn(step,responsesTurn,wire,history,pre.terminal||pre.counter?[]:[read,...(readBefore&&pre.phase==="NEW"?[save,counter,explicit]:[]),...(pre.phase==="ACCEPTED"?[prepare]:[])])}catch(e){return {ok:false,message:"Buyer interpretation provider unavailable.",failure:{kind:"TEMPORARY" as const,retry:e instanceof AgentWireError&&e.retryable,message:"Buyer provider unavailable before the next business effect."}};}
  if(pre.counter){if(turnOut.issue||turnOut.calls.length)return {ok:false,message:"Counteroffer disposition recorded; acknowledgement incomplete."};const ack=await leased(async(tx,s,state)=>{if(state.phase!=="COUNTER"||state.counter?.call!==pre.counter!.call)return false;delete state.counter;return true;});return {ok:!!ack,message:ack?"Buyer counteroffer recorded. No purchase was authorized.":"Counteroffer acknowledgement could not be recorded."};}
  if(pre.terminal){if(turnOut.issue||turnOut.calls.length)return {ok:false,message:"Drafts exist; final acknowledgement is incomplete."};
   const ack=await leased(async(tx,s,state)=>{if(state.phase!=="DRAFTED"||state.terminal?.call!==pre.terminal!.call)return false;delete state.terminal;return true;});
   return {ok:!!ack,message:ack?"Customer acceptance and necessary supplier approval drafts recorded; no purchase was sent.":"Final draft receipt could not be saved."};}
  if(turnOut.issue||turnOut.calls.length!==1)return {ok:false,message:"Buyer decision not completed; the original remains available."};
  const c=turnOut.calls[0];let data:unknown;try{data=JSON.parse(c.arguments)}catch{}
  let result:{ok:boolean;code:string;data?:unknown;recordIds?:string[];}={ok:false,code:"TOOL_SCOPE_OR_SOURCE_INVALID"};
  if(c.name==="read_customer_acceptance"&&data&&typeof data==="object"&&!Array.isArray(data)&&Object.keys(data).length===0){
   const packet=await leased(async(tx,s)=>currentBuyerSourcePacket(s));if(packet){readBefore=true;result={ok:true,code:"CURRENT_BUYER_RESPONSE",data:packet};}
  }else if(c.name==="record_customer_acceptance"&&readBefore&&pre.phase==="NEW"){
   const candidate=await leased(async(tx,s)=>{const source=nativePurchase(s,data);if(!source)return null;return {...source,s:s.s,buyer:s.event.recipient,box:s.event.senderAddress!,body:s.event.body,at:s.event.receivedAt!,attachment:s.purchaseDocument?.attachment};});
   if(candidate){const x=candidate,n=x.s,receipt={version:1 as const,provider:n.provider,providerReceivedAt:x.at.toISOString(),externalMessageId:n.external,quotationId:n.quote,quotationVersion:n.version,quotationProviderMessageId:n.parent,buyer:x.buyer,mailboxAddress:x.box};
    const a=await(await import("../orders/customerAcceptance")).recordCustomerAcceptanceReview({quotationId:n.quote,reviewId:n.review,extraction:{status:"OK",data:x.po},externalMessageId:n.external,provider:n.provider,fromAddress:x.buyer,bodySummary:x.body,bodyTables:n.tables,...(x.attachment?{attachments:[x.attachment]}:{}),receivedAt:x.at,...(x.exact?{confirmationReceipt:receipt}:{}),authoredBuyerScopeReceipt:receipt,evidence:{sourceEventId:j.eventId,version:n.hash,providerThreadId:n.thread,inReplyTo:n.parent}});
    if(x.exact&&a.ok&&!a.blocking&&!a.warnings&&await leased(async(tx,s,state)=>{const stored=await tx.customerAcceptanceReview.findFirst({where:{organizationId:org,id:n.review,quotationId:n.quote,quotationVersion:n.version,status:"PENDING",customerPoNumber:x.po.po_number}});if(!stored)return false;state.phase="ACCEPTED";return true;})){result={ok:true,code:"EXACT_BUYER_ACCEPTANCE_RECORDED",recordIds:[n.review]};}
    else if(!x.exact&&a.ok&&a.blocking+a.warnings>0){
     const held=await leased(async(tx,s)=>{const r=await tx.customerAcceptanceReview.findFirst({where:{organizationId:org,id:n.review,quotationId:n.quote,quotationVersion:n.version,status:"WAITING_FOR_COMPLETE_BUYER_ACCEPTANCE"},select:{comparisonJson:true}});if(!r||parseJson<{buyerScopeDisposition?:string}>(r.comparisonJson,{}).buyerScopeDisposition!=="INCOMPLETE_QUOTATION_ACCEPTANCE")return false;
      const update=await tx.customerAcceptanceReview.updateMany({where:{organizationId:org,id:n.review,status:"WAITING_FOR_COMPLETE_BUYER_ACCEPTANCE"},data:{reviewNote:"The verified buyer purchase order changes or omits quoted quantities. A revised agreement is required; no sale or purchase has been authorized."}});return update.count===1;});
     if(held)result={ok:false,code:"TOOL_SCOPE_OR_SOURCE_INVALID",data:{disposition:"VERIFIED_CHANGED_BUYER_SCOPE",blocking:a.blocking,warnings:a.warnings,requiresRevisedAgreement:true},recordIds:[n.review]};
    }
   }else{await leased(async(tx,s)=>{await tx.customerAcceptanceReview.updateMany({where:{id:s.s.review,organizationId:org,status:"PENDING"},data:{status:"WAITING_FOR_COMPLETE_BUYER_ACCEPTANCE",reviewNote:"A complete current buyer order matching the issued quotation is not established."}});return true;});}
  }else if(c.name==="record_issued_quote_acceptance"&&readBefore&&pre.phase==="NEW"){
   const accepted=await leased(async(tx,s,state)=>{const arg=z.object({sourceVersion:z.literal(s.s.hash),quoteNumber:z.literal(s.q.quoteNumber),quoteVersion:z.literal(s.q.version)}).strict().safeParse(data);if(!arg.success)return null;if(!explicitWholeQuote(s)){await tx.customerAcceptanceReview.updateMany({where:{id:s.review.id,organizationId:org,status:"PENDING"},data:{status:"WAITING_FOR_COMPLETE_BUYER_ACCEPTANCE",reviewNote:"The current buyer response does not unconditionally accept the complete issued quotation."}});return null;}
    if(s.review.status!=="PENDING"||!await tx.customerAcceptanceReview.update({where:{id:s.review.id},data:{extractionJson:JSON.stringify({status:"OK",isPurchaseOrder:false,kind:"EXPLICIT_QUOTATION_ACCEPTANCE",sourceVersion:s.s.hash,sourceEventId:j.eventId}),comparisonJson:JSON.stringify({quotationId:s.q.id,quotationVersion:s.q.version,buyerAcceptedAllAsIssued:true,sourceEventId:j.eventId,blocking:[],warnings:[]}),customerPoNumber:null}}))return null;state.phase="ACCEPTED";state.email=true;return s.review.id;});
   if(accepted)result={ok:true,code:"EXACT_BUYER_ACCEPTANCE_RECORDED",recordIds:[accepted]};
  }else if(c.name==="prepare_counteroffer_revision"&&readBefore&&pre.phase==="NEW"){
   const arg=discountArgs.safeParse(data);if(arg.success){
    const draft=await leased(async(tx,s)=>{if(arg.data.sourceVersion!==s.s.hash||arg.data.quoteVersion!==s.q.version)return null;return draftCounterQuote(tx,org,j.enquiryId,{originalId:s.q.id,eventId:j.eventId,sourceVersion:s.s.hash,reviewId:s.s.review,discountPct:arg.data.discountPct,policy:""});});
    if(draft){const outside="outside" in draft;const id="id" in draft?draft.id:null;const bound=id?await(await import("../commercial/sendFlow")).bindQuotationApproval(id):null;
     const saved=await leased(async(tx,s,state)=>{if(state.phase!=="NEW")return null;const a=id&&bound?.approvalId?await tx.approval.findFirst({where:{id:bound.approvalId,organizationId:org,enquiryId:j.enquiryId,entityId:id,type:"CUSTOMER_QUOTATION",status:"PENDING",documentVersion:"v"+(s.q.version+1),boundRecipient:s.event.recipient,boundSender:s.event.senderAddress,boundMailboxRole:"SALES",invalidatedAt:null,contentHash:{not:null}}}):null;
      if(!outside&&(!id||!a||await partnerQuoteBlock(tx,org,j.enquiryId,id)))return null;
      const code=outside?"COUNTEROFFER_OUTSIDE_POLICY":"COUNTEROFFER_REVISION_AWAITING_APPROVAL";
      const updated=await tx.customerAcceptanceReview.updateMany({where:{organizationId:org,id:s.s.review,status:"PENDING",quotationId:s.q.id,quotationVersion:s.q.version},data:{status:outside?"COUNTEROFFER_OUTSIDE_POLICY":"REVISION_AWAITING_APPROVAL",reviewNote:outside?"Requested discount exceeds the configured discount or verified margin limit. The already-issued quotation is unchanged; no purchase was authorized.":"A verified revised customer quotation requires its own owner approval. No purchase was authorized.",extractionJson:JSON.stringify({status:outside?"COUNTEROFFER_OUTSIDE_POLICY":"REVISION_AWAITING_APPROVAL",revisedQuotationId:id,discountPct:arg.data.discountPct,sourceEvent:j.eventId})}});if(updated.count!==1)return null;state.phase="COUNTER";state.ids=[s.s.review,...(id&&a?[id,a.id]:[])];state.counter={id:c.id,call:c.call_id,args:c.arguments,code};return {ok:true,code,recordIds:state.ids};});if(saved)result=saved;}
   }
  }else if(c.name==="prepare_purchase_approval"&&pre.phase==="ACCEPTED"&&z.object({reviewId:z.literal(pre.review!)}).strict().safeParse(data).success){
   const actor=await leased(async(tx,s)=>{const email="procurement-"+hash(org).slice(0,20)+"@system.invalid";const u=await tx.user.upsert({where:{organizationId_email:{organizationId:org,email}},create:{organizationId:org,email,name:"Argus procurement worker",role:"SYSTEM",isActive:false,passwordHash:"!DISABLED-SERVICE-IDENTITY!"},update:{}});return u.role==="SYSTEM"&&!u.isActive&&u.passwordHash==="!DISABLED-SERVICE-IDENTITY!"?u.id:null;});
   if(actor){const work=pre.email?await explicitOrder(actor):await(await import("../unattended/resale")).processAcceptanceReviewUnattended({reviewId:pre.review!,actorId:actor,actorLabel:"Procurement worker (customer-accepted draft only)",draftOnly:true});
    if(work?.ok&&work.salesOrderId){const accepted=await leased(async(tx,s,state)=>{const order=await tx.salesOrder.findFirst({where:{id:work.salesOrderId,organizationId:org,enquiryId:j.enquiryId,quotationId:s.q.id}});
     const needed=s.q.items.some(l=>l.procureQuantity>0),pos=await tx.purchaseOrder.findMany({where:{organizationId:org,salesOrderId:work.salesOrderId},include:{lines:true}});
     if(!order||(needed?!pos.length:pos.length>0))return false;
     for(const po of pos){if(!["DRAFT","AWAITING_APPROVAL"].includes(po.status)||po.sentAt||!await tx.approval.findFirst({where:{organizationId:org,entityId:po.id,type:"SUPPLIER_PO",status:"PENDING",invalidatedAt:null,contentHash:{not:null},boundMailboxRole:"PROCUREMENT"}}))return false;}
     state.phase="DRAFTED";state.terminal={id:c.id,call:c.call_id,review:pre.review!};state.ids=[order.id,...pos.map(p=>p.id)];return state.ids;});if(accepted)result={ok:true,code:"ACCEPTED_ORDER_AND_PURCHASE_APPROVALS_PREPARED",recordIds:accepted};}
   }
  }
  await leased(async(tx,s)=>{await tx.sourcingEvent.create({data:{organizationId:org,enquiryId:j.enquiryId,type:"PROC_AGENT_BUYER_TOOL",payloadJson:JSON.stringify({callId:c.call_id,code:result.code,eventId:j.eventId,ids:result.recordIds??[]})}});return true;});
  if(step){step.finish(JSON.stringify(result));return {ok:true,message:"Case buyer action returned."};}
  history=[...history,...turnOut.items,{type:"function_call_output",call_id:c.call_id,output:JSON.stringify(result)}];

 }
 return {ok:false,message:"Buyer turn budget exhausted; saved source and action state retained."};
}

/** Recheck the exact immutable issued subject/thread context, not a copied
 * token in an unrelated thread. Existing direct-parent and explicit-version
 * sources have no additional context field and retain their original proof. */
export async function currentIssuedQuoteContext(tx:Tx,org:string,enquiryId:string,s:Source){
 if(!s.issuedQuoteContext)return true;
 const c=s.issuedQuoteContext;
 const q=await tx.customerQuotation.findFirst({where:{organizationId:org,enquiryId,id:s.quote,version:s.version,status:"SENT",providerMessageId:s.parent,providerThreadId:c.providerThreadId},select:{correlationToken:true,sentTo:true}});
 if(!q?.correlationToken||q.correlationToken.toUpperCase()!==c.token||!q.sentTo||c.providerThreadId!==s.thread)return false;
 const sent=await tx.outboundMessage.findFirst({where:{organizationId:org,id:c.outboundId,relatedType:"Enquiry",relatedId:enquiryId,operationKey:"customer-quote:"+s.quote+":v"+s.version,kind:"CUSTOMER_QUOTATION",status:"SENT",providerMessageId:s.parent,providerThreadId:c.providerThreadId,recipient:q.sentTo},select:{subject:true}});
 return !!sent?.subject&&hash(sent.subject)===c.subjectHash&&extractCorrelationTokens("QTN",sent.subject).length===1&&extractCorrelationTokens("QTN",sent.subject)[0]===c.token;
}
type Job={eventId:string;enquiryId:string;jobId:string;workerId:string;attempt:number;expectedVersion?:string};
async function scope(tx:Tx,org:string,j:Job){
 await lockCommercialEnquiry(tx,j.enquiryId);const lease=await tx.backgroundJob.updateMany({where:{id:j.jobId,organizationId:org,status:"PROCESSING",lockedBy:j.workerId,attempts:j.attempt,leaseExpiresAt:{gt:new Date()}},data:{lockedBy:j.workerId}});if(!lease.count)return null;
 const event=await tx.sourcingMessage.findFirst({where:{id:j.eventId,organizationId:org,enquiryId:j.enquiryId,kind:"PROCUREMENT_AGENT_BUYER",status:"RECEIVED",mailboxRole:"SALES"}}),s=event?currentBuyerSenderProof(event):null;if(!s||!event?.receivedAt||j.expectedVersion&&s.hash!==j.expectedVersion)return null;
 const q=await tx.customerQuotation.findFirst({where:{id:s.quote,organizationId:org,enquiryId:j.enquiryId,status:"SENT",version:s.version,providerMessageId:s.parent,sentTo:event.recipient,customerEmail:event.recipient},include:{items:{orderBy:{id:"asc"}}}});
 if(!q||!issuedBuyerReceiptInValidity(q,event.receivedAt)||!event.senderAddress||await tx.customerQuotation.findFirst({where:{organizationId:org,enquiryId:j.enquiryId,status:"SENT",version:{gt:q.version},sentAt:{not:null}},select:{id:true}}))return null;
 const [a,review,box,p,policy]=await Promise.all([tx.approval.findFirst({where:{organizationId:org,enquiryId:j.enquiryId,entityId:q.id,type:"CUSTOMER_QUOTATION",status:"APPROVED",documentVersion:"v"+q.version,boundRecipient:event.recipient,boundSender:event.senderAddress,boundMailboxRole:"SALES",invalidatedAt:null,contentHash:{not:null}}}),tx.customerAcceptanceReview.findFirst({where:{id:s.review,organizationId:org,quotationId:q.id,quotationVersion:q.version,externalMessageId:s.external,fromAddress:event.recipient,mailboxRole:"SALES",mailboxAddress:event.senderAddress,receivedAt:event.receivedAt,provider:s.provider}}),tx.mailboxConnection.findFirst({where:{id:s.box,organizationId:org,role:"SALES",status:"CONNECTED",provider:s.provider,address:event.senderAddress}}),readEffectiveNativePolicyJson(tx,org),tx.sourcingPolicy.findFirst({where:{organizationId:org},select:{commercialWorkflow:true,pausedAt:true}})]);
 const sent=await tx.outboundMessage.findFirst({where:{organizationId:org,kind:"CUSTOMER_QUOTATION",status:"SENT",recipient:event.recipient,providerMessageId:s.parent,relatedType:"Enquiry",relatedId:j.enquiryId}});
 const settings=parseJson<{enabled?:boolean;processor?:string;mailbox?:string;allowSalesText?:boolean;allowCommercialData?:boolean;allowSalesDocuments?:boolean}|null>(p,null);
 if(!sent||!await currentIssuedQuoteContext(tx,org,j.enquiryId,s)||!a||!review||!box||!settings?.enabled||settings.processor!=="OPENAI_RESPONSES"||!settings.allowSalesText||!settings.allowCommercialData||settings.mailbox?.toLowerCase()!==event.senderAddress.toLowerCase()||policy?.commercialWorkflow!=="OWNER_APPROVAL"||policy.pausedAt||await stockQuoteBlock(tx,org,j.enquiryId,q.id,event.receivedAt))return null;
 const purchaseDocument=s.purchaseDocument&&settings.allowSalesDocuments===true&&buyerPurchaseCover(event.body)&&!s.tables.length?await readCurrentBuyerPurchaseDocument(tx,org,review.id,s.purchaseDocument):null;
 if(s.purchaseDocument&&!purchaseDocument)return null;
 return {event,s,q,review,purchaseDocument};
}
