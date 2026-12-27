import {Prisma,type EnquiryItem} from "@prisma/client";
import {createHash} from "node:crypto";
import {z} from "zod";
import {db,rawDb} from "../db";
import {runWithTenant,requireTenantId} from "../tenant";
import {lockCommercialEnquiry} from "../commercial/enquiryLock";
import {parseJson} from "../json";
import {enqueueJob,type JobScope} from "../workflow/jobs";
import {caseRequestSource,decodeExistingResponsesState} from "./responsesAgent";
import {caseOriginalGrantKey} from "./caseOriginalEvidence";
import {nativeIntakeEnabled} from "./defaultIntakePolicy";
import {nativeModelPreflight} from "./modelReadiness";
import {nativeSourcingEnabled} from "../automation/nativeSourcingControl";
import {activePreliminaryPolicy} from "./durableOutreachGrant";
import {eligiblePreliminaryRow,preliminaryPublicProvider} from "./preliminaryPublicResearch";
import {getOrgLimits} from "../limits";
import {readAttachment,keyBelongsToOrganization} from "../storage";
import type {Memory} from "./caseActions";

type Tx=Prisma.TransactionClient;
const sha=(x:unknown)=>createHash("sha256").update(JSON.stringify(x)).digest("hex");
const id=z.string().regex(/^[A-Za-z0-9_.:-]{1,180}$/),digest=z.string().regex(/^[a-f0-9]{64}$/);
const ownerKey=(id:string)=>"procurement.case.v2:"+id;
const machineKey=(id:string)=>"procurement.agent.run.v1:"+id;
const recoveryKey=(id:string)=>"procurement.preliminary.waiting-recovery.v1:"+id;
const progress="Unified procurement case: WAITING";
const allowedStatuses=["NEW","EXTRACTING","NEEDS_REVIEW","READY","SOURCING"];
const markerShape=z.object({v:z.literal(1),sourceId:id,sourceVersion:digest,priorJobId:id,recoveryJobId:id,createdAt:z.string().datetime(),rows:z.array(z.object({id,sourceDigest:digest,observedAt:z.string().datetime()}).strict()).min(1).max(20)}).strict();
type Marker=z.infer<typeof markerShape>;
type RecoveryRow=Pick<EnquiryItem,"id"|"sourceKey"|"description"|"quantity"|"unit"|"extractedJson"|"matchedStockJson">;
const rowSourceDigest=(row:RecoveryRow)=>sha([row.id,row.sourceKey,row.description,row.quantity,row.unit,row.extractedJson]);
const setting=(c:Tx,organizationId:string,key:string)=>c.appSetting.findUnique({where:{organizationId_key:{organizationId,key}},select:{value:true}});
const readiness=()=>{
 const codes=nativeModelPreflight("planner");
 if(!nativeIntakeEnabled())codes.push("NATIVE_INTAKE_DISABLED");
 if(!preliminaryPublicProvider())codes.push("PRELIMINARY_PROVIDER_UNAVAILABLE");
 return codes;
};
const enabled=()=>readiness().length===0;
// Short, source-independent diagnostic: no identifiers, attachments, content,
// environment values or credentials are emitted when a candidate is held.
const deferred=(code:string)=>{console.warn("[worker] preliminary public waiting recovery guard:",code);return false;};

/** Recovery never changes source rows or inventory evidence. The current leased
 * agent frame must offer only exact inventory rereads until the original
 * affected rows have fresh, same-version observations after this recovery. */
