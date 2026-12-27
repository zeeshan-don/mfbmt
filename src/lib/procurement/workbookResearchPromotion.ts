import {createHash} from "node:crypto";
import type {Prisma} from "@prisma/client";
import {db} from "../db";
import {currentTenant,requireTenantId} from "../tenant";
import {parseJson} from "../json";
import {readAttachment,keyBelongsToOrganization} from "../storage";
import {lockCommercialEnquiry} from "../commercial/enquiryLock";
import {boundedBuyerWorkbook} from "./buyerWorkbookCells";
import {procurementUnit} from "../catalog/procurementUnits";
import {nativeIntakeEnabled} from "./defaultIntakePolicy";
import {procurementRequestSourceVersion} from "./requestSourceVersion";
import {RETIRED_PROCUREMENT_REASON} from "./retiredWorkflow";
import {readVerifiedWorkbookResearchConsent} from "./existingTenantIntakePolicy";
import {enqueueJob} from "../workflow/jobs";
import {mfbmtTrackOnly,nativeSpendTrackOnly,nativeBudgetAllows} from "./nativeSpend";
import {aiBudgetStatus} from "../limits";
import {nativeModelPreflight} from "./modelReadiness";
import {inertHistoricalAllocation} from "./inertHistoricalAllocation";
type Tx=Prisma.TransactionClient;
const hash=(v:unknown)=>createHash("sha256").update(JSON.stringify(v)).digest("hex"),bytesHash=(v:Buffer)=>createHash("sha256").update(v).digest("hex"),hex=(v:unknown):v is string=>typeof v==="string"&&/^[a-f0-9]{64}$/.test(v);
export const workbookResearchPromotionKey=(id:string)=>"procurement.workbook.research-promotion.v1:"+id;
const kRepair=(id:string)=>"procurement.workbook.handoff.v1:"+id,kTriage=(id:string)=>"procurement.case.triage.v1:"+id,kOwner=(id:string)=>"procurement.case.v2:"+id,kRun=(id:string)=>"procurement.agent.run.v1:"+id;
const key=(tx:Tx,org:string,k:string)=>tx.appSetting.findUnique({where:{organizationId_key:{organizationId:org,key:k}},select:{value:true}});
type Repair={digest:string;messageId:string;attachmentId:string;rows:number;readOnlyRepair:{consentDigest:string;jobKey:string}};
type Mark={v:number;organizationId:string;enquiryId:string;sourceId:string;state:string;sourceVersion:string;repairReadOnly:{actorId:string;policyDigest:string;consentDigest:string;pausedAt:string};heldReplay?:unknown};
type Frozen={org:string;enquiryId:string;sourceId:string;sourceVersion:string;attachmentId:string;originalSha:string;repairDigest:string;triageDigest:string;rowDigest:string;priorEffectsDigest:string;readConsentDigest:string;policyDigest:string;sourcingDigest:string;resumeAuditId:string;actorId:string;rowIds:string[]};
type Receipt=Frozen&{v:1;reviewedDigest:string;jobId:string;jobKey:string;kind:"SOURCE_BOUND_LOCAL_RESEARCH_ONLY";sendAllowed:false;commercialAllowed:false};
const auditName="enquiry.workbook_research_promoted";
const jobKey=(id:string,digest:string)=>"workbook-research-promotion:"+id+":"+digest;
const stableRows=(rows:Awaited<ReturnType<Tx["enquiryItem"]["findMany"]>>)=>rows.map(r=>{const {updatedAt:_updated,inventoryStatus:_status,quantityFromStock:_from,quantityToSource:_to,inventoryCheckedAt:_checked,stockIsStale:_stale,stockMatchStatus:_match,matchedProductId:_product,matchedStockJson:_evidence,...source}=r;return source});
const currentStock=(rows:Awaited<ReturnType<Tx["enquiryItem"]["findMany"]>>)=>rows.map(r=>[r.id,r.inventoryStatus,r.quantityFromStock,r.quantityToSource,r.inventoryCheckedAt,r.matchedStockJson,r.matchedProductId,r.stockMatchStatus,r.stockIsStale]);
async function noEffects(tx:Tx,org:string,id:string,sourceId:string,rows:Awaited<ReturnType<Tx["enquiryItem"]["findMany"]>>,repairDigest:string,actorId:string){
 const w={organizationId:org,enquiryId:id},rowIds=rows.map(r=>r.id);const effects=await Promise.all([
  tx.supplierThread.count({where:w}),tx.sourcingMessage.count({where:w}),tx.sourcingOfferVersion.count({where:w}),tx.supplierOffer.count({where:{organizationId:org,enquiryItemId:{in:rowIds}}}),tx.supplierQuote.count({where:{organizationId:org,OR:[{enquiryId:id},{enquiryItemId:{in:rowIds}}]}}),tx.approval.count({where:w}),tx.customerQuotation.count({where:w}),tx.salesOrder.count({where:w}),tx.priceComparison.count({where:w}),tx.decisionPackage.count({where:w}),tx.buyerOffer.count({where:w}),tx.stockReservation.count({where:{organizationId:org,enquiryItemId:{in:rowIds}}}),tx.sourcingBaseline.count({where:w}),tx.sourcingCandidateEvidence.count({where:w}),tx.researchRun.count({where:w}),tx.sourcingDemand.count({where:w}),tx.sourcingBatchLineAllocation.count({where:w}),tx.procurementEmailMessage.count({where:{organizationId:org,OR:[{enquiryId:id},{enquiryItemId:{in:rowIds}}]}}),tx.commercialFinding.count({where:{organizationId:org,comparison:{enquiryId:id}}}),tx.searchSession.count({where:{organizationId:org,enquiryItemId:{in:rowIds}}}),tx.specFieldHistory.count({where:{organizationId:org,enquiryItemId:{in:rowIds}}}),tx.customerPriceReply.count({where:{organizationId:org,messageId:sourceId}}),tx.outboundMessage.count({where:{organizationId:org,OR:[{relatedId:{in:[id,sourceId,...rowIds]}},{operationKey:{contains:id}},{metadataJson:{contains:id}}]}})
 ]);if(effects.some(Boolean))return null;
 const discovery=await tx.sourcingDiscoveryLine.findMany({where:w,orderBy:{id:"asc"}}),plans=await tx.sourcingOutreachPlan.findMany({where:w,orderBy:{id:"asc"}});
 if(discovery.some(d=>d.status!=="SKIPPED"||!rowIds.includes(d.enquiryItemId))||plans.some(p=>{const x=parseJson<{lines?:unknown[];suppliers?:unknown[]}>(p.planJson,{});return p.status!=="SUPERSEDED"||p.lineCount!==0||p.supplierCount!==0||x.lines?.length!==0||x.suppliers?.length!==0;}))return null;
 // A retained, superseded diagnostic is not an effect. Bind it to the exact
 // audited repair and prove its full original payload remains unchanged.
 const allocations=await tx.sourcingAllocationPlan.findMany({where:w,include:{lines:{orderBy:[{lineNo:"asc"},{id:"asc"}]}},orderBy:{id:"asc"}});
 const receipts=[];
 if(allocations.length>1)return null;
 for(const p of allocations){
  if(p.status!=="SUPERSEDED"||!inertHistoricalAllocation({...p,status:"CANDIDATE"},org,id,rows)||
   await tx.stockReservation.count({where:{organizationId:org,idempotencyKey:{startsWith:"sourcing:plan:"+p.id+":"}}}))return null;
  const metaJson=JSON.stringify({priorHash:hash({...p,status:"CANDIDATE"}),handoffDigest:repairDigest,authorityGranted:false,retainedRows:p.lines.length});
  const a=await tx.auditLog.findFirst({where:{organizationId:org,actorId,action:"enquiry.workbook_handoff_inert_allocation",entityType:"SourcingAllocationPlan",entityId:p.id,metaJson},select:{id:true}});
  if(!a)return null;receipts.push(a.id);
 }
 return allocations.length?hash([effects,discovery,plans,allocations,receipts]):hash([effects,discovery,plans]);
}
async function validated(tx:Tx,org:string,id:string,actorId:string,sourceId?:string){
 const [repairRow,triageRow,e,p]=await Promise.all([key(tx,org,kRepair(id)),key(tx,org,kTriage(id)),tx.enquiry.findFirst({where:{organizationId:org,id,archivedAt:null,isDemo:false,channel:"EMAIL",classification:"RFQ",status:{in:["EXTRACTING","READY","SOURCING"]}}}),tx.sourcingPolicy.findFirst({where:{organizationId:org}})]);
 const repair=parseJson<Repair|null>(repairRow?.value??null,null),mark=parseJson<Mark|null>(triageRow?.value??null,null);
 if(!nativeIntakeEnabled()||!repair?.readOnlyRepair||!mark?.repairReadOnly||!e||!p||p.pausedAt||p.commercialWorkflow!=="OWNER_APPROVAL"||p.sourcingMode!=="LEGACY_ENQUIRY"||!hex(repair.digest)||repair.rows<1||repair.rows>40||mark.heldReplay||mark.organizationId!==org||mark.enquiryId!==id||mark.sourceId!==repair.messageId||sourceId&&sourceId!==mark.sourceId||mark.state!=="DEMAND"||!hex(mark.sourceVersion)||mark.repairReadOnly.actorId!==actorId||repair.readOnlyRepair.consentDigest!==mark.repairReadOnly.consentDigest)return null;
 const read=await readVerifiedWorkbookResearchConsent(tx,org,actorId);if(!read||read.policyDigest!==mark.repairReadOnly.policyDigest)return null;
 // Require the already-authenticated, current policy version that removed the
 // original pause, not a bare null timestamp or a message asking to unpause.
 if(!p.updatedById||!await tx.user.findFirst({where:{organizationId:org,id:p.updatedById,role:"OWNER",isActive:true},select:{id:true}}))return null;
 const resume=await tx.auditLog.findFirst({where:{organizationId:org,actorId:p.updatedById,entityType:"SourcingPolicy",entityId:p.id,action:"sourcing_policy.updated",createdAt:{gte:new Date(mark.repairReadOnly.pausedAt)}},orderBy:{createdAt:"desc"}}),resumeMeta=parseJson<{version?:number;changed?:string[]}>(resume?.metaJson??null,{});
 if(!resume||resumeMeta.version!==p.version||!resumeMeta.changed?.includes("paused"))return null;
 const [msg,f,grant,rows]=await Promise.all([
  tx.message.findFirst({where:{organizationId:org,id:repair.messageId,enquiryId:id,channel:"EMAIL",direction:"INBOUND",bodyRetained:true,skipReason:null,classification:"RFQ"},select:{id:true,rawMeta:true,body:true,bodyHash:true,subject:true,bodyTablesJson:true,attachments:{select:{id:true,sha256:true,sizeBytes:true},orderBy:{id:"asc"}}}}),
  tx.attachment.findFirst({where:{organizationId:org,id:repair.attachmentId,enquiryId:id,messageId:repair.messageId,supplierReplyId:null,acceptanceReviewId:null,mimeType:"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"}}),key(tx,org,"procurement.original-evidence.v1:"+repair.messageId),tx.enquiryItem.findMany({where:{organizationId:org,enquiryId:id},orderBy:{lineNo:"asc"}})
 ]);
 if(!msg||!f||msg.body!==""||msg.bodyHash!==bytesHash(Buffer.from(""))||procurementRequestSourceVersion(msg)!==mark.sourceVersion||msg.attachments.length!==1||msg.attachments[0].id!==f.id||!f.sha256||f.sizeBytes<=0||f.sizeBytes>131072||keyBelongsToOrganization(f.storagePath,org).ownership!=="owned"||rows.length!==repair.rows)return null;
 const origin=parseJson<{nativeSalesOrigin?:{address:string;provider:string;connectionId:string}}>(msg.rawMeta,{}).nativeSalesOrigin;
 if(!origin||origin.address.toLowerCase()!==read.mailbox||!await tx.mailboxConnection.findFirst({where:{organizationId:org,id:origin.connectionId,role:"SALES",status:"CONNECTED",provider:origin.provider,address:{equals:read.mailbox,mode:"insensitive"}},select:{id:true}}))return null;
 const g=parseJson<{processor?:string;sourceVersion?:string;attachments?:{id:string;sha256:string;scope:string}[]}>(grant?.value??null,{});
 if(g.processor!=="OPENAI_RESPONSES"||g.sourceVersion!==mark.sourceVersion||g.attachments?.length!==1||g.attachments[0].id!==f.id||g.attachments[0].sha256!==f.sha256||g.attachments[0].scope!=="CURRENT_ENQUIRY_ORIGINAL_WITH_EMBEDDED_DATA")return null;
 let bytes:Buffer;try{bytes=await readAttachment(f.storagePath);}catch{return null;}if(bytes.length!==f.sizeBytes||bytesHash(bytes)!==f.sha256)return null;
 const physical=await boundedBuyerWorkbook(bytes);if(!physical||physical.length!==rows.length)return null;
 for(const [i,r] of rows.entries()){
  const o=physical[i],proof=parseJson<{engine?:string;sourceId?:string;sourceVersion?:string;sourceLine?:number;quantityText?:string;unitText?:string;descriptionEvidence?:string;level?:string;office?:{attachmentId:string;sha256:string;rowDigest:string;locator:{row:number}};handoff?:{digest:string}}>(r.extractedJson??null,{});
  if(r.lineNo!==i+1||r.retiredAt||r.reviewStatus!=="PENDING"||r.specSource!=="EXTRACTED"||r.specConfirmedAt||r.approvedOfferId||r.sourcingStatus!=="NOT_STARTED"||r.description!==o.cells[1]||r.rawText!==o.cells.join("\t")||r.quantity!==Number(o.cells[2])||r.unit!==(procurementUnit(o.cells[3])??null)||r.sourceKey!=="responses:"+msg.id+":d:"+f.id+":"+(i+1)||r.sourceRef!=="attachment:"+f.id+"#row="+o.locator.row||proof.engine!=="RESPONSES"||proof.sourceId!==msg.id||proof.sourceVersion!==mark.sourceVersion||proof.sourceLine!==i+1||proof.level!=="VERIFIED_OFFICE_CELLS"||proof.quantityText!==o.cells[2]||proof.unitText!==o.cells[3]||proof.descriptionEvidence!==o.cells[1]||proof.office?.attachmentId!==f.id||proof.office.sha256!==f.sha256||proof.office.rowDigest!==o.digest||proof.office.locator.row!==o.locator.row||proof.handoff?.digest!==repair.digest)return null;
  const fields={category:null,brand:null,size:null,material:null,grade:null,pressureRating:null,schedule:null,standard:null,industrialSpecJson:null,fastenerSpecJson:null,fastenerType:null,diameter:null,threadSeries:null,pitchMm:null,lengthMm:null,propertyClass:null,finish:null,...(o.technical??{})};if(Object.entries(fields).some(([k,v])=>r[k as keyof typeof r]!==v))return null;
 }
 const rowIds=rows.map(r=>r.id),effects=await noEffects(tx,org,id,msg.id,rows,repair.digest,actorId);if(!effects)return null;
 const frozen:Frozen={org,enquiryId:id,sourceId:msg.id,sourceVersion:mark.sourceVersion,attachmentId:f.id,originalSha:f.sha256,repairDigest:hash(repairRow!.value),triageDigest:hash(triageRow!.value),rowDigest:hash(stableRows(rows)),priorEffectsDigest:effects,readConsentDigest:read.consentDigest,policyDigest:read.policyDigest,sourcingDigest:hash(p),resumeAuditId:resume.id,actorId,rowIds};
 return {frozen,repair,rows,mark,resumeAt:resume.createdAt};
}
async function owner(tx:Tx){const t=await currentTenant();if(!t?.userId||t.source!=="session")return null;return await tx.user.findFirst({where:{organizationId:t.organizationId,id:t.userId,role:"OWNER",isActive:true},select:{id:true,organizationId:true}});}
async function preview(tx:Tx,org:string,id:string,actorId:string){
 const v=await validated(tx,org,id,actorId);if(!v)return null;
 const [memory,machine,job]=await Promise.all([key(tx,org,kOwner(id)),key(tx,org,kRun(id)),tx.backgroundJob.findFirst({where:{organizationId:org,idempotencyKey:v.repair.readOnlyRepair.jobKey,status:"COMPLETED",type:"EXTRACT_ENQUIRY",lockedBy:null,leaseExpiresAt:null}})]);
 const m=parseJson<{last?:string;lastWake?:string;held?:boolean;claim?:string;pending?:unknown;restore?:unknown;history?:{action:string;event:string;version:string;ok:boolean;code:string;refs:string[]}[];calls?:number;charge?:number}>(memory?.value??null,{}),s=parseJson<{sourceVersion?:string;demand?:boolean;read?:boolean;stock?:boolean;remainingInputs?:number;uncheckedRows?:number;boundMedia?:Record<string,string>}>(machine?.value??null,{});
 if(!job||v.resumeAt<job.updatedAt||m.last!=="INTAKE_READ_ONLY_COMPLETE"||m.lastWake!==job.id||m.held||m.claim||m.pending||m.restore||s.sourceVersion!==v.frozen.sourceVersion||!s.read||!s.demand||s.stock||s.remainingInputs!==0||s.uncheckedRows!==v.rows.length||s.boundMedia?.[v.frozen.attachmentId]!==v.frozen.originalSha||v.rows.some(r=>r.inventoryCheckedAt||r.matchedStockJson||r.quantityFromStock!==0||r.quantityToSource!==0||r.inventoryStatus!=="UNCHECKED"||r.matchedProductId||r.stockMatchStatus||r.stockIsStale)||!m.history?.some(h=>h.event===v.frozen.sourceId&&h.version===v.frozen.sourceVersion&&h.ok&&h.action==="inspect_original_attachment"&&h.code==="ORIGINAL_CELL_EVIDENCE")||!v.frozen.rowIds.every(id=>m.history?.some(h=>h.event===v.frozen.sourceId&&h.version===v.frozen.sourceVersion&&h.ok&&h.action==="save_extracted_demand"&&h.code==="DEMAND_ROWS_STORED"&&h.refs.includes(id))))return null;
 if(await tx.backgroundJob.count({where:{organizationId:org,status:{notIn:["COMPLETED","FAILED","CANCELLED"]},NOT:{status:"PARKED",type:{in:["EXTRACT_ENQUIRY","REPROCESS_DOCUMENTS","CHECK_INVENTORY","CHECK_INVENTORY_BATCH"]},attempts:1,progress:RETIRED_PROCUREMENT_REASON,lockedBy:null,leaseExpiresAt:null,lastError:null},OR:[{payloadJson:{contains:id}},{payloadJson:{contains:v.frozen.sourceId}}]}}))return null;
 const inventory=await tx.inventoryStock.findMany({where:{organizationId:org,source:{not:"DEMO"}},select:{id:true,productId:true,locationId:true,quantityOnHand:true,quantityReserved:true,lastUpdatedAt:true},orderBy:{id:"asc"},take:10001});if(inventory.length>10000)return null;
 const budget=await aiBudgetStatus();if(!nativeBudgetAllows(budget,nativeSpendTrackOnly(org)||await mfbmtTrackOnly(tx,org))||nativeModelPreflight("planner").length||nativeModelPreflight("governor").length)return null;
 return {v,digest:hash([v.frozen,memory!.value,machine!.value,job.id,currentStock(v.rows),inventory])};
}
export async function previewWorkbookResearchPromotion(id:string){return db.$transaction(async tx=>{const a=await owner(tx);if(!a)return {status:"DENIED" as const};const exists=await key(tx,a.organizationId,workbookResearchPromotionKey(id));if(exists)return {status:"ALREADY_PROMOTED" as const};const p=await preview(tx,a.organizationId,id,a.id);return p?{status:"READY" as const,reviewedDigest:p.digest,rowCount:p.v.rows.length}:{status:"BLOCKED" as const};},{timeout:45000});}
export async function confirmWorkbookResearchPromotion(id:string,reviewedDigest:string,confirmed:boolean){if(!confirmed||!hex(reviewedDigest))return {status:"DENIED" as const};try{return await db.$transaction(async tx=>{const a=await owner(tx);if(!a)return {status:"DENIED" as const};const org=a.organizationId;
 await lockCommercialEnquiry(tx,id);await tx.$queryRaw`SELECT "id" FROM "Organization" WHERE "id"=${org} FOR UPDATE`;await tx.$queryRaw`SELECT "organizationId" FROM "SourcingPolicy" WHERE "organizationId"=${org} FOR UPDATE`;await tx.$queryRaw`SELECT "key" FROM "AppSetting" WHERE "organizationId"=${org} AND "key" IN ('procurement.agent.v1','procurement.reading-consent.v1','commercial.limits') FOR UPDATE`;await tx.$queryRaw`SELECT "id" FROM "MailboxConnection" WHERE "organizationId"=${org} AND "role"='SALES' FOR UPDATE`;
 const current=parseJson<Receipt|null>((await key(tx,org,workbookResearchPromotionKey(id)))?.value??null,null);if(current)return current.actorId===a.id&&current.reviewedDigest===reviewedDigest?{status:"ALREADY_PROMOTED" as const}:{status:"DENIED" as const};
 const p=await preview(tx,org,id,a.id);if(!p||p.digest!==reviewedDigest)return {status:"BLOCKED" as const};
 const j=await enqueueJob({type:"EXTRACT_ENQUIRY",payload:{enquiryId:id},idempotencyKey:jobKey(id,reviewedDigest)},tx);if(!j.created)throw Error("PROMOTION_JOB_ALREADY_EXISTS");
 const receipt:Receipt={...p.v.frozen,v:1,kind:"SOURCE_BOUND_LOCAL_RESEARCH_ONLY",reviewedDigest,jobId:j.id,jobKey:jobKey(id,reviewedDigest),sendAllowed:false,commercialAllowed:false},value=JSON.stringify(receipt);await tx.appSetting.create({data:{organizationId:org,key:workbookResearchPromotionKey(id),value}});await tx.auditLog.create({data:{organizationId:org,actorId:a.id,actorLabel:"owner",entityType:"Enquiry",entityId:id,action:auditName,metaJson:value}});return {status:"PROMOTED" as const,rowCount:p.v.rows.length,sendAllowed:false};
 },{isolationLevel:"Serializable",timeout:45000});}catch{return {status:"BLOCKED" as const};}}
