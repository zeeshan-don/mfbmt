import {createHash} from "node:crypto";
import type {Prisma} from "@prisma/client";
import {z} from "zod";
import {db} from "../db";
import {requireTenantId} from "../tenant";
import {parseJson} from "../json";
import {lockCommercialEnquiry} from "../commercial/enquiryLock";
import {enqueueJob} from "../workflow/jobs";
import {parseInboundBody} from "../email/inboundBody";
import {aiBudgetStatus} from "../limits";
import {configuredWire,responsesTurn,AgentWireError} from "./responsesWire";
import {exactConfirmationSourceRows} from "../orders/customerOrderConfirmationSource";
import {CustomerPurchaseOrderSchema} from "../ai/customerPo";
import {stockQuoteBlock} from "./stockDraftEvidence";
import type {ExtractedTable} from "../intake/documents-core";
type Tx=Prisma.TransactionClient;
const hash=(v:unknown)=>createHash("sha256").update(JSON.stringify(v)).digest("hex");
const key=(id:string)=>"procurement.buyer.action.v1:"+id;
type Capture={provider:"GMAIL"|"MICROSOFT365"|"ZOHO_MAIL";externalMessageId:string;providerThreadId?:string|null;inReplyTo?:string|null;from:string;body:string;bodyHtml?:string|null;receivedAt?:Date;providerReceivedAt?:Date;sourcePacketComplete?:boolean;mailboxRole?:string|null;mailboxAddress?:string|null};
type Source={review:string;quote:string;version:number;box:string;provider:"GMAIL"|"MICROSOFT365";external:string;parent:string;thread:string|null;hash:string;tables:ExtractedTable[]};
export async function captureBuyerEvent(review:string,enquiry:string,quote:string,i:Capture,attachments:number,failed:boolean){
 const org=await requireTenantId(),now=new Date(),c=await parseInboundBody({plain:i.body,html:i.bodyHtml,authoredReplyOnly:true});
 const q=await db.customerQuotation.findFirst({where:{id:quote,organizationId:org,enquiryId:enquiry,status:"SENT"}});
 const box=await db.mailboxConnection.findFirst({where:{organizationId:org,role:"SALES",status:"CONNECTED",provider:i.provider,address:{equals:i.mailboxAddress??"",mode:"insensitive"}},select:{id:true}});
 const p=parseJson<{enabled?:boolean;processor?:string;mailbox?:string;allowSalesText?:boolean;allowCommercialData?:boolean}|null>((await db.appSetting.findFirst({where:{organizationId:org,key:"procurement.agent.v1"}}))?.value??null,null);
 const at=i.providerReceivedAt,addr=i.from.trim().toLowerCase(),mail=i.mailboxAddress?.trim().toLowerCase(),prior=await db.customerAcceptanceReview.findFirst({where:{id:review,organizationId:org,quotationId:quote,externalMessageId:i.externalMessageId}});
 if(!prior)return false;
 const receipt=!!q?.sentAt&&!!q.providerMessageId&&q.sentTo?.toLowerCase()===addr&&q.customerEmail?.toLowerCase()===addr&&q.sentAt<at!&&at&&at<=now&&i.receivedAt?.valueOf()===at.valueOf()&&!!box&&mail===p?.mailbox?.toLowerCase()&&i.mailboxRole==="SALES"&&(i.provider==="GMAIL"||i.provider==="MICROSOFT365")&&
 ((!!i.inReplyTo&&i.inReplyTo===q.providerMessageId)||(!!i.providerThreadId&&i.providerThreadId===q.providerThreadId))&&i.sourcePacketComplete&&!failed;
 const reason=!receipt?"Sales mailbox, buyer, or exact previously issued quotation receipt is not established.":!p?.enabled||p.processor!=="OPENAI_RESPONSES"||!p.allowSalesText||!p.allowCommercialData?"Current Sales text and commercial processing are not permitted.":attachments||!c.text||Buffer.byteLength(c.text)>24000?"Buyer originals retained; this packet requires a supported document reader or bounded body.":null;
 if(reason||!q||!q.providerMessageId||!at||!box||!mail||(i.provider!=="GMAIL"&&i.provider!=="MICROSOFT365")){await db.customerAcceptanceReview.updateMany({where:{id:review,organizationId:org,status:"PENDING"},data:{status:"WAITING_FOR_COMPLETE_BUYER_ACCEPTANCE",reviewNote:reason??"Current acceptance scope incomplete."}});return false;}
 const s:Source={review,quote,version:q.version,box:box.id,provider:i.provider,external:i.externalMessageId,parent:q.providerMessageId,thread:q.providerThreadId,hash:hash([review,quote,q.version,i.externalMessageId,at.toISOString(),c.text,c.tables]),tables:c.tables};
 return db.$transaction(async tx=>{await lockCommercialEnquiry(tx,enquiry);const op="procurement:buyer:"+hash([org,box.id,i.externalMessageId]);const prev=await tx.sourcingMessage.findFirst({where:{organizationId:org,operationKey:op}});
 if(prev&&(prev.kind!=="PROCUREMENT_AGENT_BUYER"||parseJson<Source|null>(prev.decisionJson,null)?.hash!==s.hash))return false;
 const e=prev??await tx.sourcingMessage.create({data:{organizationId:org,enquiryId:enquiry,operationKey:op,kind:"PROCUREMENT_AGENT_BUYER",status:"RECEIVED",mailboxRole:"SALES",senderAddress:mail,recipient:addr,body:c.text,receivedAt:at,decisionJson:JSON.stringify(s)}});
 await enqueueJob({type:"PROCUREMENT_AGENT_BUYER",payload:{enquiryId:enquiry,eventId:e.id},idempotencyKey:op,maxAttempts:5},tx);return true;});
}
type ValidScope=NonNullable<Awaited<ReturnType<typeof scope>>>;
const field=(type:string)=>({type}),ss=field("string"),nn=field("number");
const spec=(name:string,description:string,properties:Record<string,unknown>)=>({type:"function",name,description,strict:true,parameters:{type:"object",additionalProperties:false,properties,required:Object.keys(properties)}});
const read=spec("read_customer_acceptance","Read this scoped current buyer reply and the exact issued quote version. Return source references only. Never approve or send an order.",{});
const lineFields={lineRef:ss,description:ss,quantity:nn,unit:ss,unitPrice:nn};
const save=spec("record_customer_acceptance","Record a buyer's current exact partial or full PO only with source-backed line quantities, unit prices, currency and terms. A reminder or counteroffer is not a confirmed order.",{sourceVersion:ss,poNumber:ss,quoteNumber:ss,quoteVersion:field("integer"),currency:ss,payment:ss,delivery:ss,address:ss,taxAmount:nn,lines:{type:"array",items:{type:"object",properties:lineFields,additionalProperties:false,required:Object.keys(lineFields)}}});
const prepare=spec("prepare_purchase_approval","After verified acceptance, use the current accepted order and allocation to create only the required supplier purchase approval drafts. This cannot approve or send a purchase.",{reviewId:ss});
const literal=z.string().min(1).max(600),args=z.object({sourceVersion:z.string().regex(/^[a-f0-9]{64}$/),poNumber:z.string().min(1).max(80),quoteNumber:literal,quoteVersion:z.number().int().positive(),currency:z.string().regex(/^[A-Z]{3}$/),payment:literal,delivery:literal,address:literal,taxAmount:z.number().nonnegative(),lines:z.array(z.object({lineRef:z.string().regex(/^QT-ITEM-[1-9]\d*$/),description:literal,quantity:z.number().positive(),unit:literal,unitPrice:z.number().positive()}).strict()).min(1).max(100)}).strict();
function nativePurchase(s:ValidScope,raw:unknown){
 const p=args.safeParse(raw);if(!p.success)return null;const x=p.data,q=s.q,body=s.event.body;
 if(x.sourceVersion!==s.s.hash||x.quoteVersion!==q.version||x.quoteNumber!==q.quoteNumber||x.currency!==q.currency||x.payment!==q.paymentTerms||x.delivery!==q.deliveryTerms||x.address!==q.deliveryAddress||x.taxAmount!==q.taxAmount||x.lines.length!==q.items.length||new Set(x.lines.map(l=>l.lineRef)).size!==q.items.length)return null;
 // This adapter prices no unaccounted buyer condition. Other legitimate prose
 // remains readable and visible but is not a commitment until separately bound.
 const headers=["PO Number: "+x.poNumber,"Quotation: "+q.quoteNumber+" v"+q.version,"Currency: "+x.currency,"Payment terms: "+x.payment,"Delivery terms: "+x.delivery,"Delivery address: "+x.address,"Tax: "+x.currency+" "+x.taxAmount.toFixed(2),"We accept this quotation as issued."];
 const rows=x.lines.map(l=>{const row=q.items[Number(l.lineRef.substring(8))-1];return row&&row.description===l.description&&row.quantity===l.quantity&&row.unit.toLowerCase()===l.unit.toLowerCase()&&row.unitPrice===l.unitPrice?["Item: "+l.description,"Quantity: "+l.quantity+" "+l.unit,"Unit price: "+x.currency+" "+l.unitPrice.toFixed(2)]:null;});
 if(rows.some(r=>!r))return null;const expected=[...headers,...rows.flatMap(r=>r??[])].sort(),actual=body.split(/\r?\n/).map(l=>l.trim()).filter(Boolean).sort();
 if(expected.length!==actual.length||expected.some((v,i)=>v!==actual[i]))return null;
 const po=CustomerPurchaseOrderSchema.parse({is_purchase_order:true,po_number:x.poNumber,currency:x.currency,payment_terms:x.payment,delivery_terms:x.delivery,delivery_address:x.address,tax_amount:x.taxAmount,lines:x.lines.map(l=>({description:l.description,quantity:l.quantity,unit:l.unit,unit_price:l.unitPrice,quoted_item_ref:l.lineRef,evidence:[{source:"CURRENT_NATIVE_BODY",quote:"Item: "+l.description}]}))});
 if(!exactConfirmationSourceRows(body,s.s.tables,po.lines,po.currency!))return null;
 return po;
}
type State={phase:"NEW"|"ACCEPTED"|"DRAFTED";calls:number;ids:string[];terminal?:{id?:string;call:string;review:string}};
export async function runResponsesBuyer(j:Job){
 const org=await requireTenantId(),wire=configuredWire();if(!wire)return {ok:false,message:"Buyer Responses project not configured."};
 const k=key(j.eventId);let history:Record<string,unknown>[]=[{role:"user",content:"Evaluate this incoming buyer response. Read the current business packet before using the offered transaction tools."}],readBefore=false,restored=false;
 async function leased<T>(fn:(tx:Tx,s:ValidScope,state:State)=>Promise<T>){return db.$transaction(async tx=>{const s=await scope(tx,org,j);if(!s)return null;
  const row=await tx.appSetting.findFirst({where:{organizationId:org,key:k}}),state=parseJson<State>(row?.value??null,{phase:"NEW",calls:0,ids:[]});const result=await fn(tx,s,state),value=JSON.stringify(state);
  await tx.appSetting.upsert({where:{organizationId_key:{organizationId:org,key:k}},create:{organizationId:org,key:k,value},update:{value}});return result;},{timeout:30000});}
 for(let turn=0;turn<5;turn++){
  const pre=await leased(async(tx,s,state)=>{if(state.phase==="DRAFTED"&&!state.terminal)return {done:true};if(!Number.isInteger(state.calls)||state.calls>=12)return {limit:true};state.calls++;return {phase:state.phase,review:s.s.review,terminal:state.terminal,ids:state.ids};});
  if(!pre||pre.limit)return {ok:false,message:"Buyer evidence scope or call budget unavailable."};if(pre.done)return {ok:true,message:"Exact accepted order and its purchase drafts were already recorded."};
  if(pre.phase==="ACCEPTED"&&!readBefore&&!restored){restored=true;history=[{role:"user",content:"Resume the verified current buyer acceptance. Current review ID: "+pre.review}];}
  if(pre.terminal){const t=pre.terminal;history=[{role:"user",content:"Acknowledge the stored approved-draft preparation result. No actions are available."},{type:"function_call",id:t.id,call_id:t.call,name:"prepare_purchase_approval",arguments:JSON.stringify({reviewId:t.review})},{type:"function_call_output",call_id:t.call,output:JSON.stringify({ok:true,code:"ACCEPTED_ORDER_AND_PURCHASE_APPROVALS_PREPARED",recordIds:pre.ids})}];}
  if(!(await aiBudgetStatus()).allowed)return {ok:false,message:"Buyer interpretation budget unavailable."};
  let turnOut:Awaited<ReturnType<typeof responsesTurn>>;try{turnOut=await responsesTurn(wire,history,pre.terminal?[]:[read,...(readBefore&&pre.phase==="NEW"?[save]:[]),...(pre.phase==="ACCEPTED"?[prepare]:[])])}catch(e){return {ok:false,message:"Buyer interpretation provider unavailable.",failure:{kind:"TEMPORARY" as const,retry:e instanceof AgentWireError&&e.retryable,message:"Buyer provider unavailable before the next business effect."}};}
  await leased(async(tx,s)=>{const u=turnOut.usage;await tx.aiUsage.create({data:{organizationId:org,enquiryId:j.enquiryId,provider:"openai",model:wire.model,jobType:"procurement.buyer.responses",inputTokens:u?.input_tokens??0,outputTokens:u?.output_tokens??0,estimatedCostUsd:u?(u.input_tokens*wire.inputRate+u.output_tokens*wire.outputRate)/1000000:null,success:!turnOut.issue}});return true;});
  if(pre.terminal){if(turnOut.issue||turnOut.calls.length)return {ok:false,message:"Drafts exist; final acknowledgement is incomplete."};
   const ack=await leased(async(tx,s,state)=>{if(state.phase!=="DRAFTED"||state.terminal?.call!==pre.terminal!.call)return false;delete state.terminal;return true;});
   return {ok:!!ack,message:ack?"Customer acceptance and necessary supplier approval drafts recorded; no purchase was sent.":"Final draft receipt could not be saved."};}
  if(turnOut.issue||turnOut.calls.length!==1)return {ok:false,message:"Buyer decision not completed; the original remains available."};
  const c=turnOut.calls[0];let data:unknown;try{data=JSON.parse(c.arguments)}catch{}
  let result:{ok:boolean;code:string;data?:unknown;recordIds?:string[];}={ok:false,code:"TOOL_SCOPE_OR_SOURCE_INVALID"};
  if(c.name==="read_customer_acceptance"&&data&&typeof data==="object"&&!Array.isArray(data)&&Object.keys(data).length===0){
   const packet=await leased(async(tx,s)=>({sourceVersion:s.s.hash,body:s.event.body.replace(/[\w.+-]+@[\w.-]+/g,"[contact withheld]"),quote:{number:s.q.quoteNumber,version:s.q.version,currency:s.q.currency,payment:s.q.paymentTerms,delivery:s.q.deliveryTerms,address:s.q.deliveryAddress,tax:s.q.taxAmount,lines:s.q.items.map((l,i)=>({ref:"QT-ITEM-"+(i+1),description:l.description,quantity:l.quantity,unit:l.unit,unitPrice:l.unitPrice}))}}));if(packet){readBefore=true;result={ok:true,code:"CURRENT_BUYER_RESPONSE",data:packet};}
  }else if(c.name==="record_customer_acceptance"&&readBefore&&pre.phase==="NEW"){
   const candidate=await leased(async(tx,s)=>{const po=nativePurchase(s,data);if(!po)return null;return {po,s:s.s,buyer:s.event.recipient,box:s.event.senderAddress!,body:s.event.body,at:s.event.receivedAt!};});
   if(candidate){const x=candidate,n=x.s,receipt={version:1 as const,provider:n.provider,providerReceivedAt:x.at.toISOString(),externalMessageId:n.external,quotationId:n.quote,quotationVersion:n.version,quotationProviderMessageId:n.parent,buyer:x.buyer,mailboxAddress:x.box};
    const a=await(await import("../orders/customerAcceptance")).recordCustomerAcceptanceReview({quotationId:n.quote,reviewId:n.review,extraction:{status:"OK",data:x.po},externalMessageId:n.external,provider:n.provider,fromAddress:x.buyer,bodySummary:x.body,bodyTables:n.tables,receivedAt:x.at,confirmationReceipt:receipt,authoredBuyerScopeReceipt:receipt,evidence:{sourceEventId:j.eventId,version:n.hash,providerThreadId:n.thread,inReplyTo:n.parent}});
    if(a.ok&&!a.blocking&&!a.warnings&&await leased(async(tx,s,state)=>{const stored=await tx.customerAcceptanceReview.findFirst({where:{organizationId:org,id:n.review,quotationId:n.quote,quotationVersion:n.version,status:"PENDING",customerPoNumber:x.po.po_number}});if(!stored)return false;state.phase="ACCEPTED";return true;})){result={ok:true,code:"EXACT_BUYER_ACCEPTANCE_RECORDED",recordIds:[n.review]};}
   }else{await leased(async(tx,s)=>{await tx.customerAcceptanceReview.updateMany({where:{id:s.s.review,organizationId:org,status:"PENDING"},data:{status:"WAITING_FOR_COMPLETE_BUYER_ACCEPTANCE",reviewNote:"A complete current buyer order matching the issued quotation is not established."}});return true;});}
  }else if(c.name==="prepare_purchase_approval"&&pre.phase==="ACCEPTED"&&z.object({reviewId:z.literal(pre.review!)}).strict().safeParse(data).success){
   const actor=await leased(async(tx,s)=>{const email="procurement-"+hash(org).slice(0,20)+"@system.invalid";const u=await tx.user.upsert({where:{organizationId_email:{organizationId:org,email}},create:{organizationId:org,email,name:"Argus procurement worker",role:"SYSTEM",isActive:false,passwordHash:"!DISABLED-SERVICE-IDENTITY!"},update:{}});return u.role==="SYSTEM"&&!u.isActive&&u.passwordHash==="!DISABLED-SERVICE-IDENTITY!"?u.id:null;});
   if(actor){const work=await(await import("../unattended/resale")).processAcceptanceReviewUnattended({reviewId:pre.review!,actorId:actor,actorLabel:"Procurement worker (customer-accepted draft only)",draftOnly:true});
    if(work.ok&&work.salesOrderId){const accepted=await leased(async(tx,s,state)=>{const order=await tx.salesOrder.findFirst({where:{id:work.salesOrderId,organizationId:org,enquiryId:j.enquiryId,quotationId:s.q.id}});
     const needed=s.q.items.some(l=>l.procureQuantity>0),pos=await tx.purchaseOrder.findMany({where:{organizationId:org,salesOrderId:work.salesOrderId},include:{lines:true}});
     if(!order||(needed?!pos.length:pos.length>0))return false;
     for(const po of pos){if(!["DRAFT","AWAITING_APPROVAL"].includes(po.status)||po.sentAt||!await tx.approval.findFirst({where:{organizationId:org,entityId:po.id,type:"SUPPLIER_PO",status:"PENDING",invalidatedAt:null,contentHash:{not:null},boundMailboxRole:"PROCUREMENT"}}))return false;}
     state.phase="DRAFTED";state.terminal={id:c.id,call:c.call_id,review:pre.review!};state.ids=[order.id,...pos.map(p=>p.id)];return state.ids;});if(accepted)result={ok:true,code:"ACCEPTED_ORDER_AND_PURCHASE_APPROVALS_PREPARED",recordIds:accepted};}
   }
  }
  await leased(async(tx,s)=>{await tx.sourcingEvent.create({data:{organizationId:org,enquiryId:j.enquiryId,type:"PROC_AGENT_BUYER_TOOL",payloadJson:JSON.stringify({callId:c.call_id,code:result.code,eventId:j.eventId,ids:result.recordIds??[]})}});return true;});
  history=[...history,...turnOut.items,{type:"function_call_output",call_id:c.call_id,output:JSON.stringify(result)}];

 }
 return {ok:false,message:"Buyer turn budget exhausted; saved source and action state retained."};
}

