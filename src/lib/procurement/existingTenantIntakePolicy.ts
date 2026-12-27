import {nativeSpendTrackOnly} from "./nativeSpend";
import "server-only";
import {createHash} from "node:crypto";
import type {Prisma} from "@prisma/client";
import {db} from "../db";
import {runWithTenant} from "../tenant";
import {readMailboxSetupState} from "../onboarding/readiness";
import {getMailboxConfig} from "../email/mailboxes";
import {tryDecryptSecret} from "../crypto";
import {deriveIntakePolicy, upgradedIntakePolicy, nativeIntakeEnabled} from "./defaultIntakePolicy";
import {DEFAULT_ACTIVE_SOURCING_POLICY} from "../unattended/policy";

const POLICY="procurement.agent.v1";
const LIMITS="commercial.limits";
const CONSENT="procurement.reading-consent.v1";
const PAUSED="procurement.paused-sales-reading-consent.v1";
type Actor={id:string;organizationId:string;role:string};
type Tx=Prisma.TransactionClient;
type ReadingClient=Pick<Tx,"user"|"organization"|"appSetting"|"sourcingPolicy"|"mailboxConnection"|"integration"|"auditLog">;
type Proposed=NonNullable<ReturnType<typeof deriveIntakePolicy>>;
type Candidate={sales:string|null;procurement:string|null;whatsapp:string|null;monthlyAed:number;maxCalls:number;webResearch:boolean;nonbindingToolEligible:boolean;stamp:string;status:"AUTHORIZE"|"UPGRADE"|"EXTEND_PROCUREMENT"|"AUTO_UPGRADE"|"READY"|"HELD";replacement:Record<string,unknown>|null;oldValue:string|null;channelDigest:string;firstContact:boolean;salesDocuments:boolean;salesImages:boolean;whatsAppImages:boolean};

const object=(value:string|null):Record<string,unknown>|null=>{
 if(value===null)return null;
 try{const x=JSON.parse(value);return x&&typeof x==="object"&&!Array.isArray(x)?x:null}catch{return null}
};
const canonical=(x:unknown):unknown=>Array.isArray(x)?x.map(canonical):x&&typeof x==="object"?Object.fromEntries(Object.entries(x).filter(([,v])=>v!==undefined).sort(([a],[b])=>a<b?-1:a>b?1:0).map(([k,v])=>[k,canonical(v)])):x;
const sha=(x:unknown)=>createHash("sha256").update(JSON.stringify(canonical(x))).digest("hex");
export const nativePolicyConsentDigest=(policy:unknown)=>sha(policy);
const text=(x:unknown)=>typeof x==="string"?x.trim():"";
const dataScope=(p:Record<string,unknown>)=>{const c={...p};delete c.agentFirst;return sha(c);};
const actorFromRecord=(v:string|null,org:string):Actor|null=>{const r=object(v);return r?.version===2&&r.processor==="OPENAI_RESPONSES"&&typeof r.actorId==="string"&&r.actorId?{id:r.actorId,role:"OWNER",organizationId:org}:null;};

function previousActive(previous:Record<string,unknown>,proposed:Proposed){
 const native=previous.agentFirst;
 if(previous.enabled!==true||previous.processor!==proposed.processor||!native||typeof native!=="object"||Array.isArray(native))return false;
 const a=native as Record<string,unknown>;
 if(a.enabled!==true||!Number.isInteger(a.maxCalls)||Number(a.maxCalls)<1||Number(a.maxCalls)>96||typeof a.maxUsd!=="number"||!Number.isFinite(a.maxUsd)||a.maxUsd<=0||a.maxUsd>1000)return false;
 const sales=previous.allowSalesText===true,wa=previous.allowWhatsAppText===true;
 return (sales||wa)&&(!sales||!!proposed.mailbox&&text(previous.mailbox).toLowerCase()===proposed.mailbox)&&(!wa||!!proposed.whatsAppNumberId&&previous.whatsAppNumberId===proposed.whatsAppNumberId);
}

