import {createHash} from "node:crypto";
import {db,rawDb} from "../db";
import {requireTenantId,runWithTenant} from "../tenant";
import type {IngestInput} from "../workflow/enquiry";
import {parseJson} from "../json";
import {RETIRED_PROCUREMENT_REASON} from "./retiredWorkflow";
const hash=(s:string|Buffer)=>createHash("sha256").update(s).digest("hex");
const formFields=["unitPrice","currency","offeredDescription","size","material","grade","pressureRating","standard","fastenerType","threadSeries","pitchMm","lengthMm","propertyClass","finish","moq","quantityAvailable","leadTimeDays","priceBasis","shippingCost","otherCharges","taxes","deliveryLocation","paymentTerms","validityDays","availability","notes"] as const;
async function preserve(input:IngestInput){
 const {ingestInboundMessage}=await import("../workflow/enquiry");const org=await requireTenantId();
 try{return await ingestInboundMessage(input)}catch(e){if((e as {code?:string})?.code!=="P2002")throw e;const existing=await db.message.findFirst({where:{organizationId:org,channel:input.channel,externalMessageId:input.externalMessageId}});if(!existing)throw e;return {messageId:existing.id,duplicate:true,ignored:existing.processingStatus==="IGNORED",warnings:[]};}
}
/** Explicit preserve-only manual source, never an alternate execution path. */
export async function preserveUnsupportedManualRequest(actorId:string,input:{text:string;from:string;fromName:string;phone?:string|null;email?:string|null;attachments:Array<{filename:string;buffer:Buffer}>}){
 const org=await requireTenantId();const actor=await db.user.findFirst({where:{organizationId:org,id:actorId,isActive:true},select:{id:true}});
 if(!actor||!input.text.trim()||input.text.length>20000||input.attachments.length>5)return {ok:false as const,reason:"Manual source could not be retained within configured limits."};
 const {isSenderExcluded}=await import("../workflow/enquiry");
 if((input.phone&&(await isSenderExcluded({channel:"WHATSAPP",from:input.phone})).excluded)||(input.email&&(await isSenderExcluded({channel:"EMAIL",from:input.email})).excluded))return {ok:false as const,reason:"Content is excluded by the company privacy rules."};
 const id="retired-manual:"+hash(JSON.stringify([org,actor.id,input.from,input.fromName,input.phone??null,input.email??null,input.text,input.attachments.map(f=>[f.filename,hash(f.buffer)])]));
 const receipt=await preserve({channel:"MANUAL",externalMessageId:id,from:input.from,fromName:input.fromName,body:input.text,attachments:input.attachments,parkedManualSource:{kind:"OWNER_MANUAL",actorId:actor.id,quoteId:null,reason:RETIRED_PROCUREMENT_REASON,contact:{name:input.fromName,phone:input.phone??null,email:input.email??null}}});
 if(receipt.ignored)return {ok:false as const,reason:"Content is excluded by the company privacy rules."};
 return {ok:true as const,parked:true as const,receipt,reason:receipt.warnings.length?"Source parked, but some files were not retained. Review the original.":RETIRED_PROCUREMENT_REASON};
}
/** A legacy bearer link locates a historical quote, but does not authenticate
 * the supplier or authorize any commercial response. The secret itself is not
 * copied or logged; only bounded submitted fields and the quote's ID survive. */
export async function preserveUnsupportedPublicSupplierForm(form:FormData){
 const token=form.get("token");if(typeof token!=="string"||!token||token.length>512)return {ok:false as const,reason:"Invalid response link."};
 const quote=await rawDb.supplierQuote.findUnique({where:{token},select:{id:true,organizationId:true,status:true,sentAt:true}});
 if(!quote||!quote.sentAt)return {ok:false as const,reason:"Invalid response link."};
 const fields:Record<string,string>={};
 for(const key of formFields){const read=form.getAll(key);if(read.length>1||read.some(v=>typeof v!=="string"||v.length>600))return {ok:false as const,reason:"Submitted source exceeds the permitted field limits."};if(typeof read[0]==="string")fields[key]=read[0];}
 const body=JSON.stringify(fields);if(body.length>20000)return {ok:false as const,reason:"Submitted source exceeds the permitted field limits."};
 // Do not persist the access token if a caller pasted that same secret into a business field.
 if(body.includes(token))return {ok:false as const,reason:"Submitted fields must not contain the response link secret."};
 return runWithTenant({organizationId:quote.organizationId,source:"explicit"},async()=>{
  if(!await db.supplierQuote.findFirst({where:{id:quote.id,organizationId:quote.organizationId,token,sentAt:{not:null}},select:{id:true}}))return {ok:false as const,reason:"Invalid response link."};
  const receipt=await preserve({channel:"MANUAL",externalMessageId:"retired-supplier-form:"+hash(JSON.stringify([quote.organizationId,quote.id,fields])),from:"Public supplier form (unverified)",subject:"Retained historical supplier form submission",body,conversationExternalId:"retired-form:"+quote.id,parkedManualSource:{kind:"UNVERIFIED_PUBLIC_SUPPLIER_FORM",actorId:null,quoteId:quote.id,reason:RETIRED_PROCUREMENT_REASON}});
  return {ok:true as const,parked:true as const,receipt,reason:RETIRED_PROCUREMENT_REASON};
 });
}

/** Public confirmation reveals only that the exact submitted form was parked.
 * No body, owner identity, quote details or other company's receipt is returned. */
export async function confirmedParkedPublicSupplierReceipt(token:string,receiptId:string){
 if(!token||token.length>512||!receiptId||receiptId.length>180)return false;
 const quote=await rawDb.supplierQuote.findUnique({where:{token},select:{id:true,organizationId:true}});
 if(!quote)return false;
 const row=await rawDb.message.findFirst({where:{organizationId:quote.organizationId,id:receiptId,channel:"MANUAL",bodyRetained:true,processingStatus:"NEEDS_REVIEW",enquiryId:null},select:{rawMeta:true}});
 const p=parseJson<{parkedManualSource?:{kind?:string;quoteId?:string;actorId?:string|null}}>(row?.rawMeta??null,{}).parkedManualSource;
 return !!p&&p.kind==="UNVERIFIED_PUBLIC_SUPPLIER_FORM"&&p.quoteId===quote.id&&p.actorId===null;
}

/** The authenticated submitter may see only whether their own manual source was saved. */
export async function confirmedParkedManualReceipt(org:string,actorId:string,receiptId:string){
 if(await requireTenantId()!==org||!receiptId||receiptId.length>180)return null;
 const row=await db.message.findFirst({where:{organizationId:org,id:receiptId,channel:"MANUAL",bodyRetained:true,processingStatus:"NEEDS_REVIEW",enquiryId:null},select:{rawMeta:true}});
 const raw=parseJson<{parkedManualSource?:{kind?:string;actorId?:string};attachmentFetchIncomplete?:boolean}>(row?.rawMeta??null,{}),p=raw.parkedManualSource;
 return p?.kind==="OWNER_MANUAL"&&p.actorId===actorId?{complete:raw.attachmentFetchIncomplete!==true}:null;
}
