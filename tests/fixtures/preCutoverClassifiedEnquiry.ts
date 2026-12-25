import {createHash} from "node:crypto";
import {caseRequestSource} from "../../src/lib/procurement/responsesAgent";
import { db } from "../../src/lib/db";
import { enqueueJob } from "../../src/lib/workflow/jobs";
import {nextEnquiryRef} from "../../src/lib/workflow/sequences";
/** Test data setup for an enquiry ALREADY classified/queued before the native-default cutover.
 * Never imported by the application; new ordinary mail must still be held on an old/no policy.
 * Preserves the real original message, attachment, and job paths under the live-code data model. */
export async function seedPreCutoverClassifiedEnquiryForRegression(organizationId:string,messageId:string, checkpoint:"held-fixture-copy"|"previously-classified"="held-fixture-copy"){
 const dbUrl=new URL(process.env.DATABASE_URL!);if(process.env.NODE_ENV!=="test"||!["127.0.0.1","localhost"].includes(dbUrl.hostname)||!dbUrl.pathname.includes("test")&&!dbUrl.pathname.includes("vitest"))throw Error("Local test fixture only");
 const m=await db.message.findFirstOrThrow({where:{id:messageId,organizationId,enquiryId:null},include:{conversation:{select:{contactId:true}}}});
 const expected=checkpoint==="previously-classified"?"QUEUED":"NEEDS_REVIEW";
 if(m.processingStatus!==expected||m.classificationSource!==null||!["EMAIL","WHATSAPP"].includes(m.channel)||m.direction!=="INBOUND"||
  (checkpoint==="previously-classified"&&JSON.parse(m.rawMeta??"{}").nativePendingCutoverV1===true))throw Error("Invalid test-only historical source fixture; never reassign a new native source");
 const name=await nextEnquiryRef();
 return db.$transaction(async tx=>{
  const enq=await tx.enquiry.create({data:{organizationId,publicRef:name,channel:m.channel,contactId:m.conversation.contactId,conversationId:m.conversationId,customerEmail:m.channel==="EMAIL"?m.fromAddress:null,rawText:m.body??"",classification:"RFQ",classificationConfidence:1,status:"EXTRACTING",requiresReview:false}});
  await tx.message.update({where:{id:m.id},data:{classification:"RFQ",classificationSource:"rules",classificationConfidence:1,processingStatus:"PROCESSING",enquiryId:enq.id}});
  await tx.attachment.updateMany({where:{organizationId,messageId:m.id,enquiryId:null},data:{enquiryId:enq.id}});
  await enqueueJob({type:"EXTRACT_ENQUIRY",payload:{enquiryId:enq.id},idempotencyKey:"extract:"+enq.id},tx);
  return enq.id;
 });
}

/** Archive-only fixture: the source was classified AND a V1 processor elected
 * before the release boundary. Assert the exact current provider/body manifest
 * and pin its real source version. This helper is never reachable from app code. */
export async function seedPreCutoverResponsesOwnershipForRegression(organizationId:string,messageId:string){
 const enquiryId=await seedPreCutoverClassifiedEnquiryForRegression(organizationId,messageId);
 await db.$transaction(async tx=>{
  const m=await tx.message.findFirstOrThrow({where:{organizationId,id:messageId,enquiryId},select:{body:true,bodyHash:true,externalMessageId:true,channel:true,direction:true}});
  if(!m.externalMessageId||m.direction!=="INBOUND"||m.body===null||createHash("sha256").update(m.body).digest("hex")!==m.bodyHash)throw Error("Expected retained original source");
  const current=await caseRequestSource(tx,organizationId,{enquiryId,jobId:"",workerId:"",attempt:0});
  if(!/^[a-f0-9]{64}$/.test(current.version)||current.data&&current.data.sourceId!==messageId)throw Error("Archived native source fingerprint is not current");
  await tx.appSetting.create({data:{organizationId,key:"procurement.agent.run.v1:"+enquiryId,value:JSON.stringify({version:1,engine:"RESPONSES",sourceVersion:current.version,phase:"READING",calls:0,read:false,lastCode:null})}});
  const id="pa_"+createHash("sha256").update(JSON.stringify([organizationId,enquiryId,current.version,"start"])).digest("hex");
  await tx.sourcingEvent.create({data:{id,organizationId,enquiryId,type:"PROC_AGENT_START",payloadJson:JSON.stringify({v:1,promptVersion:"procurement.v1.read",sourceVersion:current.version,sourceId:messageId})}});
 });
 return enquiryId;
}
