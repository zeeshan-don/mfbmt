import {Prisma} from "@prisma/client";
import {createHash} from "node:crypto";
import {db,rawDb} from "../db";
import {runWithTenant,requireTenantId} from "../tenant";
import {lockCommercialEnquiry} from "../commercial/enquiryLock";
import {parseJson} from "../json";
import {enqueueJob,type JobScope} from "../workflow/jobs";
import {caseRequestSource,decodeExistingResponsesState} from "./responsesAgent";
import {caseOriginalGrantKey,authorizeCaseOriginalSelection,inspectCaseOriginal} from "./caseOriginalEvidence";
import {nativeIntakeEnabled,attachmentSubjectContextSafe} from "./defaultIntakePolicy";
import {nativeModelPreflight} from "./modelReadiness";
import type {Memory} from "./caseActions";
import {proveAttachmentOnlyWorkbookIntent} from "./attachmentOnlyWorkbookIntent";

type Tx=Prisma.TransactionClient;
const digest=(x:string)=>createHash("sha256").update(x).digest("hex");
const key=(enquiryId:string)=>"procurement.attachment-neutral-recovery.v1:"+enquiryId;
const reevaluationKey=(enquiryId:string)=>"procurement.attachment-contract-reevaluation.v1:"+enquiryId;
const ownerKey=(enquiryId:string)=>"procurement.case.v2:"+enquiryId;
const runKey=(enquiryId:string)=>"procurement.agent.run.v1:"+enquiryId;
const setting=(c:Tx,organizationId:string,key:string)=>c.appSetting.findUnique({where:{organizationId_key:{organizationId,key}},select:{value:true}});
const progress="Unified procurement case: SAFETY_REVIEW_REQUIRED";
const reason="Native source intake remains incomplete (SAFETY_REVIEW_REQUIRED). Review the case status for the outstanding evidence.";
const enabled=()=>nativeIntakeEnabled()&&!nativeModelPreflight("planner").length;
/** Strictly one earlier class of failed subject citation is recoverable. Failed
 * source writes, additional effects or another case/version never qualify. */
export function exactPriorAttachmentNeutralHistory(history:Memory["history"],sourceId:string,version:string,subject:string|undefined){
 if(!Array.isArray(history)||history.length<2||history.length>8)return false;
 const failed=history.filter(h=>!h.ok);
 const subjectOnly=!!subject?.trim()&&attachmentSubjectContextSafe(subject);
 if(failed.length>(subjectOnly?2:0)||failed.some(h=>h.action!=="record_case_disposition"||h.code!=="TRIAGE_EVIDENCE_NOT_CURRENT"||!Array.isArray(h.refs)||h.refs.length||h.targetLines?.length))return false;
 return history.some(h=>h.ok&&h.action==="read_request"&&h.code==="CURRENT_REQUEST")&&history.every(h=>h.event===sourceId&&h.version===version&&(!h.ok||h.action==="read_request"&&h.code==="CURRENT_REQUEST"||h.action==="inspect_original_attachment"&&h.code==="ORIGINAL_CELL_EVIDENCE"));
}

/** One automatic reconsideration of a previously inspected, untouched attachment-only
 * intake whose old disposition tool could not cite a blank email. No old model
 * decisions are replayed; the exact newly supported evidence is independently verified.
 */
