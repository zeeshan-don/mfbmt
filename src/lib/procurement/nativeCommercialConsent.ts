import "server-only";
import {createHash} from "node:crypto";
import type {Prisma} from "@prisma/client";
import {z} from "zod";
import {db} from "../db";
import {runWithTenant,requireTenantId} from "../tenant";
import {readMailboxSetupState} from "../onboarding/readiness";
import {getMailboxConfig} from "../email/mailboxes";
import {readVerifiedNativeBusinessConsent,nativePolicyConsentDigest} from "./existingTenantIntakePolicy";

const baseKey="procurement.agent.v1";
export const nativeCommercialConsentKey="procurement.commercial-consent.v1";
const actions={authorized:"procurement.native_commercial_authorized",revoked:"procurement.native_commercial_revoked"} as const;
type Tx=Prisma.TransactionClient;
export type NativeCommercialReader=Pick<Tx,"appSetting"|"organization"|"user"|"mailboxConnection"|"sourcingPolicy"|"pricingRule"|"auditLog"|"integration">;
type Actor={id:string;organizationId:string;role:string};
const digest=z.string().regex(/^[a-f0-9]{64}$/);
const clause=z.string().trim().min(3).max(280).regex(/^[^\x00-\x1f<>@]+$/);
const integer=(min:number,max:number)=>z.number().int().min(min).max(max);
const settingsShape=z.object({
 receivingLocation:clause,permittedSupplierPaymentTerms:z.array(clause).min(1).max(24).refine(v=>new Set(v).size===v.length),
 customerQuoteTerms:z.object({payment:clause,delivery:clause,location:clause,extraDays:integer(0,30),validHours:integer(1,2160)}).strict(),
 stockQuotationTerms:z.object({paymentTerms:clause,deliveryTerms:clause,collectionLocation:clause,readyInDays:integer(0,31),validDays:integer(1,90)}).strict().optional(),
 negotiationWindow:z.object({startHour:integer(0,23),endHour:integer(1,24),minIntervalMinutes:integer(1,43200),maximumAgeHours:integer(1,168)}).strict().refine(v=>v.startHour<v.endHour).optional(),
}).strict();
export type NativeCommercialTerms=z.infer<typeof settingsShape>;
const receipt=z.object({version:z.literal(1),enabled:z.literal(true),actorId:z.string().min(1),organizationId:z.string().min(1),scopeDigest:digest,terms:settingsShape}).strict();
const record=(v:string|null|undefined):Record<string,unknown>|null=>{try{const j=JSON.parse(v??"null");return j&&typeof j==="object"&&!Array.isArray(j)?j:null;}catch{return null;}};
const sha=(value:unknown)=>createHash("sha256").update(JSON.stringify(value)).digest("hex");
const cleanBase=(p:Record<string,unknown>)=>{
 const {allowCommercialData:_,allowFirmCommercialEvidence:__,allowProcurementDocuments:___,customerQuoteTerms:____,stockQuotationTerms:_____,permittedSupplierPaymentTerms:______,ordinaryOfferContacts:_______,receivingLocation:________,negotiationWindow:_________,...safe}=p;
 void _;void __;void ___;void ____;void _____;void ______;void _______;void ________;void _________;
 return {...safe,allowCommercialData:false,allowFirmCommercialEvidence:false,allowProcurementDocuments:false};
};

