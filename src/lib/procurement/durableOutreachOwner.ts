import "server-only";
import {randomUUID} from "node:crypto";
import {z} from "zod";
import {db} from "../db";
import {runWithTenant} from "../tenant";
import {parseJson} from "../json";
import {STANDING_OUTREACH_POLICY_KEY,standingOutreachPolicySchema,UNTIL_REVOKED_EXPIRY} from "./durableOutreachGrant";
import {readVerifiedNativeBusinessConsent} from "./existingTenantIntakePolicy";
import {readEffectiveNativePolicy} from "./nativeCommercialConsent";
import {readMailboxSetupState} from "../onboarding/readiness";

type OwnerActor={id:string;organizationId:string;role:string};
const integer=(min:number,max:number)=>z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().min(min).max(max));
const enableInput=z.object({
 mailboxConnectionId:z.string().min(1).max(180),
 maxRecipientsPerEnquiry:integer(1,12),
 maxSendsPerEnquiry:integer(1,48),
 maxSendsPerDay:integer(1,1000),
 validDays:integer(1,30),duration:z.enum(["fixed","until-revoked"]),
 confirm:z.literal("yes"),
 preliminaryOptions:z.enum(["yes","no"]),preliminaryReminder:z.enum(["yes","no"]),negotiation:z.enum(["yes","no"]),reminder:z.enum(["yes","no"]),reminderDelayHours:integer(1,12).optional(),activateSupplierAutomation:z.enum(["yes","no"])
}).strict().refine(v=>v.maxSendsPerEnquiry>=v.maxRecipientsPerEnquiry&&v.maxSendsPerDay>=v.maxSendsPerEnquiry&&(v.preliminaryReminder!=="yes"||v.preliminaryOptions==="yes"&&v.reminder==="yes")&&(v.reminder==="yes")===(v.reminderDelayHours!==undefined));
const agent=z.object({enabled:z.literal(true),processor:z.literal("OPENAI_RESPONSES"),allowNonbindingRfq:z.literal(true),allowProcurementText:z.boolean().optional(),procurementMailbox:z.string().email(),agentFirst:z.object({enabled:z.literal(true),maxCalls:z.number().int().min(1).max(96),maxUsd:z.number().positive().max(1000)}).passthrough()}).passthrough();
const text=(f:FormData,k:string)=>{const v=f.getAll(k);return v.length===1&&typeof v[0]==="string"?v[0]:undefined;};
const config=z.object({sendingEnabled:z.literal(true),grantedScopes:z.array(z.string()),accountEmail:z.string().optional()}).passthrough();