export async function recoverAttachmentNeutralCases(scope?:JobScope){
 if(!enabled()||scope&&!scope.types.includes("EXTRACT_ENQUIRY"))return 0;
 const candidates=await rawDb.$queryRaw<{id:string;organizationId:string}[]>`
 SELECT e."id",e."organizationId" FROM "Enquiry" e
 JOIN "Organization" o ON o."id"=e."organizationId" AND o."status"='ACTIVE'
 JOIN "AppSetting" a ON a."organizationId"=e."organizationId" AND a."key"='procurement.case.v2:'||e."id"
 WHERE e."archivedAt" IS NULL AND e."isDemo"=false AND e."requiresReview"=false AND e."publicRef" LIKE 'CASE-%'
 AND e."status"='NEW' AND e."classification"='UNCLEAR'
 AND ((a."value" LIKE '%"last":"SAFETY_REVIEW_REQUIRED"%' AND NOT EXISTS(SELECT 1 FROM "AppSetting" r WHERE r."organizationId"=e."organizationId" AND r."key"='procurement.attachment-neutral-recovery.v1:'||e."id"))
 OR (a."value" LIKE '%"last":"GOVERNOR_INSUFFICIENT_EVIDENCE"%' AND EXISTS(SELECT 1 FROM "AppSetting" r WHERE r."organizationId"=e."organizationId" AND r."key"='procurement.attachment-neutral-recovery.v1:'||e."id") AND NOT EXISTS(SELECT 1 FROM "AppSetting" r WHERE r."organizationId"=e."organizationId" AND r."key"='procurement.attachment-contract-reevaluation.v1:'||e."id")))
 ${scope?Prisma.sql`AND e."organizationId"=${scope.organizationId}`:Prisma.empty}

 ORDER BY a."updatedAt" ASC,e."id" ASC LIMIT 40`;
 let created=0;
 for(const {id:enquiryId,organizationId:org} of candidates){
  if(created>=2)break;
  try{if(await runWithTenant({organizationId:org,source:"job"},()=>db.$transaction(c=>recoverOne(c,org,enquiryId),{timeout:30000,isolationLevel:"Serializable"})))created++;}
  catch(error){console.warn("[worker] attachment neutral recovery deferred",error instanceof Error?error.name:"UNKNOWN");}
 }
 return created;
}
const deferred=(code:string)=>{console.warn("[worker] attachment neutral recovery guard:",code);return false;};
async function recoverOne(c:Tx,org:string,enquiryId:string){
 if(!enabled()||await requireTenantId()!==org)return deferred("TENANT_OR_NATIVE_READING_DISABLED");
 await lockCommercialEnquiry(c,enquiryId);
 await c.$queryRaw`SELECT "id" FROM "Organization" WHERE "id"=${org} FOR UPDATE`;
 await c.$queryRaw`SELECT "organizationId" FROM "SourcingPolicy" WHERE "organizationId"=${org} FOR UPDATE`;
 await c.$queryRaw`SELECT "key" FROM "AppSetting" WHERE "organizationId"=${org} AND "key" IN ('procurement.agent.v1','procurement.reading-consent.v1','commercial.limits') ORDER BY "key" FOR UPDATE`;
 const [company,enquiry,policy,own,run,marker,reevaluation]=await Promise.all([
  c.organization.findUnique({where:{id:org},select:{status:true}}),
  c.enquiry.findFirst({where:{organizationId:org,id:enquiryId,archivedAt:null,isDemo:false,requiresReview:false,publicRef:{startsWith:"CASE-"},classification:"UNCLEAR",status:"NEW"},select:{id:true,responseDeadline:true}}),
  setting(c,org,"procurement.agent.v1"),setting(c,org,ownerKey(enquiryId)),setting(c,org,runKey(enquiryId)),setting(c,org,key(enquiryId)),setting(c,org,reevaluationKey(enquiryId))
 ]);
 const sending=await c.sourcingPolicy.findFirst({where:{organizationId:org},select:{pausedAt:true,commercialWorkflow:true}});
 if(company?.status!=="ACTIVE"||!enquiry||enquiry.responseDeadline&&enquiry.responseDeadline<=new Date()||reevaluation||sending?.pausedAt||sending?.commercialWorkflow!=="OWNER_APPROVAL")return deferred("ENQUIRY_OR_AUTHORITY_CHANGED");
 const m=parseJson<Memory|null>(own?.value??null,null),s=decodeExistingResponsesState(run?.value),p=parseJson<{agentFirst?:{enabled?:boolean;maxCalls?:number}}>(policy?.value??null,{});
 const second=m?.last==="GOVERNOR_INSUFFICIENT_EVIDENCE"&&!!marker;
 if(!own||!s||!m||(!second&&(m.last!=="SAFETY_REVIEW_REQUIRED"||!!marker))||!/^[a-f0-9]{64}$/.test(m.version)||(!second&&!/^[a-f0-9]{64}$/.test(m.lastProof??""))||!m.lastWake||m.claim||m.pending||m.restore||m.held||m.eventFingerprint||m.modelRateLimit||!Number.isSafeInteger(m.calls)||m.calls<2||!Number.isSafeInteger(m.revision)||!Number.isFinite(m.charge)||m.charge<0||!p.agentFirst?.enabled||!Number.isSafeInteger(p.agentFirst.maxCalls)||m.calls>=p.agentFirst.maxCalls!||s.sourceVersion!==m.version||!s.read||s.demand||s.stock||s.rfq||s.rfqReceipt||s.ranked||s.pricedStock||s.boundStockDraft||s.probe||s.retryTools)return deferred("PRIOR_CASE_STATE_NOT_ELIGIBLE");
 const source=await caseRequestSource(c,org,{enquiryId,jobId:"",workerId:"",attempt:0}),src=source.data;
 if(!src||source.version!==m.version||src.triage!=="PENDING"||src.body.trim()||src.subject?.trim()&&!attachmentSubjectContextSafe(src.subject)||src.hasQuotedHistory||!src.allowDocumentProcessing||src.readOnlyHeldReplay||src.repairResearchOnly||src.headerContentOnly||src.layoutContentOnly||src.attachments.length!==1)return deferred("SOURCE_SCOPE_CHANGED");
 const a=src.attachments[0];if(a.mediaType!=="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")return deferred("ORIGINAL_FORMAT_NOT_SUPPORTED");
 const original=await setting(c,org,caseOriginalGrantKey(src.sourceId));
 if(!original||!m.files?.some(f=>f.id===a.id&&f.sha===a.sha256&&f.grant===digest(original.value)&&f.code==="ORIGINAL_CELL_EVIDENCE")||!exactPriorAttachmentNeutralHistory(m.history,src.sourceId,src.sourceVersion,src.subject)||!m.history.some(h=>h.action==="inspect_original_attachment"&&h.code==="ORIGINAL_CELL_EVIDENCE"&&h.refs.includes(a.id)))return deferred("ORIGINAL_PROOF_HISTORY_CHANGED");
 const prior=await c.backgroundJob.findFirst({where:{organizationId:org,id:m.lastWake,type:"EXTRACT_ENQUIRY",status:"COMPLETED",progress:second?"Unified procurement case: GOVERNOR_INSUFFICIENT_EVIDENCE":progress,lockedBy:null,leaseExpiresAt:null,lastError:null},select:{id:true,payloadJson:true}});
 if(!prior||parseJson<{enquiryId?:string}>(prior.payloadJson,{}).enquiryId!==enquiryId)return deferred("PRIOR_COMPLETED_HOLD_NOT_FOUND");
 const msg=await c.message.findFirst({where:{organizationId:org,id:src.sourceId,enquiryId,channel:"EMAIL",direction:"INBOUND",processingStatus:second?{in:["NEEDS_REVIEW","PROCESSING"]}:"NEEDS_REVIEW",classificationSource:null,classificationReason:reason,bodyRetained:true,skipReason:null},select:{id:true,processingStatus:true}});
 if(!msg)return deferred("MESSAGE_HOLD_NOT_CURRENT");
 const w={organizationId:org,enquiryId};
 const counts=await Promise.all([
  c.enquiryItem.count({where:w}),c.billableEnquiryUsage.count({where:w}),c.sourcingMessage.count({where:w}),c.supplierThread.count({where:w}),c.sourcingOutreachPlan.count({where:w}),c.sourcingAllocationPlan.count({where:w}),c.sourcingDemand.count({where:w}),c.sourcingBatchLineAllocation.count({where:w}),c.sourcingCandidateEvidence.count({where:w}),c.researchCostReservation.count({where:w}),c.researchRun.count({where:w}),c.customerQuotation.count({where:w}),c.salesOrder.count({where:w}),c.buyerOffer.count({where:w}),c.priceComparison.count({where:w}),c.decisionPackage.count({where:w}),c.sourcingOfferVersion.count({where:w}),c.supplierQuote.count({where:w}),c.approval.count({where:w}),
  c.outboundMessage.count({where:{organizationId:org,relatedId:{in:[enquiryId,src.sourceId]}}}),
  c.backgroundJob.count({where:{organizationId:org,id:{not:prior.id},payloadJson:{contains:enquiryId},status:{notIn:["COMPLETED","FAILED","PARKED","CANCELLED"]}}})
 ]);if(counts.some(Boolean))return deferred("PRIOR_EFFECT_OR_ACTIVE_WORK");
 const usage=await c.aiUsage.findMany({where:w,select:{success:true,error:true,estimatedCostUsd:true,provider:true,jobType:true,model:true,traceId:true}});
 if(usage.length!==m.calls||usage.some(u=>!u.success||u.error||u.provider!=="openai"||!["procurement.case.case_planner",...(second?["procurement.case.case_governor"]:[])].includes(u.jobType)||u.estimatedCostUsd===null||!Number.isFinite(u.estimatedCostUsd)||u.estimatedCostUsd<0)||Math.abs(usage.reduce((n,u)=>n+u.estimatedCostUsd!,0)-m.charge)>1e-8)return deferred("USAGE_RECONCILIATION_REQUIRED");
 const authority=await authorizeCaseOriginalSelection(org,enquiryId,src,a,c);
 if(authority?.mode!=="CURRENT_ENQUIRY_ORIGINAL_WITH_EMBEDDED_DATA")return deferred("ORIGINAL_GRANT_REVOKED");
 const inspected=await inspectCaseOriginal(org,enquiryId,src,{attachmentId:a.id,sha256:a.sha256},c);
 if(!inspected.ok||inspected.code!=="ORIGINAL_CELL_EVIDENCE")return deferred("ORIGINAL_INSPECTION_NOT_VERIFIED");
 // The evidence extractor additionally requires positive authored-workbook
 // procurement intent; successful cell inspection alone is not such proof.
 const proof=await proveAttachmentOnlyWorkbookIntent(c,org,enquiryId,src);
 if(!proof)return deferred("ATTACHMENT_INTENT_NOT_PROVEN");
 const priorContract=second?await exactSparsePriorDirective(c,org,enquiryId,m,marker!.value,proof,usage):null;
 if(second&&!priorContract)return deferred("PRIOR_SPARSE_DIRECTIVE_NOT_VERIFIED");
 const wakeKey=(second?"attachment-contract-reevaluation:v1:":"attachment-neutral-recovery:v1:")+digest(JSON.stringify([org,enquiryId,src.sourceVersion,prior.id]));
 if(await c.backgroundJob.findUnique({where:{organizationId_idempotencyKey:{organizationId:org,idempotencyKey:wakeKey}},select:{id:true}}))return deferred("ALREADY_RECOVERED");
 const updated:Memory={...m,revision:m.revision+1,last:second?"ATTACHMENT_CONTRACT_REEVALUATION_READY":"ATTACHMENT_NEUTRAL_RECOVERY_READY"};delete updated.lastProof;
 if((await c.appSetting.updateMany({where:{...{organizationId:org},key:ownerKey(enquiryId),value:own.value},data:{value:JSON.stringify(updated)}})).count!==1)throw Error("ATTACHMENT_RECOVERY_CHANGED");
 if((await c.message.updateMany({where:{organizationId:org,id:msg.id,enquiryId,processingStatus:msg.processingStatus,classificationSource:null,classificationReason:reason},data:{processingStatus:"PROCESSING"}})).count!==1)throw Error("ATTACHMENT_RECOVERY_MESSAGE_CHANGED");
 const job=await enqueueJob({type:"EXTRACT_ENQUIRY",payload:{enquiryId},idempotencyKey:wakeKey},c);if(!job.created)throw Error("ATTACHMENT_RECOVERY_DUPLICATE");
 const audit={sourceId:src.sourceId,sourceVersion:src.sourceVersion,attachmentId:a.id,sha256:a.sha256,priorJobId:prior.id,recoveryJobId:job.id,priorCalls:m.calls,priorCharge:m.charge,priorMemoryDigest:digest(own.value),priorReason:reason,proofDigest:proof.proofDigest,authorityExpanded:false,...(priorContract??{})};
 await c.appSetting.create({data:{organizationId:org,key:second?reevaluationKey(enquiryId):key(enquiryId),value:JSON.stringify(audit)}});
 await c.sourcingEvent.create({data:{...w,type:second?"PROC_CASE_ATTACHMENT_CONTRACT_REEVALUATION":"PROC_CASE_ATTACHMENT_NEUTRAL_RECOVERY",payloadJson:JSON.stringify(audit)}});
 return true;
}

