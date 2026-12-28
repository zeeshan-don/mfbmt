import {nativeIntakeEnabled} from "./defaultIntakePolicy";
import {SOURCE_FIRST_BASIS,sourceFirstPlanCoverage} from "./sourceFirstCoverage";
import {createHash,randomUUID} from "node:crypto";
import {z} from "zod";
import type {Prisma,PrismaClient} from "@prisma/client";
import type {PlanPayload} from "../unattended/planning";
import {parseJson} from "../json";
import {supplierOutreachAddress,hasOfficialOutreachContact} from "../unattended/outreachShortlist";
import {knownManufacturerLabels,mandatoryLineManufacturer,supplierCoversManufacturer,declaredSupplierBrands} from "../unattended/manufacturerEligibility";

type Tx=Prisma.TransactionClient;
const email=z.string().email().max(254).regex(/^[a-z0-9._%+-]+@[a-z0-9.-]+$/);
const kind=z.enum(["RFQ_INITIAL","NEGOTIATION","REMINDER"]);
const identifier=z.string().min(1).max(180);
const digest=z.string().regex(/^[a-f0-9]{64}$/);
const hash=(v:unknown)=>createHash("sha256").update(JSON.stringify(v)).digest("hex");
export const STANDING_OUTREACH_POLICY_KEY="procurement.verified-outreach.v1";
// Explicit until-revoked grants use a sentinel only for existing expiry arithmetic. Case grants are still short-lived.
export const UNTIL_REVOKED_EXPIRY="9999-12-31T00:00:00.000Z";
export const standingOutreachPolicySchema=z.object({
 preliminaryOptions:z.boolean().optional(),preliminaryReminder:z.literal(true).optional(),enabled:z.boolean(),generation:z.string().uuid(),mailboxConnectionId:identifier,mailboxAddress:email,
 kinds:z.array(kind).min(1).max(3),reminderDelayHours:z.number().int().min(1).max(12).optional(),maxRecipientsPerEnquiry:z.number().int().min(1).max(12),
 maxSendsPerEnquiry:z.number().int().min(1).max(48),maxSendsPerDay:z.number().int().min(1).max(1000),
 issuedAt:z.string().datetime(),expiresAt:z.string().datetime(),approvedBy:identifier,untilRevoked:z.literal(true).optional(),
}).strict().refine(p=>new Set(p.kinds).size===p.kinds.length&&p.kinds.includes("RFQ_INITIAL")&&(!p.preliminaryReminder||p.preliminaryOptions===true&&p.kinds.includes("REMINDER"))&&(p.kinds.includes("REMINDER")===(p.reminderDelayHours!==undefined))&&p.maxSendsPerEnquiry>=p.maxRecipientsPerEnquiry&&p.maxSendsPerDay>=p.maxSendsPerEnquiry&&Date.parse(p.expiresAt)>Date.parse(p.issuedAt)&&(p.untilRevoked===true?p.expiresAt===UNTIL_REVOKED_EXPIRY:Date.parse(p.expiresAt)-Date.parse(p.issuedAt)<=30*86400000));
const grantSchema=z.object({
 id:z.string().regex(/^durable:[a-f0-9-]{36}$/),organizationId:identifier,enquiryId:identifier,generation:z.string().uuid(),
 sourceId:identifier,sourceVersion:digest,planDigest:digest,planPayloadHash:digest,policyVersion:z.number().int(),
 mailboxConnectionId:identifier,sender:email,kinds:z.array(kind).min(1).max(3),expires:z.string().datetime(),
 recipients:z.array(z.object({supplierId:identifier,address:email,lineIds:z.array(identifier).min(1).max(50),proofs:z.array(z.object({lineId:identifier,evidenceId:identifier,digest:digest,observed:z.number().int()}).strict()).min(1).max(50)}).strict()).min(1).max(12),
}).strict();
type Grant=z.infer<typeof grantSchema>;
const key=(e:string)=>"procurement.verified-outreach.case.v1:"+hash(e);
const negotiationKey=(e:string,r:string)=>"procurement.verified-outreach.negotiation.v1:"+hash([e,r]);
const claimKey=(id:string)=>"procurement.verified-outreach.claim.v1:"+hash(id);
const countKey=(e:string)=>"procurement.verified-outreach.count.v1:"+hash(e);
const dayKey=(d:string)=>"procurement.verified-outreach.day.v1:"+d;
const countSchema=z.number().int().min(0).max(1000000);
export const durableOutreachPermittedEnvironment=()=>process.env.NODE_ENV!=="test"&&process.env.ARGUS_TRANSPORT==="live"&&nativeIntakeEnabled()&&process.env.ARGUS_RESPONSES_ENABLED==="1"&&process.env.ARGUS_RESPONSES_OUTREACH_GRANT===undefined&&!process.env.ARGUS_CONTROLLED_MAIL_ROUTE;
export const isDurableOutreachGrant=(id:string)=>id.startsWith("durable:");
async function read(c:Pick<Tx,"appSetting">,org:string,k:string){return (await c.appSetting.findFirst({where:{organizationId:org,key:k},select:{value:true}}))?.value??null}
async function activePolicy(c:Tx,org:string,k:string,now=new Date(),recording=false){
 if(!durableOutreachPermittedEnvironment()&&!recording||org.startsWith("argus-mailtrial-"))return null;
 const p=standingOutreachPolicySchema.safeParse(parseJson(await read(c,org,STANDING_OUTREACH_POLICY_KEY),null));
 if(!p.success||!p.data.enabled||!p.data.kinds.some(x=>x===k)||Date.parse(p.data.issuedAt)>+now||Date.parse(p.data.expiresAt)<=+now)return null;
 const f=parseJson<{enabled?:boolean;processor?:string;allowNonbindingRfq?:boolean;allowProcurementText?:boolean;procurementMailbox?:string;agentFirst?:{enabled?:boolean;maxCalls?:number;maxUsd?:number}}>(await read(c,org,"procurement.agent.v1"),{});
 const [box,policy,owner]=await Promise.all([
 c.mailboxConnection.findFirst({where:{id:p.data.mailboxConnectionId,organizationId:org,role:"PROCUREMENT",status:"CONNECTED",address:{equals:p.data.mailboxAddress,mode:"insensitive"}},select:{id:true}}),
 c.sourcingPolicy.findFirst({where:{organizationId:org}}),
 c.user.findFirst({where:{organizationId:org,id:p.data.approvedBy,role:"OWNER",isActive:true},select:{id:true}}),
 ]);
 if(!f.enabled||f.processor!=="OPENAI_RESPONSES"||!f.allowNonbindingRfq||f.procurementMailbox?.toLowerCase()!==p.data.mailboxAddress||f.agentFirst?.enabled!==true||!Number.isInteger(f.agentFirst.maxCalls)||!(f.agentFirst.maxCalls!>=1&&f.agentFirst.maxCalls!<=96)||!(typeof f.agentFirst.maxUsd==="number"&&f.agentFirst.maxUsd>0&&f.agentFirst.maxUsd<=1000)||!box||!owner||policy?.commercialWorkflow!=="OWNER_APPROVAL"||!policy.outreachEnabled||policy.pausedAt||policy.sourcingMode!=="LEGACY_ENQUIRY"||(k==="NEGOTIATION"&&(!f.allowProcurementText||!policy.followUpEnabled||!policy.negotiationEnabled))||(k==="REMINDER"&&(!f.allowProcurementText||!policy.followUpEnabled||p.data.reminderDelayHours===undefined)))return null;
 if(p.data.untilRevoked===true){
  const grant=p.data;
  const audits=await c.auditLog.findMany({where:{organizationId:org,actorId:grant.approvedBy,action:"procurement.verified_outreach_authorized",entityType:"AppSetting",entityId:STANDING_OUTREACH_POLICY_KEY,metaJson:{contains:grant.generation}},select:{metaJson:true},take:2});
  const expected={generation:grant.generation,untilRevoked:true,issuedAt:grant.issuedAt,kinds:grant.kinds,preliminaryOptions:grant.preliminaryOptions,preliminaryReminder:grant.preliminaryReminder,reminderDelayHours:grant.reminderDelayHours,mailboxConnectionId:grant.mailboxConnectionId,mailboxAddress:grant.mailboxAddress,expiresAt:grant.expiresAt,maxRecipientsPerEnquiry:grant.maxRecipientsPerEnquiry,maxSendsPerEnquiry:grant.maxSendsPerEnquiry,maxSendsPerDay:grant.maxSendsPerDay};
  const audit=audits.length===1?parseJson<Record<string,unknown>>(audits[0].metaJson,{}):null;
  if(!audit||Object.entries(expected).some(([k,v])=>JSON.stringify(audit[k])!==JSON.stringify(v)))return null;
 }
 return {policy:p.data,policyVersion:policy.version};
}
export function preliminaryRecordingEnvironment(){
 if(process.env.NODE_ENV!=="test"||process.env.ARGUS_TRANSPORT!=="recording"||!process.env.NODE_OPTIONS?.includes("integration-net-fence"))return false;
 try{const url=new URL(process.env.DATABASE_URL??"");return url.hostname==="127.0.0.1"&&/test/i.test(url.pathname);}catch{return false;}
}
export async function activePreliminaryPolicy(c:Tx,org:string){
 const p=await activePolicy(c,org,"RFQ_INITIAL",new Date(),preliminaryRecordingEnvironment());
 return p?.policy.preliminaryOptions===true?p:null;
}
/** Explicit owner-audited reminder authority. Negotiation consent alone is
 * deliberately insufficient, including in the strict local recording gate. */