export async function readWorkbookResearchPromotion(tx:Tx,org:string,id:string,sourceId:string,jobId?:string){
 if(await requireTenantId()!==org)return null;const row=await key(tx,org,workbookResearchPromotionKey(id)),r=parseJson<Receipt|null>(row?.value??null,null);if(!row||!r||r.v!==1||r.kind!=="SOURCE_BOUND_LOCAL_RESEARCH_ONLY"||r.org!==org||r.enquiryId!==id||r.sourceId!==sourceId||r.sendAllowed!==false||r.commercialAllowed!==false||jobId&&jobId!==r.jobId||!hex(r.reviewedDigest)||r.jobKey!==jobKey(id,r.reviewedDigest))return null;
 if(!await tx.auditLog.findFirst({where:{organizationId:org,actorId:r.actorId,action:auditName,entityType:"Enquiry",entityId:id,metaJson:row.value},select:{id:true}}))return null;
 const current=await validated(tx,org,id,r.actorId,sourceId);if(!current||Object.entries(current.frozen).some(([k,v])=>JSON.stringify(r[k as keyof Frozen])!==JSON.stringify(v)))return null;
 const job=await tx.backgroundJob.findFirst({where:{organizationId:org,id:r.jobId,idempotencyKey:r.jobKey,type:"EXTRACT_ENQUIRY",status:{in:jobId?["PROCESSING"]:["QUEUED","PROCESSING","COMPLETED"]}},select:{payloadJson:true}});if(!job||parseJson<{enquiryId?:string}>(job.payloadJson,{}).enquiryId!==id)return null;
 return {digest:hash(row.value),jobId:r.jobId,rowIds:r.rowIds};
}