async function candidate(tx:ReadingClient,actor:Actor):Promise<Candidate|null>{
 const org=actor.organizationId;
 const [owner,workspace,old,limits,policy,mailboxes,whatsApp,record]=await Promise.all([
  tx.user.findFirst({where:{id:actor.id,organizationId:org,isActive:true,role:"OWNER"},select:{id:true}}),
  tx.organization.findUnique({where:{id:org},select:{status:true,procurementProfile:true}}),
  tx.appSetting.findFirst({where:{organizationId:org,key:POLICY},select:{value:true}}),
  tx.appSetting.findFirst({where:{organizationId:org,key:LIMITS},select:{value:true}}),
  tx.sourcingPolicy.findFirst({where:{organizationId:org},select:{commercialWorkflow:true,outreachEnabled:true,pausedAt:true}}),
  tx.mailboxConnection.findMany({where:{organizationId:org},orderBy:{role:"asc"}}),
  tx.integration.findFirst({where:{organizationId:org,key:"WHATSAPP"},select:{id:true,status:true,configJson:true,secretsJson:true}}),
  tx.appSetting.findFirst({where:{organizationId:org,key:CONSENT},select:{value:true}}),
 ]);
 if(!owner||workspace?.status!=="ACTIVE"||policy?.commercialWorkflow&&policy.commercialWorkflow!=="OWNER_APPROVAL")return null;
 const oldLimits=object(limits?.value??null);
 if(limits&&!oldLimits)return null; // corrupt configuration is no authority
 const selectedBudget=oldLimits?.monthlyAiBudgetAed,monthlyTrackOnly=nativeSpendTrackOnly(org);
 if(selectedBudget!==undefined&&(typeof selectedBudget!=="number"||!Number.isFinite(selectedBudget)||selectedBudget<0||(!monthlyTrackOnly&&selectedBudget===0)))return null;
 const monthlyAed=Math.min(100_000,Math.max(0,Math.round(Number(selectedBudget??(workspace.procurementProfile==="INDUSTRIAL"?1500:500)))));
 if(monthlyAed<=0&&!monthlyTrackOnly)return null;
 const scoped=await Promise.all(mailboxes.filter(m=>["GMAIL","MICROSOFT365"].includes(m.provider)).map(async m=>{
  const verified=await readMailboxSetupState(m),config=await getMailboxConfig(m);
  return {role:m.role,id:m.id,provider:m.provider,address:verified.address,connected:verified.connected,sending:verified.sendingEnabled,identity:m.provider==="GMAIL"?text(config.googleSubject):text(config.graphUserId),tenant:m.provider==="MICROSOFT365"?text(config.tenantId):""};
 }));
 const sales=scoped.find(m=>m.role==="SALES"&&m.connected);
 let procurement=scoped.find(m=>m.role==="PROCUREMENT"&&m.connected);
 // The outgoing identity must be different. Even differently spelled aliases of one
 // connected account do not create a second channel consent.
 if(sales&&procurement&&(sales.address===procurement.address||sales.provider===procurement.provider&&(!sales.identity||!procurement.identity||sales.identity===procurement.identity&&(!sales.tenant||!procurement.tenant||sales.tenant===procurement.tenant))))procurement=undefined;
 let whatsapp:string|null=null;
 if(whatsApp?.status==="CONNECTED"){
  const cfg=object(whatsApp.configJson),secrets=object(whatsApp.secretsJson);
  if(cfg&&secrets&&(!("tokenExpiresAt" in cfg)||typeof cfg.tokenExpiresAt==="string"&&Date.parse(cfg.tokenExpiresAt)>Date.now())){
   const decoded=Object.fromEntries(Object.entries(secrets).filter(([,v])=>typeof v==="string"&&v).map(([k,v])=>[k,tryDecryptSecret(String(v))]));
   const id=decoded.PHONE_NUMBER_ID;
   if(Object.values(decoded).every(v=>v.ok)&&id?.ok&&/^\d{5,30}$/.test(id.value)&&decoded.ACCESS_TOKEN?.ok&&decoded.ACCESS_TOKEN.value&&decoded.WABA_ID?.ok&&decoded.WABA_ID.value)whatsapp=id.value;
  }
 }
 const allowResearch=oldLimits?.webSearchEnabled!==false; // existing research setting; displayed in consent
 const proposed=deriveIntakePolicy({sales:sales?.address??null,procurement:procurement?.address??null,whatsapp,caseCalls:Number(process.env.ARGUS_RESPONSES_MAX_CALLS??24),monthlyAed,monthlyTrackOnly,research:allowResearch,outreach:!!procurement?.sending&&policy?.outreachEnabled===true});
 if(!proposed)return null;
 const previous=object(old?.value??null),updated=previous?upgradedIntakePolicy(previous,proposed):null;
 // If a prior consent record exists but its policy was removed, deletion is revocation.
 // Never silently restore a removed, invalid, disabled, or scope-mismatched policy.
 const channelDigest=sha([org,scoped.map(m=>[m.id,m.role,m.provider,m.address,m.connected,m.sending,m.identity,m.tenant]),whatsApp?.id??null,whatsapp]);
 const receipt=object(record?.value??null),recordActor=actorFromRecord(record?.value??null,org);
 const planner=receipt?.planner&&typeof receipt.planner==="object"&&!Array.isArray(receipt.planner)?receipt.planner as Record<string,unknown>:null;
 const auditedScope=!!previous&&!!recordActor&&!!planner&&
  receipt?.permissionDigest===dataScope(previous)&&receipt.monthlyAed===monthlyAed&&
  planner.enabled===true&&planner.governor===true&&Number.isInteger(planner.maxCalls)&&Number(planner.maxCalls)>=1&&Number(planner.maxCalls)<=96&&
  typeof planner.maxUsd==="number"&&Number.isFinite(planner.maxUsd)&&planner.maxUsd>0&&planner.maxUsd<=1000&&
  !!await tx.user.findFirst({where:{id:recordActor.id,organizationId:org,role:"OWNER",isActive:true},select:{id:true}})&&
  !!await tx.auditLog.findFirst({where:{organizationId:org,actorId:recordActor.id,action:"procurement.native_reading_authorized",entityType:"Organization",entityId:org,metaJson:record!.value},select:{id:true}});
 const audited=auditedScope&&receipt?.channelDigest===channelDigest;
 const alreadyActive=!!previous&&previousActive(previous,proposed);
 const restoreFits=audited&&!!planner&&Number(planner.maxCalls)<=proposed.agentFirst.maxCalls&&Number(planner.maxUsd)<=proposed.agentFirst.maxUsd;
 // Only a first consent made before a Procurement mailbox existed may be explicitly
 // extended to that new distinct connected account. Its previous account identities,
 // planner, budget, and data scope must still match. A prior restriction/disabled
 // account is not equivalent to a missing account. Never invalidate a pause or a
 // waiting-source consent with a scope expansion while old holds still exist.
 const withoutNewProcurement=sha([org,scoped.filter(m=>m.role!=="PROCUREMENT").map(m=>[m.id,m.role,m.provider,m.address,m.connected,m.sending,m.identity,m.tenant]),whatsApp?.id??null,whatsapp]);
 const canRequestExtension=!!previous&&alreadyActive&&auditedScope&&receipt?.mode==="AUTHORIZE"&&receipt.scopeDigest===sha(previous)&&receipt.channelDigest===withoutNewProcurement&&previous.allowSalesText===true&&previous.allowProcurementText===false&&!previous.procurementMailbox&&previous.allowNonbindingRfq===false&&!!procurement&&!!proposed.procurementMailbox;
 const extensionHeld=canRequestExtension&&(!!policy?.pausedAt||!!await tx.appSetting.findFirst({where:{organizationId:org,key:{startsWith:"procurement.pending-sales.v1:"}},select:{key:true}}));
 const status=canRequestExtension?extensionHeld?"HELD":"EXTEND_PROCUREMENT":old?alreadyActive?audited&&receipt?.scopeDigest===sha(previous)?"READY":"UPGRADE":updated?restoreFits?"AUTO_UPGRADE":"UPGRADE":"HELD":record?"HELD":"AUTHORIZE";
 const replacement:Record<string,unknown>|null=status==="AUTHORIZE"?{...proposed,...(proposed.procurementMailbox&&proposed.allowProcurementText?{allowUnmatchedProcurementTriage:true}:{})}:status==="EXTEND_PROCUREMENT"?{...previous,procurementMailbox:proposed.procurementMailbox,allowProcurementText:true,allowNonbindingRfq:true,allowUnmatchedProcurementTriage:true}:status==="UPGRADE"?updated??previous:status==="AUTO_UPGRADE"&&updated&&planner?{...updated,agentFirst:{enabled:true,governor:true,maxCalls:Number(planner.maxCalls),maxUsd:Number(planner.maxUsd)}}:null;
 const currentScope=status==="UPGRADE"||status==="AUTO_UPGRADE"||status==="READY"||status==="HELD"?previous:replacement??proposed;
 return {sales:currentScope?.allowSalesText===true?text(currentScope.mailbox)||null:null,procurement:currentScope?.allowProcurementText===true?text(currentScope.procurementMailbox)||null:null,whatsapp:currentScope?.allowWhatsAppText===true?text(currentScope.whatsAppNumberId)||null:null,monthlyAed,maxCalls:proposed.agentFirst.maxCalls,webResearch:currentScope?.allowPublicResearch===true,nonbindingToolEligible:currentScope?.allowNonbindingRfq===true,status,replacement,oldValue:old?.value??null,channelDigest,firstContact:currentScope?.allowFirstContactTriage===true,salesDocuments:currentScope?.allowSalesDocuments===true,salesImages:currentScope?.allowSalesImages===true,whatsAppImages:currentScope?.allowWhatsAppImages===true,
  stamp:sha(["native-reading-2026-v2",actor.id,org,old?.value??null,record?.value??null,channelDigest,monthlyAed,oldLimits?.webSearchEnabled??null,policy?.commercialWorkflow??null,policy?.outreachEnabled??null,replacement])};
}

