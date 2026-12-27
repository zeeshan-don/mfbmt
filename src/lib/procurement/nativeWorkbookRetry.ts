import type { Prisma } from "@prisma/client";
import { db } from "../db";
import { currentTenant } from "../tenant";
import { parseJson } from "../json";
import { lockCommercialEnquiry } from "../commercial/enquiryLock";
import { enqueueJob } from "../workflow/jobs";
import { caseRequestSource, decodeExistingResponsesState } from "./responsesAgent";
import { caseTriageKey, readCaseTriage } from "./caseTriage";
import { caseOriginalGrantKey, inspectCaseOriginal } from "./caseOriginalEvidence";
import { approvedOfficeDemand } from "./responsesDemandOffice";
import { hash, pausedSalesScope, type Memory } from "./caseActions";
import {mfbmtTrackOnly,nativeSpendTrackOnly} from "./nativeSpend";
import { nativeIntakeEnabled } from "./defaultIntakePolicy";

type Tx=Prisma.TransactionClient;
const xlsx="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const ownerKey=(id:string)=>"procurement.case.v2:"+id;
const runKey=(id:string)=>"procurement.agent.run.v1:"+id;
const retryKey=(id:string)=>"procurement.case.source-retry.v1:"+id;
const validId=(v:string)=>/^[A-Za-z0-9_.:-]{1,180}$/.test(v);
const sha=(v:unknown)=>typeof v==="string"&&/^[a-f0-9]{64}$/.test(v);
const fail=(why:string):never=>{throw Error("NATIVE_SOURCE_RETRY_"+why)};
const setting=(tx:Tx,organizationId:string,key:string)=>tx.appSetting.findUnique({where:{organizationId_key:{organizationId,key}},select:{value:true}});
type Receipt={digest:string;actorId:string;sourceId:string;sourceVersion:string;attachmentId:string;originalSha:string;jobId:string;repairMode?:"DEMAND_BINDING";priorHistoryHash?:string;priorCalls?:number;priorCharge?:number};

async function owner(tx:Tx){
 const t=await currentTenant();
 if(!t?.userId||(t.source!=="session"&&!(process.env.NODE_ENV==="test"&&t.source==="test")))return fail("OWNER_REQUIRED");
 const u=await tx.user.findFirst({where:{organizationId:t.organizationId,id:t.userId,role:"OWNER",isActive:true},select:{id:true}});
 if(!u)return fail("OWNER_REQUIRED");
 return {org:t.organizationId,actor:u.id};
}

