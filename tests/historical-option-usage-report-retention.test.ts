import {createHash,randomUUID} from "node:crypto";
import {expect,it,vi} from "vitest";
import {db,rawDb} from "../src/lib/db";
import {runWithTenant} from "../src/lib/tenant";
import {loadOptionProviderUsage,optionUsageEventType,recordOptionProviderUsage} from "../src/lib/unattended/optionUsage";
import {getMonthlyUsage,usageCsv} from "../src/lib/usage";
vi.mock("../src/lib/env",async load=>{const real=await load<typeof import("../src/lib/env")>();return {...real,env:{...real.env,EXCHANGE_RATE_PROVIDER:"none"}}});
it("retained historic provider-usage receipts keep actual, cached, retry and unknown totals while rejecting foreign or altered source scope without execution",async()=>{
 expect(process.env.ARGUS_TRANSPORT).toBe("recording");expect(new URL(process.env.DATABASE_URL!).hostname).toBe("127.0.0.1");expect(process.env.NODE_OPTIONS).toContain("integration-net-fence");
 const org=(await rawDb.organization.create({data:{slug:"history-usage-"+randomUUID(),name:"Historic usage fixture",country:"AE"}})).id,other=(await rawDb.organization.create({data:{slug:"foreign-usage-"+randomUUID(),name:"Foreign fixture",country:"AE"}})).id;
 const within=<T,>(organizationId:string,f:()=>Promise<T>)=>runWithTenant({organizationId,source:"test"},f);
 // Exact prior-classified historical source snapshots, not a fresh ingress or retired worker election.
 const make=async(organizationId:string)=>within(organizationId,async()=>{
  const body="Historical RFQ source: 25 PCS stainless nuts",bodyHash=createHash("sha256").update(body).digest("hex"),sourceKey="historical-line-"+randomUUID();
  const e=await db.enquiry.create({data:{organizationId,publicRef:"ENQ-HIST-"+randomUUID(),channel:"EMAIL",rawText:body,status:"READY",classification:"RFQ"}});
  const conv=await db.conversation.create({data:{organizationId,channel:"EMAIL",externalId:randomUUID()}});
  const m=await db.message.create({data:{organizationId,conversationId:conv.id,enquiryId:e.id,channel:"EMAIL",direction:"INBOUND",externalMessageId:randomUUID(),fromAddress:"historic@fixture.invalid",body,bodyHash,bodyRetained:true,processingStatus:"PROCESSED",classification:"RFQ"}});
  const line=await db.enquiryItem.create({data:{organizationId,enquiryId:e.id,description:"Stainless nuts",quantity:25,unit:"pcs",sourceKey,reviewStatus:"PENDING"}});
  return {organizationId,enquiryId:e.id,enquiryItemId:line.id,sourceMessageId:m.id,sourceKey,sourceBodyHash:bodyHash};
 });
 const http=vi.spyOn(globalThis,"fetch").mockImplementation(async()=>{throw Error("No provider call authorized")});
 try{
  const first=await make(org),second=await make(org),third=await make(org),unknown=await make(org),foreign=await make(other);
  await within(other,()=>recordOptionProviderUsage({...foreign,phase:"INITIAL",requestLimit:1,providerRequests:1,reusedProviderResponses:0}));
  await within(org,async()=>{
   await recordOptionProviderUsage({...first,phase:"INITIAL",requestLimit:1,providerRequests:1,reusedProviderResponses:0});
   await recordOptionProviderUsage({...second,phase:"INITIAL",requestLimit:1,providerRequests:0,reusedProviderResponses:1});
   await recordOptionProviderUsage({...third,phase:"INITIAL",requestLimit:1,providerRequests:1,reusedProviderResponses:0});
   await recordOptionProviderUsage({...third,phase:"RECOVERY",requestLimit:1,providerRequests:1,reusedProviderResponses:0});
   expect((await getMonthlyUsage()).optionProviderUsage).toEqual({recordedOperations:4,measuredOperations:4,providerRequests:3,reusedProviderResponses:1,recoveryProviderRequests:1,unknownOperations:0,incomplete:false});
   expect(usageCsv(await getMonthlyUsage())).toContain('"option_provider_requests_recorded","3"');
   await recordOptionProviderUsage({...unknown,phase:"INITIAL",requestLimit:1,providerRequests:null,reusedProviderResponses:null});
   const expected={recordedOperations:1,measuredOperations:0,providerRequests:null,reusedProviderResponses:null,recoveryProviderRequests:null,unknownOperations:1,incomplete:true};
   expect(await loadOptionProviderUsage({enquiryId:unknown.enquiryId})).toEqual(expected);
   await recordOptionProviderUsage({...unknown,organizationId:other,phase:"INITIAL",requestLimit:1,providerRequests:1,reusedProviderResponses:0});
   await recordOptionProviderUsage({...unknown,enquiryItemId:foreign.enquiryItemId,phase:"INITIAL",requestLimit:1,providerRequests:1,reusedProviderResponses:0});
   await recordOptionProviderUsage({...unknown,sourceMessageId:foreign.sourceMessageId,phase:"INITIAL",requestLimit:1,providerRequests:1,reusedProviderResponses:0});
   expect(await loadOptionProviderUsage({enquiryId:unknown.enquiryId})).toEqual(expected);
   expect(await loadOptionProviderUsage({organizationId:other})).toBeNull();expect(await loadOptionProviderUsage({enquiryId:foreign.enquiryId})).toBeNull();
   const original=await db.sourcingEvent.findFirstOrThrow({where:{type:optionUsageEventType,enquiryId:first.enquiryId}});await db.sourcingEvent.create({data:{organizationId:org,enquiryId:unknown.enquiryId,type:optionUsageEventType,payloadJson:original.payloadJson}});
   expect(await loadOptionProviderUsage({enquiryId:unknown.enquiryId})).toEqual(expected);
   const monthly=await getMonthlyUsage();expect(monthly.optionProviderUsage).toEqual({recordedOperations:5,measuredOperations:4,providerRequests:3,reusedProviderResponses:1,recoveryProviderRequests:1,unknownOperations:1,incomplete:true});
   expect(usageCsv(monthly)).toContain('"option_provider_requests_recorded","3"');expect(usageCsv(monthly)).toContain('"option_provider_operations_unmeasured","1"');
   expect(await db.backgroundJob.count()).toBe(0);expect(await db.aiUsage.count()).toBe(0);expect(await db.outboundMessage.count()).toBe(0);expect(await db.supplierOffer.count()).toBe(0);
  });
  await within(other,async()=>{expect(await loadOptionProviderUsage()).toMatchObject({recordedOperations:1,providerRequests:1});expect(await loadOptionProviderUsage({organizationId:org})).toBeNull();expect(await loadOptionProviderUsage({enquiryId:unknown.enquiryId})).toBeNull();});expect(http).not.toHaveBeenCalled();
 }finally{http.mockRestore();}
},60000);