/** The form sees only the channels and limits it is actually being asked to authorize. */
export async function nativeReadingPreview(actor:Actor){
 if(actor.role!=="OWNER"||!actor.organizationId||!actor.id)return null;
 return runWithTenant({organizationId:actor.organizationId,userId:actor.id,source:"session"},async()=>{
  const c=await db.$transaction(tx=>candidate(tx,actor));
  if(!c)return null;
  const {replacement:_,oldValue:__,channelDigest:___,...view}=c;
  void _;void __;void ___;return view;
 });
}

/** Called by a trusted existing-tenant path (not a submitted sender instruction).
 * Only a still-authentic consent receipt plus an exact current scope can restore
 * an absent internal planner field. A missing policy, explicit false, changed
 * source/account/budget or invalidated owner is always held. */
export async function restoreVerifiedNativeReadingInTransaction(tx:Tx,org:string){
 await tx.$queryRaw`SELECT "id" FROM "Organization" WHERE "id"=${org} FOR UPDATE`;
 const record=await tx.appSetting.findFirst({where:{organizationId:org,key:CONSENT},select:{value:true}});
 const actor=actorFromRecord(record?.value??null,org);if(!actor)return false;
 await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id"=${actor.id} AND "organizationId"=${org} FOR UPDATE`;
 await tx.$queryRaw`SELECT "id" FROM "MailboxConnection" WHERE "organizationId"=${org} FOR UPDATE`;
 await tx.$queryRaw`SELECT "key" FROM "AppSetting" WHERE "organizationId"=${org} AND "key" IN (${POLICY}, ${CONSENT}, ${LIMITS}) FOR UPDATE`;
 const locked=await tx.appSetting.findFirst({where:{organizationId:org,key:CONSENT},select:{value:true}});
 if(locked?.value!==record!.value)return false;
 const c=await candidate(tx,actor);
 if(c?.status==="READY")return true;
 if(c?.status!=="AUTO_UPGRADE"||!c.replacement||c.oldValue===null)return false;
 const changed=await tx.appSetting.updateMany({where:{organizationId:org,key:POLICY,value:c.oldValue},data:{value:JSON.stringify(c.replacement)}});
 if(changed.count!==1)throw Error("NATIVE_POLICY_CONCURRENT_CHANGE");
 await tx.auditLog.create({data:{organizationId:org,actorId:actor.id,actorLabel:"previous owner authorization",action:"procurement.native_planner_restored",entityType:"Organization",entityId:org,metaJson:JSON.stringify({version:2,consentReceiptDigest:sha(record!.value),scopeDigest:sha(c.replacement)})}});
 return true;
}
export async function restoreVerifiedNativeReadingForSetup(actor:Actor){
 if(actor.role!=="OWNER"||!actor.id||!actor.organizationId)return false;
 return runWithTenant({organizationId:actor.organizationId,userId:actor.id,source:"session"},()=>db.$transaction(async tx=>{
  const current=await tx.user.findFirst({where:{id:actor.id,organizationId:actor.organizationId,role:"OWNER",isActive:true},select:{id:true}});if(!current)return false;
  return restoreVerifiedNativeReadingInTransaction(tx,actor.organizationId);
 },{isolationLevel:"Serializable"})).catch(()=>false);
}