// This is a one-time repair of an earlier, positively known source projection
// failure. It is not a retry of a demand/stock/financial effect. Never clear
// uncertainty, create a new source grant or reset case/provider budgets.
async function snapshot(tx:Tx,org:string,enquiryId:string){
 if(!validId(enquiryId)||!nativeIntakeEnabled())return fail("DISABLED_OR_INVALID_SCOPE");
 const w={organizationId:org,enquiryId};
 // Same case/organization lock order as the native worker. The transaction's
 // serializable snapshot covers newly inserted effects and queue rows as well.
 await lockCommercialEnquiry(tx,enquiryId);
 await tx.$queryRaw`SELECT "id" FROM "Organization" WHERE "id"=${org} FOR UPDATE`;
 await tx.$queryRaw`SELECT "organizationId" FROM "SourcingPolicy" WHERE "organizationId"=${org} FOR UPDATE`;
 await tx.$queryRaw`SELECT "key" FROM "AppSetting" WHERE "organizationId"=${org} AND "key" IN ('procurement.agent.v1','procurement.reading-consent.v1','procurement.paused-sales-reading-consent.v1','commercial.limits',${ownerKey(enquiryId)},${runKey(enquiryId)},${caseTriageKey(enquiryId)},${retryKey(enquiryId)}) FOR UPDATE`;
 await tx.$queryRaw`SELECT "id" FROM "Enquiry" WHERE "organizationId"=${org} AND "id"=${enquiryId} FOR UPDATE`;
 const e=await tx.enquiry.findFirst({where:{organizationId:org,id:enquiryId},select:{id:true,publicRef:true,channel:true,archivedAt:true,isDemo:true,status:true,classification:true,classificationConfidence:true,requiresReview:true,reviewReason:true,updatedAt:true}});
 const [own,run,triage,policy,used,sourcing]=await Promise.all([setting(tx,org,ownerKey(enquiryId)),setting(tx,org,runKey(enquiryId)),setting(tx,org,caseTriageKey(enquiryId)),setting(tx,org,"procurement.agent.v1"),setting(tx,org,retryKey(enquiryId)),tx.sourcingPolicy.findUnique({where:{organizationId:org},select:{pausedAt:true,updatedAt:true,commercialWorkflow:true}})]);
 const m=parseJson<Memory|null>(own?.value??null,null),s=decodeExistingResponsesState(run?.value),spec=parseJson<{agentFirst?:{enabled?:boolean;governor?:boolean;maxCalls?:number;maxUsd?:number}}>(policy?.value??null,{}).agentFirst;
 if(used)return fail("ALREADY_USED");
 if(!e?.publicRef.startsWith("CASE-")||e.channel!=="EMAIL"||e.archivedAt||e.isDemo||!["UNCLEAR","RFQ"].includes(e.classification)||!["NEW","NEEDS_REVIEW","EXTRACTING"].includes(e.status)||!own||!run||!triage||!policy||sourcing?.commercialWorkflow!=="OWNER_APPROVAL")return fail("NOT_NATIVE_UNREAD_CASE");
 if(!m||!s||s.sourceVersion!==m.version||!sha(m.version)||!Number.isSafeInteger(m.revision)||m.revision<0||!Number.isSafeInteger(m.calls)||m.calls<0||!Number.isFinite(m.charge)||m.charge<0||m.claim||m.pending||m.restore||m.held||m.eventFingerprint||m.modelRateLimit?.jobId||m.modelRateLimit?.exhausted||!Array.isArray(m.history)||!['SAFETY_REVIEW_REQUIRED','ADDITIONAL_EVIDENCE_REQUIRED'].includes(m.last))return fail("UNCERTAIN_OR_ACTIVE_CASE");
 if(spec?.enabled!==true||spec.governor!==true||!Number.isInteger(spec.maxCalls)||spec.maxCalls!<=m.calls||spec.maxCalls!>96||!Number.isFinite(spec.maxUsd)||spec.maxUsd!<=0||(spec.maxUsd!<=m.charge&&!nativeSpendTrackOnly(org)&&!await mfbmtTrackOnly(tx,org))||spec.maxUsd!>1000)return fail("EXISTING_BUDGET_OR_POLICY_REQUIRED");
 const maxNative=process.env.ARGUS_RESPONSES_MAX_CALLS,cap=maxNative&&/^\d+$/.test(maxNative)?Math.max(1,Math.min(96,Number(maxNative))):24;
 if(s.calls>=cap||s.phase!=="READING"||s.read!==true||s.demand||s.stock||s.probe||s.probeRounds||s.researched||s.ranked||s.rfq||s.rfqReceipt||s.pricedStock||s.pendingStockDraft||s.boundStockDraft||s.nextAt||Object.keys(s.boundMedia??{}).length||s.remainingInputs||s.uncheckedRows||s.unknownStockCount)return fail("EXISTING_MACHINE_PROGRESS");
 const j={enquiryId,jobId:"",workerId:"",attempt:0},sourceId=parseJson<{sourceId?:string}>(triage.value,{}).sourceId;
 if(!sourceId||!validId(sourceId))return fail("SOURCE_REQUIRED");
 await tx.$queryRaw`SELECT "id" FROM "Message" WHERE "organizationId"=${org} AND "enquiryId"=${enquiryId} AND "id"=${sourceId} FOR UPDATE`;
 await tx.$queryRaw`SELECT "id" FROM "Attachment" WHERE "organizationId"=${org} AND "enquiryId"=${enquiryId} ORDER BY "id" FOR UPDATE`;
 await tx.$queryRaw`SELECT "key" FROM "AppSetting" WHERE "organizationId"=${org} AND "key"=${caseOriginalGrantKey(sourceId)} FOR UPDATE`;
 const mark=await readCaseTriage(tx,org,enquiryId,sourceId);
 const original=await caseRequestSource(tx,org,j),src=original.data;
 if(!mark||!["PENDING","INSUFFICIENT","DEMAND"].includes(mark.state)||mark.repairReadOnly||!src||src.sourceId!==sourceId||original.version!==m.version||src.sourceVersion!==m.version||src.hasQuotedHistory||!src.allowDocumentProcessing||src.attachments.length!==1||src.attachments[0].mediaType!==xlsx)return fail("CURRENT_SOURCE_OR_CONSENT_CHANGED");
 const demandBindingFailure=mark.state==="DEMAND";
 if(demandBindingFailure?(e.classification!=="RFQ"||!["EXTRACTING","NEEDS_REVIEW"].includes(e.status)||mark.sourceVersion!==m.version||!sha(mark.quoteHash)):e.classification!=="UNCLEAR"||(mark.state==="PENDING"?(mark.sourceVersion!==null||mark.quoteHash!==null||e.status!=="NEW"):(mark.sourceVersion!==m.version||!sha(mark.quoteHash)||e.status!=="NEEDS_REVIEW")))return fail("DISPOSITION_CHANGED");
 const paused=sourcing.pausedAt?await pausedSalesScope(tx,org,j):null;
 if(sourcing.pausedAt&&!paused)return fail("PAUSED_READING_NOT_AUTHORIZED");
 const message=await tx.message.findFirst({where:{...w,id:sourceId,direction:"INBOUND",channel:"EMAIL",bodyRetained:true,skipReason:null},select:{id:true,processingStatus:true,classification:true,classificationSource:true,classificationReason:true,classificationConfidence:true,bodyHash:true,rawMeta:true,subject:true,bodyTablesJson:true}});
 if(!message||message.processingStatus!=="NEEDS_REVIEW"||(demandBindingFailure?message.classificationSource!=="ai"||message.classification!=="RFQ"||message.classificationReason!=="Native source intake remains incomplete ("+m.last+"). Review the case status for the outstanding evidence.":mark.state==="PENDING"?message.classificationSource!==null:message.classificationSource!=="ai"||message.classification!=="UNCLEAR"||message.classificationReason!=="Case source disposition: INSUFFICIENT"))return fail("SOURCE_REVIEW_CHANGED");
 const a=src.attachments[0],actual=await tx.attachment.findMany({where:w,select:{id:true,messageId:true,sha256:true,sizeBytes:true,mimeType:true,storagePath:true,filename:true,supplierReplyId:true,acceptanceReviewId:true}}),grant=await setting(tx,org,caseOriginalGrantKey(sourceId));
 if(!grant||actual.length!==1||actual[0].id!==a.id||actual[0].messageId!==sourceId||actual[0].sha256!==a.sha256||actual[0].sizeBytes!==a.bytes||actual[0].mimeType!==xlsx||actual[0].supplierReplyId||actual[0].acceptanceReviewId)return fail("ORIGINAL_SCOPE_CHANGED");
 const grantDigest=hash(grant.value),fileCode=demandBindingFailure?"ORIGINAL_CELL_EVIDENCE":"ORIGINAL_NO_SAFE_VIEW",failure=m.files?.find(f=>f.id===a.id&&f.sha===a.sha256&&f.grant===grantDigest&&f.code===fileCode);
 const inspected=(h:Memory["history"][number])=>h.action==="inspect_original_attachment"&&h.ok===demandBindingFailure&&h.code===fileCode&&h.file?.id===a.id&&h.file.sha===a.sha256&&h.file.grant===grantDigest&&h.file.code===fileCode;
 const failedBinding=(h:Memory["history"][number])=>h.action==="save_extracted_demand"&&!h.ok&&h.code==="ORIGINAL_ROW_PROOF_INSUFFICIENT"&&!h.refs.length&&!h.targetLines?.length;
 const disposition=(h:Memory["history"][number])=>h.action==="record_case_disposition"&&h.ok&&h.code===(demandBindingFailure?"TRIAGE_DEMAND":"TRIAGE_INSUFFICIENT");
 if(m.files?.length!==1||!failure||!m.history.some(h=>h.event===sourceId&&h.version===m.version&&inspected(h)))return fail("NO_MATCHING_SOURCE_FAILURE");
 if(demandBindingFailure&&(!m.history.some(failedBinding)||m.history.filter(disposition).length!==1))return fail("NO_MATCHING_ROW_BINDING_FAILURE");
 if(m.history.some(h=>h.event!==sourceId||h.version!==m.version||!(h.action==="read_request"&&h.ok&&h.code==="CURRENT_REQUEST"||inspected(h)||disposition(h)||demandBindingFailure&&failedBinding(h))))return fail("OTHER_NATIVE_WORK_PRESENT");
 // No source-demand, superseded line, supplier or downstream commercial object
 // may be erased or replayed. An unsettled model reservation also blocks retry.
 const jobs=await tx.backgroundJob.findMany({where:{organizationId:org,OR:[{payloadJson:{contains:enquiryId}},{payloadJson:{contains:sourceId}}]},select:{id:true,type:true,payloadJson:true,status:true,attempts:true,lockedBy:true,leaseExpiresAt:true,progress:true,lastError:true,updatedAt:true},orderBy:{id:"asc"}});
 if(!jobs.length||jobs.some(b=>{const payload=parseJson<{messageId?:string;enquiryId?:string}>(b.payloadJson,{});return !(b.type==="EXTRACT_ENQUIRY"&&payload.enquiryId===enquiryId||b.type==="INGEST_MESSAGE"&&payload.messageId===sourceId)||b.status!=="COMPLETED"||b.lockedBy||b.leaseExpiresAt||b.lastError;})||!jobs.some(b=>b.id===m.lastWake&&b.type==="EXTRACT_ENQUIRY"))return fail("OTHER_OR_ACTIVE_JOB");
 const effects=await Promise.all([
  tx.enquiryItem.count({where:w}),tx.documentPackage.count({where:w}),tx.approval.count({where:w}),tx.customerQuotation.count({where:w}),tx.buyerOffer.count({where:w}),tx.priceComparison.count({where:w}),tx.decisionPackage.count({where:w}),tx.researchRun.count({where:w}),tx.salesOrder.count({where:w}),tx.supplierQuote.count({where:w}),tx.supplierThread.count({where:w}),tx.sourcingMessage.count({where:w}),tx.sourcingOfferVersion.count({where:w}),tx.sourcingOutreachPlan.count({where:w}),tx.sourcingDiscoveryLine.count({where:w}),tx.sourcingCandidateEvidence.count({where:w}),tx.sourcingAllocationPlan.count({where:w}),tx.sourcingBaseline.count({where:w}),tx.sourcingDemand.count({where:w}),tx.sourcingBatchLineAllocation.count({where:w}),tx.procurementEmailMessage.count({where:w}),tx.customerPriceReply.count({where:{organizationId:org,messageId:sourceId}}),tx.outboundMessage.count({where:{organizationId:org,OR:[{relatedId:{in:[enquiryId,sourceId]}},{operationKey:{contains:enquiryId}},{metadataJson:{contains:enquiryId}}]}})
 ]);
 if(effects.some(Boolean))return fail("OTHER_BUSINESS_EFFECT");
 // A previously classified demand has exactly one legitimate metering receipt.
 // Preserve it as an immutable fact; never reclassify or rebill to repair binding.
 const billed=await tx.billableEnquiryUsage.findMany({where:w,select:{id:true,organizationId:true,enquiryId:true,publicRef:true,sourceMessageId:true,channel:true,demandKind:true,billedAt:true}});
 if(demandBindingFailure?(billed.length!==1||billed[0].sourceMessageId!==sourceId||billed[0].publicRef!==e.publicRef||billed[0].channel!=="EMAIL"||billed[0].demandKind!=="DEMAND"):billed.length!==0)return fail("METERING_RECEIPT_CHANGED");
 const usage=await tx.aiUsage.findMany({where:w,orderBy:{id:"asc"},select:{id:true,success:true,error:true,estimatedCostUsd:true,provider:true,model:true,jobType:true}});
 if(usage.length!==m.calls||usage.some(u=>!u.success||u.error||u.estimatedCostUsd===null||!Number.isFinite(u.estimatedCostUsd)||u.estimatedCostUsd<0||u.provider!=="openai"||!['procurement.case.case_planner','procurement.case.case_governor'].includes(u.jobType)))return fail("UNRECONCILED_PROVIDER_USAGE");
 const spent=usage.reduce((sum,u)=>sum+u.estimatedCostUsd!,0);
 if(Math.abs(spent-m.charge)>1e-9)return fail("CASE_USAGE_CHANGED");
 // Both the actual inspection tool and the exact source-bound workbook writer
 // must now support this original. No AI call or product inference in preview.
 const inspection=await inspectCaseOriginal(org,enquiryId,src,{attachmentId:a.id,sha256:a.sha256},tx);
 const workbook=inspection.ok&&inspection.code==="ORIGINAL_CELL_EVIDENCE"?await approvedOfficeDemand(org,enquiryId,src,true,tx):null;
 if(!workbook||workbook.format!=="XLSX"||workbook.mixed||workbook.id!==a.id||workbook.sha256!==a.sha256||workbook.version!==m.version||!workbook.rows.length)return fail("ORIGINAL_STILL_UNREADABLE");
 const digest=hash(JSON.stringify(["native-workbook-source-retry-v1",e,message,actual,own.value,run.value,triage.value,grant.value,policy.value,sourcing,paused,usage,billed,jobs,workbook.rows.map(r=>r.digest)]));
 return {digest,rowCount:workbook.rows.length,paused:!!paused,maxUsd:spec.maxUsd!,spentUsd:m.charge,e,message,src,a,mark,m,own,triage,sourceId,demandBindingFailure};
}