export async function preliminaryWaitingRecoveryProgress(c:Tx,org:string,enquiryId:string,src:{sourceId:string;sourceVersion:string},rows:RecoveryRow[],memory:Memory){
 const saved=await setting(c,org,recoveryKey(enquiryId));if(!saved)return null;
 const parsed=markerShape.safeParse(parseJson(saved.value,null));
 if(!parsed.success)return {invalid:true,pendingLineIds:[] as string[]};
 const m=parsed.data;if(m.sourceId!==src.sourceId||m.sourceVersion!==src.sourceVersion)return null;
 // No successful public tool existed when the marker was created; a later
 // successful same-source public observation completes this one-time recovery.
 if(memory.history.some(h=>h.event===m.sourceId&&h.version===m.sourceVersion&&h.action==="research_public_supplier_leads"&&h.ok))return null;
 const byId=new Map(rows.map(r=>[r.id,r])),pending:string[]=[];
 if(new Set(m.rows.map(r=>r.id)).size!==m.rows.length||Date.parse(m.createdAt)>Date.now())return {invalid:true,pendingLineIds:[]};
 for(const prior of m.rows){
  const r=byId.get(prior.id);if(!r||rowSourceDigest(r)!==prior.sourceDigest)return {invalid:true,pendingLineIds:[]};
  const v=parseJson<{engine?:string;sourceVersion?:string;coverage?:{checkedAt?:string;status?:string}}>(r.matchedStockJson,{}),at=Date.parse(v.coverage?.checkedAt??"");
  if(v.engine!=="RESPONSES"||v.sourceVersion!==src.sourceVersion||!Number.isFinite(at)||at>Date.now()||!["UNKNOWN","CONFIRMED_SHORT","CONFIRMED_PARTIAL","CONFIRMED_COVERED"].includes(v.coverage?.status??""))return {invalid:true,pendingLineIds:[]};
  if(at<=Date.parse(prior.observedAt)||at<Date.parse(m.createdAt))pending.push(prior.id);
 }
 return {invalid:false,pendingLineIds:pending};
}

/** One deployment-managed wake, only for an exact previous no-effect native
 * WAITING case whose actual preliminary public tool was unconfigured. A later
 * provider failure, safety hold, archive, different source, old outbound
 * effect, conflicting lease, or changed authority is not recoverable here. */
