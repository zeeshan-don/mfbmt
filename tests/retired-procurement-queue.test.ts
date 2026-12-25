import {randomUUID} from "node:crypto";
import {describe,it,expect,vi} from "vitest";
import {db} from "../src/lib/db";
import {JOB_TYPES as J} from "../src/lib/constants";
import {runNextJob,processJob} from "../src/lib/workflow/process";
import {retryJob,type JobType} from "../src/lib/workflow/jobs";
import {drainScheduledWork} from "../src/lib/workflow/scheduled";
import {RETIRED_PROCUREMENT_REASON} from "../src/lib/procurement/retiredWorkflow";

describe("native-only procurement execution boundary",()=>{
 it("parks old enqueued and aliased work without mutating historical approvals, send state or products; both worker and cron use the same boundary",async()=>{
  expect(new URL(process.env.DATABASE_URL!).hostname).toBe("127.0.0.1");
  expect(process.env.ARGUS_TRANSPORT).toBe("recording");
  const org="org_mfbmt",n=randomUUID();
  const e=await db.enquiry.create({data:{organizationId:org,publicRef:"ENQ-RETIRED-"+n,channel:"EMAIL",classification:"RFQ",status:"NEEDS_REVIEW",rawText:"original historical buyer words"}});
  const ap=await db.approval.create({data:{organizationId:org,enquiryId:e.id,type:"CUSTOMER_QUOTATION",entityType:"QUOTATION",entityId:"historical-"+n,reason:"Historical pending approval",status:"PENDING"}});
  const historicalV1=await db.appSetting.create({data:{organizationId:org,key:"procurement.agent.run.v1:"+e.id,value:JSON.stringify({version:1,engine:"RESPONSES",sourceVersion:"fixture",phase:"READING",calls:0,read:false,lastCode:"BEFORE"})}});
  const kinds=[J.EXTRACT_ENQUIRY,J.PROCUREMENT_AGENT_BUYER,J.PROCUREMENT_AGENT_REPLY,J.PROCUREMENT_STOCK_RECHECK,J.REPROCESS_DOCUMENTS,J.CHECK_INVENTORY,J.CHECK_INVENTORY_BATCH,J.RUN_SOURCING,J.RUN_DEEP_RESEARCH,J.SEND_SUPPLIER_RFQ,J.WHATSAPP_PRICE_REPLY,J.REVIEW_WHATSAPP_PRICE_HISTORY,J.BUILD_QUOTATION,J.SUPPLIER_REMINDER,J.EXTRACT_SUPPLIER_REPLY,J.REVIEW_PROCUREMENT,J.SOURCING_ENQUIRY,J.RETRY_OPTION_DISCOVERY,J.SOURCING_TICK,J.PROCESS_COUNTEROFFER,J.COUNTEROFFER_FOLLOWUP,J.PROCESS_SUPPLIER_COUNTEROFFER,J.SUPPLIER_COUNTEROFFER,J.INITIATE_COUNTEROFFER,J.COUNTEROFFER,"UNKNOWN_OLD_ALIAS"];
  const payloadJson=JSON.stringify({enquiryId:e.id,replyId:"old-reply",quoteId:"old-quote",offerId:"old-offer",version:"old",round:"1",itemIds:[]});
  const base={organizationId:org,payloadJson,runAfter:new Date(Date.now()-10000),priority:100000};
  const f=vi.fn(async()=>{throw Error("Retired procurement must never leave the process")});vi.stubGlobal("fetch",f);
  try{
   for(const [index,kind] of kinds.entries()){
    const j=await db.backgroundJob.create({data:{...base,type:kind,idempotencyKey:n+":"+index}});
    if(kind===J.SOURCING_TICK){
     const s=await drainScheduledWork({invocationId:"retirement-cron-"+n,scope:{organizationId:org,types:[kind]},maxJobs:1,concurrency:1});expect(s).toMatchObject({claimed:1,completed:0,parked:1,deadLettered:0});
    }else{
     expect(await runNextJob("retirement-worker",{organizationId:org,types:[kind as JobType]})).toMatchObject({jobId:j.id,outcome:"parked"});
    }
    const settled=await db.backgroundJob.findUniqueOrThrow({where:{id:j.id}});
    expect(settled).toMatchObject({status:"PARKED",progress:RETIRED_PROCUREMENT_REASON,payloadJson,attempts:1,lockedBy:null});
    expect(await db.jobProgressEvent.count({where:{organizationId:org,jobId:j.id,state:"REVIEW"}})).toBe(1);
    await expect(retryJob(j.id,"test")).rejects.toThrow();
   }
   const unknown=await db.backgroundJob.create({data:{...base,type:"UNKNOWN_NO_OP",payloadJson:"{}",idempotencyKey:n+":unknown"}});
   await expect(processJob(unknown.id,"test")).rejects.toThrow("Unrecognized job type");
   expect(await db.approval.findUniqueOrThrow({where:{id:ap.id}})).toEqual(ap);
   expect(await db.enquiry.findUniqueOrThrow({where:{id:e.id}})).toEqual(e);
   expect(await db.appSetting.findUniqueOrThrow({where:{organizationId_key:{organizationId:org,key:historicalV1.key}}})).toEqual(historicalV1);
   expect(await db.enquiryItem.count({where:{enquiryId:e.id}})).toBe(0);
   expect(await db.outboundMessage.count({where:{organizationId:org}})).toBe(0);
   expect(await db.aiUsage.count({where:{organizationId:org}})).toBe(0);
   expect(f).not.toHaveBeenCalled();
  } finally {vi.unstubAllGlobals();}
 },90000);
});