export async function previewNativeWorkbookRetry(enquiryId:string){
 try{return await db.$transaction(async tx=>{
  const {org}=await owner(tx),s=await snapshot(tx,org,enquiryId);
  return {digest:s.digest,rowCount:s.rowCount,paused:s.paused,maxUsd:s.maxUsd,spentUsd:s.spentUsd};
 },{isolationLevel:"Serializable",timeout:45000});}catch{return null;}
}

export async function confirmNativeWorkbookRetry(enquiryId:string,reviewedDigest:string){
 if(!validId(enquiryId)||!sha(reviewedDigest))return fail("REVIEW_REQUIRED");
 return db.$transaction(async tx=>{
  const {org,actor}=await owner(tx);await lockCommercialEnquiry(tx,enquiryId);
  const used=await setting(tx,org,retryKey(enquiryId));
  if(used){const receipt=parseJson<Receipt|null>(used.value,null);if(receipt?.digest===reviewedDigest&&receipt.actorId===actor&&validId(receipt.jobId))return {jobId:receipt.jobId,alreadyQueued:true};return fail("ALREADY_USED");}
  const s=await snapshot(tx,org,enquiryId);if(s.digest!==reviewedDigest)return fail("STALE_REVIEW");
  const e=s.e,m=s.message,mark=s.mark,mem:Memory={...s.m,revision:s.m.revision+1,last:"SOURCE_RETRY_READY",files:[]};
  delete mem.lastProof;delete mem.lastWake;
  // Retain the machine entirely, including read/call/charge state. Only the
  // known failed file observation is superseded; immutable historical receipts
  // and the original evidence all remain available to the native planner.
  const eChanged=await tx.enquiry.updateMany({where:{organizationId:org,id:enquiryId,updatedAt:e.updatedAt,status:e.status,classification:e.classification,archivedAt:null},data:{status:s.demandBindingFailure?"EXTRACTING":"NEW",...(s.demandBindingFailure?{}:{classification:"UNCLEAR",classificationConfidence:0}),requiresReview:false,reviewReason:null}});
  const mChanged=await tx.message.updateMany({where:{organizationId:org,id:m.id,enquiryId,processingStatus:m.processingStatus,classification:m.classification,classificationSource:m.classificationSource,classificationReason:m.classificationReason,bodyHash:m.bodyHash,rawMeta:m.rawMeta,subject:m.subject,bodyTablesJson:m.bodyTablesJson},data:{processingStatus:"PROCESSING",...(s.demandBindingFailure?{classificationReason:"Case source disposition: DEMAND"}:{classification:null,classificationSource:null,classificationConfidence:null,classificationReason:null})}});
  const triageChanged=await tx.appSetting.updateMany({where:{organizationId:org,key:caseTriageKey(enquiryId),value:s.triage.value},data:{value:s.demandBindingFailure?s.triage.value:JSON.stringify({...mark,state:"PENDING",sourceVersion:null,quoteHash:null})}});
  const ownerChanged=await tx.appSetting.updateMany({where:{organizationId:org,key:ownerKey(enquiryId),value:s.own.value},data:{value:JSON.stringify(mem)}});
  if([eChanged,mChanged,triageChanged,ownerChanged].some(x=>x.count!==1))return fail("STALE_REVIEW");
  const job=await enqueueJob({type:"EXTRACT_ENQUIRY",payload:{enquiryId},idempotencyKey:"native-workbook-source-retry:"+enquiryId+":"+s.src.sourceVersion},tx);if(!job.created)return fail("JOB_ALREADY_EXISTS");
  const receipt:Receipt={digest:reviewedDigest,actorId:actor,sourceId:s.sourceId,sourceVersion:s.src.sourceVersion,attachmentId:s.a.id,originalSha:s.a.sha256,jobId:job.id,...(s.demandBindingFailure?{repairMode:"DEMAND_BINDING" as const,priorHistoryHash:hash(JSON.stringify(s.m.history)),priorCalls:s.m.calls,priorCharge:s.m.charge}:{})};
  await tx.appSetting.create({data:{organizationId:org,key:retryKey(enquiryId),value:JSON.stringify(receipt)}});
  await tx.sourcingEvent.create({data:{organizationId:org,enquiryId,type:"PROC_CASE_SOURCE_RETRY",payloadJson:JSON.stringify({...receipt,priorMemoryHash:hash(s.own.value),priorLast:s.m.last,priorFile:s.m.files,priorCharge:s.m.charge,priorCalls:s.m.calls,paused:s.paused,authorityExpanded:false})}});
  await tx.auditLog.create({data:{organizationId:org,actorId:actor,actorLabel:"owner",action:"enquiry.native_workbook_source_retry",entityType:"Enquiry",entityId:enquiryId,metaJson:JSON.stringify({digest:reviewedDigest,sourceVersion:s.src.sourceVersion,originalSha:s.a.sha256,jobId:job.id,rowCount:s.rowCount,paused:s.paused})}});
  return {jobId:job.id,alreadyQueued:false};
 },{isolationLevel:"Serializable",timeout:45000});
}
