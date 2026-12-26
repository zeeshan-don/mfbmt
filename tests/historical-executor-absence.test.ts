import {randomUUID} from "node:crypto";
import {expect,it,vi} from "vitest";
import {db,rawDb} from "../src/lib/db";
import {runWithTenant} from "../src/lib/tenant";
import {JOB_TYPES} from "../src/lib/constants";
import {runNextJob} from "../src/lib/workflow/process";
import {dispatchPendingForEnquiry,freezeOutreachPlan} from "../src/lib/unattended/planning";
import {configureRecordingTransport,getRecordedTransportMessages,resetRecordedTransportMessages} from "../src/lib/unattended/transport";

it.each(["LEGACY_ENQUIRY","COMPANY_ROUNDS"] as const)("retired executor cannot promote historical %s records, even after a policy resume and repeated stale queue/dispatch requests",async sourcingMode=>{
 expect(new URL(process.env.DATABASE_URL!).hostname).toBe("127.0.0.1");expect(process.env.ARGUS_TRANSPORT).toBe("recording");expect(process.env.NODE_OPTIONS).toContain("integration-net-fence");
 const org=(await rawDb.organization.create({data:{slug:"executor-retired-"+randomUUID(),name:"Historical authority fixture"}})).id;
 const fetch=vi.fn(async()=>{throw Error("Historical execution may not call a provider")});vi.stubGlobal("fetch",fetch);resetRecordedTransportMessages();configureRecordingTransport({mode:"record"});
 try{await runWithTenant({organizationId:org,source:"test"},async()=>{
  const e=await db.enquiry.create({data:{organizationId:org,publicRef:"ENQ-PRIOR-"+randomUUID(),channel:"EMAIL",rawText:"Please quote four SS valves",classification:"RFQ",status:"SOURCING"}});
  const line=await db.enquiryItem.create({data:{organizationId:org,enquiryId:e.id,lineNo:1,description:"SS valve",quantity:4,unit:"pcs",reviewStatus:"CONFIRMED",quantityToSource:4}});
  const s=await db.supplier.create({data:{organizationId:org,name:"Former verified vendor",email:"vendor@retired.invalid",status:"ACTIVE",identityStatus:"VERIFIED"}});
  const t=await db.supplierThread.create({data:{organizationId:org,enquiryId:e.id,supplierId:s.id,supplierEmail:s.email!,token:randomUUID(),correlationToken:randomUUID()}});
  const records=[];
  for(const [i,status] of ["PENDING","FAILED_SAFE","UNKNOWN","SENT"].entries()){
   const key="historical-"+randomUUID();const out=await db.outboundMessage.create({data:{organizationId:org,operationKey:key,kind:"SUPPLIER_RFQ",channel:"EMAIL",recipient:s.email!,subject:"Previous RFQ",body:"Retained original",relatedType:"Enquiry",relatedId:e.id,status,attempts:status==="PENDING"?0:1,...(status==="SENT"?{providerMessageId:"fixture-receipt-"+i,sentAt:new Date(0)}:{})}});
   const message=await db.sourcingMessage.create({data:{organizationId:org,enquiryId:e.id,threadId:t.id,operationKey:key,kind:"RFQ_INITIAL",round:i+1,recipient:s.email!,subject:"Previous RFQ",body:"Retained original",status:status==="PENDING"?"QUEUED":status==="UNKNOWN"?"UNCERTAIN":status,outboundMessageId:out.id}});
   records.push({out,message});
  }
  const policy=await db.sourcingPolicy.create({data:{organizationId:org,sourcingMode,commercialWorkflow:"OWNER_APPROVAL",outreachEnabled:true,negotiationEnabled:true,followUpEnabled:true,pausedAt:new Date()}});
  await db.sourcingPolicy.update({where:{organizationId:org},data:{pausedAt:null}});
  const ready=await db.sourcingPolicy.findUniqueOrThrow({where:{organizationId:org}});
  const retiredTypes=[JOB_TYPES.EXTRACT_ENQUIRY,JOB_TYPES.REPROCESS_DOCUMENTS,JOB_TYPES.CHECK_INVENTORY,JOB_TYPES.CHECK_INVENTORY_BATCH,JOB_TYPES.RUN_SOURCING,JOB_TYPES.RUN_DEEP_RESEARCH,JOB_TYPES.SEND_SUPPLIER_RFQ,JOB_TYPES.BUILD_QUOTATION,JOB_TYPES.SUPPLIER_REMINDER,JOB_TYPES.EXTRACT_SUPPLIER_REPLY,JOB_TYPES.REVIEW_PROCUREMENT,JOB_TYPES.SOURCING_ENQUIRY,JOB_TYPES.RETRY_OPTION_DISCOVERY,JOB_TYPES.SOURCING_TICK,JOB_TYPES.PROCESS_COUNTEROFFER,JOB_TYPES.SUPPLIER_COUNTEROFFER,JOB_TYPES.COUNTEROFFER_FOLLOWUP] as const;
  for(const type of retiredTypes){
   const job=await db.backgroundJob.create({data:{organizationId:org,type,payloadJson:JSON.stringify({enquiryId:e.id,enquiryItemId:line.id}),idempotencyKey:randomUUID()}});
   const result=await runNextJob("retired-proof",{organizationId:org,types:[type]});expect(result).toMatchObject({jobId:job.id,outcome:"parked"});
   expect(await db.backgroundJob.findUniqueOrThrow({where:{id:job.id}})).toMatchObject({status:"PARKED"});
  }
  await expect(freezeOutreachPlan(e.id)).rejects.toThrow();
  for(const ids of [[],records.map(r=>r.message.id)]){const result=await dispatchPendingForEnquiry(e.id,ids.length?{exactRfqMessageIds:ids}:undefined);expect(result).toMatchObject({attempted:0,sent:0});}
  expect(await db.enquiry.findUnique({where:{id:e.id}})).toEqual(e);expect(await db.enquiryItem.findMany({where:{enquiryId:e.id}})).toEqual([line]);expect(await db.supplierThread.findMany({where:{enquiryId:e.id}})).toEqual([t]);expect(await db.sourcingPolicy.findUnique({where:{organizationId:org}})).toEqual(ready);expect(policy.pausedAt).not.toBeNull();
  for(const r of records){expect(await db.outboundMessage.findUnique({where:{id:r.out.id}})).toEqual(r.out);expect(await db.sourcingMessage.findUnique({where:{id:r.message.id}})).toEqual(r.message);}
  expect(await db.sourcingMessage.count({where:{enquiryId:e.id}})).toBe(4);expect(await db.sourcingOfferVersion.count()).toBe(0);expect(await db.customerQuotation.count()).toBe(0);expect(await db.purchaseOrder.count()).toBe(0);expect(await db.approval.count()).toBe(0);expect(await db.aiUsage.count()).toBe(0);expect(getRecordedTransportMessages()).toHaveLength(0);expect(fetch).not.toHaveBeenCalled();
 });}finally{vi.unstubAllGlobals();configureRecordingTransport(null);}
},120000);