// Read-only setup status, not delivery authority. Actual sends still independently
// revalidate the current standing policy, case grant, source evidence, and recipient.
export async function nativeSupplierOutreachSetup(actor:OwnerActor){
 if(actor.role!=="OWNER"||!actor.id||!actor.organizationId)return {status:"NEEDS_AUTHORIZATION" as const};
 return runWithTenant({organizationId:actor.organizationId,userId:actor.id,source:"session"},()=>db.$transaction(async tx=>{
  const org=actor.organizationId,[owner,reading,policy,setting]=await Promise.all([
   tx.user.findFirst({where:{organizationId:org,id:actor.id,role:"OWNER",isActive:true},select:{id:true}}),readVerifiedNativeBusinessConsent(tx,org),tx.sourcingPolicy.findFirst({where:{organizationId:org}}),tx.appSetting.findFirst({where:{organizationId:org,key:STANDING_OUTREACH_POLICY_KEY},select:{value:true}})
  ]);
  if(!owner||!reading||!policy||policy.commercialWorkflow!=="OWNER_APPROVAL"||policy.sourcingMode!=="LEGACY_ENQUIRY")return {status:"NEEDS_AUTHORIZATION" as const};
  if(policy.pausedAt)return {status:"PAUSED" as const};
  const grant=standingOutreachPolicySchema.safeParse(parseJson(setting?.value??"",null)),now=Date.now();
  if(!policy.outreachEnabled||!grant.success||!grant.data.enabled||grant.data.mailboxAddress!==reading.procurement||Date.parse(grant.data.issuedAt)>now||Date.parse(grant.data.expiresAt)<=now||!grant.data.kinds.includes("RFQ_INITIAL"))return {status:"NEEDS_AUTHORIZATION" as const};
  const g=grant.data,[box,grantOwner,audits]=await Promise.all([tx.mailboxConnection.findFirst({where:{organizationId:org,id:g.mailboxConnectionId,role:"PROCUREMENT",address:g.mailboxAddress}}),tx.user.findFirst({where:{organizationId:org,id:g.approvedBy,role:"OWNER",isActive:true},select:{id:true}}),tx.auditLog.findMany({where:{organizationId:org,actorId:g.approvedBy,action:"procurement.verified_outreach_authorized",entityType:"AppSetting",entityId:STANDING_OUTREACH_POLICY_KEY,metaJson:{contains:g.generation}},select:{metaJson:true},take:2})]);
  const audit=audits.length===1?parseJson<Record<string,unknown>>(audits[0].metaJson??"",{}):null;
  if(!box||!grantOwner||!audit||audit.generation!==g.generation||JSON.stringify(audit.kinds)!==JSON.stringify(g.kinds)||audit.mailboxConnectionId!==g.mailboxConnectionId||audit.expiresAt!==g.expiresAt||audit.maxRecipientsPerEnquiry!==g.maxRecipientsPerEnquiry||audit.maxSendsPerEnquiry!==g.maxSendsPerEnquiry||audit.maxSendsPerDay!==g.maxSendsPerDay||audit.reminderDelayHours!==g.reminderDelayHours||audit.preliminaryReminder!==g.preliminaryReminder||g.untilRevoked===true&&(audit.untilRevoked!==true||audit.issuedAt!==g.issuedAt||audit.mailboxAddress!==g.mailboxAddress||audit.preliminaryOptions!==g.preliminaryOptions)||!(await readMailboxSetupState(box)).sendingEnabled)return {status:"NEEDS_AUTHORIZATION" as const};
  const effective=g.kinds.includes("NEGOTIATION")?await readEffectiveNativePolicy(tx,org):null;
  return {status:"AUTHORIZED" as const,negotiation:g.kinds.includes("NEGOTIATION")&&policy.followUpEnabled&&policy.negotiationEnabled&&policy.maxNegotiationRounds>0&&effective?.allowCommercialData===true&&!!effective?.negotiationWindow,reminderDelayHours:g.kinds.includes("REMINDER")&&policy.followUpEnabled?g.reminderDelayHours??null:null,expiresAt:g.expiresAt,untilRevoked:g.untilRevoked===true};
 }));
}

