import { afterEach, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { db,rawDb } from "../src/lib/db";
import { runWithTenant } from "../src/lib/tenant";
import { ingestInboundMessage } from "../src/lib/workflow/enquiry";
import { runNextJob } from "../src/lib/workflow/process";
import { discoverEnquiryLines } from "../src/lib/unattended/discovery";
import { optionRetryTimer } from "../src/lib/unattended/optionDiscoveryRecovery";
import { webSearchAdapter } from "../src/lib/sourcing/adapters/web";
import { setPublicPageFetcherForTests } from "../src/lib/sourcing/pages";

vi.mock("../src/lib/env",async load=>{
  const real=await load<typeof import("../src/lib/env")>();
  return {...real,env:{...real.env,WEB_SEARCH_PROVIDER:"auto",TAVILY_API_KEY:"local-fake",
    SERPER_API_KEY:"local-fake",BRAVE_SEARCH_API_KEY:"local-fake",SEARCH_REQUEST_TIMEOUT_MS:1000}};
});
const a="SS BOLT 16X70",b="MS NUT&BOLT 12X50",down="SS SELF LOCKING NUT M16";
const buyer="buyer@options-buyer.test",seller="sales@options-seller.test",site="https://options-seller.test";
const product=site+"/products/bulk",context={request:{description:a,quantity:30,unit:"NOS"},fetchPages:false};
const requestCount=(r:Awaited<ReturnType<typeof webSearchAdapter.search>>)=>r.providerRuns!.reduce((n,p)=>n+(p.requests??0),0);
afterEach(()=>{vi.unstubAllGlobals();setPublicPageFetcherForTests(null);});

it("bounds metered attempts rather than headlines: one phrase made five requests without the cap; one with it",async()=>{
  const request=vi.fn(async (url:string|URL)=>{
    if (new URL(url).hostname==="api.search.brave.com")
      return Response.json({web:{results:[{title:a,url:product,description:a}]}});
    return Response.json({status:"temporary outage"},{status:503});
  });
  vi.stubGlobal("fetch",request);
  const baseline=await webSearchAdapter.search([a],{...context,forceLiveSearch:true});
  expect(requestCount(baseline)).toBe(5);
  expect(request.mock.calls).toHaveLength(5);
  expect(baseline.candidates).toHaveLength(1);
  request.mockClear();
  const guarded=await webSearchAdapter.search([a],{...context,forceLiveSearch:true,providerRequestLimit:1});
  expect(requestCount(guarded)).toBe(1);
  expect(request).toHaveBeenCalledTimes(1);
  expect(guarded.status).toBe("FAILED");
  expect(guarded.queries.some(q=>q.error?.includes("Tavily HTTP 503"))).toBe(true);
});

async function workspace(recover:boolean) {
  const org=await rawDb.organization.create({data:{slug:"lookup-cost-"+randomUUID(),name:"Scoped local lookup",country:"AE"}});
  await runWithTenant({organizationId:org.id,source:"test"},async()=>{
    await db.contact.create({data:{organizationId:org.id,kind:"CUSTOMER",email:buyer}});
    await db.supplier.create({data:{organizationId:org.id,name:"Local catalogue",email:seller,domain:"options-seller.test",
      website:site,identityStatus:"VERIFIED",status:"ACTIVE"}});
    await db.sourcingPolicy.create({data:{organizationId:org.id,outreachEnabled:true,commercialWorkflow:"OWNER_APPROVAL",
      sourcingMode:"COMPANY_ROUNDS",escalationJson:JSON.stringify({allowSourceOptionsDiscovery:true,
        maxSearchQueries:recover?2:1,maxOptionSearchRetries:recover?1:0})}});
  });
  return org.id;
}
async function sendLocal(organizationId:string,rows:[string,number][]) {
  const {messageId}=await ingestInboundMessage({channel:"EMAIL",externalMessageId:randomUUID(),from:buyer,subject:"Request for quotation",
    body:["Dear Sir,","Please quote the following items.",...rows.map(([s,q],i)=>(i+1)+"."+s+"-"+q+"NOS")].join("\n")});
  for (const type of ["INGEST_MESSAGE","EXTRACT_ENQUIRY","SOURCING_ENQUIRY"] as const)
    expect(await runNextJob("local-cost-proof",{organizationId,types:[type]})).toMatchObject({ran:true,outcome:"completed"});
  const m=await db.message.findFirstOrThrow({where:{id:messageId}});
  expect(m.enquiryId).toBeTruthy();
  const items=await db.enquiryItem.findMany({where:{enquiryId:m.enquiryId!,retiredAt:null},orderBy:{lineNo:"asc"}});
  expect(items.map(i=>[i.description,i.quantity])).toEqual(rows);
  return {enquiryId:m.enquiryId!,items};
}
const read=async(e:string,i:string)=>{
  const r=await db.sourcingDiscoveryLine.findFirstOrThrow({where:{enquiryId:e,enquiryItemId:i}});
  return JSON.parse(r.resultJson);
};
it("measures real provider cache reuse across independent native enquiries; tenant boundary/expiry require another request",async()=>{
  const lookup=vi.fn(async (url:string|URL)=>{
    if (new URL(url).hostname!=="api.tavily.com") throw Error("Unexpected provider in local fixture");
    return Response.json({results:[{title:"Fasteners catalogue",url:product,content:"We supply "+a+" and "+b+". AED 1.23."}]});
  });
  vi.stubGlobal("fetch",lookup);
  const listing="We supply "+a+" and "+b+" industrial fasteners for sale.";
  const page=vi.fn(async (url:string)=>({ok:true as const,status:"OK" as const,finalUrl:url,links:[],
    text:listing+" Email "+seller,html:"<p>"+listing+'</p><a href="mailto:'+seller+'">Sales</a>'}));
  setPublicPageFetcherForTests(page);
  const home=await workspace(false),other=await workspace(false);
  await runWithTenant({organizationId:home,source:"test"},async()=>{
    const first=await sendLocal(home,[[a,30],[b,50]]);
    expect(lookup).toHaveBeenCalledTimes(2);
    for(const i of first.items)
      expect(await read(first.enquiryId,i.id)).toMatchObject({optionObservations:1,stockQty:null,toSource:null,
        providerUsage:{adapterInvocations:1,providerRequests:1,reusedProviderResponses:0,providerRequestLimit:1}});
    const second=await sendLocal(home,[[a,45]]);
    expect(second.enquiryId).not.toBe(first.enquiryId);
    expect(second.items[0].id).not.toBe(first.items[0].id);
    expect(lookup).toHaveBeenCalledTimes(2);
    expect(page).toHaveBeenCalledTimes(1);
    expect(await read(second.enquiryId,second.items[0].id)).toMatchObject({optionObservations:1,stockQty:null,toSource:null,
      providerUsage:{adapterInvocations:1,providerRequests:0,reusedProviderResponses:1,providerRequestLimit:1}});
    const own=await db.sourcingCandidateEvidence.findMany({where:{source:"OPTIONS_DISCOVERY"},select:{enquiryId:true,createdAt:true,qualified:true}});
    expect(own).toHaveLength(3);
    expect(own.every(x=>x.createdAt.valueOf()===own[0].createdAt.valueOf()&&!x.qualified)).toBe(true);
    await discoverEnquiryLines(second.enquiryId);
    expect(lookup).toHaveBeenCalledTimes(2);
    expect(await read(second.enquiryId,second.items[0].id)).toMatchObject({providerOutcome:"CURRENT_PROOF_REUSED",
      providerUsage:{providerRequests:0,reusedProviderResponses:1}});
    await rawDb.searchCache.updateMany({where:{organizationId:home,kind:"PROVIDER_SEARCH"},data:{expiresAt:new Date(Date.now()-1000)}});
    const renewed=await sendLocal(home,[[a,60]]);
    expect(lookup).toHaveBeenCalledTimes(3);
    expect(page).toHaveBeenCalledTimes(1);
    expect(await read(renewed.enquiryId,renewed.items[0].id)).toMatchObject({providerUsage:{providerRequests:1,reusedProviderResponses:0}});
    expect(await db.supplierOffer.count()).toBe(0);
    expect(await db.outboundMessage.count()).toBe(0);
  });
  await runWithTenant({organizationId:other,source:"test"},async()=>{
    const separate=await sendLocal(other,[[a,30]]);
    expect(lookup).toHaveBeenCalledTimes(4);
    expect(page).toHaveBeenCalledTimes(2);
    expect(await read(separate.enquiryId,separate.items[0].id)).toMatchObject({providerUsage:{providerRequests:1,reusedProviderResponses:0}});
    expect(await db.sourcingCandidateEvidence.count({where:{source:"OPTIONS_DISCOVERY"}})).toBe(1);
  });
},90000);

it("retains one physically budgeted recovery call after temporary failure, with no repeated searches before or after it",async()=>{
  const request=vi.fn(async()=>Response.json({status:"temporary outage"},{status:503}));
  vi.stubGlobal("fetch",request);
  const timer=vi.spyOn(optionRetryTimer,"after").mockImplementation(at=>new Date(at.valueOf()-1000));
  const org=await workspace(true);
  try{await runWithTenant({organizationId:org,source:"test"},async()=>{
    const {enquiryId,items:[line]}=await sendLocal(org,[[down,50]]);
    expect(request).toHaveBeenCalledTimes(1);
    expect(await read(enquiryId,line.id)).toMatchObject({retryDisposition:"SCHEDULED",optionObservations:0,
      providerUsage:{providerRequests:1,providerRequestLimit:1,reusedProviderResponses:0}});
    await discoverEnquiryLines(enquiryId);
    expect(request).toHaveBeenCalledTimes(1);
    expect(await runNextJob("local-cost-recovery",{organizationId:org,types:["RETRY_OPTION_DISCOVERY"]})).toMatchObject({ran:true,outcome:"completed"});
    expect(request).toHaveBeenCalledTimes(2);
    expect(await read(enquiryId,line.id)).toMatchObject({retryDisposition:"RETRY_EXHAUSTED",optionObservations:0,
      providerUsage:{providerRequests:1},recoveryProviderUsage:{providerRequests:1,providerRequestLimit:1}});
    await discoverEnquiryLines(enquiryId);
    expect(request).toHaveBeenCalledTimes(2);
    expect(await db.backgroundJob.count({where:{type:"RETRY_OPTION_DISCOVERY"}})).toBe(1);
    expect(await db.sourcingCandidateEvidence.count()).toBe(0);
    expect(await db.outboundMessage.count()).toBe(0);
  });}finally{timer.mockRestore();}
},90000);
