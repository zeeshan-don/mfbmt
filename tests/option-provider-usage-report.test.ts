import { afterEach,expect,it,vi } from "vitest";
import { randomUUID } from "node:crypto";
import { db,rawDb } from "../src/lib/db";
import { runWithTenant } from "../src/lib/tenant";
import { ingestInboundMessage } from "../src/lib/workflow/enquiry";
import { runNextJob } from "../src/lib/workflow/process";
import { discoverEnquiryLines } from "../src/lib/unattended/discovery";
import { optionRetryTimer } from "../src/lib/unattended/optionDiscoveryRecovery";
import { loadOptionProviderUsage, optionUsageEventType, recordOptionProviderUsage } from "../src/lib/unattended/optionUsage";
import { aiBudgetStatus } from "../src/lib/limits";
import { getMonthlyUsage, usageCsv } from "../src/lib/usage";

vi.mock("../src/lib/env",async load=>{
 const real=await load<typeof import("../src/lib/env")>();
 return {...real,env:{...real.env,WEB_SEARCH_PROVIDER:"tavily",TAVILY_API_KEY:"local-test-only",SERPER_API_KEY:"",
   BRAVE_SEARCH_API_KEY:"",EXCHANGE_RATE_PROVIDER:"none",SEARCH_REQUEST_TIMEOUT_MS:1000}};
});
const a="SS BOLT 16X70",b="SS SELF LOCKING NUT M16",buyer="buyer@local-fixture.test";
afterEach(()=>vi.unstubAllGlobals());
async function tenant() {
 const org=await rawDb.organization.create({data:{slug:"option-usage-"+randomUUID(),name:"Local options usage",country:"AE"}});
 await runWithTenant({organizationId:org.id,source:"test"},async()=>{
  await db.contact.create({data:{organizationId:org.id,kind:"CUSTOMER",email:buyer}});
  await db.sourcingPolicy.create({data:{organizationId:org.id,outreachEnabled:true,commercialWorkflow:"OWNER_APPROVAL",sourcingMode:"COMPANY_ROUNDS",
    escalationJson:JSON.stringify({allowSourceOptionsDiscovery:true,maxSearchQueries:2,maxOptionSearchRetries:1})}});
 });
 return org.id;
}
async function intake(organizationId:string,description:string,quantity:number,lookup=true){
 const {messageId}=await ingestInboundMessage({channel:"EMAIL",externalMessageId:randomUUID(),from:buyer,subject:"Request for quotation",
   body:["Dear Sir,","Please quote the following items.","1."+description+"-"+quantity+"NOS"].join("\n")});
 const types=lookup?(["INGEST_MESSAGE","EXTRACT_ENQUIRY","SOURCING_ENQUIRY"] as const):(["INGEST_MESSAGE","EXTRACT_ENQUIRY"] as const);
 for(const type of types)
  expect(await runNextJob("option-usage-test",{organizationId,types:[type]})).toMatchObject({ran:true,outcome:"completed"});
 const message=await db.message.findFirstOrThrow({where:{id:messageId}});
 const line=await db.enquiryItem.findFirstOrThrow({where:{enquiryId:message.enquiryId!}});
 return {enquiryId:message.enquiryId!,line,message};
}
it("rolls up four logged search phases, not SearchQuery rows or a mutable line snapshot",async()=>{
 const firstTenant=await tenant(),otherTenant=await tenant();
 const timer=vi.spyOn(optionRetryTimer,"after").mockImplementation(at=>new Date(at.valueOf()-1000));
 const fetchMock=vi.fn(async (url:string,request:RequestInit)=>{
  if(new URL(url).hostname!=="api.tavily.com")throw Error("Nonfixture provider/access");
  const query=JSON.parse(String(request.body)).query;
  return query.startsWith(b)?Response.json({status:"temporary outage"},{status:503}):Response.json({results:[]});
 });
 vi.stubGlobal("fetch",fetchMock);
 try{await runWithTenant({organizationId:firstTenant,source:"test"},async()=>{
  const first=await intake(firstTenant,a,30);
  const second=await intake(firstTenant,a,45);
  const recovery=await intake(firstTenant,b,50);
  expect(await runNextJob("option-usage-recovery",{organizationId:firstTenant,types:["RETRY_OPTION_DISCOVERY"]})).toMatchObject({ran:true,outcome:"completed"});
  expect(fetchMock.mock.calls.filter(([url])=>String(url).includes("tavily"))).toHaveLength(3);
  expect(await loadOptionProviderUsage({enquiryId:first.enquiryId})).toMatchObject({recordedOperations:1,providerRequests:1,reusedProviderResponses:0});
  expect(await loadOptionProviderUsage({enquiryId:second.enquiryId})).toMatchObject({recordedOperations:1,providerRequests:0,reusedProviderResponses:1});
  expect(await loadOptionProviderUsage({enquiryId:recovery.enquiryId})).toMatchObject({recordedOperations:2,providerRequests:2,recoveryProviderRequests:1});
  await discoverEnquiryLines(recovery.enquiryId);
  expect(fetchMock.mock.calls.filter(([url])=>String(url).includes("tavily"))).toHaveLength(3);
  // A copied/stale result snapshot is not a provider telemetry event.
  await db.sourcingDiscoveryLine.updateMany({where:{enquiryId:second.enquiryId},data:{resultJson:JSON.stringify({
    action:"OPTIONS_DISCOVERY",providerUsage:{adapterInvocations:20,providerRequests:500},
  })}});
  const usage=await getMonthlyUsage();
  expect(usage.optionProviderUsage).toEqual({recordedOperations:4,measuredOperations:4,providerRequests:3,
    reusedProviderResponses:1,recoveryProviderRequests:1,unknownOperations:0,incomplete:false});
  expect(usageCsv(usage)).toContain('"option_provider_requests_recorded","3"');
  expect(usageCsv(usage)).toContain('"option_recovery_provider_requests_recorded","1"');
  expect(usageCsv(usage)).not.toMatch(/supplier.*cost|option.*(USD|AED)/i);
  const events=await db.sourcingEvent.findMany({where:{type:optionUsageEventType}});
  expect(events).toHaveLength(4);
  expect(events.every(e=>![a,b,buyer,"catalogue","local-test-only"].some(s=>e.payloadJson.includes(s)))).toBe(true);
  expect(await db.supplierOffer.count()).toBe(0);
  expect(await db.outboundMessage.count()).toBe(0);
  expect(await loadOptionProviderUsage({organizationId:otherTenant})).toBeNull();
  expect(await loadOptionProviderUsage({until:new Date(Date.now()-86_400_000)})).toBeNull();
  await db.sourcingEvent.create({data:{organizationId:firstTenant,enquiryId:second.enquiryId,type:optionUsageEventType,
    payloadJson:events.find(e=>e.enquiryId===first.enquiryId)!.payloadJson}});
  expect(await loadOptionProviderUsage({enquiryId:second.enquiryId})).toMatchObject({recordedOperations:1,providerRequests:0,reusedProviderResponses:1,incomplete:true});
 });await runWithTenant({organizationId:otherTenant,source:"test"},async()=>{
  expect(await loadOptionProviderUsage()).toBeNull();
 });}finally{timer.mockRestore();}
},90000);