// Owner-approved commercial values and immutable business-reading scope; no tokens,
// addresses supplied by form, or sender/model assertions participate as authority.
async function scope(tx:NativeCommercialReader,org:string,actorId:string){
 const [reading,owner,workspace,policy,rules,boxes]=await Promise.all([
  readVerifiedNativeBusinessConsent(tx,org),
  tx.user.findFirst({where:{id:actorId,organizationId:org,role:"OWNER",isActive:true},select:{id:true}}),
  tx.organization.findUnique({where:{id:org},select:{status:true,address:true,quotationValidityDays:true,defaultCurrency:true,minMarginPct:true,taxEnabled:true,taxRatePct:true,taxInLandedCost:true,inventoryMode:true,timezone:true}}),
  tx.sourcingPolicy.findFirst({where:{organizationId:org},select:{commercialWorkflow:true,maxOrderValueAed:true,maxEnquiryExposureAed:true,marginFloorPct:true,maxOrdersPerSupplier:true}}),
  tx.pricingRule.findMany({where:{organizationId:org,isActive:true},orderBy:{id:"asc"},select:{id:true,scope:true,type:true,value:true,priority:true,category:true,customerTier:true,updatedAt:true}}),
  tx.mailboxConnection.findMany({where:{organizationId:org,role:{in:["SALES","PROCUREMENT"]}},orderBy:{role:"asc"}}),
 ]);
 if(!reading||!owner||workspace?.status!=="ACTIVE"||policy?.commercialWorkflow!=="OWNER_APPROVAL"||!rules.length||boxes.length!==2)return null;
 if(!rules.some(r=>["PERCENT_MARKUP","FIXED_MARKUP","TARGET_MARGIN"].includes(r.type))||!rules.every(r=>Number.isFinite(r.value)&&r.value>=0&&(r.type!=="TARGET_MARGIN"||r.value>0&&r.value<100))||!/^[A-Z]{3}$/.test(workspace.defaultCurrency)||!Number.isFinite(workspace.minMarginPct)||!Number.isFinite(workspace.taxRatePct))return null;
 // Do not authorize drafts when connected scopes, credentials, or stable account
 // identities do not match the already audited business-reading mailbox pair.
 const identity=await Promise.all(boxes.map(async b=>{
  const state=await readMailboxSetupState(b),cfg=await getMailboxConfig(b),providerId=b.provider==="GMAIL"?cfg.googleSubject:cfg.graphUserId;
  return {id:b.id,role:b.role,provider:b.provider,address:state.address,connected:state.connected,sending:state.sendingEnabled,providerId:typeof providerId==="string"?providerId.trim():"",providerTenant:b.provider==="MICROSOFT365"&&typeof cfg.tenantId==="string"?cfg.tenantId.trim():""};
 }));
 const sales=identity.find(b=>b.role==="SALES"),procurement=identity.find(b=>b.role==="PROCUREMENT");
 if(!sales||!procurement||sales.address!==reading.sales||procurement.address!==reading.procurement||sales.address===procurement.address||identity.some(b=>!b.connected||!b.sending||!b.providerId||!["GMAIL","MICROSOFT365"].includes(b.provider))||sales.provider===procurement.provider&&sales.providerId===procurement.providerId&&(!sales.providerTenant||!procurement.providerTenant||sales.providerTenant===procurement.providerTenant))return null;
 return {digest:sha(["commercial-scope-v1",org,actorId,reading,identity,workspace,policy,rules]),baseDigest:reading.policyDigest,sales:sales.address,procurement:procurement.address,address:workspace.address,validityDays:workspace.quotationValidityDays,currency:workspace.defaultCurrency,activePricingRules:rules.length,inventoryMode:workspace.inventoryMode,timezone:workspace.timezone};
}

// Existing explicit configurations remain compatible until a new commercial record
// supersedes them. A malformed, stale, revoked, or deleted previously issued record
// can only narrow authority, never revive older broader settings.
export async function readEffectiveNativePolicy(tx:NativeCommercialReader,org:string):Promise<Record<string,unknown>|null>{
 if(await requireTenantId()!==org)return null;
 const [base,overlay]=await Promise.all([
  tx.appSetting.findFirst({where:{organizationId:org,key:baseKey},select:{value:true}}),
  tx.appSetting.findFirst({where:{organizationId:org,key:nativeCommercialConsentKey},select:{value:true}}),
 ]);
 const p=record(base?.value);if(!p)return null;
 if(!overlay){
  if(p.allowCommercialData!==true&&p.allowFirmCommercialEvidence!==true&&p.allowProcurementDocuments!==true&&!p.negotiationWindow)return p;
  const previous=await tx.auditLog.findFirst({where:{organizationId:org,entityType:"Organization",entityId:org,action:{in:[actions.authorized,actions.revoked]}},select:{id:true}});
  return previous?cleanBase(p):p;
 }
 const r=receipt.safeParse(record(overlay.value));
 if(!r.success||r.data.organizationId!==org||p.enabled!==true||p.processor!=="OPENAI_RESPONSES")return cleanBase(p);
 const [current,audit]=await Promise.all([scope(tx,org,r.data.actorId),tx.auditLog.findFirst({where:{organizationId:org,actorId:r.data.actorId,action:actions.authorized,entityType:"Organization",entityId:org,metaJson:overlay.value},select:{id:true}})]);
 if(!current||current.digest!==r.data.scopeDigest||current.baseDigest!==nativePolicyConsentDigest(p)||!audit)return cleanBase(p);
 // Preserve any explicitly pre-existing ordinary supplier pins only; the new
 // owner receipt never manufactures supplier or customer identity evidence.
 const pins=p.ordinaryOfferContacts;
 return {...cleanBase(p),...(pins===undefined?{}:{ordinaryOfferContacts:pins}),...r.data.terms,allowCommercialData:true,allowFirmCommercialEvidence:true,allowProcurementDocuments:true};
}
export async function readEffectiveNativePolicyJson(tx:NativeCommercialReader,org:string){const p=await readEffectiveNativePolicy(tx,org);return p?JSON.stringify(p):null;}

