import {createHash} from "node:crypto";
import type {Prisma} from "@prisma/client";
import {db} from "../db";
import {currentTenant} from "../tenant";
import {lockCommercialEnquiry} from "../commercial/enquiryLock";
import {readAttachment,keyBelongsToOrganization} from "../storage";
import {parseJson} from "../json";
import {nativeIntakeEnabled} from "./defaultIntakePolicy";
import {caseTriageKey,stageLegacyWorkbookTriage,verifiedLegacyWorkbookTriageSource} from "./caseTriage";
import {caseOriginalGrantKey,authorizeCaseOriginalSelection} from "./caseOriginalEvidence";
import {planLegacyWorkbookHandoff,type LegacyWorkbookSnapshot} from "./legacyWorkbookHandoff";
import {boundedBuyerWorkbook} from "./buyerWorkbookCells";
import {procurementUnit} from "../catalog/procurementUnits";
import {readVerifiedPausedSalesConsent} from "./existingTenantIntakePolicy";
import {enqueueJob} from "../workflow/jobs";
import {JOB_TYPES} from "../constants";
import {RETIRED_PROCUREMENT_REASON} from "./retiredWorkflow";
import {inertHistoricalAllocation} from "./inertHistoricalAllocation";

type Tx=Prisma.TransactionClient;
const sha=(s:string|Buffer)=>createHash("sha256").update(s).digest("hex");
const fail=(s:string):never=>{throw Error("HANDOFF_"+s)};
const checkpoint=(id:string)=>"procurement.workbook.handoff.v1:"+id;
const ownerKey=(id:string)=>"procurement.case.v2:"+id;
const runKey=(id:string)=>"procurement.agent.run.v1:"+id;
const validId=(v:string)=>/^[A-Za-z0-9_.:-]{1,180}$/.test(v);
const xlsx="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const settings=(tx:Tx,organizationId:string,key:string)=>tx.appSetting.findUnique({where:{organizationId_key:{organizationId,key}}});
type Request={enquiryId:string;messageId:string;attachmentId:string};
type Commit=Request&{reviewedDigest:string;readOnlyRepair?:{consentDigest:string}};
export const workbookRepairJobKey=(enquiryId:string,digest:string)=>"workbook-repair-read:"+enquiryId+":"+digest;
async function authorizedOwner(tx:Tx){
 const tenant=await currentTenant();
 if(!tenant?.userId||(tenant.source!=="session"&&!(process.env.NODE_ENV==="test"&&tenant.source==="test")))return fail("OWNER_SESSION_REQUIRED");
 const actor=await tx.user.findFirst({where:{organizationId:tenant.organizationId,id:tenant.userId,role:"OWNER",isActive:true},select:{id:true}});
 if(!actor)return fail("OWNER_SESSION_REQUIRED");
 return {org:tenant.organizationId,actor:actor.id};
}
async function snapshot(tx:Tx,org:string,request:Request){
 const {enquiryId,messageId,attachmentId}=request;
 const w={organizationId:org,enquiryId};
 if(![enquiryId,messageId,attachmentId].every(validId))return fail("INVALID_SCOPE");
 if(!nativeIntakeEnabled())return fail("PROCESSOR_DISABLED");
 const policy=await settings(tx,org,"procurement.agent.v1"),consent=parseJson<{enabled?:boolean;processor?:string;agentFirst?:{enabled?:boolean;governor?:boolean;maxCalls?:number;maxUsd?:number};allowSalesDocuments?:boolean;allowSalesText?:boolean;scopedOriginalsAtIntake?:boolean}>(policy?.value??null,{});
 if(!policy||consent.enabled!==true||consent.processor!=="OPENAI_RESPONSES"||consent.agentFirst?.enabled!==true||consent.agentFirst.governor!==true||!Number.isInteger(consent.agentFirst.maxCalls)||!(consent.agentFirst.maxCalls!>0&&consent.agentFirst.maxCalls!<=96)||!(consent.agentFirst.maxUsd!>0&&consent.agentFirst.maxUsd!<=1000)||consent.allowSalesDocuments!==true||consent.allowSalesText!==true||consent.scopedOriginalsAtIntake!==true)return fail("DOCUMENT_PROCESSOR_CONSENT_REQUIRED");
 const sourcing=await tx.sourcingPolicy.findUnique({where:{organizationId:org}});
 // Existing pause is a required migration fence, never a flag this helper changes.
 if(!sourcing?.pausedAt||sourcing.commercialWorkflow!=="OWNER_APPROVAL"||sourcing.sourcingMode!=="LEGACY_ENQUIRY")return fail("EXISTING_PAUSE_REQUIRED");
 const e=await tx.enquiry.findFirst({where:{organizationId:org,id:enquiryId},include:{items:{orderBy:[{lineNo:"asc"},{id:"asc"}]},attachments:{select:{id:true,messageId:true}}}});
 const m=await tx.message.findFirst({where:{...w,id:messageId},include:{attachments:{select:{id:true}}}});
 if(!e||!m||e.archivedAt||e.channel!=="EMAIL"||e.isDemo||!["RFQ","UNCLEAR"].includes(e.classification)||!["NEEDS_REVIEW","READY","EXTRACTING","SOURCING"].includes(e.status)||m.body?.trim()||m.direction!=="INBOUND"||m.classificationSource==="owner"||e.attachments.length!==1||e.attachments[0].id!==attachmentId||e.attachments[0].messageId!==messageId||m.attachments.length!==1||m.attachments[0].id!==attachmentId)return fail("INVALID_SCOPE");
 await verifiedLegacyWorkbookTriageSource(tx,org,enquiryId,messageId);
 const f=await tx.attachment.findFirst({where:{...w,id:attachmentId,messageId,supplierReplyId:null,acceptanceReviewId:null,mimeType:xlsx},select:{id:true,storagePath:true,sha256:true,sizeBytes:true,filename:true}});
 if(!f||!f.sha256||!f.sizeBytes||f.sizeBytes>131072||!f.filename.toLowerCase().endsWith(".xlsx")||keyBelongsToOrganization(f.storagePath,org).ownership!=="owned")return fail("ORIGINAL_SCOPE");
 let original:Buffer;
 try{original=await readAttachment(f.storagePath)}catch{return fail("ORIGINAL_NOT_AVAILABLE")}
 if(original.length!==f.sizeBytes||sha(original)!==f.sha256)return fail("ORIGINAL_CHANGED");
 const originals=await boundedBuyerWorkbook(original);if(!originals)return fail("UNSAFE_WORKBOOK");
 const confirm=await tx.specFieldHistory.count({where:{organizationId:org,enquiryItemId:{in:e.items.map(r=>r.id)}}});
 if(confirm||e.items.some(r=>r.retiredAt||r.specConfirmedAt||r.specSource!=="EXTRACTED"||r.approvedOfferId||["CONFIRMED","REJECTED"].includes(r.reviewStatus)))return fail("EDITED_OR_CONFIRMED");
 const nativeOwnership=(await Promise.all([ownerKey(enquiryId),runKey(enquiryId),caseTriageKey(enquiryId),checkpoint(enquiryId)].map(k=>settings(tx,org,k)))).filter(Boolean).length;
 const effects:LegacyWorkbookSnapshot["effects"]={
  nativeOwnership,
  threads:await tx.supplierThread.count({where:w}),
  sourcingMessages:await tx.sourcingMessage.count({where:w}),
  offers:await tx.supplierOffer.count({where:{organizationId:org,enquiryItem:{enquiryId}}})+await tx.sourcingOfferVersion.count({where:w})+await tx.supplierQuote.count({where:{organizationId:org,OR:[{enquiryId},{enquiryItem:{enquiryId}}]}}),
  directOutbound:await tx.outboundMessage.count({where:{organizationId:org,OR:[{relatedId:{in:[enquiryId,messageId,...e.items.map(r=>r.id)]}},{operationKey:{contains:enquiryId}},{metadataJson:{contains:enquiryId}}]}}),
  approvals:await tx.approval.count({where:w}),
  quotations:await tx.customerQuotation.count({where:w}),
  buyerOffers:await tx.buyerOffer.count({where:w}),
  priceComparisons:await tx.priceComparison.count({where:w}),
  decisionPackages:await tx.decisionPackage.count({where:w}),
  salesOrders:await tx.salesOrder.count({where:{organizationId:org,enquiryId}}),
 };
 // Candidate evidence, active jobs and other downstream records also disqualify the
 // reset. Do not cancel or blindly overwrite work that might have acquired a lease.
 /** A previous solver may have persisted a diagnostic all-unresolved candidate.
  * Lock the actual historical header and line rows before recognizing it. Every
  * other allocation and any reservation/baseline still blocks the takeover. */
 await tx.$queryRaw`SELECT "id" FROM "SourcingAllocationPlan" WHERE "organizationId"=${org} AND "enquiryId"=${enquiryId} FOR UPDATE`;
 await tx.$queryRaw`SELECT l."id" FROM "SourcingAllocationLine" l JOIN "SourcingAllocationPlan" p ON l."planId"=p."id" WHERE p."organizationId"=${org} AND p."enquiryId"=${enquiryId} FOR UPDATE OF l`;
 const allocations=await tx.sourcingAllocationPlan.findMany({where:w,include:{lines:{orderBy:[{lineNo:"asc"},{id:"asc"}]}},orderBy:{id:"asc"}});
 if(allocations.length>1||allocations.some(p=>!inertHistoricalAllocation(p,org,enquiryId,e.items)))return fail("EXISTING_JOB_OR_EVIDENCE");
 const reservations=await tx.stockReservation.count({where:{organizationId:org,OR:[{enquiryItemId:{in:e.items.map(r=>r.id)}},...allocations.map(p=>({idempotencyKey:{startsWith:"sourcing:plan:"+p.id+":"}}))]}});
 const baselines=await tx.sourcingBaseline.count({where:w});
 const ancillary={reservations,baselines,candidate:await tx.sourcingCandidateEvidence.count({where:w}),research:await tx.researchRun.count({where:w}),search:await tx.searchSession.count({where:{organizationId:org,enquiryItem:{enquiryId}}}),demand:await tx.sourcingDemand.count({where:w}),batch:await tx.sourcingBatchLineAllocation.count({where:w}),procurementEmail:await tx.procurementEmailMessage.count({where:{organizationId:org,OR:[{enquiryId},{enquiryItemId:{in:e.items.map(r=>r.id)}}]}}),commercial:await tx.commercialFinding.count({where:{organizationId:org,comparison:{enquiryId}}}),customerPrice:await tx.customerPriceReply.count({where:{organizationId:org,messageId}}),
  // Only a first-attempt retired read with a settled lease can be ignored.
  // Frozen sends, unknown outcomes, prior attempts, and active/unknown job types stay blockers.
  active:await tx.backgroundJob.count({where:{organizationId:org,status:{notIn:["COMPLETED","FAILED","CANCELLED"]},NOT:{status:"PARKED",type:{in:["EXTRACT_ENQUIRY","REPROCESS_DOCUMENTS","CHECK_INVENTORY","CHECK_INVENTORY_BATCH"]},attempts:1,progress:RETIRED_PROCUREMENT_REASON,lockedBy:null,leaseExpiresAt:null,lastError:null},OR:[{payloadJson:{contains:enquiryId}},{payloadJson:{contains:messageId}}]}}),
 };
 if(Object.values(ancillary).some(Boolean))return fail("EXISTING_JOB_OR_EVIDENCE");
 const discovery=await tx.sourcingDiscoveryLine.findMany({where:w,orderBy:{id:"asc"}});
 if(discovery.some(d=>d.status!=="SKIPPED"||!e.items.some(r=>r.id===d.enquiryItemId)))return fail("EXISTING_DISCOVERY");
 const plans=await tx.sourcingOutreachPlan.findMany({where:w,orderBy:{version:"asc"}});
 if(plans.some(p=>{const payload=parseJson<{suppliers?:unknown[];lines?:{toSource?:number;supplierIds?:unknown[]}[];duplicateContactGroups?:unknown[]}>(p.planJson,{});
  return !Array.isArray(payload.suppliers)||payload.suppliers.length!==0||!Array.isArray(payload.lines)||payload.lines.some(line=>line.toSource!==0||!!line.supplierIds?.length)||!!payload.duplicateContactGroups?.length;
 }))return fail("EXISTING_PLAN_PAYLOAD");
 const rows=e.items.map(r=>{const j=parseJson<{procurementEvidence?:{sourceDocumentId?:string;rowNumber?:number;description?:string}}>(r.extractedJson??null,{}).procurementEvidence;
  return {id:r.id,lineNo:r.lineNo,updatedAt:r.updatedAt.toISOString(),description:r.description,evidenceDescription:j?.description??"",quantity:r.quantity,unit:r.unit,sourceRow:j?.rowNumber??0,sourceAttachmentId:j?.sourceDocumentId??"",sourceKey:r.sourceKey,confirmed:!!r.specConfirmedAt};
 });
 const record:LegacyWorkbookSnapshot={...request,organizationId:org,sha256:f.sha256,hasArchived:!!e.archivedAt,observedUpdatedAt:e.updatedAt.toISOString(),rows,effects,plans:plans.map(p=>({id:p.id,hash:p.hash,version:p.version,status:p.status,lineCount:p.lineCount,supplierCount:p.supplierCount}))};
 const plan=await planLegacyWorkbookHandoff(record,original);
 // Compare the reviewed source, exact row state, policy, original grant, freeze
 // payload and terminal discoveries, not just counts. This digest contains no raw data.
 const oldGrant=await settings(tx,org,caseOriginalGrantKey(messageId));
 const digest=sha(JSON.stringify(["legacy-workbook-takeover-v1",plan.digest,m.rawMeta,m.bodyHash,m.subject,m.classification,m.classificationSource,m.processingStatus,f.storagePath,f.filename,e.items,plans,discovery,policy.value,sourcing.pausedAt.toISOString(),sourcing.updatedAt,oldGrant?.value??null,ancillary,allocations]));
 return {digest,record,plan,originals,e,m,plans,discovery,allocations,originalHash:f.sha256};
}
/** Read-only owner-facing preview. Does not mutate the enquiry or return customer data. */
export async function previewLegacyWorkbookTakeover(request:Request){
 return db.$transaction(async tx=>{const {org}=await authorizedOwner(tx);await lockCommercialEnquiry(tx,request.enquiryId);const s=await snapshot(tx,org,request);return {digest:s.digest,rowCount:s.record.rows.length,paused:true,sendAllowed:false};},{isolationLevel:"Serializable",timeout:45000});
}
/** Narrow owner-approved handoff only. The pause survives; this function never schedules a
 * wake or grants outward delivery. A native worker must inspect and classify before progression. */