/** Recompute the *old* sparse projection snapshot exactly. A generic Governor
 * hold is not enough; only the recorded single-status projection and its exact
 * inspection/escalation trace can receive this software-contract reevaluation. */
async function exactSparsePriorDirective(c:Tx,org:string,enquiryId:string,m:Memory,raw:string,proof:{sourceId:string;sourceVersion:string;attachmentId:string;sha256:string;proofDigest:string},usage:{jobType:string;estimatedCostUsd:number|null;model:string;traceId:string|null}[]){
 const prior=parseJson<{sourceId?:string;sourceVersion?:string;attachmentId?:string;sha256?:string;proofDigest?:string;priorJobId?:string;recoveryJobId?:string;priorCalls?:number;priorCharge?:number;authorityExpanded?:boolean}|null>(raw,null);
 if(!prior||prior.authorityExpanded!==false||prior.sourceId!==proof.sourceId||prior.sourceVersion!==proof.sourceVersion||prior.attachmentId!==proof.attachmentId||prior.sha256!==proof.sha256||prior.proofDigest!==proof.proofDigest||prior.recoveryJobId!==m.lastWake||!prior.priorJobId||!Number.isSafeInteger(prior.priorCalls)||m.calls!==prior.priorCalls!+2||!Number.isFinite(prior.priorCharge)||m.revision<2)return null;
 const planners=usage.filter(u=>u.jobType==="procurement.case.case_planner"),governors=usage.filter(u=>u.jobType==="procurement.case.case_governor");
 if(planners.length!==prior.priorCalls||governors.length!==2||Math.abs(planners.reduce((v,u)=>v+u.estimatedCostUsd!,0)-prior.priorCharge!)>1e-8)return null;
 const oldJob=await c.backgroundJob.findFirst({where:{organizationId:org,id:prior.priorJobId,type:"EXTRACT_ENQUIRY",status:"COMPLETED",progress,lockedBy:null,leaseExpiresAt:null,lastError:null},select:{payloadJson:true}});
 if(!oldJob||parseJson<{enquiryId?:string}>(oldJob.payloadJson,{}).enquiryId!==enquiryId)return null;
 const priorAudit=await c.sourcingEvent.findMany({where:{organizationId:org,enquiryId,type:"PROC_CASE_ATTACHMENT_NEUTRAL_RECOVERY"},select:{id:true,payloadJson:true,createdAt:true}});
 if(priorAudit.length!==1||priorAudit[0].payloadJson!==raw)return null;
 const events=await c.sourcingEvent.findMany({where:{organizationId:org,enquiryId,createdAt:{gte:priorAudit[0].createdAt},type:{in:["PROC_CASE_MODEL_RESULT","PROC_CASE_GOVERNOR_DIRECTIVE","PROC_CASE_CHECKPOINT","PROC_CASE_TOOL_RESULT"]}},select:{id:true,type:true,payloadJson:true,createdAt:true},orderBy:[{createdAt:"asc"},{id:"asc"}]});
 const after=events.filter(e=>e.id!==priorAudit[0].id),results=after.filter(e=>e.type==="PROC_CASE_MODEL_RESULT"),directives=after.filter(e=>e.type==="PROC_CASE_GOVERNOR_DIRECTIVE"),checkpoints=after.filter(e=>e.type==="PROC_CASE_CHECKPOINT");
 if(results.length!==2||directives.length!==1||checkpoints.length!==1||after.some(e=>e.type==="PROC_CASE_TOOL_RESULT"))return null;
 const model=results.map(e=>parseJson<{claim?:string;requestedModel?:string;returnedModel?:string;tools?:string[];issue?:unknown}>(e.payloadJson,{}));
 const verdict=parseJson<{claim?:string;snapshot?:string;kind?:string;code?:string}>(directives[0].payloadJson,{});
 const checkpoint=parseJson<{claim?:string;code?:string;rev?:number}>(checkpoints[0].payloadJson,{});
 if(!verdict.claim||verdict.kind!=="hold"||verdict.code!=="INSUFFICIENT_EVIDENCE"||model.some(x=>x.claim!==verdict.claim||x.requestedModel!=="gpt-6.3-astra"||!/^gpt-6\.3-astra(?:-\d{4}-\d{2}-\d{2})?$/.test(x.returnedModel??"")||x.issue||x.tools?.length!==1)||model[0].tools?.[0]!=="inspect_evidence"||model[1].tools?.[0]!=="escalate_exception"||governors.some(u=>u.model!=="gpt-6.3-astra"||u.traceId!==verdict.claim)||results[1].createdAt>directives[0].createdAt||directives[0].createdAt>checkpoints[0].createdAt||checkpoint.claim!==verdict.claim||checkpoint.code!==m.last||checkpoint.rev!==m.revision)return null;
 const revision=m.revision-1,active={id:proof.sourceId,version:proof.sourceVersion,lane:"request"},entity="l"+digest(JSON.stringify([org,enquiryId,active.id,active.version,"attachment-neutral-source"])).slice(0,16);
 const observations=[{id:"o"+digest(entity+"status").slice(0,16),entity,kind:"REQUEST",field:"STATUS",value:"COMPLETE",revision,sourceVersion:active.version}];
 const expected=digest(JSON.stringify([org,enquiryId,revision,active,proof.proofDigest,observations]));
 if(verdict.snapshot!==expected)return null;
 return {priorRecoveryJobId:prior.recoveryJobId,priorRecoveryDigest:digest(raw),priorDirectiveId:directives[0].id,priorSnapshot:expected,priorHistoryDigest:digest(JSON.stringify(m.history))};
}