const value=(form:FormData,key:string)=>{const a=form.getAll(key);return a.length===1&&typeof a[0]==="string"?a[0].trim():undefined;};
const num=(v:string|undefined)=>v!==undefined&&/^\d{1,5}$/.test(v)?Number(v):NaN;
export function nativeCommercialTermsFromForm(form:FormData){
 const stock=value(form,"stockEnabled"),negotiation=value(form,"negotiationTiming"),days=num(value(form,"customerValidityDays"));
 if(stock!=="yes"&&stock!=="no"||negotiation!=="yes"&&negotiation!=="no")return null;
 const parsed=settingsShape.safeParse({receivingLocation:value(form,"receivingLocation"),permittedSupplierPaymentTerms:value(form,"supplierPayments")?.split(/\r?\n/).map(s=>s.trim()).filter(Boolean),customerQuoteTerms:{payment:value(form,"customerPayment"),delivery:value(form,"customerDelivery"),location:value(form,"customerLocation"),extraDays:num(value(form,"customerExtraDays")),validHours:days*24},...(stock==="yes"?{stockQuotationTerms:{paymentTerms:value(form,"stockPayment"),deliveryTerms:value(form,"stockDelivery"),collectionLocation:value(form,"stockLocation"),readyInDays:num(value(form,"stockReadyDays")),validDays:num(value(form,"stockValidityDays"))}}:{}),...(negotiation==="yes"?{negotiationWindow:{startHour:num(value(form,"negotiationStart")),endHour:num(value(form,"negotiationEnd")),minIntervalMinutes:num(value(form,"negotiationInterval")),maximumAgeHours:num(value(form,"negotiationMaxAge"))}}:{})});
 return parsed.success?parsed.data:null;
}

const stamp=(scopeDigest:string,previous:string|null)=>sha(["commercial-consent-preview-v1",scopeDigest,previous]);
export async function nativeCommercialPreview(actor:Actor){
 if(actor.role!=="OWNER"||!actor.id||!actor.organizationId)return null;
 return runWithTenant({organizationId:actor.organizationId,userId:actor.id,source:"session"},()=>db.$transaction(async tx=>{
  const org=actor.organizationId,c=await scope(tx,org,actor.id);if(!c)return null;
  const old=await tx.appSetting.findFirst({where:{organizationId:org,key:nativeCommercialConsentKey},select:{value:true}}),r=receipt.safeParse(record(old?.value));
  const effective=old?await readEffectiveNativePolicy(tx,org):null;
  const ready=!!(r.success&&effective?.allowCommercialData===true);
  return {sales:c.sales,procurement:c.procurement,reviewAddress:c.address,reviewValidityDays:c.validityDays,currency:c.currency,activePricingRules:c.activePricingRules,inventoryMode:c.inventoryMode,timezone:c.timezone,status:ready?"READY" as const:old?"REVIEW" as const:"AUTHORIZE" as const,stamp:stamp(c.digest,old?.value??null),previousTerms:r.success?r.data.terms:null};
 }));
}

