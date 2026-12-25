import "server-only";
import {randomUUID} from "node:crypto";
import {z} from "zod";
import {db} from "../db";
import {runWithTenant} from "../tenant";
import {parseJson} from "../json";
import {STANDING_OUTREACH_POLICY_KEY,standingOutreachPolicySchema} from "./durableOutreachGrant";

type OwnerActor={id:string;organizationId:string;role:string};
const integer=(min:number,max:number)=>z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().min(min).max(max));
const enableInput=z.object({
 mailboxConnectionId:z.string().min(1).max(180),
 maxRecipientsPerEnquiry:integer(1,12),
 maxSendsPerEnquiry:integer(1,48),
 maxSendsPerDay:integer(1,1000),
 validDays:integer(1,30),
 confirm:z.literal("yes"),
 preliminaryOptions:z.enum(["yes","no"]),negotiation:z.enum(["yes","no"])
}).strict().refine(v=>v.maxSendsPerEnquiry>=v.maxRecipientsPerEnquiry&&v.maxSendsPerDay>=v.maxSendsPerEnquiry);
const agent=z.object({enabled:z.literal(true),processor:z.literal("OPENAI_RESPONSES"),allowNonbindingRfq:z.literal(true),allowProcurementText:z.boolean().optional(),procurementMailbox:z.string().email(),agentFirst:z.object({enabled:z.literal(true),maxCalls:z.number().int().min(1).max(96),maxUsd:z.number().positive().max(1000)}).passthrough()}).passthrough();
const text=(f:FormData,k:string)=>{const v=f.getAll(k);return v.length===1&&typeof v[0]==="string"?v[0]:undefined;};
const config=z.object({sendingEnabled:z.literal(true),grantedScopes:z.array(z.string()),accountEmail:z.string().optional()}).passthrough();

export async function setVerifiedOutreachPolicy(actor:OwnerActor,form:FormData){
 if(actor.role!=="OWNER"||!actor.id||!actor.organizationId)return {ok:false as const,reason:"OWNER_REQUIRED"};
 // The browser never chooses a tenant. Reject even a supplied contradictory ID.
 if(form.has("organizationId")&&text(form,"organizationId")!==actor.organizationId)return {ok:false as const,reason:"INVALID_TENANT"};
 const mode=text(form,"mode");if(mode!=="enable"&&mode!=="revoke")return {ok:false as const,reason:"INVALID_INPUT"};
 const p=mode==="enable"?enableInput.safeParse({mailboxConnectionId:text(form,"mailboxConnectionId"),maxRecipientsPerEnquiry:text(form,"maxRecipientsPerEnquiry"),maxSendsPerEnquiry:text(form,"maxSendsPerEnquiry"),maxSendsPerDay:text(form,"maxSendsPerDay"),validDays:text(form,"validDays"),confirm:text(form,"confirm"),preliminaryOptions:form.has("preliminaryOptions")?text(form,"preliminaryOptions"):"no",negotiation:form.has("negotiation")?text(form,"negotiation"):"no"}):null;
 if(mode==="enable"&&!p?.success)return {ok:false as const,reason:"INVALID_INPUT"};
 const org=actor.organizationId;
 return runWithTenant({organizationId:org,userId:actor.id,source:"session"},()=>db.$transaction(async tx=>{
  // Serialize owner authorization changes and recheck active workspace/owner
  // after locking the exact tenant and owner rows. Concurrent role revocation
  // cannot race a stale owner check. Dispatch independently rechecks policy.
  await tx.$queryRaw`SELECT "id" FROM "Organization" WHERE "id"=${org} FOR UPDATE`;
  await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id"=${actor.id} AND "organizationId"=${org} FOR UPDATE`;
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
  if(!ready.success||ready.data.procurementMailbox.trim().toLowerCase()!==address||(v.negotiation==="yes"&&!ready.data.allowProcurementText))return {ok:false as const,reason:"NATIVE_PROCUREMENT_POLICY_REQUIRED"};
  const kinds:Array<"RFQ_INITIAL"|"NEGOTIATION">=v.negotiation==="yes"?["RFQ_INITIAL","NEGOTIATION"]:["RFQ_INITIAL"];
  const next=standingOutreachPolicySchema.safeParse({enabled:true,generation,mailboxConnectionId:box.id,mailboxAddress:address,kinds,preliminaryOptions:v.preliminaryOptions==="yes",maxRecipientsPerEnquiry:v.maxRecipientsPerEnquiry,maxSendsPerEnquiry:v.maxSendsPerEnquiry,maxSendsPerDay:v.maxSendsPerDay,issuedAt:now.toISOString(),expiresAt:new Date(now.getTime()+v.validDays*86400000).toISOString(),approvedBy:owner.id});
  if(!next.success)return {ok:false as const,reason:"INVALID_INPUT"};
  await tx.appSetting.upsert({where,create:{organizationId:org,key,value:JSON.stringify(next.data)},update:{value:JSON.stringify(next.data)}});
  await tx.auditLog.create({data:{organizationId:org,actorId:owner.id,actorLabel:"Owner",action:"procurement.verified_outreach_authorized",entityType:"AppSetting",entityId:key,metaJson:JSON.stringify({generation,kinds,preliminaryOptions:v.preliminaryOptions==="yes",mailboxConnectionId:box.id,expiresAt:next.data.expiresAt,maxRecipientsPerEnquiry:v.maxRecipientsPerEnquiry,maxSendsPerEnquiry:v.maxSendsPerEnquiry,maxSendsPerDay:v.maxSendsPerDay,agentCaseUsdLimit:ready.data.agentFirst.maxUsd})}});
  return {ok:true as const,enabled:true};
 }));
}