it("distinguishes recorded free calls from missing AI valuation in reports and the paid budget gate", async () => {
 const local=await tenant(),foreign=await tenant();
 const ai=(organizationId:string,estimatedCostUsd:number|null)=>db.aiUsage.create({data:{organizationId,jobType:"cost-proof",provider:"local-fixture",model:"fixture",estimatedCostUsd}});
 await runWithTenant({organizationId:foreign,source:"test"},()=>ai(foreign,null));
 await runWithTenant({organizationId:local,source:"test"},async()=>{
   await ai(local,0);
   expect(await getMonthlyUsage()).toMatchObject({aiCalls:1,aiCostUsd:0,aiCostUnvaluedCalls:0});
   expect((await aiBudgetStatus()).allowed).toBe(true);
   await ai(local,0.25); await ai(local,null);
   const mixed=await getMonthlyUsage();
   expect(mixed).toMatchObject({aiCalls:3,aiCostUsd:null,aiCostAed:null,aiCostKnownSubtotalUsd:0.25,aiCostUnvaluedCalls:1});
   expect(usageCsv(mixed)).toContain('"ai_cost_usd",""');
   expect(usageCsv(mixed)).toContain('"ai_cost_unvalued_calls","1"');
   expect(await aiBudgetStatus()).toMatchObject({allowed:false,spentAed:null,reason:"UNVALUED_CALLS"});
 });
});
it("keeps missing provider counters unknown, and rejected foreign-source records do not add requests",async()=>{
 // Read-only historical report contract. The fixture represents a persisted
 // pre-cutover source/line; no old worker or live discovery is invoked.
 async function retainedHistorical(organizationId:string,quantity:number){
  expect(new URL(process.env.DATABASE_URL!).hostname).toBe("127.0.0.1");
  const fetch=vi.fn(async()=>{throw Error("No network for historical report")});vi.stubGlobal("fetch",fetch);
  const {messageId}=await ingestInboundMessage({channel:"EMAIL",externalMessageId:randomUUID(),from:buyer,subject:"Archived request for quotation",body:"Please quote "+a+" "+quantity+"NOS"});
  const message=await db.message.findFirstOrThrow({where:{organizationId,id:messageId,enquiryId:null}});expect(message.bodyHash).toBeTruthy();
  const enq=await db.enquiry.create({data:{organizationId,publicRef:"ARCHIVE-"+randomUUID(),channel:"EMAIL",conversationId:message.conversationId,customerEmail:buyer,rawText:message.body??"",classification:"RFQ",status:"READY"}});
  const line=await db.enquiryItem.create({data:{organizationId,enquiryId:enq.id,description:a,quantity,unit:"NOS",sourceKey:"archive-line-"+message.id}});
  const bound=await db.message.update({where:{id:message.id},data:{enquiryId:enq.id,classification:"RFQ",classificationSource:"rules",processingStatus:"PROCESSED"}});
  expect(fetch).not.toHaveBeenCalled();return {enquiryId:enq.id,line,message:bound};
 }
 const local=await tenant(),foreign=await tenant();
 const foreignRow=await runWithTenant({organizationId:foreign,source:"test"},()=>retainedHistorical(foreign,1));
 await runWithTenant({organizationId:local,source:"test"},async()=>{
  const {enquiryId,line,message}=await retainedHistorical(local,30);
  const event={organizationId:local,enquiryId,enquiryItemId:line.id,sourceMessageId:message.id,
   sourceKey:line.sourceKey!,sourceBodyHash:message.bodyHash!,phase:"INITIAL" as const,requestLimit:1};
  await recordOptionProviderUsage({...event,providerRequests:null,reusedProviderResponses:null});
  expect(await loadOptionProviderUsage({enquiryId})).toEqual({recordedOperations:1,measuredOperations:0,providerRequests:null,
    reusedProviderResponses:null,recoveryProviderRequests:null,unknownOperations:1,incomplete:true});
  await recordOptionProviderUsage({...event,organizationId:foreign,providerRequests:1,reusedProviderResponses:0});
  await recordOptionProviderUsage({...event,enquiryItemId:foreignRow.line.id,providerRequests:1,reusedProviderResponses:0});
  expect(await loadOptionProviderUsage({enquiryId})).toMatchObject({recordedOperations:1,unknownOperations:1,providerRequests:null,incomplete:true});
  const month=await getMonthlyUsage();
  expect(usageCsv(month)).toContain('"option_provider_requests_recorded",""');
 });
},90000);
