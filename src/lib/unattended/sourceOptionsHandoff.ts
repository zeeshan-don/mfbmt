import { createHash } from "node:crypto";
import { scopeRetainedCustomerEmail } from "../email/inboundBody";
import { verifyBodySchedule } from "../intake/bodyScheduleProof";
import { isStockStale } from "../inventory/matching";
import { parseJson } from "../json";
import { sourceBackedOptions, type RequestedOptions } from "../workflow/sourceBackedOptions";
import { supplierSourcePurpose } from "../sourcing/sourcePurpose";
import { exactOfficialObservation } from "./officialEvidenceFreshness";
import { hasOfficialOutreachContact, normalizeOutreachEmail, supplierOutreachAddress } from "./outreachShortlist";
import { outreachPermission, type SourcingPolicyRecord } from "./policy";
type Source = Parameters<typeof sourceBackedOptions>[0];
type ContactProof=Parameters<typeof hasOfficialOutreachContact>[0]["contact"];
type ObservationRow = {
  id:string;organizationId:string;enquiryId:string;enquiryItemId:string;supplierId:string|null;source:string;
  qualified:boolean;evidenceJson:string|null;
};
export type OptionsDiscoveryObservation={
  id:string;organizationId:string;enquiryId:string;lineId:string;supplierId:string;qualified:false;source:"OPTIONS_DISCOVERY";
  purpose:"OPTIONS_ONLY";version:1;sourceMessageId:string;sourceKey:string;sourceBodyHash:string;policyVersion:number;
  observedProductPage:true;sourceUrl:string;observedProductAt:string;capabilityText:string;contactProvenance:ContactProof;
};
function record(value:unknown):value is Record<string,unknown>{
 return Boolean(value&&typeof value==="object"&&!Array.isArray(value));
}
/** Read only the options-only source. Do not promote this row to qualified
 * evidence for exact sourcing, stock credit, commercial offers or purchase. */
export function readOptionsDiscoveryObservation(row:ObservationRow):OptionsDiscoveryObservation|null {
 if(row.source!=="OPTIONS_DISCOVERY"||row.qualified!==false||!row.id||!row.organizationId||!row.enquiryId||!row.enquiryItemId||!row.supplierId)return null;
 const proof=parseJson<unknown>(row.evidenceJson,null);
 if(!record(proof)||proof.purpose!=="OPTIONS_ONLY"||proof.version!==1||typeof proof.sourceMessageId!=="string"||!proof.sourceMessageId||
   typeof proof.sourceKey!=="string"||!proof.sourceKey||typeof proof.sourceBodyHash!=="string"||!/^[a-f0-9]{64}$/.test(proof.sourceBodyHash)||
   typeof proof.policyVersion!=="number"||!Number.isSafeInteger(proof.policyVersion)||proof.policyVersion<1||proof.observedProductPage!==true||
   typeof proof.sourceUrl!=="string"||!proof.sourceUrl||typeof proof.observedProductAt!=="string"||!proof.observedProductAt||
   typeof proof.capabilityText!=="string"||!proof.capabilityText.trim()||proof.capabilityText.length>12000||!record(proof.contactProvenance))return null;
 return {id:row.id,organizationId:row.organizationId,enquiryId:row.enquiryId,lineId:row.enquiryItemId,supplierId:row.supplierId,
   source:"OPTIONS_DISCOVERY",qualified:false,purpose:"OPTIONS_ONLY",version:1,sourceMessageId:proof.sourceMessageId,sourceKey:proof.sourceKey,
   sourceBodyHash:proof.sourceBodyHash,policyVersion:proof.policyVersion,observedProductPage:true,sourceUrl:proof.sourceUrl,
   observedProductAt:proof.observedProductAt,capabilityText:proof.capabilityText,contactProvenance:proof.contactProvenance};
}
export type OptionState = { source:Source; policy:SourcingPolicyRecord;
  stock:{organizationId:string;enquiryItemId:string;inventoryStatus:string;quantityFromStock:number;quantityToSource:number;matchedProductId:string|null;stockMatchStatus:string|null;checkedAt:Date|null;stale:boolean};
  mailbox:{organizationId:string;role:string;address:string;connected:boolean;sendEnabled:boolean};
  supplier:{organizationId:string;id:string;name:string;domain:string;website:string;email:string;contacts:{email:string}[];
    identityStatus:string;status:string;doNotContact:boolean;bounced:boolean;isDemo:boolean};
  observation:OptionsDiscoveryObservation;
  deniedRecipients:readonly string[]; priorContacts:readonly {supplierId:string;email:string}[];
};
export type OptionPacket={kind:"NONBINDING_OPTIONS";tenant:string;enquiryId:string;lineId:string;supplierId:string;
  mode:"OPTIONS_ONLY";inventoryBasis:"ZERO_VERIFIED_COVERAGE"|"MARKET_RESEARCH_NO_STOCK_CLAIM";policyVersion:number;contactLimit:number;sourceBodyHash:string;sourceLineKey:string;observationDigest:string;operationKey:string;from:string;to:string;subject:string;text:string;html:string;correlation:string};