export async function recoverPreliminaryPublicWaitingCases(scope?:JobScope){
 if(scope&&!scope.types.includes("EXTRACT_ENQUIRY"))return 0;
 const candidates=await rawDb.$queryRaw<{id:string;organizationId:string}[]>`
  SELECT e."id",e."organizationId" FROM "Enquiry" e
  JOIN "Organization" o ON o."id"=e."organizationId" AND o."status"='ACTIVE'
  JOIN "AppSetting" a ON a."organizationId"=e."organizationId" AND a."key"='procurement.case.v2:'||e."id"
  WHERE e."archivedAt" IS NULL AND e."isDemo"=false AND e."requiresReview"=false AND e."publicRef" LIKE 'CASE-%'
   AND e."status" IN ('NEW','EXTRACTING','NEEDS_REVIEW','READY','SOURCING')
   AND a."value" LIKE '%"last":"WAITING"%' AND a."value" LIKE '%"code":"PUBLIC_SEARCH_NOT_CONFIGURED"%'
   ${scope?Prisma.sql`AND e."organizationId"=${scope.organizationId}`:Prisma.empty}
   AND NOT EXISTS(SELECT 1 FROM "AppSetting" r WHERE r."organizationId"=e."organizationId" AND r."key"='procurement.preliminary.waiting-recovery.v1:'||e."id")
   AND NOT EXISTS(SELECT 1 FROM "SourcingMessage" m WHERE m."organizationId"=e."organizationId" AND m."enquiryId"=e."id")
  ORDER BY a."updatedAt" ASC,e."id" ASC LIMIT 40`;
 const codes=readiness();if(codes.length){if(candidates.length)deferred(codes.join(","));return 0;}
 let created=0;
 for(const candidate of candidates){
  if(created>=2)break;
  const org=candidate.organizationId,enquiryId=candidate.id;
  try{
   const recovered=await runWithTenant({organizationId:org,source:"job"},()=>db.$transaction(async c=>recoverOne(c,org,enquiryId),{isolationLevel:"Serializable",timeout:20000}));
   if(recovered)created++;
  }catch(error){console.warn("[worker] preliminary public waiting recovery deferred",error instanceof Error?error.name:"UNKNOWN");}
 }
 return created;
}
async function recoverOne(c:Tx,org:string,enquiryId:string){
 if(!enabled()||await requireTenantId()!==org)return false;
 await lockCommercialEnquiry(c,enquiryId);
 await c.$queryRaw`SELECT "id" FROM "Organization" WHERE "id"=${org} FOR UPDATE`;
 await c.$queryRaw`SELECT "organizationId" FROM "SourcingPolicy" WHERE "organizationId"=${org} FOR UPDATE`;
 await c.$queryRaw`SELECT "key" FROM "AppSetting" WHERE "organizationId"=${org} AND "key" IN ('procurement.agent.v1','procurement.reading-consent.v1','procurement.verified-outreach.v1','commercial.limits') ORDER BY "key" FOR UPDATE`;
 const company=await c.organization.findUnique({where:{id:org},select:{status:true,inventoryMode:true}}),enquiry=await c.enquiry.findFirst({where:{organizationId:org,id:enquiryId,archivedAt:null,isDemo:false,requiresReview:false,publicRef:{startsWith:"CASE-"},classification:"RFQ",status:{in:allowedStatuses}},select:{id:true,publicRef:true,status:true,responseDeadline:true}});
 if(company?.status!=="ACTIVE"||!enquiry||enquiry.responseDeadline&&enquiry.responseDeadline<=new Date()||await setting(c,org,recoveryKey(enquiryId))||!await nativeSourcingEnabled(c,org)||!await activePreliminaryPolicy(c,org)||!(await getOrgLimits()).webSearchEnabled)return deferred("TENANT_OR_PRELIMINARY_AUTHORITY");
 const [own,run,policy]=await Promise.all([setting(c,org,ownerKey(enquiryId)),setting(c,org,machineKey(enquiryId)),setting(c,org,"procurement.agent.v1")]);
 const m=parseJson<Memory|null>(own?.value??null,null),s=decodeExistingResponsesState(run?.value),p=parseJson<{agentFirst?:{enabled?:boolean;maxCalls?:number}}>(policy?.value??null,{}),cap=p.agentFirst?.maxCalls;
 if(!own||!run||!m||!s||m.last!=="WAITING"||!digest.safeParse(m.version).success||!digest.safeParse(m.lastProof).success||!id.safeParse(m.lastWake).success||m.claim||m.pending||m.restore||m.held||m.eventFingerprint||m.modelRateLimit||!Number.isSafeInteger(m.revision)||m.revision<0||!Number.isSafeInteger(m.calls)||m.calls<0||!Number.isFinite(m.charge)||m.charge<0||!Array.isArray(m.history)||!p.agentFirst?.enabled||!Number.isSafeInteger(cap)||m.calls>=cap!||s.sourceVersion!==m.version||!s.read||!s.demand||!s.stock||s.remainingInputs!==0||s.uncheckedRows!==0||s.sourceAccountingUnverified||s.rfq||s.rfqReceipt||s.ranked||s.pricedStock||s.pendingStockDraft||s.boundStockDraft||s.probe||s.retryTools||s.nextAt&&(!Number.isFinite(Date.parse(s.nextAt))||Date.parse(s.nextAt)>Date.now()))return deferred("CASE_MEMORY_OR_ACTIVE_WORK");
 const requestCap=process.env.ARGUS_RESPONSES_MAX_CALLS;const maxCalls=requestCap&&/^\d+$/.test(requestCap)?Math.max(1,Math.min(96,Number(requestCap))):24;if(s.calls>=maxCalls)return deferred("REQUEST_CALL_LIMIT");
 const source=await caseRequestSource(c,org,{enquiryId,jobId:"",workerId:"",attempt:0});
 if(!source.data||source.version!==m.version||source.data.triage!=="DEMAND"||!source.data.allowPublicResearch||!source.data.allowNonbindingRfq||!source.data.sourcingResearchEnabled||source.data.readOnlyHeldReplay||source.data.repairResearchOnly||source.data.headerContentOnly||source.data.layoutContentOnly)return deferred("SOURCE_OR_READING_AUTHORITY");
 const src=source.data,history=m.history.filter(x=>x.event===src.sourceId&&x.version===src.sourceVersion&&x.action==="research_public_supplier_leads"),failed=history.at(-1);
 if(!failed||failed.ok||failed.code!=="PUBLIC_SEARCH_NOT_CONFIGURED"||history.some(x=>x.ok)||!Array.isArray(failed.targetLines)||failed.targetLines.length<1||failed.targetLines.length>20||new Set(failed.targetLines).size!==failed.targetLines.length||failed.targetLines.some(v=>!id.safeParse(v).success))return deferred("HISTORICAL_TARGET_SCOPE");
 const prior=await c.backgroundJob.findFirst({where:{id:m.lastWake!,organizationId:org,type:"EXTRACT_ENQUIRY",status:"COMPLETED",progress,lockedBy:null,leaseExpiresAt:null,lastError:null},select:{id:true,payloadJson:true}});
 if(!prior||parseJson<{enquiryId?:string}>(prior.payloadJson,{}).enquiryId!==enquiryId)return deferred("PRIOR_WAITING_JOB_SCOPE");
 if(src.attachments.length){
  const grant=await setting(c,org,caseOriginalGrantKey(src.sourceId));
  const g=parseJson<{processor?:string;sourceVersion?:string;attachments?:{id?:string;sha256?:string;scope?:string}[]}>(grant?.value??null,{});
  if(!grant||g.processor!=="OPENAI_RESPONSES"||g.sourceVersion!==src.sourceVersion||!g.attachments||src.attachments.some(a=>s.boundMedia?.[a.id]!==a.sha256||!g.attachments!.some(x=>x.id===a.id&&x.sha256===a.sha256&&x.scope==="CURRENT_ENQUIRY_ORIGINAL_WITH_EMBEDDED_DATA")))return deferred("ORIGINAL_GRANT_OR_DIGEST");
  const originals=await c.attachment.findMany({where:{organizationId:org,messageId:src.sourceId},select:{id:true,storagePath:true,sizeBytes:true,sha256:true}});
  if(originals.length!==src.attachments.length||originals.length>6||originals.reduce((sum,f)=>sum+f.sizeBytes,0)>4*1024*1024)return deferred("ORIGINAL_ATTACHMENT_SCOPE");
  for(const f of originals){
   if(keyBelongsToOrganization(f.storagePath,org).ownership!=="owned"||!src.attachments.some(a=>a.id===f.id&&a.sha256===f.sha256&&a.bytes===f.sizeBytes))return deferred("ORIGINAL_ATTACHMENT_OWNERSHIP");
   try{const bytes=await readAttachment(f.storagePath);if(bytes.length!==f.sizeBytes||createHash("sha256").update(bytes).digest("hex")!==f.sha256)return deferred("ORIGINAL_BYTES_DIGEST_CHANGED");}catch{return deferred("ORIGINAL_STORAGE_UNAVAILABLE");}
  }
 }
 const rows=await c.enquiryItem.findMany({where:{organizationId:org,enquiryId,retiredAt:null},orderBy:{id:"asc"},take:51});
 if(!rows.length||rows.length>50||rows.some(r=>!r.sourceKey?.startsWith("responses:"+src.sourceId+":")||parseJson<{sourceVersion?:string;sourceId?:string}>(r.extractedJson,{}).sourceVersion!==src.sourceVersion||parseJson<{sourceId?:string}>(r.extractedJson,{}).sourceId!==src.sourceId||r.reviewStatus==="REJECTED"))return deferred("CURRENT_SOURCE_ROWS_CHANGED");
 const targets=rows.filter(r=>failed.targetLines!.includes(r.id));if(targets.length!==failed.targetLines.length)return deferred("AFFECTED_ROW_SCOPE_CHANGED");
 const observations:Marker["rows"]=[];
 for(const r of targets){const old=parseJson<{coverage?:{checkedAt?:string}}>(r.matchedStockJson,{}).coverage?.checkedAt??"",at=Date.parse(old);
  // The old observation only establishes that this is a historically eligible
  // preliminary row. It is never presented as current; it must be refreshed.
  if(!Number.isFinite(at)||at>Date.now()||!eligiblePreliminaryRow(r,org,enquiryId,src,company.inventoryMode,at))return deferred("HISTORICAL_PRELIMINARY_ROW_UNVERIFIED");
  observations.push({id:r.id,sourceDigest:rowSourceDigest(r),observedAt:new Date(at).toISOString()});
 }
 const ids=rows.map(r=>r.id),w={organizationId:org,enquiryId};
 const effects=await Promise.all([
  c.backgroundJob.count({where:{organizationId:org,id:{not:prior.id},payloadJson:{contains:enquiryId},status:{notIn:["COMPLETED","FAILED","CANCELLED","PARKED"]}}}),
  c.sourcingMessage.count({where:w}),c.outboundMessage.count({where:{organizationId:org,relatedId:{in:[enquiryId,src.sourceId,...ids]}}}),
  c.supplierThread.count({where:w}),c.sourcingOutreachPlan.count({where:w}),c.sourcingAllocationPlan.count({where:w}),c.sourcingDemand.count({where:w}),c.sourcingBatchLineAllocation.count({where:w}),
  c.sourcingCandidateEvidence.count({where:w}),c.researchCostReservation.count({where:w}),c.researchRun.count({where:w}),c.searchSession.count({where:{organizationId:org,enquiryItemId:{in:ids}}}),c.customerQuotation.count({where:w}),c.salesOrder.count({where:w}),c.buyerOffer.count({where:w}),c.priceComparison.count({where:w}),c.decisionPackage.count({where:w}),c.sourcingOfferVersion.count({where:w}),
  c.approval.count({where:{organizationId:org,OR:[{enquiryId},{entityId:{in:[enquiryId,...ids]}}]}}),
  c.stockReservation.count({where:{organizationId:org,enquiryItemId:{in:ids}}}),c.supplierQuote.count({where:{organizationId:org,OR:[{enquiryId},{enquiryItemId:{in:ids}}]}}),c.supplierOffer.count({where:{organizationId:org,enquiryItemId:{in:ids}}}),
  c.sourcingEvent.count({where:{...w,type:"PRELIMINARY_PUBLIC_PROOF"}})
 ]);if(effects.some(Boolean))return deferred("ANOTHER_JOB_OR_PRIOR_EFFECT");
 const billed=await c.billableEnquiryUsage.findMany({where:w,select:{sourceMessageId:true,demandKind:true,channel:true}});if(billed.length!==1||billed[0].sourceMessageId!==src.sourceId||billed[0].demandKind!=="DEMAND")return deferred("BILLING_RECEIPT_UNVERIFIED");
 const usage=await c.aiUsage.findMany({where:w,select:{success:true,error:true,estimatedCostUsd:true,provider:true,jobType:true}});
 if(usage.length!==m.calls||usage.some(u=>!u.success||u.error||u.estimatedCostUsd===null||!Number.isFinite(u.estimatedCostUsd)||u.estimatedCostUsd<0||u.provider!=="openai"||!["procurement.case.case_planner","procurement.case.case_governor"].includes(u.jobType))||Math.abs(usage.reduce((n,u)=>n+u.estimatedCostUsd!,0)-m.charge)>1e-8)return deferred("MODEL_USAGE_RECONCILIATION");
 const wakeKey="preliminary-public-waiting-recovery:v1:"+sha([org,enquiryId,src.sourceVersion,prior.id]);
 if(await c.backgroundJob.findUnique({where:{organizationId_idempotencyKey:{organizationId:org,idempotencyKey:wakeKey}},select:{id:true}}))return false;
 const updated:Memory={...m,revision:m.revision+1,last:"PRELIMINARY_PUBLIC_RECOVERY_READY"};delete updated.lastProof;
 const changed=await c.appSetting.updateMany({where:{organizationId:org,key:ownerKey(enquiryId),value:own.value},data:{value:JSON.stringify(updated)}});if(changed.count!==1)throw Error("PRELIMINARY_WAITING_RECOVERY_CHANGED");
 const job=await enqueueJob({type:"EXTRACT_ENQUIRY",payload:{enquiryId},idempotencyKey:wakeKey},c);if(!job.created)throw Error("PRELIMINARY_WAITING_RECOVERY_DUPLICATE");
 const marker:Marker={v:1,sourceId:src.sourceId,sourceVersion:src.sourceVersion,priorJobId:prior.id,recoveryJobId:job.id,createdAt:new Date().toISOString(),rows:observations};
 await c.appSetting.create({data:{organizationId:org,key:recoveryKey(enquiryId),value:JSON.stringify(marker)}});
 await c.sourcingEvent.create({data:{...w,type:"PROC_CASE_PRELIMINARY_WAITING_RECOVERY",payloadJson:JSON.stringify({sourceId:src.sourceId,sourceVersion:src.sourceVersion,priorJobId:prior.id,recoveryJobId:job.id,lineIds:observations.map(r=>r.id),priorMemoryDigest:sha(own.value),priorCalls:m.calls,priorCharge:m.charge,reason:"PUBLIC_SEARCH_NOT_CONFIGURED",inventoryRereadRequired:true,authorityExpanded:false})}});
 return true;
}
