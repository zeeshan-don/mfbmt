import { expect,it,vi } from "vitest";
import { randomUUID } from "node:crypto";
import { db,rawDb } from "../src/lib/db";
import { runWithTenant } from "../src/lib/tenant";
import { ingestInboundMessage } from "../src/lib/workflow/enquiry";
import { runNextJob } from "../src/lib/workflow/process";
import { discoverEnquiryLines } from "../src/lib/unattended/discovery";
import { optionResearchDisplay } from "../src/lib/workflow/sourcing-discovery-display";
import { webSearchAdapter } from "../src/lib/sourcing/adapters/web";
import type { SourcingCandidate } from "../src/lib/sourcing/types";

it("discovers a new public supplier not in any approved tenant match; preserves canonical verifiable lead but no identity, recipient, offer or order",async()=>{
 const org=await rawDb.organization.create({data:{slug:"prospect-only-"+randomUUID(),name:"Offline research",country:"AE"}});
 const d="SS BOLT 16X70",buyer="buyer@customer.test",now=new Date(Date.now()-2000).toISOString();
 function listing(host:string,text:string):SourcingCandidate{
  const email="sales@"+host,url="https://www."+host+"/products/16x70",contact="https://www."+host+"/contact";
  return {adapter:"PUBLIC_WEB",title:"Product catalogue",supplierName:"Untrusted provider label",sourceUrl:url,retrievedAt:new Date(),
   evidence:{listingType:"SUPPLIER_SITE",firstPartyListing:{sourceUrl:url,text,observedAt:now},publicContacts:{contactCheckStatus:"CHECKED",emailSourceUrls:{[email]:contact}},
    contactProvenance:[{status:"PUBLIC_PAGE",sourceUrl:contact,emails:[email],retrievedAt:now}]}};}
 const active=vi.spyOn(webSearchAdapter,"available").mockReturnValue(true);
 const web=vi.spyOn(webSearchAdapter,"search").mockResolvedValue({adapter:"PUBLIC_WEB",label:"Controlled public listing",status:"OK",queries:[],
  candidates:[listing("newvendor.test","We supply "+d),listing("blocked.test","We supply "+d),listing("catalogue.blocked.test","We supply "+d),listing("customer.test","We supply "+d),
    listing("noise.test","We do not supply "+d),listing("publication.test","Trade news: "+d)]});
 try{await runWithTenant({organizationId:org.id,source:"test"},async()=>{
   await db.contact.create({data:{organizationId:org.id,kind:"CUSTOMER",email:buyer}});
   await db.sourcingPolicy.create({data:{organizationId:org.id,outreachEnabled:true,commercialWorkflow:"OWNER_APPROVAL",sourcingMode:"COMPANY_ROUNDS",
      escalationJson:JSON.stringify({allowSourceOptionsDiscovery:true,maxSearchQueries:1})}});
   await db.supplier.create({data:{name:"Suppressed",domain:"blocked.test",status:"BLOCKED",doNotContact:true,organizationId:org.id}});
   const mail=await ingestInboundMessage({channel:"EMAIL",externalMessageId:randomUUID(),from:buyer,subject:"Request for quotation",
    body:["Dear Sir,","Please quote the following items.","1.SS BOLT 16X70-30NOS"].join("\n")});
   for(const type of ["INGEST_MESSAGE","EXTRACT_ENQUIRY","SOURCING_ENQUIRY"] as const)
    expect(await runNextJob("local-research",{organizationId:org.id,types:[type]})).toMatchObject({ran:true,outcome:"completed"});
   const m=await db.message.findUniqueOrThrow({where:{id:mail.messageId}});
   const line=await db.sourcingDiscoveryLine.findFirstOrThrow({where:{enquiryId:m.enquiryId!}});
   const entry=JSON.parse(line.resultJson);
   expect(entry.optionObservations).toBe(0);expect(entry.shortlist).toHaveLength(1);
   expect(entry.shortlist[0]).toMatchObject({supplierId:null,name:"newvendor.test",researchDomain:"newvendor.test",signals:[],hasCurrentFirstPartyProof:true});
   expect(optionResearchDisplay(line)).toMatchObject({label:"Supplier websites found; no approved recipient",eligible:0,
    leads:[{id:"domain:newvendor.test",name:"newvendor.test",url:"https://www.newvendor.test/products/16x70"}]});
   await discoverEnquiryLines(m.enquiryId!);expect(web).toHaveBeenCalledTimes(1);
   expect(JSON.parse((await db.sourcingDiscoveryLine.findUniqueOrThrow({where:{id:line.id}})).resultJson).providerOutcome).toBe("PUBLIC_RESEARCH_REUSED");
   expect(await db.supplier.count()).toBe(1);expect(await db.sourcingCandidateEvidence.count()).toBe(0);
   expect(await db.supplierQuote.count()).toBe(0);expect(await db.purchaseOrder.count()).toBe(0);expect(await db.outboundMessage.count()).toBe(0);
 });}finally{active.mockRestore();web.mockRestore();}
},90000);
