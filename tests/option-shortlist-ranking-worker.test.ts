import { expect,it,vi } from "vitest";
import { randomUUID } from "node:crypto";
import { db,rawDb } from "../src/lib/db";
import { runWithTenant } from "../src/lib/tenant";
import { ingestInboundMessage } from "../src/lib/workflow/enquiry";
import { runNextJob } from "../src/lib/workflow/process";
import { webSearchAdapter } from "../src/lib/sourcing/adapters/web";
import type { SourcingCandidate } from "../src/lib/sourcing/types";

const product="SS BOLT 16X70", buyerHost="shortlist-buyer.test", buyer="buyer@"+buyerHost, own="tenant-procurement.test";
type SourceFixture={host:string;age?:number;text?:string;directory?:boolean;contactHost?:string;email?:string;path?:string};
function source({
 host,age=1500,text="We supply "+product,contactHost=host,email="sales@"+host,path="/products/bolt",directory,
}:SourceFixture):SourcingCandidate{
 const sourceUrl="https://"+host+path,contact="https://"+contactHost+"/contact",at=new Date(Date.now()-age);
 return {adapter:"PUBLIC_WEB",sourceUrl,supplierName:host,title:product,retrievedAt:at,
  evidence:{listingType:directory?"DIRECTORY_LISTING":"SUPPLIER_SITE",firstPartyListing:{sourceUrl,text,observedAt:at.toISOString()},
   publicContacts:{contactCheckStatus:"CHECKED",emailSourceUrls:{[email]:contact}},
   contactProvenance:[{status:"PUBLIC_PAGE",sourceUrl:contact,emails:[email],retrievedAt:at.toISOString()}]}};
}
function fixtures(records:SourceFixture[]){
 return vi.spyOn(webSearchAdapter,"search").mockImplementation(async()=>({adapter:"PUBLIC_WEB",label:"Controlled option evidence",
  status:"OK",queries:[],candidates:records.map(source),providerRuns:[{provider:"controlled",query:"public product",status:"OK",
  resultCount:records.length,latencyMs:0,requests:1}]}));
}
async function inTenant(work:(org:string)=>Promise<void>){
 const o=await rawDb.organization.create({data:{slug:"shortlist-ranking-"+randomUUID(),name:"Synthetic shortlist inputs",country:"AE"}});
 return runWithTenant({organizationId:o.id,source:"test"},async()=>{
  await db.contact.create({data:{organizationId:o.id,email:buyer,kind:"CUSTOMER"}});
  await db.mailboxConnection.create({data:{organizationId:o.id,role:"PROCUREMENT",provider:"GMAIL",
   address:"procurement@"+own,status:"CONNECTED"}});
  return work(o.id);
 });
}
async function replay(org:string,qty:number){
 const {messageId}=await ingestInboundMessage({channel:"EMAIL",externalMessageId:randomUUID(),from:buyer,subject:"Request for quotation",
  body:["Dear Sir,","Please quote the following items.","1."+product+"-"+qty+"NOS"].join("\n")});
 for(const type of ["INGEST_MESSAGE","EXTRACT_ENQUIRY","SOURCING_ENQUIRY"] as const)
  expect(await runNextJob("shortlist-proof",{organizationId:org,types:[type]})).toMatchObject({ran:true,outcome:"completed"});
 const m=await db.message.findFirstOrThrow({where:{organizationId:org,id:messageId}});
 const item=await db.enquiryItem.findFirstOrThrow({where:{organizationId:org,enquiryId:m.enquiryId!}});
 expect([item.description,item.quantity]).toEqual([product,qty]);
 const d=await db.sourcingDiscoveryLine.findFirstOrThrow({where:{organizationId:org,enquiryId:m.enquiryId!,enquiryItemId:item.id}});
 return {enquiryId:m.enquiryId!,lineId:item.id,row:JSON.parse(d.resultJson)};
}

it("ranks all 12 credible public prospects before the top-ten cut, discarding six misleading sources and duplicates",async()=>{
 const hosts=Array.from({length:12},(_,i)=>"legit-"+String(i+1).padStart(2,"0")+".test");
 // Oldest first at provider boundary. A supplier and manufacturer both qualify
 // only with an actual sales-capability statement and a current official contact.
 const candidates:SourceFixture[]=[
  {host:"reference-mfr.test",text:"Manufacturer: Irrelevant brand. Product reference: "+product},
  {host:buyerHost},{host:"marketplace.test",directory:true},
  {host:"wrong-size.test",text:"We supply SS BOLT 16X75"},
  {host:"directory-contact-risk.test",contactHost:"another-company.test"},
  {host:"procurement-issuer.test",path:"/products/tender",text:"We supply "+product+" is not a sales listing. Notice inviting tenders; tender number 1."},
  ...hosts.map((host,i)=>({host,age:60000-i*2000,...(i===11?{text:"We manufacture "+product+" for sale"}:{})})),
  {host:hosts[11],age:73000,path:"/products/older-listing"},
 ];
 const search=fixtures(candidates),available=vi.spyOn(webSearchAdapter,"available").mockReturnValue(true);
 const external=vi.spyOn(globalThis,"fetch").mockRejectedValue(new Error("external effects forbidden"));
 try{await inTenant(async org=>{
  await db.sourcingPolicy.create({data:{organizationId:org,outreachEnabled:true,commercialWorkflow:"OWNER_APPROVAL",sourcingMode:"COMPANY_ROUNDS",
    escalationJson:JSON.stringify({allowSourceOptionsDiscovery:true,maxSearchQueries:1})}});
  const {row}=await replay(org,30);
  expect(row.optionObservations).toBe(0);
  expect(row.shortlist.map((l:{researchDomain:string})=>l.researchDomain)).toEqual(hosts.slice(2).reverse());
  expect(row.shortlist.every((l:{supplierId:string|null;signals:unknown[]})=>l.supplierId===null&&!l.signals.length)).toBe(true);
  expect(row.shortlist[0].officialPage).toBe("https://"+hosts[11]+"/products/bolt");
  expect(await db.supplier.count()).toBe(0);
  expect(await db.sourcingCandidateEvidence.count()).toBe(0);
  expect(await db.supplierOffer.count()).toBe(0);
  expect(await db.outboundMessage.count()).toBe(0);
  expect(search).toHaveBeenCalledTimes(1);
  expect(external).not.toHaveBeenCalled();
 });}finally{search.mockRestore();available.mockRestore();external.mockRestore();}
},90000);