export async function commitLegacyWorkbookTakeover(request:Commit){
 return db.$transaction(async tx=>{
  const {org,actor}=await authorizedOwner(tx);
  if(!/^[a-f0-9]{64}$/.test(request.reviewedDigest))return fail("REVIEW_REQUIRED");
  await lockCommercialEnquiry(tx,request.enquiryId);
  // The production service is never an unscoped mutate/rebind endpoint. The
  // old no-job direct rehearsal remains available only to isolated test DBs.
  if(!request.readOnlyRepair){
   const u=new URL(process.env.DATABASE_URL??"");
   if(process.env.NODE_ENV!=="test"||!["127.0.0.1","localhost"].includes(u.hostname)||!/(?:test|vitest)/i.test(u.pathname))return fail("REPAIR_PAUSE_CONSENT_REQUIRED");
  }
  let repair:undefined|{actorId:string;policyDigest:string;consentDigest:string;pausedAt:string};
  if(request.readOnlyRepair){
   await tx.$queryRaw`SELECT "id" FROM "Organization" WHERE "id"=${org} FOR UPDATE`;
   await tx.$queryRaw`SELECT "organizationId" FROM "SourcingPolicy" WHERE "organizationId"=${org} FOR UPDATE`;
   await tx.$queryRaw`SELECT "key" FROM "AppSetting" WHERE "organizationId"=${org} AND "key" IN ('procurement.agent.v1','procurement.reading-consent.v1','procurement.paused-sales-reading-consent.v1','commercial.limits') FOR UPDATE`;
   const permit=await readVerifiedPausedSalesConsent(tx,org);
   if(!permit||permit.actorId!==actor||permit.consentDigest!==request.readOnlyRepair.consentDigest)return fail("REPAIR_PAUSE_CONSENT_REQUIRED");
   repair={actorId:permit.actorId,policyDigest:permit.policyDigest,consentDigest:permit.consentDigest,pausedAt:permit.pausedAt};
  }
  const prior=await settings(tx,org,checkpoint(request.enquiryId));
  if(prior){const r=parseJson<{digest?:string;messageId?:string;attachmentId?:string;rows?:number;readOnlyRepair?:{consentDigest:string;jobKey:string}}>(prior.value,{});if(r.digest!==request.reviewedDigest||r.messageId!==request.messageId||r.attachmentId!==request.attachmentId||repair&&r.readOnlyRepair?.consentDigest!==repair.consentDigest)return fail("ALREADY_ADOPTED");return {outcome:"ALREADY_COMMITTED" as const,rowCount:r.rows!,sendAllowed:false};}
  const s=await snapshot(tx,org,request);
  if(s.digest!==request.reviewedDigest)return fail("STALE_REVIEW");
  const {enquiryId,messageId,attachmentId}=request;
  const src=await stageLegacyWorkbookTriage(tx,org,enquiryId,messageId,repair);
  if(src.attachments.length!==1||src.attachments[0].id!==attachmentId||src.attachments[0].sha256!==s.originalHash||!await authorizeCaseOriginalSelection(org,enquiryId,src,src.attachments[0],tx))return fail("ORIGINAL_AUTHORITY");
  for(const [i,r] of s.originals.entries()){
   const old=s.e.items[i],map=s.plan.mappings[i],unit=procurementUnit(r.cells[3])??null;
   if((r.cells[3]&&!unit)||unit!==old.unit)return fail("UNIT_RECHECK_REQUIRED");
   const proof=JSON.stringify({engine:"RESPONSES",sourceId:messageId,sourceVersion:src.sourceVersion,sourceLine:i+1,quantityText:r.cells[2],unitText:r.cells[3],descriptionEvidence:r.cells[1],level:"VERIFIED_OFFICE_CELLS",office:{attachmentId,sha256:s.originalHash,format:"XLSX",locator:r.locator,rowDigest:r.digest},handoff:{digest:s.digest,priorExtractionHash:sha(old.extractedJson??"")}});
   await tx.auditLog.create({data:{organizationId:org,actorId:actor,actorLabel:"owner",action:"enquiry_item.workbook_handoff",entityType:"EnquiryItem",entityId:old.id,metaJson:JSON.stringify({priorExtractionHash:sha(old.extractedJson??""),priorSourceKeyHash:sha(old.sourceKey??""),priorReviewStatus:old.reviewStatus,handoffDigest:s.digest})}});
   const n=await tx.enquiryItem.updateMany({where:{organizationId:org,enquiryId,id:old.id,updatedAt:old.updatedAt,sourceKey:map.expectedOldKey,specSource:"EXTRACTED",specConfirmedAt:null,retiredAt:null,approvedOfferId:null},data:{
    sourceKey:map.newKey,description:r.cells[1],rawText:r.cells.join("\t"),sourceRef:"attachment:"+attachmentId+"#row="+r.locator.row,extractedJson:proof,
    category:null,brand:null,size:null,material:null,grade:null,pressureRating:null,schedule:null,standard:null,industrialSpecJson:null,fastenerSpecJson:null,fastenerType:null,diameter:null,threadSeries:null,pitchMm:null,lengthMm:null,propertyClass:null,finish:null,...(r.technical??{}),
    confidence:"{}",missingFields:unit?"[]":'["Unit"]',reviewStatus:"PENDING",clarificationQuestion:null,inventoryStatus:"UNCHECKED",quantityFromStock:0,quantityToSource:0,inventoryCheckedAt:null,matchedProductId:null,matchedStockJson:null,stockMatchStatus:null,stockIsStale:false,sourcingStatus:"NOT_STARTED",
   }});
   if(n.count!==1)return fail("STALE_LINE");
  }
  // Empty frozen plan cannot confer authority; retire status only and retain its
  // original digest/content. Previous terminal skip receipts stay visible.
  for(const p of s.plans){const n=await tx.sourcingOutreachPlan.updateMany({where:{organizationId:org,enquiryId,id:p.id,status:"FROZEN",hash:p.hash,updatedAt:p.updatedAt,lineCount:0,supplierCount:0},data:{status:"SUPERSEDED"}});if(n.count!==1)return fail("STALE_PLAN")}
  // Retain the entire old allocation and its line receipts. Only an independently
  // checked zero-effect diagnostic becomes superseded, never a released plan.
  for(const p of s.allocations){
   const n=await tx.sourcingAllocationPlan.updateMany({where:{organizationId:org,enquiryId,id:p.id,status:"CANDIDATE",inputHash:p.inputHash,
    version:p.version,releasedAt:null,invalidatedAt:null,linesJson:p.linesJson,coverageJson:p.coverageJson,solverJson:p.solverJson,
    suppliersJson:p.suppliersJson,overridesJson:p.overridesJson,exclusionsJson:p.exclusionsJson},data:{status:"SUPERSEDED"}});
   if(n.count!==1)return fail("STALE_PLAN");
   await tx.auditLog.create({data:{organizationId:org,actorId:actor,actorLabel:"owner",action:"enquiry.workbook_handoff_inert_allocation",entityType:"SourcingAllocationPlan",entityId:p.id,metaJson:JSON.stringify({priorHash:sha(JSON.stringify(p)),handoffDigest:s.digest,authorityGranted:false,retainedRows:p.lines.length})}});
  }
  await tx.appSetting.createMany({data:[
   {organizationId:org,key:ownerKey(enquiryId),value:JSON.stringify({version:src.sourceVersion,revision:0,calls:0,charge:0,last:"HANDOFF_PENDING_SOURCE_REVIEW",history:[]})},
   {organizationId:org,key:runKey(enquiryId),value:JSON.stringify({version:1,engine:"RESPONSES",sourceVersion:src.sourceVersion,phase:"READING",calls:0,read:false,demand:true,stock:false,uncheckedRows:s.originals.length,lastCode:"HANDOFF_PREBOUND_SOURCE_NO_MODEL_RECEIPT"})},
   {organizationId:org,key:checkpoint(enquiryId),value:JSON.stringify({digest:s.digest,messageId,attachmentId,rows:s.originals.length,...(repair?{readOnlyRepair:{consentDigest:repair.consentDigest,jobKey:workbookRepairJobKey(enquiryId,s.digest)}}:{})})},
  ]});
  await tx.sourcingEvent.create({data:{organizationId:org,enquiryId,type:"PROC_CASE_LEGACY_WORKBOOK_HANDOFF",payloadJson:JSON.stringify({digest:s.digest,sourceVersion:src.sourceVersion,lineIds:s.e.items.map(r=>r.id),sourceInspectionClaimed:false,mailAuthorityGranted:false,paused:true})}});
  await tx.auditLog.create({data:{organizationId:org,actorId:actor,actorLabel:"owner",action:"enquiry.workbook_handoff",entityType:"Enquiry",entityId:enquiryId,metaJson:JSON.stringify({digest:s.digest,previousClassification:s.e.classification,previousStatus:s.e.status})}});
  if(repair)await enqueueJob({type:JOB_TYPES.EXTRACT_ENQUIRY,payload:{enquiryId},idempotencyKey:workbookRepairJobKey(enquiryId,s.digest)},tx);
  return {outcome:"COMMITTED_PAUSED" as const,rowCount:s.originals.length,sendAllowed:false};
 },{isolationLevel:"Serializable",timeout:45000});
}