async function locked(tx:Tx,actor:Actor){
 const org=actor.organizationId;
 await tx.$queryRaw`SELECT "id" FROM "Organization" WHERE "id"=${org} FOR UPDATE`;
 await tx.$queryRaw`SELECT "id" FROM "User" WHERE "organizationId"=${org} ORDER BY "id" FOR UPDATE`;
 await tx.$queryRaw`SELECT "id" FROM "MailboxConnection" WHERE "organizationId"=${org} ORDER BY "id" FOR UPDATE`;
 await tx.$queryRaw`SELECT "organizationId" FROM "SourcingPolicy" WHERE "organizationId"=${org} FOR UPDATE`;
 await tx.$queryRaw`SELECT "key" FROM "AppSetting" WHERE "organizationId"=${org} AND "key" IN (${baseKey},${nativeCommercialConsentKey},'procurement.reading-consent.v1','commercial.limits') ORDER BY "key" FOR UPDATE`;
 await tx.$queryRaw`SELECT "id" FROM "PricingRule" WHERE "organizationId"=${org} ORDER BY "id" FOR UPDATE`;
}
export async function provisionNativeCommercialConsent(actor:Actor,form:FormData){
 const terms=nativeCommercialTermsFromForm(form),requested=value(form,"commercialScope");
 if(actor.role!=="OWNER"||!actor.id||!actor.organizationId||form.has("organizationId")||value(form,"authorizeCommercial")!=="yes"||!requested||!digest.safeParse(requested).success||!terms)return "DENIED" as const;
 return runWithTenant({organizationId:actor.organizationId,userId:actor.id,source:"session"},()=>db.$transaction(async tx=>{
  const org=actor.organizationId;await locked(tx,actor);
  const c=await scope(tx,org,actor.id);if(!c)return "DENIED" as const;
  const old=await tx.appSetting.findFirst({where:{organizationId:org,key:nativeCommercialConsentKey},select:{value:true}});
  const next=JSON.stringify({version:1,enabled:true,actorId:actor.id,organizationId:org,scopeDigest:c.digest,terms});
  if(old?.value===next&&await tx.auditLog.findFirst({where:{organizationId:org,actorId:actor.id,action:actions.authorized,entityType:"Organization",entityId:org,metaJson:next},select:{id:true}}))return "READY" as const;
  if(requested!==stamp(c.digest,old?.value??null))return "CHANGED" as const;
  if(old){const change=await tx.appSetting.updateMany({where:{organizationId:org,key:nativeCommercialConsentKey,value:old.value},data:{value:next}});if(change.count!==1)throw Error("COMMERCIAL_SCOPE_CHANGED");}
  else{const create=await tx.appSetting.createMany({data:[{organizationId:org,key:nativeCommercialConsentKey,value:next}],skipDuplicates:true});if(create.count!==1)throw Error("COMMERCIAL_SCOPE_CHANGED");}
  await tx.auditLog.create({data:{organizationId:org,actorId:actor.id,actorLabel:"Owner",action:actions.authorized,entityType:"Organization",entityId:org,metaJson:next}});
  return "READY" as const;
 },{isolationLevel:"Serializable"})).catch(()=>"CHANGED" as const);
}

export async function revokeNativeCommercialConsent(actor:Actor){
 if(actor.role!=="OWNER"||!actor.id||!actor.organizationId)return false;
 return runWithTenant({organizationId:actor.organizationId,userId:actor.id,source:"session"},()=>db.$transaction(async tx=>{
  const org=actor.organizationId;await locked(tx,actor);
  if(!await tx.user.findFirst({where:{id:actor.id,organizationId:org,role:"OWNER",isActive:true},select:{id:true}}))return false;
  const old=await tx.appSetting.findFirst({where:{organizationId:org,key:nativeCommercialConsentKey},select:{value:true}}),next=JSON.stringify({version:1,enabled:false,actorId:actor.id,organizationId:org,previousDigest:nativePolicyConsentDigest(old?.value??null)});
  await tx.appSetting.upsert({where:{organizationId_key:{organizationId:org,key:nativeCommercialConsentKey}},create:{organizationId:org,key:nativeCommercialConsentKey,value:next},update:{value:next}});
  await tx.auditLog.create({data:{organizationId:org,actorId:actor.id,actorLabel:"Owner",action:actions.revoked,entityType:"Organization",entityId:org,metaJson:next}});
  return true;
 },{isolationLevel:"Serializable"})).catch(()=>false);
}
