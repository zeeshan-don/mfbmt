import { expect,it,vi } from "vitest";
import { randomUUID } from "node:crypto";
import { db,rawDb } from "../src/lib/db";
import { runWithTenant } from "../src/lib/tenant";
import { ingestInboundMessage } from "../src/lib/workflow/enquiry";
import { runNextJob } from "../src/lib/workflow/process";
import { discoverEnquiryLines } from "../src/lib/unattended/discovery";
import { optionProviderFailureKind } from "../src/lib/unattended/vendorOptionsDiscovery";
import { optionRetryTimer } from "../src/lib/unattended/optionDiscoveryRecovery";

import { webSearchAdapter } from "../src/lib/sourcing/adapters/web";
const org="org_mfbmt",buyer="registered@customer.test",seller="procurement@seller.test",url="https://seller.test";
const order=[["SS BOLT 16X70",30],["SS SELF LOCKING NUT M16",50],["MS TAPPING BOLT FULL THREAD M20X40",50],["MS NUT&BOLT 20X70",80],
 ["MS NUT&BOLT 16X60",50],["MS NUT&BOLT 12X50",50],["MS NUT&BOLT 18X80",12]] as const;
const body=["DEAR SIR,","","PLEASE QUOTE U SBETS PRICE  FOR THE FOLLOWING ITEM.","",...order.map(([d,q],i)=>(i+1)+"."+d+"-"+q+"NOS")].join("\n");
it("native mail intake, queue and discovery distinguish physical stock, history-only and verified fresh contacts through a line-specific provider outage",async()=>{
 const network=vi.spyOn(globalThis,"fetch").mockRejectedValue(new Error("network disabled in this test"));
 const available=vi.spyOn(webSearchAdapter,"available").mockReturnValue(true);
 // Change only the scheduler's wait; all payloads, queue writes, real claims and
 // candidate/inventory/commercial records are produced by the application.
 const timer=vi.spyOn(optionRetryTimer,"after").mockImplementation(now=>new Date(now.getTime()-1000));
 let outage=true;
 const search=vi.spyOn(webSearchAdapter,"search").mockImplementation(async(_queries,ctx)=>{
  const desc=ctx?.request?.description??"";if(outage&&desc===order[4][0])throw Error("isolated provider outage");
  const sourceUrl=url+"/products/fastener",contact=url+"/contact",observedAt=new Date(Date.now()-5000).toISOString();
  return {adapter:"PUBLIC_WEB",label:"Controlled catalogue",status:"OK",queries:[],candidates:[{adapter:"PUBLIC_WEB",supplierName:"Seller",
    title:"Fasteners catalogue",sourceUrl,retrievedAt:new Date(),evidence:{listingType:"SUPPLIER_SITE",firstPartyListing:{sourceUrl,text:"We supply "+desc,observedAt},
    publicContacts:{contactCheckStatus:"CHECKED",emailSourceUrls:{[seller]:contact}},contactProvenance:[{status:"PUBLIC_PAGE",sourceUrl:contact,emails:[seller],retrievedAt:observedAt}]}}]};
 });
 try{await runWithTenant({organizationId:org,source:"test"},async()=>{
  await db.contact.create({data:{organizationId:org,email:buyer,kind:"CUSTOMER"}});
  const s=await db.supplier.create({data:{organizationId:org,name:"Seller catalogue",email:seller,domain:"seller.test",website:url,identityStatus:"VERIFIED",status:"ACTIVE"}});
  // Prior catalogue is a legitimate tenant input. No current item, stock decision,
  // discovery observation, quote or message is seeded.
  await db.supplierProduct.create({data:{organizationId:org,supplierId:s.id,title:order[4][0],lastSeenAt:new Date(Date.now()-86400000)}});
  const loc=await db.inventoryLocation.create({data:{organizationId:org,code:"A",name:"Warehouse A"}});
  const bindings=[];
  for(const i of [1,2,3]){
   const [description,n]=order[i],sku="SYN-"+i;
   const p=await db.product.create({data:{organizationId:org,name:description,sku,category:"Fasteners",unit:"pcs"}});
   await db.inventoryStock.create({data:{organizationId:org,productId:p.id,locationId:loc.id,quantityOnHand:i===1?0:n,quantityReserved:i===2?11:0,lastUpdatedAt:new Date(Date.now()-10000)}});
   bindings.push({description,orderUnit:"NOS",sku,productId:p.id,buyerAddress:buyer,validUntil:new Date(Date.now()+86400000).toISOString()});
  }
  await db.sourcingPolicy.create({data:{organizationId:org,outreachEnabled:true,maxItemsPerEnquiry:25,commercialWorkflow:"OWNER_APPROVAL",sourcingMode:"COMPANY_ROUNDS",
   escalationJson:JSON.stringify({allowSourceOptionsDiscovery:true,optionInventoryBindings:bindings,maxContactsPerLine:3,maxSearchQueries:2,maxOptionSearchRetries:1})}});
  const {messageId}=await ingestInboundMessage({channel:"EMAIL",externalMessageId:randomUUID(),from:buyer,subject:"Request for quotation",body});
  expect(await runNextJob("source-inbox",{organizationId:org,types:["INGEST_MESSAGE"]})).toMatchObject({ran:true,outcome:"completed"});
  expect(await runNextJob("source-reading",{organizationId:org,types:["EXTRACT_ENQUIRY"]})).toMatchObject({ran:true,outcome:"completed"});
  const m=await db.message.findUniqueOrThrow({where:{id:messageId}}),e=m.enquiryId!;
  const lines=await db.enquiryItem.findMany({where:{enquiryId:e,retiredAt:null},orderBy:{lineNo:"asc"}});
  expect(lines.map(l=>[l.description,l.quantity])).toEqual(order);
  const job=await runNextJob("source-market",{organizationId:org,types:["SOURCING_ENQUIRY"]});
  expect(job).toMatchObject({ran:true,outcome:"completed"});
  const saved=await db.sourcingDiscoveryLine.findMany({where:{enquiryId:e}});
  const decisions=lines.map(l=>JSON.parse(saved.find(f=>f.enquiryItemId===l.id)!.resultJson!));
  expect(decisions.map(x=>[x.inventoryStatus,x.stockQty,x.toSource])).toEqual([
   ["CLARIFY",null,null],["NONE",0,50],["PARTIAL",39,11],["AVAILABLE",80,0],["CLARIFY",null,null],["CLARIFY",null,null],["CLARIFY",null,null]]);
  expect(decisions.map(x=>x.optionObservations??0)).toEqual([1,1,1,0,0,1,1]);
  expect(decisions[4]).toMatchObject({providerOutcome:"TRANSIENT_PROVIDER_FAILURE",retryDisposition:"SCHEDULED",shortlist:[{supplierId:s.id,hasCurrentFirstPartyProof:false,signals:[{kind:"WORKSPACE_CATALOGUE"}]}]});
  expect(search).toHaveBeenCalledTimes(6);expect(saved).toHaveLength(7);
  expect(decisions[3].action).toBe("NONE");
  expect(await db.sourcingCandidateEvidence.count({where:{enquiryId:e,qualified:true}})).toBe(0);
  expect(await db.purchaseOrder.count()).toBe(0);expect(await db.stockReservation.count()).toBe(0);
  outage=false;
  const recovery=await runNextJob("source-recovery-after-restart",{organizationId:org,types:["RETRY_OPTION_DISCOVERY"]});
  expect(recovery).toMatchObject({ran:true,outcome:"completed"});
  const affected=await db.sourcingDiscoveryLine.findFirstOrThrow({where:{enquiryId:e,enquiryItemId:lines[4].id}});
  const latest=JSON.parse(affected.resultJson!);expect(latest.retryDisposition).toBe("RECOVERED");expect(latest.shortlist[0]).toMatchObject({supplierId:s.id,hasCurrentFirstPartyProof:true,signals:[{kind:"WORKSPACE_CATALOGUE"}]});
  expect(await db.sourcingCandidateEvidence.count({where:{enquiryId:e,source:"OPTIONS_DISCOVERY",qualified:false}})).toBe(6);
  await discoverEnquiryLines(e,{lineIds:[lines[4].id]});expect(search).toHaveBeenCalledTimes(7);
  expect(await db.backgroundJob.count({where:{type:"RETRY_OPTION_DISCOVERY"}})).toBe(1);
  expect(await runNextJob("source-redundant",{organizationId:org,types:["RETRY_OPTION_DISCOVERY"]})).toMatchObject({ran:false});
  expect(network).not.toHaveBeenCalled();
  console.log("DEMAND_TO_SOURCING_LOCAL",JSON.stringify({workerScheduled:job.ran,rows:7,unknown:4,zero:1,partial:1,full:1,verifiedObservations:5,skippedCovered:1,outageWithHistoricalLead:1,recoveredWithoutDuplicate:1,network:0}));
 });}finally{timer.mockRestore();available.mockRestore();search.mockRestore();network.mockRestore();}
},90000);
it("cancels a previously queued research retry when the tenant pauses, never retrying auth, unsupported or cost failures",async()=>{
 const tenant=await rawDb.organization.create({data:{slug:"option-retry-"+randomUUID(),name:"Local retry scope",country:"AE"}});
 const time=vi.spyOn(optionRetryTimer,"after").mockImplementation(at=>new Date(at.valueOf()-1000));
 const web=vi.spyOn(webSearchAdapter,"available").mockReturnValue(true);
 const look=vi.spyOn(webSearchAdapter,"search").mockImplementation(async(_q,ctx)=>{
   if(ctx?.request?.description===order[0][0])throw Error("503 temporarily unavailable");
   throw Error("403 forbidden; budget denied");
 });
 try{await runWithTenant({organizationId:tenant.id,source:"test"},async()=>{
   await db.contact.create({data:{organizationId:tenant.id,email:buyer,kind:"CUSTOMER"}});
   const policy=await db.sourcingPolicy.create({data:{organizationId:tenant.id,outreachEnabled:true,commercialWorkflow:"OWNER_APPROVAL",sourcingMode:"COMPANY_ROUNDS",escalationJson:JSON.stringify({allowSourceOptionsDiscovery:true,maxSearchQueries:2,maxOptionSearchRetries:1})}});
   await ingestInboundMessage({channel:"EMAIL",externalMessageId:randomUUID(),from:buyer,subject:"Request for quotation",
    body:["DEAR SIR,","PLEASE QUOTE U SBETS PRICE  FOR THE FOLLOWING ITEM.","1.SS BOLT 16X70-30NOS","2.SS SELF LOCKING NUT M16-50NOS"].join("\n")});
   for(const type of ["INGEST_MESSAGE","EXTRACT_ENQUIRY","SOURCING_ENQUIRY"] as const)
      expect(await runNextJob("held-retry",{organizationId:tenant.id,types:[type]})).toMatchObject({ran:true,outcome:"completed"});
   expect(look).toHaveBeenCalledTimes(2);expect(await db.backgroundJob.count({where:{type:"RETRY_OPTION_DISCOVERY"}})).toBe(1);
   await db.sourcingPolicy.update({where:{id:policy.id},data:{pausedAt:new Date()}});
   expect(await runNextJob("held-retry",{organizationId:tenant.id,types:["RETRY_OPTION_DISCOVERY"]})).toMatchObject({ran:true,outcome:"completed"});
   expect(look).toHaveBeenCalledTimes(2);expect(await db.outboundMessage.count()).toBe(0);
   expect((await db.sourcingDiscoveryLine.findMany()).map(r=>JSON.parse(r.resultJson!).retryDisposition)).toContain("RETRY_INVALIDATED_POLICY");
   for(const detail of ["API credential expired","unsupported source","payment denied; temporarily unavailable","403 forbidden","budget exhausted","quota exceeded"])
     expect(optionProviderFailureKind(detail)).toBe("PROVIDER_DENIED_OR_UNAVAILABLE");
 });}finally{time.mockRestore();web.mockRestore();look.mockRestore();}
},90000);
