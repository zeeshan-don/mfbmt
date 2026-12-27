import {Prisma} from "@prisma/client";
import {db,rawDb} from "../db";
import {runWithTenant} from "../tenant";
import {lockCommercialEnquiry} from "../commercial/enquiryLock";
import {parseJson} from "../json";
import {enqueueJob,type JobScope} from "../workflow/jobs";
import {caseRequestSource} from "./responsesAgent";
import {caseTriageKey} from "./caseTriage";
import {nativeIntakeEnabled} from "./defaultIntakePolicy";

const priorPark="Unified procurement case parked: AUTHORIZED_NEUTRAL_SOURCE_REQUIRED";
const recoveryKey=(id:string)=>"neutral-layout-recovery:v1:"+id;
/** Only a provably unprocessed original intake wake previously parked by the
 * neutral-source gate can be reconsidered. Current verified content-only
 * classification is the sole new capability. No historical workflow, model
 * effect, supplier send or financial commitment is ever resumed here. */
export async function recoverNeutralLayoutCases(scope?:JobScope){
 if(!nativeIntakeEnabled()||(scope&&!scope.types.includes("EXTRACT_ENQUIRY")))return 0;
 const prior=await rawDb.$queryRaw<{id:string;organizationId:string;idempotencyKey:string;payloadJson:string}[]>`
  SELECT p."id",p."organizationId",p."idempotencyKey",p."payloadJson"
  FROM "BackgroundJob" p JOIN "Organization" o ON o."id"=p."organizationId"
  WHERE o."status"='ACTIVE' AND p."type"='EXTRACT_ENQUIRY' AND p."status"='COMPLETED'
   AND p."progress"=${priorPark} AND p."idempotencyKey" LIKE 'neutral-case:%'
   ${scope?Prisma.sql`AND p."organizationId"=${scope.organizationId}`:Prisma.empty}
   AND NOT EXISTS(SELECT 1 FROM "BackgroundJob" r WHERE r."organizationId"=p."organizationId" AND r."idempotencyKey"='neutral-layout-recovery:v1:'||p."id")
  ORDER BY p."updatedAt" ASC LIMIT 40`;
 let created=0;
 for(const candidate of prior){
  if(created>=4)break;
  const org=candidate.organizationId,enquiryId=parseJson<{enquiryId?:string}>(candidate.payloadJson,{}).enquiryId;
  if(!enquiryId)continue;
  const recovered=await runWithTenant({organizationId:org,source:"job"},()=>db.$transaction(async tx=>{
   await lockCommercialEnquiry(tx,enquiryId);
   const same=await tx.backgroundJob.findFirst({where:{id:candidate.id,organizationId:org,status:"COMPLETED",progress:priorPark,idempotencyKey:candidate.idempotencyKey,payloadJson:candidate.payloadJson},select:{id:true}});
   const enquiry=await tx.enquiry.findFirst({where:{id:enquiryId,organizationId:org,publicRef:{startsWith:"CASE-"},status:"NEW",classification:"UNCLEAR",archivedAt:null},select:{id:true}});
   if(!same||!enquiry||await tx.backgroundJob.findUnique({where:{organizationId_idempotencyKey:{organizationId:org,idempotencyKey:recoveryKey(candidate.id)}},select:{id:true}}))return false;
   const keys=["procurement.case.v2:"+enquiryId,"procurement.agent.run.v1:"+enquiryId,caseTriageKey(enquiryId)];
   const rows=await tx.appSetting.findMany({where:{organizationId:org,key:{in:keys}},select:{key:true,value:true}});
   const marker=rows.find(r=>r.key===keys[2]);const m=parseJson<{sourceId?:string;state?:string}>(marker?.value??null,{});
   if(rows.length!==1||!m.sourceId||m.state!=="PENDING"||candidate.idempotencyKey!=="neutral-case:"+m.sourceId)return false;
   const counts=await Promise.all([
    tx.backgroundJob.count({where:{organizationId:org,id:{not:candidate.id},type:"EXTRACT_ENQUIRY",payloadJson:{contains:enquiryId}}}),
    tx.aiUsage.count({where:{organizationId:org,enquiryId}}),tx.billableEnquiryUsage.count({where:{organizationId:org,enquiryId}}),
    tx.enquiryItem.count({where:{organizationId:org,enquiryId}}),tx.supplierThread.count({where:{organizationId:org,enquiryId}}),
    tx.sourcingOutreachPlan.count({where:{organizationId:org,enquiryId}}),tx.sourcingMessage.count({where:{organizationId:org,enquiryId}}),
    tx.customerQuotation.count({where:{organizationId:org,enquiryId}}),tx.approval.count({where:{organizationId:org,enquiryId}}),
    tx.salesOrder.count({where:{organizationId:org,enquiryId}})
   ]);if(counts.some(Boolean))return false;
   const src=await caseRequestSource(tx,org,{enquiryId,jobId:"",workerId:"",attempt:0});
   if(!src.data?.layoutContentOnly||src.data.sourceId!==m.sourceId||src.data.triage!=="PENDING"||src.data.attachments.length||src.data.allowNonbindingRfq||src.data.allowCommercialData)return false;
   const result=await enqueueJob({type:"EXTRACT_ENQUIRY",payload:{enquiryId},idempotencyKey:recoveryKey(candidate.id)},tx);
   if(result.created)await tx.sourcingEvent.create({data:{organizationId:org,enquiryId,type:"PROC_CASE_NEUTRAL_LAYOUT_RECOVERY",payloadJson:JSON.stringify({sourceId:m.sourceId,sourceVersion:src.version,priorJob:candidate.id,recoveryJob:result.id,classificationOnly:true})}});
   return result.created;
  },{timeout:15000}));
  if(recovered)created++;
 }
 return created;
}