export async function activeReminderPolicy(c:Tx,org:string){
 const p=await activePolicy(c,org,"REMINDER",new Date(),preliminaryRecordingEnvironment());if(!p||p.policy.reminderDelayHours===undefined)return null;
 const policy=p.policy,delayHours=policy.reminderDelayHours;if(delayHours===undefined)return null;
 const audits=await c.auditLog.findMany({where:{organizationId:org,actorId:policy.approvedBy,action:"procurement.verified_outreach_authorized",entityType:"AppSetting",entityId:STANDING_OUTREACH_POLICY_KEY,metaJson:{contains:policy.generation}},select:{metaJson:true},take:2});
 if(audits.length!==1)return null;
 const expected={generation:policy.generation,kinds:policy.kinds,preliminaryReminder:policy.preliminaryReminder,reminderDelayHours:policy.reminderDelayHours,mailboxConnectionId:policy.mailboxConnectionId,expiresAt:policy.expiresAt,maxRecipientsPerEnquiry:policy.maxRecipientsPerEnquiry,maxSendsPerEnquiry:policy.maxSendsPerEnquiry,maxSendsPerDay:policy.maxSendsPerDay};
 const audit=parseJson<Record<string,unknown>>(audits[0].metaJson,{});if(Object.entries(expected).some(([k,v])=>JSON.stringify(audit[k])!==JSON.stringify(v)))return null;
 return {...p,delayHours};
}
export async function preliminaryQuotaAvailable(c:Tx,org:string,enquiryId:string,p:z.infer<typeof standingOutreachPolicySchema>,n:number){
 return Number.isSafeInteger(n)&&n>0&&await readCount(c,org,countKey(enquiryId))+n<=p.maxSendsPerEnquiry&&await readCount(c,org,dayKey(new Date().toISOString().slice(0,10)))+n<=p.maxSendsPerDay;
}
export async function durablePlanningScope(c:Tx,org:string,enquiryId:string,k:string,recipient?:string,sender?:string|null){
 if(k!=="RFQ_INITIAL")return null;
 const p=await activePolicy(c,org,k);
 if(!p||(recipient!==undefined&&!email.safeParse(recipient).success)||(sender!==undefined&&sender!==p.policy.mailboxAddress))return null;
 const owner=parseJson<{version?:string}>(await read(c,org,"procurement.case.v2:"+enquiryId),{});
 return digest.safeParse(owner.version).success?"standing:"+p.policy.generation:null;
}
const planStamp=(p:PlanPayload)=>hash([p.policyVersion,p.lines.map(l=>[l.enquiryItemId,l.description,l.quantity,l.unit,l.fromStock,l.toSource,[...l.supplierIds].sort(),...(l.sourceFirstDemandDigest!==undefined?[SOURCE_FIRST_BASIS,l.sourceFirstDemandDigest]:[])]),p.suppliers.map(s=>[s.supplierId,s.supplierEmail,s.lines.map(l=>l.enquiryItemId).sort()])]);
function planRecipients(p:PlanPayload){
 const result=p.suppliers.map(s=>({supplierId:s.supplierId,address:s.supplierEmail,lineIds:s.lines.map(l=>l.enquiryItemId).sort()}));
 if(new Set(result.map(r=>r.address)).size!==result.length||new Set(result.map(r=>r.supplierId)).size!==result.length||p.lines.some(l=>l.toSource>0&&(l.supplierIds.length<1||l.supplierIds.length>3||new Set(l.supplierIds).size!==l.supplierIds.length||l.supplierIds.some(id=>!result.some(r=>r.supplierId===id&&r.lineIds.includes(l.enquiryItemId)))))||result.some(r=>new Set(r.lineIds).size!==r.lineIds.length||r.lineIds.some(id=>!p.lines.some(l=>l.enquiryItemId===id&&l.toSource>0&&l.supplierIds.includes(r.supplierId)))))throw Error("DURABLE_OUTREACH_PLAN_INCOMPLETE");
 return result;
}
async function sourceStillCurrent(c:Tx,g:Pick<Grant,"organizationId"|"enquiryId"|"sourceId"|"sourceVersion">){
 const owner=parseJson<{version?:string}>(await read(c,g.organizationId,"procurement.case.v2:"+g.enquiryId),{});
 if(owner.version!==g.sourceVersion)return false;
 const s=await (await import("./responsesAgent")).caseRequestSource(c,g.organizationId,{enquiryId:g.enquiryId,jobId:"",workerId:"",attempt:0});
 return s.version===g.sourceVersion&&s.data?.sourceId===g.sourceId&&s.data.allowNonbindingRfq&&s.data.triage==="DEMAND";
}
async function recipientStillCurrent(c:Tx,g:Grant,r:Grant["recipients"][number],fresh=true){
 const row=await c.supplier.findFirst({where:{organizationId:g.organizationId,id:r.supplierId,status:{in:["ACTIVE","UNVERIFIED"]},doNotContact:false,bouncedAt:null,isDemo:false},select:{name:true,notes:true,email:true,website:true,domain:true,identityStatus:true,brands:true,contacts:{select:{email:true},orderBy:{isPrimary:"desc"}}}});
 if(!row||/sample|test only|do not use/i.test(row.name+" "+(row.notes??""))||supplierOutreachAddress(row.email,row.contacts)!==r.address)return false;
 if(await c.excludedContact.findFirst({where:{organizationId:g.organizationId,identifier:{in:[r.address,...[row.email,...row.contacts.map(x=>x.email)].filter((x):x is string=>typeof x==="string").map(x=>x.trim().toLowerCase())]}},select:{id:true}}))return false;
 // Manufacturer segregation is re-verified at grant issue and at every send claim.
 if(declaredSupplierBrands(row.brands).length){const labels=await knownManufacturerLabels(c);
  for(const lineId of new Set(r.proofs.map(p=>p.lineId))){const line=await c.enquiryItem.findFirst({where:{id:lineId,organizationId:g.organizationId,enquiryId:g.enquiryId},select:{brand:true,industrialSpecJson:true,description:true,matchedStockJson:true}});if(!line||!supplierCoversManufacturer(row.brands,await mandatoryLineManufacturer(c,line,labels)))return false;}}
 for(const proof of r.proofs){
  const evidence=await c.sourcingCandidateEvidence.findFirst({where:{id:proof.evidenceId,organizationId:g.organizationId,enquiryId:g.enquiryId,enquiryItemId:proof.lineId,supplierId:r.supplierId,qualified:true}});
  if(!evidence||evidence.createdAt.getTime()!==proof.observed||createHash("sha256").update(evidence.evidenceJson).digest("hex")!==proof.digest||(fresh&&(Date.now()-proof.observed<0||Date.now()-proof.observed>=48*3600000)))return false;
  if(evidence.source==="SEARCH"){
   const detail=parseJson<{sourceUrl?:unknown;contactProvenance?:Parameters<typeof hasOfficialOutreachContact>[0]["contact"]}>(evidence.evidenceJson,{});
   if(!hasOfficialOutreachContact({supplierWebsite:row.website,supplierDomain:row.domain,email:r.address,capabilityUrl:detail.sourceUrl,contact:detail.contactProvenance}))return false;
  }
  if(evidence.source==="MANUAL_EVIDENCE"&&row.identityStatus!=="VERIFIED")return false;
 }
 return true;
}
/** Only called by the locked, revalidated native shortlist freeze callback. */
export async function issueDurableOutreachGrant(c:Tx,a:{organizationId:string;enquiryId:string;jobId:string;workerId:string;attempt:number;sourceId:string;sourceVersion:string;planDigest:string;plan:PlanPayload;senderAddress:string|null}){
 const org=a.organizationId,now=new Date(),p=await activePolicy(c,org,"RFQ_INITIAL",now);
 if(!p||a.senderAddress!==p.policy.mailboxAddress||a.plan.policyVersion!==p.policyVersion||!await sourceStillCurrent(c,a)||!await sourceFirstPlanCoverage(c,{org:a.organizationId,enquiryId:a.enquiryId,sourceId:a.sourceId,sourceVersion:a.sourceVersion},a.plan.lines))throw Error("DURABLE_OUTREACH_SCOPE_CHANGED");
 if(!await c.backgroundJob.findFirst({where:{id:a.jobId,organizationId:org,status:"PROCESSING",lockedBy:a.workerId,attempts:a.attempt,leaseExpiresAt:{gt:now}},select:{id:true}}))throw Error("DURABLE_OUTREACH_LEASE_REQUIRED");
 const enq=await c.enquiry.findFirst({where:{id:a.enquiryId,organizationId:org,archivedAt:null,isDemo:false,status:{notIn:["CLOSED","REJECTED","IGNORED","APPROVED","QUOTED","AWAITING_APPROVAL"]}},select:{responseDeadline:true}});
 if(!enq)throw Error("DURABLE_OUTREACH_ENQUIRY_CHANGED");
 const expires=new Date(Math.min(Date.parse(p.policy.expiresAt),now.getTime()+86400000,enq.responseDeadline?.getTime()??Infinity));
 if(expires<=now)throw Error("DURABLE_OUTREACH_EXPIRED");
  const base=planRecipients(a.plan);
 const decision=parseJson<{sourceVersion?:string;choice?:{lines:Array<{lineId:string;choices:Array<{candidateId:string;evidenceId:string}>}>};decisionDigest?:string}>(await read(c,org,"procurement.case.shortlist.v1:"+hash([org,a.enquiryId,a.sourceVersion])),{});
 if(!decision.choice||decision.sourceVersion!==a.sourceVersion||decision.decisionDigest!==hash([org,a.enquiryId,a.sourceVersion,decision.choice]))throw Error("DURABLE_OUTREACH_SHORTLIST_REQUIRED");
 const recipients=await Promise.all(base.map(async r=>({...r,proofs:await Promise.all(r.lineIds.map(async lineId=>{
  const choice=decision.choice!.lines.find(x=>x.lineId===lineId)?.choices.find(x=>x.candidateId===hash([org,a.enquiryId,a.sourceVersion,lineId,r.supplierId]));
  if(!choice)throw Error("DURABLE_OUTREACH_EVIDENCE_REQUIRED");
  const e=await c.sourcingCandidateEvidence.findFirst({where:{id:choice.evidenceId,organizationId:org,enquiryId:a.enquiryId,enquiryItemId:lineId,supplierId:r.supplierId,qualified:true}});
  if(!e)throw Error("DURABLE_OUTREACH_EVIDENCE_REQUIRED");
  return {lineId,evidenceId:e.id,digest:createHash("sha256").update(e.evidenceJson).digest("hex"),observed:e.createdAt.getTime()};
 }))})));
 if(!recipients.length||recipients.length>p.policy.maxRecipientsPerEnquiry)throw Error("DURABLE_OUTREACH_RECIPIENT_CAP");
 const preliminary=await(await import("./nativePreliminaryOptions")).existingPreliminaryRecipients(c,org,a.enquiryId);if(new Set([...preliminary.map(x=>x.address),...recipients.map(x=>x.address)]).size>p.policy.maxRecipientsPerEnquiry||recipients.some(r=>r.lineIds.some(l=>new Set([...preliminary.filter(x=>x.lineIds.includes(l)).map(x=>x.supplierId),...recipients.filter(x=>x.lineIds.includes(l)).map(x=>x.supplierId)]).size>3)))throw Error("DURABLE_OUTREACH_RECIPIENT_CAP");
 const g=grantSchema.parse({id:"durable:"+randomUUID(),organizationId:org,enquiryId:a.enquiryId,generation:p.policy.generation,sourceId:a.sourceId,sourceVersion:a.sourceVersion,planDigest:a.planDigest,planPayloadHash:planStamp(a.plan),policyVersion:p.policyVersion,mailboxConnectionId:p.policy.mailboxConnectionId,sender:p.policy.mailboxAddress,kinds:p.policy.kinds,expires:expires.toISOString(),recipients});
 for(const r of g.recipients)if(!await recipientStillCurrent(c,g,r))throw Error("DURABLE_OUTREACH_RECIPIENT_CHANGED");
 const prior=await read(c,org,key(a.enquiryId));
 if(prior!==null){const old=grantSchema.safeParse(parseJson(prior,null));if(!old.success||Date.parse(old.data.expires)<=+now||Date.parse(old.data.expires)>+expires||hash({...old.data,id:"",expires:""})!==hash({...g,id:"",expires:""}))throw Error("DURABLE_OUTREACH_ALREADY_PINNED");return old.data.id}
 await c.appSetting.create({data:{organizationId:org,key:key(a.enquiryId),value:JSON.stringify(g)}});
 return g.id;
}
async function activeGrant(c:Tx,org:string,enquiryId:string,k:string,recipient?:string,sender?:string|null){
 const p=await activePolicy(c,org,k);
 const renewed=k==="NEGOTIATION"&&recipient?await read(c,org,negotiationKey(enquiryId,recipient)):null;
 const g=grantSchema.safeParse(parseJson(renewed??await read(c,org,key(enquiryId)),null));
 if(!p||!g.success)return null;
 const v=g.data,now=new Date();
 if(v.organizationId!==org||v.enquiryId!==enquiryId||v.generation!==p.policy.generation||v.policyVersion!==p.policyVersion||v.mailboxConnectionId!==p.policy.mailboxConnectionId||v.sender!==p.policy.mailboxAddress||!v.kinds.some(x=>x===k)||Date.parse(v.expires)<=+now||Date.parse(v.expires)>Math.min(Date.parse(p.policy.expiresAt),now.getTime()+86400000)||v.recipients.length>p.policy.maxRecipientsPerEnquiry||(sender!==undefined&&sender!==v.sender)||!await sourceStillCurrent(c,v))return null;
 const enq=await c.enquiry.findFirst({where:{id:enquiryId,organizationId:org,archivedAt:null,isDemo:false,status:{notIn:["CLOSED","REJECTED","IGNORED","APPROVED","QUOTED","AWAITING_APPROVAL"]}},select:{responseDeadline:true}});
 if(!enq||enq.responseDeadline&&(enq.responseDeadline<=now||Date.parse(v.expires)>+enq.responseDeadline))return null;
 const plan=await c.sourcingOutreachPlan.findFirst({where:{organizationId:org,enquiryId,status:"FROZEN"},select:{planJson:true}});
 const q=parseJson<PlanPayload|null>(plan?.planJson??null,null);
 if(!q||planStamp(q)!==v.planPayloadHash||!await sourceFirstPlanCoverage(c,{org:v.organizationId,enquiryId:v.enquiryId,sourceId:v.sourceId,sourceVersion:v.sourceVersion},q.lines,k==="RFQ_INITIAL"?900000:null))return null;
 if(recipient!==undefined){const r=v.recipients.find(x=>x.address===recipient);if(!r||!await recipientStillCurrent(c,v,r,k==="RFQ_INITIAL"))return null}
 return {grant:v,policy:p.policy};
}
export async function currentDurableOutreachGrant(c:Tx,org:string,enquiryId:string,k:string,recipient?:string,sender?:string|null){return (await activeGrant(c,org,enquiryId,k,recipient,sender))?.grant.id??null}
export async function currentDurableReminderScope(c:Tx,org:string,enquiryId:string,recipient:string,sender:string){
 const p=await activeGrant(c,org,enquiryId,"REMINDER",recipient,sender);
 return p?{id:p.grant.id,expires:p.grant.expires}:null;
}
async function readCount(c:Tx,org:string,k:string){
 const raw=await read(c,org,k);return raw===null?0:countSchema.parse(parseJson(raw,null));
}
async function write(c:Tx,org:string,key:string,value:unknown){const json=JSON.stringify(value);await c.appSetting.upsert({where:{organizationId_key:{organizationId:org,key}},create:{organizationId:org,key,value:json},update:{value:json}})}
/** Atomic quota reservation before any provider side effect. Never refund or re-use a claim, including unknown outcomes. */
export async function claimDurableOutreachSend(c:Pick<PrismaClient,"$transaction">,a:{org:string;enquiryId:string;grantId:string;kind:string;recipient:string;sender:string|null;operation:string;subject?:string;body?:string;providerThreadId?:string|null;inReplyTo?:string|null;references?:string|null}):Promise<boolean>{
 const options=await import("./nativePreliminaryOptions"),preliminary=options.isPreliminaryGrantId(a.grantId),reminder=a.kind==="REMINDER";
 const reminders=reminder?await import("./nativeSupplierReminder"):null,recordedReminder=reminders?.isRecordedReminderGrant(a.grantId)===true;
 if(!preliminary&&!isDurableOutreachGrant(a.grantId)&&!recordedReminder||!durableOutreachPermittedEnvironment()&&!((preliminary||recordedReminder)&&preliminaryRecordingEnvironment()))return false;
 return c.$transaction(async tx=>{
  const locked=await tx.$queryRaw<Array<{key:string}>>`SELECT "key" FROM "AppSetting" WHERE "organizationId"=${a.org} AND "key"=${STANDING_OUTREACH_POLICY_KEY} FOR UPDATE`;
  if(!locked.length)return false;
  const checked=reminder?await reminders!.validateNativeReminderDispatch(tx,a):preliminary&&a.kind==="CLARIFICATION"?await options.validatePreliminaryDispatch(tx,a):preliminary?null:await activeGrant(tx,a.org,a.enquiryId,a.kind,a.recipient,a.sender);
  if(!checked||checked.grant.id!==a.grantId)return false;
  if(!preliminary&&!reminder){
  const normal=checked as NonNullable<Awaited<ReturnType<typeof activeGrant>>>;
  const m=await tx.sourcingMessage.findFirst({where:{id:a.operation,organizationId:a.org,enquiryId:a.enquiryId,kind:a.kind,status:"SENDING",recipient:a.recipient,senderAddress:a.sender,mailboxRole:"PROCUREMENT"},select:{id:true,threadId:true,decisionJson:true}});
  if(!m?.threadId||parseJson<{responsesOutreachGrant?:string}>(m.decisionJson,{}).responsesOutreachGrant!==a.grantId)return false;
  if(a.kind==="NEGOTIATION"&&parseJson<{nativeClarification?:unknown}>(m.decisionJson,{}).nativeClarification){
   await(await import("../commercial/enquiryLock")).lockCommercialEnquiry(tx,a.enquiryId);
   if(!await(await import("./nativeSupplierClarification")).validateNativeSupplierClarificationDispatch(tx,a))return false;
  }
  const r=normal.grant.recipients.find(x=>x.address===a.recipient)!;
  const thread=await tx.supplierThread.findFirst({where:{id:m.threadId,organizationId:a.org,enquiryId:a.enquiryId,supplierId:r.supplierId,supplierEmail:r.address},select:{id:true,firstSentAt:true,providerMessageId:true,lines:{where:{state:{not:"REMOVED"}},select:{enquiryItemId:true}}}});
  if(!thread||thread.lines.length!==r.lineIds.length||thread.lines.some(l=>!r.lineIds.includes(l.enquiryItemId)))return false;
  if(a.kind==="NEGOTIATION"&&(!thread.firstSentAt||!thread.providerMessageId||!await tx.sourcingMessage.findFirst({where:{organizationId:a.org,enquiryId:a.enquiryId,threadId:thread.id,kind:"RFQ_INITIAL",status:"SENT",recipient:a.recipient,providerMessageId:{not:null},outboundMessageId:{not:null}},select:{id:true}})))return false;
  }
  const today=new Date().toISOString().slice(0,10),ck=countKey(a.enquiryId),dk=dayKey(today),op=claimKey(a.operation);
  if(await read(tx,a.org,op)!==null)return false;
  const [caseCount,dailyCount]=await Promise.all([readCount(tx,a.org,ck),readCount(tx,a.org,dk)]);
  if(caseCount>=checked.policy.maxSendsPerEnquiry||dailyCount>=checked.policy.maxSendsPerDay)return false;
  await write(tx,a.org,ck,caseCount+1);await write(tx,a.org,dk,dailyCount+1);
  await tx.appSetting.create({data:{organizationId:a.org,key:op,value:JSON.stringify({grantId:a.grantId,enquiryId:a.enquiryId,kind:a.kind,operation:a.operation,day:today})}});
  return true;
 });
}