/** Existing authenticated source and technical-research consent, not a sending
 * grant and not a permission upgrade. Promotion may consume only this active receipt. */
export async function readVerifiedNativeBusinessConsent(tx:ReadingClient,org:string){
 const record=await tx.appSetting.findFirst({where:{organizationId:org,key:CONSENT},select:{value:true}}),actor=actorFromRecord(record?.value??null,org),r=object(record?.value??null);
 if(!record||!actor||!r)return null;
 const c=await candidate(tx,actor),p=object(c?.oldValue??null);
 if(c?.status!=="READY"||!p||!c.sales||!c.procurement||p.allowSalesText!==true||p.allowProcurementText!==true||r.scopeDigest!==sha(p)||r.permissionDigest!==dataScope(p)||r.channelDigest!==c.channelDigest||r.monthlyAed!==c.monthlyAed)return null;
 return {actorId:actor.id,sales:c.sales,procurement:c.procurement,policyDigest:sha(p),consentDigest:sha(record.value),channelDigest:c.channelDigest,monthlyAed:c.monthlyAed};
}
export async function readVerifiedWorkbookResearchConsent(tx:Tx,org:string,ownerId:string){
 const record=await tx.appSetting.findFirst({where:{organizationId:org,key:CONSENT},select:{value:true}}),actor=actorFromRecord(record?.value??null,org),r=object(record?.value??null);
 if(!record||!actor||actor.id!==ownerId||!r)return null;
 const c=await candidate(tx,actor),p=object(c?.oldValue??null),limits=object((await tx.appSetting.findFirst({where:{organizationId:org,key:LIMITS},select:{value:true}}))?.value??null);
 if(c?.status!=="READY"||!p||p.allowSalesText!==true||p.allowSalesDocuments!==true||p.allowPublicResearch!==true||limits?.webSearchEnabled===false||!c.sales||r.scopeDigest!==sha(p)||r.monthlyAed!==c.monthlyAed)return null;
 return {actorId:ownerId,mailbox:c.sales,policyDigest:sha(p),consentDigest:sha(record.value),monthlyAed:c.monthlyAed};
}

