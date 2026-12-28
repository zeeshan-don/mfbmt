import type {Prisma} from "@prisma/client";
import {caseRequestSource,decodeExistingResponsesState} from "./responsesAgent";
import {caseTriageKey} from "./caseTriage";
import {parseJson} from "../json";
import type {CaseJob,Memory} from "./caseActions";
const terminal=new Set(["SAFETY_REVIEW_REQUIRED","INVALID_WAIT_REVIEW","NO_ACTION","MODEL_RESPONSE_INCOMPLETE","NO_ELIGIBLE_CASE_ACTION","INVALID_SELECTION","ADDITIONAL_EVIDENCE_REQUIRED","MODEL_UNCERTAIN","TOOL_UNCERTAIN","MODEL_RECONCILIATION_REQUIRED"]);
/** This is only the source-reading label, not the case, inventory, RFQ or
 * commercial outcome. The caller holds the case claim and commercial lock.
 * A different active source worker, changed source or explicit owner review
 * wins over this observation. Never route/requeue a retired extractor. */
export async function settleNativeIntakeStatus(tx:Prisma.TransactionClient,org:string,j:CaseJob,m:Memory,code:string){
 const mark=parseJson<{sourceId?:string;state?:string;sourceVersion?:string}>((await tx.appSetting.findUnique({where:{organizationId_key:{organizationId:org,key:caseTriageKey(j.enquiryId)}},select:{value:true}}))?.value??null,{});
 if(!mark.sourceId||!["PENDING","DEMAND"].includes(mark.state??""))return;
 const lease=await tx.$queryRaw<{id:string}[]>`SELECT "id" FROM "BackgroundJob" WHERE "organizationId"=${org} AND "id"=${j.jobId} FOR UPDATE`;
 const valid=await tx.backgroundJob.count({where:{organizationId:org,id:j.jobId,type:"EXTRACT_ENQUIRY",status:"PROCESSING",lockedBy:j.workerId,attempts:j.attempt,leaseExpiresAt:{gt:new Date()}}});
 if(lease.length!==1||valid!==1||await tx.backgroundJob.count({where:{organizationId:org,id:{not:j.jobId},type:"EXTRACT_ENQUIRY",status:"PROCESSING",leaseExpiresAt:{gt:new Date()},OR:[{payloadJson:{contains:j.enquiryId}},{payloadJson:{contains:mark.sourceId}}]}}))return;
 await tx.$queryRaw`SELECT "id" FROM "Message" WHERE "organizationId"=${org} AND "id"=${mark.sourceId} AND "enquiryId"=${j.enquiryId} FOR UPDATE`;
 await tx.$queryRaw`SELECT "id" FROM "Attachment" WHERE "organizationId"=${org} AND "messageId"=${mark.sourceId} ORDER BY "id" FOR UPDATE`;
 const pending=await tx.message.findFirst({where:{organizationId:org,id:mark.sourceId,enquiryId:j.enquiryId,channel:"EMAIL",direction:"INBOUND",processingStatus:"PROCESSING",bodyRetained:true,skipReason:null,OR:[{classificationSource:null},{classificationSource:"ai"}]},select:{id:true,classificationSource:true,classificationReason:true,bodyHash:true,rawMeta:true,bodyTablesJson:true,subject:true}});
 if(!pending)return;
 const source=await caseRequestSource(tx,org,j);if(!source.data||source.data.sourceId!==mark.sourceId||source.version!==m.version)return;
 const s=decodeExistingResponsesState((await tx.appSetting.findUnique({where:{organizationId_key:{organizationId:org,key:"procurement.agent.run.v1:"+j.enquiryId}},select:{value:true}}))?.value??null);
 if(!s||s.sourceVersion!==source.version)return;
 const rows=await tx.enquiryItem.findMany({where:{organizationId:org,enquiryId:j.enquiryId,retiredAt:null},select:{id:true,sourceKey:true,extractedJson:true}});
 const originals=source.data.attachments.every(a=>s.boundMedia?.[a.id]===a.sha256||m.history.some(h=>h.event===mark.sourceId&&h.version===source.version&&h.action==="inspect_original_attachment"&&h.ok&&["ORIGINAL_VERIFIED_DECORATION","ORIGINAL_VERIFIED_REFERENCE"].includes(h.code)&&h.refs[0]===mark.sourceId&&h.refs[1]===a.id&&h.refs[2]===a.sha256));
 const complete=mark.state==="DEMAND"&&mark.sourceVersion===source.version&&pending.classificationSource==="ai"&&s.read&&s.demand&&!s.sourceAccountingUnverified&&s.remainingInputs===0&&originals&&rows.length>0&&rows.every(r=>r.sourceKey?.startsWith("responses:"+mark.sourceId+":")&&parseJson<{sourceVersion?:string}>(r.extractedJson??null,{}).sourceVersion===source.version)&&m.history.some(h=>h.event===mark.sourceId&&h.version===source.version&&h.action==="save_extracted_demand"&&h.ok&&h.code==="DEMAND_ROWS_STORED");
 if(!complete&&!terminal.has(code))return;
 // Keep the exact existing classification reason on successful intake. For an
 // incomplete terminal read the reason is specific and does not imply an owner
 // must confirm every item. The case's native operation history remains primary.
 const settled=await tx.message.updateMany({where:{organizationId:org,id:pending.id,enquiryId:j.enquiryId,direction:"INBOUND",processingStatus:"PROCESSING",classificationSource:pending.classificationSource,classificationReason:pending.classificationReason,bodyHash:pending.bodyHash,rawMeta:pending.rawMeta,bodyTablesJson:pending.bodyTablesJson,subject:pending.subject,bodyRetained:true,skipReason:null},data:complete?{processingStatus:"PROCESSED"}:{processingStatus:"NEEDS_REVIEW",classificationReason:"Native source intake remains incomplete ("+code+"). Review the case status for the outstanding evidence."}});
 // A known terminal source hold must not leave a demand falsely shown as actively
 // extracting. Scope this to the current DEMAND before any product is stored;
 // never overwrite a progressed case or create per-line approvals.
 if(settled.count===1&&!complete&&mark.state==="DEMAND"&&!rows.length){
  await tx.enquiry.updateMany({where:{organizationId:org,id:j.enquiryId,status:"EXTRACTING",classification:"RFQ",archivedAt:null,requiresReview:false},data:{status:"NEEDS_REVIEW",requiresReview:true,reviewReason:"The original request could not yet be bound to product rows ("+code+")."}});
 }
}
