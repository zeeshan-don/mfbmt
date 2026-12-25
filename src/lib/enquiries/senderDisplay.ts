import {db} from "../db";
import {canonicalPhone,parseEmailAddress} from "../intake/identity";
import {hasRecordedEmailAuthenticationFailure} from "../workflow/unknownSenderImageHold";

// Read-only presentation. These names and addresses must never be used as buyer
// identity proof, quote recipient authority or values persisted to customer fields.
export const enquirySenderDisplayInclude={
 contact:{select:{id:true,organizationId:true,kind:true,name:true,email:true,phone:true}},
 Message:{select:{id:true,organizationId:true,enquiryId:true,conversationId:true,channel:true,direction:true,fromAddress:true,fromName:true,toAddress:true,toPhoneNumberId:true,bodyRetained:true,skipReason:true,classification:true,processingStatus:true,rawMeta:true,receivedAt:true,conversation:{select:{id:true,organizationId:true,contactId:true,channel:true}}}}
} as const;
type Contact={id:string;organizationId:string;kind:string;name:string|null;email:string|null;phone:string|null};
type Source={id:string;organizationId:string;enquiryId:string|null;conversationId:string;channel:string;direction:string;fromAddress:string;fromName:string|null;toAddress:string|null;toPhoneNumberId:string|null;bodyRetained:boolean;skipReason:string|null;classification:string|null;processingStatus:string;rawMeta:string|null;receivedAt:Date;conversation:{id:string;organizationId:string;contactId:string|null;channel:string}};
export type SenderDisplayRow={id:string;organizationId:string;channel:string;contactId:string|null;conversationId:string|null;customerName:string|null;customerPhone:string|null;customerEmail:string|null;contact:Contact|null;Message:Source|null};
type Match={id:string;email:string|null;phone:string|null};

const safeName=(s:string|null|undefined)=>Array.from((s??"").replace(/[\p{Cc}\p{Cf}]/gu," ").replace(/\s+/gu," ").trim()).slice(0,100).join("");
const email=(s:string|null|undefined)=>{
 const normalized=(s??"").trim().toLowerCase();
 return normalized.length<=254&&parseEmailAddress(normalized)===normalized&&!/[\p{Cc}\p{Cf}]/u.test(normalized)?normalized:"";
};
const phone=(s:string|null|undefined)=>s&&/^\+?[0-9]{8,15}$/.test(s)?canonicalPhone(s):"";
const record=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==="object"&&!Array.isArray(v);

function linkedSource(row:SenderDisplayRow,org:string){
 const m=row.Message,c=row.contact;
 if(!m||!c||row.organizationId!==org||m.organizationId!==org||c.organizationId!==org||m.conversation.organizationId!==org||
  !row.contactId||c.id!==row.contactId||m.conversation.contactId!==c.id||m.enquiryId!==row.id||!row.conversationId||m.conversationId!==row.conversationId||
  m.conversation.id!==row.conversationId||m.conversation.channel!==row.channel||m.channel!==row.channel||m.direction!=="INBOUND"||
  !m.bodyRetained||m.skipReason||m.classification==="PERSONAL"||m.processingStatus==="IGNORED"||!["UNKNOWN","CUSTOMER"].includes(c.kind))return null;
 let meta:unknown;try{meta=JSON.parse(m.rawMeta??"null")}catch{return null}
 if(!record(meta)||meta.excludedCategory)return null;
 if(m.channel==="EMAIL"){
  const from=email(m.fromAddress),origin=meta.nativeSalesOrigin,headers=meta.emailHeaders;
  if(!from||from!==email(c.email)||!record(origin)||!["GMAIL","MICROSOFT365"].includes(String(origin.provider))||typeof origin.connectionId!=="string"||
   !origin.connectionId||typeof origin.address!=="string"||email(origin.address)!==email(m.toAddress)||!email(origin.address))return null;
  if(headers!==undefined&&headers!==null&&(!record(headers)||Object.values(headers).some(v=>typeof v!=="string")))return null;
  const h=headers as Record<string,string>|null|undefined;
  if(hasRecordedEmailAuthenticationFailure(h)||Object.entries(h??{}).some(([k,v])=>k.trim().toLowerCase()==="from"&&parseEmailAddress(v)!==from))return null;
  return {id:c.id,from,kind:"EMAIL" as const,m,c};
 }
 if(m.channel==="WHATSAPP"){
  const from=phone(m.fromAddress),r=meta.whatsappProcurementReceipt;
  if(!from||from!==phone(c.phone)||!record(r)||r.version!==1||r.number!==m.toPhoneNumberId||typeof r.number!=="string"||!r.number||
   r.receivedAt!==m.receivedAt.toISOString()||typeof r.payloadSha!=="string"||!/^[a-f0-9]{64}$/.test(r.payloadSha))return null;
  return {id:c.id,from,kind:"WHATSAPP" as const,m,c};
 }
 return null;
}
export function enquirySenderDisplay(row:SenderDisplayRow,org:string,matches:Match[]):string|null{
 if(row.organizationId!==org)return null;
 const established=safeName(row.customerName)||safeName(row.customerPhone);
 if(established)return established;
 const linked=linkedSource(row,org);if(!linked)return null;
 const {m,c,from,kind}=linked;
 const exact=matches.filter(x=>kind==="EMAIL"?email(x.email)===from:phone(x.phone)===from);
 if(exact.length!==1||exact[0].id!==c.id)return null;
 // A conflicting display-name string is not an alias decision. Show the exact
 // source address instead, never choose one of two different identities.
 const a=safeName(m.fromName),b=safeName(c.name),label=a&&b&&a!==b?from:(a||b||from);
 return label+" (unverified sender)";
}
export async function enquiryDisplayNames(rows:SenderDisplayRow[],org:string){
 const pending=rows.filter(r=>!safeName(r.customerName)&&!safeName(r.customerPhone)).map(r=>linkedSource(r,org)).filter((r):r is NonNullable<typeof r>=>!!r);
 const addresses=[...new Set(pending.filter(r=>r.kind==="EMAIL").map(r=>r.from))],phones=[...new Set(pending.filter(r=>r.kind==="WHATSAPP").map(r=>r.from))];
 // No N+1 queries, no broad directory read. A crowded/ambiguous matching set is
 // conservatively not used for a name fallback.
 const matches=addresses.length||phones.length?await db.contact.findMany({where:{organizationId:org,OR:[
  ...addresses.map(v=>({email:{equals:v,mode:"insensitive" as const}})),...phones.map(v=>({phone:v}))]},select:{id:true,email:true,phone:true},take:121}):[];
 return new Map(rows.map(r=>[r.id,enquirySenderDisplay(r,org,matches.length===121?[]:matches)]));
}