/** Also check the receipt at the actual release boundary. This is a narrowly
 * affirmative first-consent scope, never a historical backfill or send grant.
 * The caller must separately require its post-cutover pending marker, exact
 * current Sales origin and no existing case, and retain the company pause. */
export async function readVerifiedWaitingSalesConsent(tx:Tx,org:string){
 const record=await tx.appSetting.findFirst({where:{organizationId:org,key:CONSENT},select:{value:true}});
 const actor=actorFromRecord(record?.value??null,org),r=object(record?.value??null);
 if(!actor||!r||r.waitingSalesIntake!==true||r.mode!=="AUTHORIZE")return null;
 const c=await candidate(tx,actor),p=object(c?.oldValue??null);
 if(c?.status!=="READY"||!p||p.allowSalesText!==true||p.allowFirstContactTriage!==true||!c.sales||text(p.mailbox).toLowerCase()!==c.sales||r.channelDigest!==c.channelDigest||r.permissionDigest!==dataScope(p)||r.monthlyAed!==c.monthlyAed||r.scopeDigest!==sha(p))return null;
 const audit=await tx.auditLog.findFirst({where:{organizationId:org,actorId:actor.id,action:"procurement.native_reading_authorized",entityType:"Organization",entityId:org,metaJson:record!.value},select:{createdAt:true}});
 return audit?{actorId:actor.id,mailbox:c.sales,consentedAt:audit.createdAt,policyDigest:String(r.scopeDigest)}:null;
}