/** A delayed verified reply may renew negotiation only, never initial RFQ. */
type NegotiationRenewalScope={org:string;enquiryId:string;threadId:string;requestId:string;eventId:string;jobId:string;workerId:string;attempt:number;recipient:string;senderAddress:string|null};
async function validatedNegotiationRenewal(c:Tx,a:NegotiationRenewalScope){
 const now=new Date(),p=await activePolicy(c,a.org,"NEGOTIATION",now);
 const old=grantSchema.safeParse(parseJson(await read(c,a.org,key(a.enquiryId)),null));
 if(!p||!old.success)return null;
 const g=old.data,r=g.recipients.find(x=>x.address===a.recipient);
 if(!r||g.organizationId!==a.org||g.enquiryId!==a.enquiryId||g.sender!==a.senderAddress||g.sender!==p.policy.mailboxAddress||g.mailboxConnectionId!==p.policy.mailboxConnectionId||g.generation!==p.policy.generation||g.policyVersion!==p.policyVersion||!g.kinds.includes("NEGOTIATION")||!await sourceStillCurrent(c,g)||!await recipientStillCurrent(c,g,r,false))return null;
 const lease=await c.backgroundJob.findFirst({where:{id:a.jobId,organizationId:a.org,status:"PROCESSING",lockedBy:a.workerId,attempts:a.attempt,leaseExpiresAt:{gt:now}},select:{id:true}});
 const enq=await c.enquiry.findFirst({where:{id:a.enquiryId,organizationId:a.org,archivedAt:null,isDemo:false,status:{notIn:["CLOSED","REJECTED","IGNORED","APPROVED","QUOTED","AWAITING_APPROVAL"]}},select:{responseDeadline:true}});
 const plan=await c.sourcingOutreachPlan.findFirst({where:{organizationId:a.org,enquiryId:a.enquiryId,status:"FROZEN"},select:{planJson:true}});
 const current=parseJson<PlanPayload|null>(plan?.planJson??null,null);
 if(!lease||!enq||!current||planStamp(current)!==g.planPayloadHash||!await sourceFirstPlanCoverage(c,{org:g.organizationId,enquiryId:g.enquiryId,sourceId:g.sourceId,sourceVersion:g.sourceVersion},current.lines,null))return null;
 const thread=await c.supplierThread.findFirst({where:{id:a.threadId,organizationId:a.org,enquiryId:a.enquiryId,supplierId:r.supplierId,supplierEmail:a.recipient},select:{id:true,providerMessageId:true,providerThreadId:true,firstSentAt:true}});
 const initial=await c.sourcingMessage.findFirst({where:{id:a.requestId,organizationId:a.org,enquiryId:a.enquiryId,threadId:a.threadId,kind:"RFQ_INITIAL",status:"SENT",recipient:a.recipient,senderAddress:a.senderAddress,providerMessageId:{not:null},providerThreadId:{not:null},outboundMessageId:{not:null}},select:{id:true,decisionJson:true,providerMessageId:true,providerThreadId:true,sentAt:true}});
 const reply=await c.sourcingMessage.findFirst({where:{id:a.eventId,organizationId:a.org,enquiryId:a.enquiryId,threadId:a.threadId,kind:"PROCUREMENT_AGENT_REPLY",status:"RECEIVED",recipient:a.recipient},select:{decisionJson:true,receivedAt:true}});
 const d=parseJson<{responsesOutreachGrant?:string;providerSimulated?:boolean}>(initial?.decisionJson??null,{});
 if(!thread?.firstSentAt||!initial?.sentAt||!reply?.receivedAt||reply.receivedAt<initial.sentAt||reply.receivedAt>now||d.responsesOutreachGrant!==g.id||d.providerSimulated!==false||parseJson<{requestId?:string}>(reply.decisionJson,{}).requestId!==initial.id||thread.providerThreadId!==initial.providerThreadId)return null;
 // Prior unresolved attempts are not silently resurrected or re-pinned.
 if(await c.sourcingMessage.findFirst({where:{organizationId:a.org,enquiryId:a.enquiryId,threadId:a.threadId,kind:"NEGOTIATION",status:{in:["QUEUED","SENDING","UNCERTAIN","FAILED_SAFE"]}},select:{id:true}}))return null;
 const expires=new Date(Math.min(Date.parse(p.policy.expiresAt),now.getTime()+86400000,enq.responseDeadline?.getTime()??Infinity));
 if(expires<=now)return null;
 return {g,r,expires};
}
/** Read-only admission; never pins or renews authority. */
export async function canRenewDurableNegotiationGrant(c:Tx,a:NegotiationRenewalScope){return !!await validatedNegotiationRenewal(c,a);}
export async function renewDurableNegotiationGrant(c:Tx,a:NegotiationRenewalScope):Promise<string|null>{
 const v=await validatedNegotiationRenewal(c,a);if(!v)return null;const {g,r,expires}=v;
 const existing=await activeGrant(c,a.org,a.enquiryId,"NEGOTIATION",a.recipient,a.senderAddress);
 if(existing)return existing.grant.id;
 const next=grantSchema.parse({...g,id:"durable:"+randomUUID(),kinds:["NEGOTIATION"],recipients:[r],expires:expires.toISOString()});
 await write(c,a.org,negotiationKey(a.enquiryId,a.recipient),next);
 return next.id;
}


