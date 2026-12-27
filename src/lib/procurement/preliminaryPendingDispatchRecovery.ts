import {Prisma} from "@prisma/client";
import {db,rawDb} from "../db";
import {runWithTenant} from "../tenant";
import type {JobScope} from "../workflow/jobs";
import {durableOutreachPermittedEnvironment,preliminaryRecordingEnvironment} from "./durableOutreachGrant";
import {nativeModelPreflight} from "./modelReadiness";
import {reservePreliminaryDispatchRecovery} from "./nativePreliminaryOptions";

/** Idle-scheduler maintenance, not a second procurement decision-maker: only
 * model-selected exact pending requests can be resumed, with no new recipient,
 * model planner wake, duplicate ledger, or replacement after provider attempt. */
export async function resumePreliminaryPendingDispatch(scope?:JobScope){
 if(!durableOutreachPermittedEnvironment()&&!preliminaryRecordingEnvironment()||nativeModelPreflight("governor").length||scope&&!scope.types.includes("EXTRACT_ENQUIRY"))return 0;
 const candidates=await rawDb.$queryRaw<{organizationId:string;enquiryId:string}[]>`
 SELECT m."organizationId",m."enquiryId" FROM "SourcingMessage" m
 JOIN "Organization" o ON o.id=m."organizationId" AND o.status='ACTIVE'
 JOIN "Enquiry" e ON e.id=m."enquiryId" AND e."organizationId"=m."organizationId" AND e."archivedAt" IS NULL AND e."isDemo"=false
 JOIN "OutboundMessage" b ON b.id=m."outboundMessageId" AND b."organizationId"=m."organizationId" AND b."operationKey"=m."operationKey"
 WHERE m.kind='CLARIFICATION' AND m.status='QUEUED' AND m."threadId" IS NULL AND m."batchId" IS NULL
   AND m."operationKey" LIKE 'native-options:%' AND m."decisionJson" LIKE '%"preliminaryOptions":true%'
   AND b.status='PENDING' AND b.attempts=0 AND b."providerMessageId" IS NULL AND b."sentAt" IS NULL AND b."claimToken" IS NULL
   ${scope?Prisma.sql`AND m."organizationId"=${scope.organizationId}`:Prisma.empty}
 GROUP BY m."organizationId",m."enquiryId" ORDER BY min(m."createdAt") ASC,m."enquiryId" ASC LIMIT 20`;
 let reviewed=0;
 for(const pair of candidates){
  if(reviewed>0)break;
  try{await runWithTenant({organizationId:pair.organizationId,source:"job"},async()=>{
   const ids=await db.$transaction(tx=>reservePreliminaryDispatchRecovery(tx,pair.organizationId,pair.enquiryId),{isolationLevel:"Serializable",timeout:45000});
   if(!ids.length)return;
   reviewed+=ids.length;
   await (await import("../unattended/planning")).dispatchPendingForEnquiry(pair.enquiryId,{exactPreliminaryMessageIds:ids});
  });}catch(error){console.warn("[worker] native preliminary pending dispatch deferred",error instanceof Error?error.name:"UNKNOWN");}
 }
 return reviewed;
}