/** A missing native policy can only be created by an authenticated owner confirming
 * the exact preview. Existing positive policy upgrades keep every prior data grant,
 * every explicit denial, and any existing per-source attachment grant unchanged.
 * Policy changes and actor-bound audit commit together. No message/job/outbound/
 * company suspension or commercial-approval controls are modified here. */
export async function provisionNativeReading(actor:Actor,requestedStamp:string,confirmed:boolean){
 if(actor.role!=="OWNER"||!actor.id||!actor.organizationId||!confirmed||!/^[a-f0-9]{64}$/.test(requestedStamp))return "DENIED" as const;
 return runWithTenant({organizationId:actor.organizationId,userId:actor.id,source:"session"},()=>db.$transaction(async tx=>{
  const org=actor.organizationId;
  await tx.$queryRaw`SELECT "id" FROM "Organization" WHERE "id"=${org} FOR UPDATE`;
  await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id"=${actor.id} AND "organizationId"=${org} FOR UPDATE`;
  await tx.$queryRaw`SELECT "id" FROM "MailboxConnection" WHERE "organizationId"=${org} FOR UPDATE`;
  await tx.$queryRaw`SELECT "key" FROM "AppSetting" WHERE "organizationId"=${org} AND "key" IN (${POLICY}, ${CONSENT}, ${LIMITS}) FOR UPDATE`;
  const c=await candidate(tx,actor);
  if(!c)return "DENIED" as const;
  if(c.status==="READY")return "READY" as const; // duplicate click does not widen the existing policy
  if(c.status==="HELD")return "HELD" as const;
  if(c.status==="AUTO_UPGRADE")return "CHANGED" as const; // automatic trusted restore uses the prior receipt
  if(c.stamp!==requestedStamp||!c.replacement)return "CHANGED" as const;
  const value=JSON.stringify(c.replacement);
  if(c.oldValue!==null){
   const changed=await tx.appSetting.updateMany({where:{organizationId:org,key:POLICY,value:c.oldValue},data:{value}});
   if(changed.count!==1)throw Error("NATIVE_POLICY_CONCURRENT_CHANGE");
  }else{
   const created=await tx.appSetting.createMany({data:[{organizationId:org,key:POLICY,value}],skipDuplicates:true});
   if(created.count!==1)throw Error("NATIVE_POLICY_CONCURRENT_CHANGE");
   // Existing organizations without a sourcing policy may need this ordinary
   // commercial mode for native processing. No existing policy is altered.
   await tx.sourcingPolicy.createMany({data:[{organizationId:org,...DEFAULT_ACTIVE_SOURCING_POLICY}],skipDuplicates:true});
  }
  const meta={version:2,processor:"OPENAI_RESPONSES",scopeDigest:sha(c.replacement),permissionDigest:dataScope(c.replacement),channelDigest:c.channelDigest,planner:c.replacement.agentFirst,previousPolicy:c.oldValue?sha(c.oldValue):null,monthlyAed:c.monthlyAed,mode:c.status,actorId:actor.id,waitingSalesIntake:c.status==="AUTHORIZE"&&!!c.sales};
  await tx.appSetting.upsert({where:{organizationId_key:{organizationId:org,key:CONSENT}},create:{organizationId:org,key:CONSENT,value:JSON.stringify(meta)},update:{value:JSON.stringify(meta)}});
  await tx.auditLog.create({data:{organizationId:org,actorId:actor.id,actorLabel:"owner",action:"procurement.native_reading_authorized",entityType:"Organization",entityId:org,metaJson:JSON.stringify(meta)}});
  return "READY" as const;
 },{isolationLevel:"Serializable"})).catch(()=> "CHANGED" as const);
}