export async function setVerifiedOutreachPolicy(actor:OwnerActor,form:FormData){
 if(actor.role!=="OWNER"||!actor.id||!actor.organizationId)return {ok:false as const,reason:"OWNER_REQUIRED"};
 // The browser never chooses a tenant. Reject even a supplied contradictory ID.
 if(form.has("organizationId")&&text(form,"organizationId")!==actor.organizationId)return {ok:false as const,reason:"INVALID_TENANT"};
 const mode=text(form,"mode");if(mode!=="enable"&&mode!=="revoke")return {ok:false as const,reason:"INVALID_INPUT"};
 const reminder=form.has("reminder")?text(form,"reminder"):"no";
 const p=mode==="enable"?enableInput.safeParse({mailboxConnectionId:text(form,"mailboxConnectionId"),maxRecipientsPerEnquiry:text(form,"maxRecipientsPerEnquiry"),maxSendsPerEnquiry:text(form,"maxSendsPerEnquiry"),maxSendsPerDay:text(form,"maxSendsPerDay"),validDays:text(form,"validDays"),duration:form.has("duration")?text(form,"duration"):"fixed",confirm:text(form,"confirm"),preliminaryOptions:form.has("preliminaryOptions")?text(form,"preliminaryOptions"):"no",preliminaryReminder:form.has("preliminaryReminder")?text(form,"preliminaryReminder"):"no",negotiation:form.has("negotiation")?text(form,"negotiation"):"no",reminder,...(reminder==="yes"?{reminderDelayHours:text(form,"reminderDelayHours")}:{}),activateSupplierAutomation:form.has("activateSupplierAutomation")?text(form,"activateSupplierAutomation"):"no"}):null;
 if(mode==="enable"&&!p?.success)return {ok:false as const,reason:"INVALID_INPUT"};
 const org=actor.organizationId;
 return runWithTenant({organizationId:org,userId:actor.id,source:"session"},()=>db.$transaction(async tx=>{
  // Serialize owner authorization changes and recheck active workspace/owner
  // after locking the exact tenant and owner rows. Concurrent role revocation
  // cannot race a stale owner check. Dispatch independently rechecks policy.
  await tx.$queryRaw`SELECT "id" FROM "Organization" WHERE "id"=${org} FOR UPDATE`;
  await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id"=${actor.id} AND "organizationId"=${org} FOR UPDATE`;
  await tx.$queryRaw`SELECT "id" FROM "MailboxConnection" WHERE "organizationId"=${org} ORDER BY "id" FOR UPDATE`;
  await tx.$queryRaw`SELECT "organizationId" FROM "SourcingPolicy" WHERE "organizationId"=${org} FOR UPDATE`;
  await tx.$queryRaw`SELECT "key" FROM "AppSetting" WHERE "organizationId"=${org} AND "key" IN ('procurement.agent.v1','procurement.reading-consent.v1','procurement.commercial-consent.v1','commercial.limits',${STANDING_OUTREACH_POLICY_KEY}) ORDER BY "key" FOR UPDATE`;
  const workspace=await tx.organization.findUnique({where:{id:org},select:{status:true}});
  const owner=await tx.user.findFirst({where:{id:actor.id,organizationId:org,role:"OWNER",isActive:true},select:{id:true}});
  if(!owner||workspace?.status!=="ACTIVE")return {ok:false as const,reason:"OWNER_REQUIRED"};
  const key=STANDING_OUTREACH_POLICY_KEY,where={organizationId_key:{organizationId:org,key}},previous=await tx.appSetting.findUnique({where,select:{value:true}});
  const old=standingOutreachPolicySchema.safeParse(parseJson(previous?.value??"",null)),now=new Date(),generation=randomUUID();
  if(mode==="revoke"){
   if(old.success){
    const next={...old.data,enabled:false,generation,approvedBy:owner.id};
    await tx.appSetting.update({where,data:{value:JSON.stringify(next)}});
   }else if(previous)await tx.appSetting.deleteMany({where:{organizationId:org,key}});
   await tx.auditLog.create({data:{organizationId:org,actorId:owner.id,actorLabel:"Owner",action:"procurement.verified_outreach_revoked",entityType:"AppSetting",entityId:key,metaJson:JSON.stringify({generation,previousGeneration:old.success?old.data.generation:null})}});
   return {ok:true as const,enabled:false};
  }
  if(!p?.success)return {ok:false as const,reason:"INVALID_INPUT"};
  const v=p.data;
  const box=await tx.mailboxConnection.findFirst({where:{id:v.mailboxConnectionId,organizationId:org,role:"PROCUREMENT",status:"CONNECTED",provider:{in:["GMAIL","MICROSOFT365"]}},select:{id:true,address:true,provider:true,configJson:true}});
  if(!box)return {ok:false as const,reason:"PROCUREMENT_MAILBOX_REQUIRED"};
  const address=box.address.trim().toLowerCase(),cfg=config.safeParse(parseJson(box.configJson,null));
  if(!cfg.success||!z.string().email().safeParse(address).success||
     (box.provider==="GMAIL"&&(!cfg.data.grantedScopes.includes("https://www.googleapis.com/auth/gmail.send")||cfg.data.accountEmail?.trim().toLowerCase()!==address))||
     (box.provider==="MICROSOFT365"&&(!cfg.data.grantedScopes.includes("Mail.Send")||(cfg.data.accountEmail&&cfg.data.accountEmail.trim().toLowerCase()!==address))))return {ok:false as const,reason:"PROCUREMENT_SEND_CONSENT_REQUIRED"};
  const initial=await tx.appSetting.findUnique({where:{organizationId_key:{organizationId:org,key:"procurement.agent.v1"}},select:{value:true}});
  const ready=agent.safeParse(parseJson(initial?.value??"",null));
  if(!ready.success||ready.data.procurementMailbox.trim().toLowerCase()!==address||((v.negotiation==="yes"||v.reminder==="yes")&&!ready.data.allowProcurementText))return {ok:false as const,reason:"NATIVE_PROCUREMENT_POLICY_REQUIRED"};
  const kinds:Array<"RFQ_INITIAL"|"NEGOTIATION"|"REMINDER">=["RFQ_INITIAL",...(v.negotiation==="yes"?["NEGOTIATION" as const]:[]),...(v.reminder==="yes"?["REMINDER" as const]:[])];
  const next=standingOutreachPolicySchema.safeParse({enabled:true,generation,mailboxConnectionId:box.id,mailboxAddress:address,kinds,preliminaryOptions:v.preliminaryOptions==="yes",...(v.preliminaryReminder==="yes"?{preliminaryReminder:true as const}:{}),...(v.reminder==="yes"?{reminderDelayHours:v.reminderDelayHours}:{}),maxRecipientsPerEnquiry:v.maxRecipientsPerEnquiry,maxSendsPerEnquiry:v.maxSendsPerEnquiry,maxSendsPerDay:v.maxSendsPerDay,issuedAt:now.toISOString(),expiresAt:v.duration==="until-revoked"?UNTIL_REVOKED_EXPIRY:new Date(now.getTime()+v.validDays*86400000).toISOString(),...(v.duration==="until-revoked"?{untilRevoked:true as const}:{}),approvedBy:owner.id});
  if(!next.success)return {ok:false as const,reason:"INVALID_INPUT"};
  let activatedPolicyVersion:number|null=null;
  if(v.activateSupplierAutomation==="yes"){
   const current=await tx.sourcingPolicy.findFirst({where:{organizationId:org}}),reading=await readVerifiedNativeBusinessConsent(tx,org);
   if(!current||current.commercialWorkflow!=="OWNER_APPROVAL"||current.sourcingMode!=="LEGACY_ENQUIRY"||!reading||reading.procurement!==address)return {ok:false as const,reason:"NATIVE_PROCUREMENT_POLICY_REQUIRED"};
   // A company pause never becomes a sending grant, even if the owner submitted
   // a new standing permission. The owner must separately end the exact pause.
   if(current.pausedAt)return {ok:false as const,reason:"AUTOMATION_PAUSED"};
   const negotiate=v.negotiation==="yes";
   if(negotiate){
    const effective=await readEffectiveNativePolicy(tx,org),w=effective?.negotiationWindow;
    const window=z.object({startHour:z.number().int().min(0).max(23),endHour:z.number().int().min(1).max(24),minIntervalMinutes:z.number().int().min(1).max(43200),maximumAgeHours:z.number().int().min(1).max(168)}).strict().refine(x=>x.startHour<x.endHour).safeParse(w);
    if(!window.success||effective?.allowCommercialData!==true||current.maxNegotiationRounds<0||current.maxNegotiationRounds>5)return {ok:false as const,reason:"NEGOTIATION_TERMS_REQUIRED"};
   }
   const updated=await tx.sourcingPolicy.updateMany({where:{organizationId:org,id:current.id,version:current.version,updatedAt:current.updatedAt,pausedAt:null},data:{outreachEnabled:true,...(negotiate||v.reminder==="yes"?{followUpEnabled:true}:{}),...(negotiate?{negotiationEnabled:true,maxNegotiationRounds:Math.max(1,current.maxNegotiationRounds)}:{}),version:{increment:1},updatedById:owner.id}});
   if(updated.count!==1)throw Error("OUTREACH_POLICY_CHANGED");
   activatedPolicyVersion=current.version+1;
  }
  await tx.appSetting.upsert({where,create:{organizationId:org,key,value:JSON.stringify(next.data)},update:{value:JSON.stringify(next.data)}});
  await tx.auditLog.create({data:{organizationId:org,actorId:owner.id,actorLabel:"Owner",action:"procurement.verified_outreach_authorized",entityType:"AppSetting",entityId:key,metaJson:JSON.stringify({generation,kinds,preliminaryOptions:v.preliminaryOptions==="yes",...(v.preliminaryReminder==="yes"?{preliminaryReminder:true as const}:{}),...(v.reminder==="yes"?{reminderDelayHours:v.reminderDelayHours}:{}),mailboxConnectionId:box.id,expiresAt:next.data.expiresAt,...(next.data.untilRevoked===true?{untilRevoked:true,issuedAt:next.data.issuedAt,mailboxAddress:address}:{}),maxRecipientsPerEnquiry:v.maxRecipientsPerEnquiry,maxSendsPerEnquiry:v.maxSendsPerEnquiry,maxSendsPerDay:v.maxSendsPerDay,agentCaseUsdLimit:ready.data.agentFirst.maxUsd,activatedPolicyVersion})}});
  return {ok:true as const,enabled:true};
 },{isolationLevel:"Serializable"}));
}
