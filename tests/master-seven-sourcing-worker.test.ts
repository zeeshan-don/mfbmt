import { expect,it,vi } from "vitest";
import { randomUUID } from "node:crypto";
import { db } from "../src/lib/db";
import { runWithTenant } from "../src/lib/tenant";
import { ingestInboundMessage } from "../src/lib/workflow/enquiry";
import { runNextJob } from "../src/lib/workflow/process";
import { discoverEnquiryLines } from "../src/lib/unattended/discovery";
import { webSearchAdapter } from "../src/lib/sourcing/adapters/web";
const org="org_mfbmt",buyer="registered@customer.test",seller="procurement@seller.test",url="https://seller.test";
const order=[["SS BOLT 16X70",30],["SS SELF LOCKING NUT M16",50],["MS TAPPING BOLT FULL THREAD M20X40",50],["MS NUT&BOLT 20X70",80],
 ["MS NUT&BOLT 16X60",50],["MS NUT&BOLT 12X50",50],["MS NUT&BOLT 18X80",12]] as const;
const body=["DEAR SIR,","","PLEASE QUOTE U SBETS PRICE  FOR THE FOLLOWING ITEM.","",...order.map(([d,q],i)=>(i+1)+"."+d+"-"+q+"NOS")].join("\n");
it("native mail intake, queue and discovery distinguish physical stock, history-only and verified fresh contacts through a line-specific provider outage",async()=>{
 const network=vi.spyOn(globalThis,"fetch").mockRejectedValue(new Error("network disabled in this test"));
 const available=vi.spyOn(webSearchAdapter,"available").mockReturnValue(true);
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
   escalationJson:JSON.stringify({allowSourceOptionsDiscovery:true,optionInventoryBindings:bindings,maxContactsPerLine:3,maxSearchQueries:1})}});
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
  expect(decisions[4]).toMatchObject({providerOutcome:"PROVIDER_FAILED",shortlist:[{supplierId:s.id,hasCurrentFirstPartyProof:false,signals:[{kind:"WORKSPACE_CATALOGUE"}]}]});
  expect(search).toHaveBeenCalledTimes(6);expect(saved).toHaveLength(7);
  expect(decisions[3].action).toBe("NONE");
  expect(await db.sourcingCandidateEvidence.count({where:{enquiryId:e,qualified:true}})).toBe(0);
  expect(await db.purchaseOrder.count()).toBe(0);expect(await db.stockReservation.count()).toBe(0);
  outage=false;
  const recovered=await discoverEnquiryLines(e,{lineIds:[lines[4].id]});
  expect(recovered.lines).toHaveLength(1);expect(recovered.lines[0]).toMatchObject({lineNo:5,action:"OPTIONS_DISCOVERY",evidenceCount:1});
  const affected=await db.sourcingDiscoveryLine.findFirstOrThrow({where:{enquiryId:e,enquiryItemId:lines[4].id}});
  const latest=JSON.parse(affected.resultJson!);expect(latest.shortlist[0]).toMatchObject({supplierId:s.id,hasCurrentFirstPartyProof:true,signals:[{kind:"WORKSPACE_CATALOGUE"}]});
  expect(await db.sourcingCandidateEvidence.count({where:{enquiryId:e,source:"OPTIONS_DISCOVERY",qualified:false}})).toBe(6);
  await discoverEnquiryLines(e,{lineIds:[lines[4].id]});expect(search).toHaveBeenCalledTimes(7);
  expect(network).not.toHaveBeenCalled();
  console.log("DEMAND_TO_SOURCING_LOCAL",JSON.stringify({workerScheduled:job.ran,rows:7,unknown:4,zero:1,partial:1,full:1,verifiedObservations:5,skippedCovered:1,outageWithHistoricalLead:1,recoveredWithoutDuplicate:1,network:0}));
 });}finally{available.mockRestore();search.mockRestore();network.mockRestore();}
},90000);