type PausedMeta={version:1;mode:"SALES_READ_AND_EXTRACT_ONLY";actorId:string;mailbox:string;policyDigest:string;policyVersion:string;readingConsentDigest:string;readingConsentVersion:string;limitsVersion:string;channelDigest:string;monthlyAed:number;pausedAt:string;pauseVersion:string;waitingSalesIntake:boolean;waitingDuringPause:true};
async function pausedCandidate(tx:Tx,actor:Actor){
 if(!nativeIntakeEnabled()||(process.env.ARGUS_RESPONSES_ENABLED!==undefined&&process.env.ARGUS_RESPONSES_ENABLED!=="1"))return null; // never reinterpret a global operator stop
 const org=actor.organizationId;
 const [base,sourcing,reading,receipt,nativeRow,limitsRow]=await Promise.all([
  candidate(tx,actor),
  tx.sourcingPolicy.findFirst({where:{organizationId:org},select:{pausedAt:true,updatedAt:true,version:true,commercialWorkflow:true}}),
  tx.appSetting.findFirst({where:{organizationId:org,key:CONSENT},select:{value:true,updatedAt:true}}),
  tx.appSetting.findFirst({where:{organizationId:org,key:PAUSED},select:{value:true}}),
  tx.appSetting.findFirst({where:{organizationId:org,key:POLICY},select:{value:true,updatedAt:true}}),
  tx.appSetting.findFirst({where:{organizationId:org,key:LIMITS},select:{updatedAt:true}}),
 ]);
 const p=object(base?.oldValue??null),r=object(reading?.value??null);
 if(base?.status!=="READY"||!base.oldValue||!base.sales||!p||p.allowSalesText!==true||text(p.mailbox).toLowerCase()!==base.sales||!reading||!r||!nativeRow||nativeRow.value!==base.oldValue||sourcing?.commercialWorkflow!=="OWNER_APPROVAL"||!sourcing.pausedAt||!sourcing.updatedAt)return null;
 const meta:PausedMeta={version:1,mode:"SALES_READ_AND_EXTRACT_ONLY",actorId:actor.id,mailbox:base.sales,policyDigest:sha(p),policyVersion:nativeRow.updatedAt.toISOString(),readingConsentDigest:sha(reading.value),readingConsentVersion:reading.updatedAt.toISOString(),limitsVersion:limitsRow?.updatedAt.toISOString()??"DEFAULT_LIMITS",channelDigest:base.channelDigest,monthlyAed:base.monthlyAed,pausedAt:sourcing.pausedAt.toISOString(),pauseVersion:String(sourcing.version)+":"+sourcing.updatedAt.toISOString(),waitingSalesIntake:r.mode==="AUTHORIZE"&&r.waitingSalesIntake===true&&p.allowFirstContactTriage===true,waitingDuringPause:true};
 const exact=!!receipt&&receipt.value===JSON.stringify(meta)&&!!await tx.auditLog.findFirst({where:{organizationId:org,actorId:actor.id,action:"procurement.paused_sales_reading_authorized",entityType:"Organization",entityId:org,metaJson:receipt.value},select:{id:true}});
 return {status:exact?"READY" as const:"AUTHORIZE" as const,meta,oldValue:receipt?.value??null,stamp:sha(["paused-sales-reading",org,meta,receipt?.value??null])};
}

/** Preview contains only the narrow choice being shown. Never provision on GET. */
export async function pausedSalesReadingPreview(actor:Actor){
 if(actor.role!=="OWNER"||!actor.id||!actor.organizationId)return null;
 return runWithTenant({organizationId:actor.organizationId,userId:actor.id,source:"session"},async()=>{
  const c=await db.$transaction(tx=>pausedCandidate(tx,actor));
  return c?{status:c.status,stamp:c.stamp,mailbox:c.meta.mailbox,pausedAt:c.meta.pausedAt,monthlyAed:c.meta.monthlyAed,waitingSalesIntake:c.meta.waitingSalesIntake}:null;
 });
}

/** Independently recorded, current-pause-bound data permission. Reading the receipt
 * confers NO authority to unpause, search, email, price, order, or approve. A
 * trusted native worker still validates its case and exact Sales source/grants,
 * processing budget, and allowed tool list at every step. */