type Job={eventId:string;enquiryId:string;jobId:string;workerId:string;attempt:number};
async function scope(tx:Tx,org:string,j:Job){
 await lockCommercialEnquiry(tx,j.enquiryId);const lease=await tx.backgroundJob.updateMany({where:{id:j.jobId,organizationId:org,status:"PROCESSING",lockedBy:j.workerId,attempts:j.attempt,leaseExpiresAt:{gt:new Date()}},data:{lockedBy:j.workerId}});if(!lease.count)return null;
 const event=await tx.sourcingMessage.findFirst({where:{id:j.eventId,organizationId:org,enquiryId:j.enquiryId,kind:"PROCUREMENT_AGENT_BUYER",status:"RECEIVED",mailboxRole:"SALES"}}),s=parseJson<Source|null>(event?.decisionJson??null,null);if(!s||!event?.receivedAt||s.hash!==hash([s.review,s.quote,s.version,s.external,event.receivedAt.toISOString(),event.body,s.tables]))return null;
 const q=await tx.customerQuotation.findFirst({where:{id:s.quote,organizationId:org,enquiryId:j.enquiryId,status:"SENT",version:s.version,providerMessageId:s.parent,sentTo:event.recipient,customerEmail:event.recipient},include:{items:{orderBy:{id:"asc"}}}});
 if(!q?.sentAt||q.sentAt>=event.receivedAt||!q.validityDate||q.validityDate<new Date()||!event.senderAddress)return null;
 const [a,review,box,p,policy]=await Promise.all([tx.approval.findFirst({where:{organizationId:org,enquiryId:j.enquiryId,entityId:q.id,type:"CUSTOMER_QUOTATION",status:"APPROVED",documentVersion:"v"+q.version,boundRecipient:event.recipient,boundSender:event.senderAddress,boundMailboxRole:"SALES",invalidatedAt:null,contentHash:{not:null}}}),tx.customerAcceptanceReview.findFirst({where:{id:s.review,organizationId:org,quotationId:q.id,quotationVersion:q.version,externalMessageId:s.external,fromAddress:event.recipient,mailboxRole:"SALES",mailboxAddress:event.senderAddress}}),tx.mailboxConnection.findFirst({where:{id:s.box,organizationId:org,role:"SALES",status:"CONNECTED",provider:s.provider,address:event.senderAddress}}),tx.appSetting.findFirst({where:{organizationId:org,key:"procurement.agent.v1"}}),tx.sourcingPolicy.findFirst({where:{organizationId:org},select:{commercialWorkflow:true,pausedAt:true}})]);
 const sent=await tx.outboundMessage.findFirst({where:{organizationId:org,kind:"CUSTOMER_QUOTATION",status:"SENT",recipient:event.recipient,providerMessageId:s.parent,relatedType:"Enquiry",relatedId:j.enquiryId}});
 const settings=parseJson<{enabled?:boolean;processor?:string;mailbox?:string;allowSalesText?:boolean;allowCommercialData?:boolean}|null>(p?.value??null,null);
 if(!sent||!a||!review||!box||!settings?.enabled||settings.processor!=="OPENAI_RESPONSES"||!settings.allowSalesText||!settings.allowCommercialData||settings.mailbox?.toLowerCase()!==event.senderAddress.toLowerCase()||policy?.commercialWorkflow!=="OWNER_APPROVAL"||policy.pausedAt||await stockQuoteBlock(tx,org,j.enquiryId,q.id))return null;
 return {event,s,q,review};
}