it("keeps scoped supplier eligibility at the configured limit and never selects buyer/own/risk aliases; observed history wins over provider order",async()=>{
 const fast="rank-bravo.test",slow="rank-charlie.test",catalogue="rank-delta.test",plain="rank-alpha.test";
 const reference="registered-reference.test",cross="registered-cross.test",suppressed="sub.blocked-seller.test";
 const candidates:SourceFixture[]=[
  {host:plain},{host:catalogue},{host:slow},{host:fast},
  {host:reference,text:"Manufacturer: documentation source only. Product reference "+product},
  {host:buyerHost,email:"new-address@"+buyerHost},{host:own},{host:cross,contactHost:"foreign-contact.test"},
  {host:suppressed},{host:"unknown-clean-prospect.test"},
 ];
 const search=fixtures(candidates),available=vi.spyOn(webSearchAdapter,"available").mockReturnValue(true);
 const external=vi.spyOn(globalThis,"fetch").mockRejectedValue(new Error("external effects forbidden"));
 try{await inTenant(async org=>{
  const policy=await db.sourcingPolicy.create({data:{organizationId:org,outreachEnabled:true,commercialWorkflow:"OWNER_APPROVAL",sourcingMode:"COMPANY_ROUNDS",
    escalationJson:JSON.stringify({allowSourceOptionsDiscovery:true,maxSearchQueries:1,maxContactsPerLine:2})}});
  const ids:Record<string,string>={};
  for(const {host,email} of candidates.filter(c=>c.host!=="unknown-clean-prospect.test")){
   const v=await db.supplier.create({data:{organizationId:org,name:host,email:email??"sales@"+host,domain:host,website:"https://"+host,
    identityStatus:"VERIFIED",status:"ACTIVE"}});
   ids[host]=v.id;
  }
  await db.excludedContact.create({data:{organizationId:org,identifier:"blocked-seller.test",category:"OTHER"}});
  const now=Date.now();
  for(const [host,hours] of [[fast,2],[slow,18]] as const){
   const quote=await db.supplierQuote.create({data:{organizationId:org,supplierId:ids[host],enquiryId:"synthetic-previous-enquiry",
    token:randomUUID(),status:"RESPONDED",sentAt:new Date(now-(24+hours)*3600000),respondedAt:new Date(now-24*3600000),expiresAt:new Date(now-1000)}});
   await db.supplierQuoteItem.create({data:{organizationId:org,quoteId:quote.id,description:product,quantity:30,unit:"pcs",unitPrice:12345,currency:"USD"}});
  }
  await db.supplierProduct.create({data:{organizationId:org,supplierId:ids[catalogue],title:product,unitPrice:67890,currency:"EUR",lastSeenAt:new Date(now-1000)}});
  const first=await replay(org,30);
  const selected=async(e:string)=>(await db.sourcingCandidateEvidence.findMany({where:{organizationId:org,enquiryId:e,source:"OPTIONS_DISCOVERY",qualified:false},select:{supplierId:true}})).map(v=>v.supplierId).sort();
  expect(first.row.optionObservations).toBe(2);
  expect(await selected(first.enquiryId)).toEqual([ids[fast],ids[slow]].sort());
  expect(first.row.shortlist.map((l:{name:string})=>l.name)).toEqual([fast,slow,catalogue,plain,"unknown-clean-prospect.test"]);
  expect(first.row.shortlist[0].signals[0].previousResponseHours).toBe(2);
  expect(first.row.shortlist[1].signals[0].previousResponseHours).toBe(18);
  for(const lead of first.row.shortlist){
   expect(Object.keys(lead).sort()).toEqual((lead.supplierId===null?
      ["supplierId","name","signals","hasCurrentFirstPartyProof","researchDomain","officialPage","observedAt"]:
      ["supplierId","name","signals","hasCurrentFirstPartyProof"]).sort());
   for(const signal of lead.signals)expect(signal).not.toHaveProperty("unitPrice");
  }
  await db.sourcingPolicy.update({where:{id:policy.id},data:{version:policy.version+1,
   escalationJson:JSON.stringify({allowSourceOptionsDiscovery:true,maxSearchQueries:1,maxContactsPerLine:9})}});
  const second=await replay(org,31);
  expect(second.row.optionObservations).toBe(3);
  expect(await selected(second.enquiryId)).toEqual([ids[fast],ids[slow],ids[catalogue]].sort());
  expect(await db.sourcingCandidateEvidence.count({where:{qualified:true}})).toBe(0);
  expect(await db.supplierOffer.count()).toBe(0);
  expect(await db.outboundMessage.count()).toBe(0);
  expect(search).toHaveBeenCalledTimes(2);
  expect(external).not.toHaveBeenCalled();
 });}finally{search.mockRestore();available.mockRestore();external.mockRestore();}
},90000);