export async function readVerifiedPausedSalesConsent(tx:Tx,organizationId:string){
 const stored=await tx.appSetting.findFirst({where:{organizationId,key:PAUSED},select:{value:true}});
 const m=object(stored?.value??null);
 if(m?.version!==1||m.mode!=="SALES_READ_AND_EXTRACT_ONLY"||typeof m.actorId!=="string"||!m.actorId)return null;
 const c=await pausedCandidate(tx,{id:m.actorId,organizationId,role:"OWNER"});
 if(c?.status!=="READY"||c.oldValue!==stored!.value)return null;
 return {actorId:c.meta.actorId,mailbox:c.meta.mailbox,policyDigest:c.meta.policyDigest,pausedAt:c.meta.pausedAt,consentDigest:sha(c.meta),waitingSalesIntake:c.meta.waitingSalesIntake,waitingDuringPause:c.meta.waitingDuringPause};
}
export const readVerifiedPausedReadingConsent=readVerifiedPausedSalesConsent;

export async function provisionPausedSalesReading(actor:Actor,requestedStamp:string,confirmed:boolean){
 if(actor.role!=="OWNER"||!actor.id||!actor.organizationId||!confirmed||!/^[a-f0-9]{64}$/.test(requestedStamp))return "DENIED" as const;
 return runWithTenant({organizationId:actor.organizationId,userId:actor.id,source:"session"},()=>db.$transaction(async tx=>{
  const org=actor.organizationId;
  await tx.$queryRaw`SELECT "id" FROM "Organization" WHERE "id"=${org} FOR UPDATE`;
  await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id"=${actor.id} AND "organizationId"=${org} FOR UPDATE`;
  await tx.$queryRaw`SELECT "id" FROM "MailboxConnection" WHERE "organizationId"=${org} FOR UPDATE`;
  await tx.$queryRaw`SELECT "key" FROM "AppSetting" WHERE "organizationId"=${org} AND "key" IN (${POLICY}, ${CONSENT}, ${LIMITS}, ${PAUSED}) FOR UPDATE`;
  await tx.$queryRaw`SELECT "organizationId" FROM "SourcingPolicy" WHERE "organizationId"=${org} FOR UPDATE`;
  const c=await pausedCandidate(tx,actor);
  if(!c)return "DENIED" as const;
  if(c.status==="READY")return "READY" as const;
  if(c.stamp!==requestedStamp)return "CHANGED" as const;
  const value=JSON.stringify(c.meta);
  const count=c.oldValue===null?await tx.appSetting.createMany({data:[{organizationId:org,key:PAUSED,value}],skipDuplicates:true}):await tx.appSetting.updateMany({where:{organizationId:org,key:PAUSED,value:c.oldValue},data:{value}});
  if(count.count!==1)throw Error("PAUSED_READING_CONCURRENT_CHANGE");
  await tx.auditLog.create({data:{organizationId:org,actorId:actor.id,actorLabel:"owner",action:"procurement.paused_sales_reading_authorized",entityType:"Organization",entityId:org,metaJson:value}});
  return "READY" as const;
 },{isolationLevel:"Serializable"})).catch(()=> "CHANGED" as const);
}

export async function revokePausedSalesReading(actor:Actor){
 if(actor.role!=="OWNER"||!actor.id||!actor.organizationId)return false;
 return runWithTenant({organizationId:actor.organizationId,userId:actor.id,source:"session"},()=>db.$transaction(async tx=>{
  const org=actor.organizationId;
  await tx.$queryRaw`SELECT "id" FROM "Organization" WHERE "id"=${org} FOR UPDATE`;
  await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id"=${actor.id} AND "organizationId"=${org} FOR UPDATE`;
  if(!await tx.user.findFirst({where:{organizationId:org,id:actor.id,role:"OWNER",isActive:true},select:{id:true}}))return false;
  const removed=await tx.appSetting.deleteMany({where:{organizationId:org,key:PAUSED}});
  if(removed.count)await tx.auditLog.create({data:{organizationId:org,actorId:actor.id,actorLabel:"owner",action:"procurement.paused_sales_reading_revoked",entityType:"Organization",entityId:org}});
  return true;
 },{isolationLevel:"Serializable"})).catch(()=>false);
}