const digest=(v:unknown)=>createHash("sha256").update(JSON.stringify(v)).digest("hex");
const escape=(s:string)=>s.replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]!));
const words=(s:string)=>s.normalize("NFC").toLowerCase().replace(/[^\p{L}\p{N}.,/×"-]+/gu," ").trim();
const keyFor=(q:RequestedOptions)=>[q.kind,q.lineId,q.lineNo,q.description,q.quantity,q.unit,q.missing,q.supplierQuestion,q.sourceMessageId,q.sourceKey,q.sourceBodyHash];
function simpleTerms(s:Source){
 const m=s.message;
 if(!m?.body||m.bodyTablesJson)return false;
 const scoped=scopeRetainedCustomerEmail(m.body,m.subject);
 if(scoped.hasHistoricalBody||scoped.ambiguousHtml)return false;
 const proof=verifyBodySchedule(scoped.body);
 if(proof.kind!=="verified"||!proof.spans.length)return false;
 const lines=scoped.body.split(/\r?\n/);
 const first=proof.spans[0].from-1,last=proof.spans.at(-1)!.to;
 const prefix=lines.slice(0,first).map(v=>v.trim()).filter(Boolean),tail=lines.slice(last).map(v=>v.trim()).filter(Boolean);
 // Do not erase commercial terms, special attachments or variants. Complex
 // packets need a separate renderer/proof. This initial lane only handles a
 // short neutral request with no omitted terms outside the source table.
 return prefix.every(v=>/^(?:(?:dear|hello|hi)\s*(?:sales\s+team|team|sir|madam)?[,!.]?|(?:please|kindly)\s+(?:quote|price)(?:\s+(?:the\s+)?(?:following|below|these)(?:\s+(?:items?|products?))?)?[.!:]?|description|quantity|unit)$/i.test(v))&&
   tail.every(v=>/^(?:thanks|thank you|best regards|kind regards)[,.!]?$/i.test(v))&&
   !/[\r\n]|\b(?:EXW|FOB|DDP|delivery|deliver by|urgent|currency|packaging|certificate|MTC|AED|USD|EUR|revised|cancel)\b/i.test(m.subject??"");
}
/** Rehearsal and future transport share the pure preparation gate (no I/O). A
 * caller must bind the frozen packet again immediately before its durable claim. */
export function prepareSourceOptions(brief:RequestedOptions, state:OptionState):OptionPacket|null {
 const {source,policy,stock,mailbox,supplier:s,observation:o}=state;
 let contactLimit=3;
 try { const parsed=JSON.parse(policy.escalationJson||"{}"); if(parsed===null||Array.isArray(parsed)||typeof parsed!=="object")return null;
   const n=parsed.maxContactsPerLine;if(n!==undefined){if(!Number.isSafeInteger(n)||n<0)return null;contactLimit=Math.min(3,n);}
 } catch {return null;}
 if(!Number.isSafeInteger(policy.version)||policy.version<1||!Number.isSafeInteger(policy.maxItemsPerEnquiry)||policy.maxItemsPerEnquiry<1||
   !source.lines.filter(l=>!l.retiredAt).sort((a,b)=>a.lineNo-b.lineNo||a.id.localeCompare(b.id)).slice(0,Math.min(policy.maxItemsPerEnquiry,50)).some(l=>l.id===brief.lineId))return null;
 const tenant=source.enquiry.organizationId,enquiryId=source.enquiry.id;
 const current=sourceBackedOptions(source).get(brief.lineId);
 if(!current||digest(keyFor(current))!==digest(keyFor(brief))||!simpleTerms(source)||
   !outreachPermission(policy).allowed||policy.organizationId!==tenant||stock.organizationId!==tenant||
   stock.enquiryItemId!==brief.lineId||stock.stale||!["NONE","CLARIFY"].includes(stock.inventoryStatus)||stock.matchedProductId!==null||stock.stockMatchStatus!==null||stock.quantityToSource!==brief.quantity||
   stock.quantityFromStock!==0||!stock.checkedAt||!Number.isFinite(stock.checkedAt.valueOf())||stock.checkedAt>source.now||isStockStale(stock.checkedAt,source.now)||
   !mailbox.connected||!mailbox.sendEnabled||mailbox.organizationId!==tenant||mailbox.role!=="PROCUREMENT"||
   !normalizeOutreachEmail(mailbox.address)||s.organizationId!==tenant||s.identityStatus!=="VERIFIED"||s.status!=="ACTIVE"||
   s.doNotContact||s.bounced||s.isDemo||o.organizationId!==tenant||o.supplierId!==s.id||o.enquiryId!==enquiryId||
   o.lineId!==brief.lineId||!o.id||o.qualified!==false||o.source!=="OPTIONS_DISCOVERY"||o.purpose!=="OPTIONS_ONLY"||o.version!==1||
   o.sourceMessageId!==brief.sourceMessageId||o.sourceKey!==brief.sourceKey||o.sourceBodyHash!==brief.sourceBodyHash||o.policyVersion!==policy.version||o.observedProductPage!==true||!s.id||!s.name||!o.capabilityText||o.capabilityText.length>12000)return null;
 const to=supplierOutreachAddress(s.email,s.contacts),from=normalizeOutreachEmail(mailbox.address);
 const excluded=new Set(state.deniedRecipients.map(a=>normalizeOutreachEmail(a)));
 const buyer=normalizeOutreachEmail(source.message?.fromAddress);
 if(!to||!from||to===buyer||to===from||[s.email,...s.contacts.map(c=>c.email)].some(a=>excluded.has(normalizeOutreachEmail(a)))||
   !hasOfficialOutreachContact({supplierWebsite:s.website,supplierDomain:s.domain,email:to,capabilityUrl:o.sourceUrl,contact:o.contactProvenance})||
   !exactOfficialObservation({...o,contact:o.contactProvenance,email:to},source.now)||supplierSourcePurpose(o.sourceUrl,o.capabilityText)!=="OTHER"||
   !/\/(?:products?|catalog(?:ue)?s?|stock)(?:\/|$)/i.test(new URL(o.sourceUrl).pathname)||
   !o.capabilityText.split(/[\r\n]+/).some(line=>(" "+words(line)+" ").includes(" "+words(brief.description)+" ")))return null;
 if(state.priorContacts.length>=contactLimit||state.priorContacts.some(c=>c.supplierId===s.id||normalizeOutreachEmail(c.email)===to))return null;
 const sourceLineKey=digest([tenant,brief.sourceMessageId,brief.sourceKey]);
 const op=digest(["OPTIONS_ONLY",sourceLineKey,s.id]),correlation=op.slice(0,32);
 const subject="Nonbinding request for options [ARGUS-OPTIONS:"+correlation+"]";
 const lines=["Please quote options matching the buyer's description:",
   brief.description,stock.inventoryStatus==="CLARIFY"
      ? "Buyer-stated quantity for market research only: "+brief.quantity+" "+brief.unit+". This is not a confirmed shortage."
      : "Requested quantity: "+brief.quantity+" "+brief.unit+".",
   brief.supplierQuestion,"Please give price, available quantity and lead time for each option separately.",
   "This is a request for information, not a purchase order or approval of any product."];
 return {kind:"NONBINDING_OPTIONS",mode:"OPTIONS_ONLY",inventoryBasis:stock.inventoryStatus==="CLARIFY"?"MARKET_RESEARCH_NO_STOCK_CLAIM":"ZERO_VERIFIED_COVERAGE",policyVersion:policy.version,contactLimit,tenant,enquiryId,lineId:brief.lineId,supplierId:s.id,sourceBodyHash:brief.sourceBodyHash,
   operationKey:op,sourceLineKey,observationDigest:digest([o.id,o.sourceUrl,o.observedProductAt,o.capabilityText,o.contactProvenance]),from,to,correlation,subject,text:lines.join("\n\n"),html:lines.map(v=>"<p>"+escape(v)+"</p>").join("")};
}

