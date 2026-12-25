import { expect,it,vi } from "vitest";
import { randomUUID } from "node:crypto";
import { db,rawDb } from "../src/lib/db";
import { runWithTenant } from "../src/lib/tenant";
import { ingestInboundMessage } from "../src/lib/workflow/enquiry";
import { runNextJob } from "../src/lib/workflow/process";
import { procurementReadiness } from "../src/lib/workflow/procurementReadiness";
import { sourceBackedOptions } from "../src/lib/workflow/sourceBackedOptions";
import { optionSellerCapability } from "../src/lib/unattended/optionSourcingBasis";
import { prepareSourceOptions,readOptionsDiscoveryObservation } from "../src/lib/unattended/sourceOptionsHandoff";
import type { SourcingPolicyRecord } from "../src/lib/unattended/policy";
import type { SourcingCandidate } from "../src/lib/sourcing/types";
import { webSearchAdapter } from "../src/lib/sourcing/adapters/web";

const request="SS316 BOLT M16 X 70 MM METRIC COARSE FULL THREAD";
const rephrased="We supply fully-threaded bolts, 316 stainless steel, M16 diameter, length 70 millimetres, metric coarse.";
const exact="We supply "+request;
const withoutThread=rephrased.replace(", metric coarse","");
const contradict=rephrased.replace("length 70","length 75");

it("matches explicit equivalent metric wording without assuming a missing or contradictory field",()=>{
 const hex=request.replace(" BOLT "," HEX BOLT "),otherHex=rephrased.replace(" bolts,"," hexagon head bolts,");
 expect(optionSellerCapability(hex,otherHex)).toBe(true);
 expect(optionSellerCapability(request,exact)).toBe(true);
 expect(optionSellerCapability(request,rephrased)).toBe(true);
 expect(optionSellerCapability(request,"Our current catalogue\nProduct: 316 stainless steel bolt, M16 × 70 mm, metric coarse, full thread")).toBe(true);
 for(const rejected of [withoutThread,contradict,rephrased.replace("316 stainless","316L stainless"),
   rephrased.replace("M16 diameter","M18 diameter"),rephrased.replace("fully-threaded","part-threaded"),
   rephrased.replace("metric coarse","metric fine"),rephrased.replace("We supply ","Manufacturer reference: "),
   rephrased.replace("70 millimetres","70"),rephrased.replace("bolts,","bolts with washer,"),
   "We supply SS316 BOLT M16 X 70 MM\nMetric coarse full thread",
   exact+"; length 75 mm",hex+"; grade alternative",
 ]) expect(optionSellerCapability(request,rejected),rejected).toBe(false);
 expect(optionSellerCapability(request+" DIN 931",rephrased)).toBe(false);
 expect(optionSellerCapability(request+" DIN 931",rephrased.replace(/\.$/,", DIN 931."))).toBe(true);
 // The existing nonbinding literal path stays available for other families;
 // no new aliasing of abbreviated or incomplete orders is introduced.
 expect(optionSellerCapability("MS NUT&BOLT 16X70","We supply MS nut and bolt 16 x 70")).toBe(true);
 expect(optionSellerCapability("MS NUT&BOLT 16X70","We supply MS nut and bolt 16 x 75")).toBe(false);
});

it("keeps supply evidence on the product record, including unstructured and metric items",()=>{
 const weak="SS SELF LOCKING NUT M16";
 for(const d of [weak,request]){
  for(const bad of [
   "Our current catalogue\nDiscontinued products:\n"+d,
   "Our current catalogue\nNon-selling document:\n"+d,
   "Our current catalogue\nCustomer enquiry received:\nProduct: "+d,
   "Our current catalogue\nWS-01 | Flat washers | "+d,
   "We supply flat washers. Another source lists "+d,
   "Reference only:\nWe supply "+d,
   "Request a quote\n"+d
  ])expect(optionSellerCapability(d,bad),bad).toBe(false);
  for(const good of ["We supply "+d,"Our catalogue\nProduct: "+d,"Our current catalogue\nWS-01 | Flat washers | optional\nPR-01 | "+d,
   "Our catalogue\nCustomer enquiry received:\nOur current catalogue\nProduct: "+d])
   expect(optionSellerCapability(d,good),good).toBe(true);
 }
});

const bundleRequest="MS NUT&BOLT 20X70";
const bundleEquivalent="We supply mild-steel bolt designation 20 × 70, supplied with matching mild steel nut.";
it("retains qualified sales claims and does not truncate a contrary specification",()=>{
 const statement="We supply SS BOLT 16X70 and MS NUT&BOLT 12X50 industrial fasteners for sale. Email sales@local-fixture.test";
 expect(optionSellerCapability("MS NUT&BOLT 12X50",statement)).toBe(true);
 expect(optionSellerCapability("SS BOLT 16X70",statement)).toBe(true);
 expect(optionSellerCapability("MS NUT&BOLT 12X50",statement.replace("industrial fasteners for sale","but not for sale"))).toBe(false);
 expect(optionSellerCapability("MS NUT&BOLT 12X50",statement.replace("Email sales@local-fixture.test","length 55 mm"))).toBe(false);
 expect(optionSellerCapability("MS NUT&BOLT 12X50",statement.replace("and MS NUT&BOLT 12X50","and bolts compatible with MS NUT&BOLT 12X50"))).toBe(false);
 expect(optionSellerCapability(request,"We supply "+request+"; length 75 mm")).toBe(false);
});
const bundleMissing=bundleEquivalent.replace("matching mild steel nut","matching nut");

it("does not lend an old catalogue header to a new section",()=>{
 const head="Our current catalogue", record="PF-20 | MS NUT&BOLT 20X70";
 for(const heading of ["Customer enquiry received, pending supplier confirmation:","Discontinued products:","Third-party catalogue excerpt (not our product):","", "x".repeat(421)]){
  for(const row of [record,"MS NUT&BOLT 20X70",bundleEquivalent]){
   expect(optionSellerCapability(bundleRequest,[head,heading,row].join("\n")),heading).toBe(false);
  }
 }
 expect(optionSellerCapability(bundleRequest,["Our current products do not include",record].join("\n"))).toBe(false);
 expect(optionSellerCapability(bundleRequest,[head,"WH-11 | Flat washers | sizes vary",record].join("\n"))).toBe(true);
 expect(optionSellerCapability(bundleRequest,[head,"Buyer requests:",head,bundleEquivalent].join("\n"))).toBe(true);
});
const bundleConflict=bundleEquivalent.replace("20 × 70","20 × 75");

it("preserves the joint mild-steel item, dimensions as written, and explicit nut scope",()=>{
 expect(optionSellerCapability(bundleRequest,bundleEquivalent)).toBe(true);
 expect(optionSellerCapability(bundleRequest,"Our current products include trade ranges.\nRT-R20 | MS NUT&BOLT 20X70 | companion nut supplied as a bundle option")).toBe(true);
 for(const bad of [bundleMissing,bundleConflict,bundleEquivalent.replace("matching mild steel nut","matching stainless steel nut"),
   bundleEquivalent.replace("designation 20 × 70","M20 × 70 mm"),bundleEquivalent.replace(", supplied with matching mild steel nut",""),
   bundleEquivalent.replace("supplied with","sold separately from"),bundleEquivalent.replace("with matching","with optional"),
   "We supply mild steel bolt designation 20 × 70\nwith matching mild steel nut",
   "Our current catalogue\nFor technical reference only:\nRT-R20 | MS NUT&BOLT 20X70",
   "Our current catalogue\nRT-R20 | MS NUT&BOLT 20X70 | nuts sold separately",
   "Manufacturer reference: MS NUT&BOLT 20X70",
 ])expect(optionSellerCapability(bundleRequest,bad),bad).toBe(false);
 const metric="MS NUT & BOLT SET M20 X 70 MM";
 const measured="We supply mild steel bolt M20 × 70 mm, sold with matching mild-steel nut M20.";
 expect(optionSellerCapability(metric,measured)).toBe(true);
 expect(optionSellerCapability(metric,measured.replace(/nut M20/,"nut M22"))).toBe(false);
 expect(optionSellerCapability(metric,measured.replace(/nut M20/,"nut"))).toBe(false);
 expect(optionSellerCapability(metric,bundleEquivalent)).toBe(false);
});

it.each([
 {family:"metric bolt",request,rephrased,exact,withoutThread,contradict},
 {family:"bundled mild-steel bolt and nut",request:bundleRequest,rephrased:bundleEquivalent,exact:"We supply "+bundleRequest,withoutThread:bundleMissing,contradict:bundleConflict}
])("uses the same $family gate in actual options discovery and current packet planning, with no transport",async({family,request,rephrased,exact,withoutThread,contradict})=>{
 const org=await rawDb.organization.create({data:{slug:"wording-"+randomUUID(),name:"Synthetic wording scoped tenant",country:"AE"}});
 const now=new Date(Date.now()-3000);
 const buyerAddress="buy@wording-customer.test",mailboxAddress="procurement@wording-tenant.test";
 const catalogue=[
  ["exact",exact],["equivalent",rephrased],["missing",withoutThread],["conflict",contradict],
  ["reference",rephrased.replace("We supply ","Manufacturer reference: ")],
  ["retired-section","Our current catalogue\nDiscontinued products:\n"+request],
  ["buyer-section","Our current catalogue\nCustomer enquiry received:\nProduct: "+request],
 ] as const;
 const address=(id:string)=>"sales@"+id+"-wording.test";
 const listing=(id:string,text:string):SourcingCandidate=>{
   const host=id+"-wording.test",sourceUrl="https://"+host+"/products/bolts",contactUrl="https://"+host+"/contact",email=address(id);
   return {adapter:"PUBLIC_WEB",title:"First party metric bolts",supplierName:id+" wording",sourceUrl,retrievedAt:now,
    evidence:{listingType:"SUPPLIER_SITE",firstPartyListing:{sourceUrl,text,observedAt:now.toISOString()},
      publicContacts:{contactCheckStatus:"CHECKED",emailSourceUrls:{[email]:contactUrl}},
      contactProvenance:[{sourceUrl:contactUrl,status:"PUBLIC_PAGE",emails:[email],retrievedAt:now.toISOString()}]}};
 };
 const available=vi.spyOn(webSearchAdapter,"available").mockReturnValue(true);
 const search=vi.spyOn(webSearchAdapter,"search").mockResolvedValue({adapter:"PUBLIC_WEB",label:"Scoped fixture catalogue",status:"OK",
   queries:[],candidates:catalogue.map(([id,text])=>listing(id,text)),providerRuns:[{provider:"controlled",query:"test",
    status:"OK",resultCount:catalogue.length,latencyMs:0,requests:1}]});
 const fetch=vi.spyOn(globalThis,"fetch").mockRejectedValue(new Error("No network in catalogue fixture"));
 try{await runWithTenant({organizationId:org.id,source:"test"},async()=>{
   const buyer=await db.contact.create({data:{organizationId:org.id,email:buyerAddress,kind:"CUSTOMER"}});
   const ids=new Map<string,string>();
   for(const [id] of catalogue){
    const host=id+"-wording.test";
    const s=await db.supplier.create({data:{organizationId:org.id,name:id+" wording",website:"https://"+host,domain:host,
     email:address(id),status:"ACTIVE",identityStatus:"VERIFIED"}});
    ids.set(id,s.id);
   }
   const policy=await db.sourcingPolicy.create({data:{organizationId:org.id,outreachEnabled:true,sourcingMode:"COMPANY_ROUNDS",
    commercialWorkflow:"OWNER_APPROVAL",escalationJson:JSON.stringify({allowSourceOptionsDiscovery:true,maxSearchQueries:1,maxContactsPerLine:3})}});
   const {messageId}=await ingestInboundMessage({channel:"EMAIL",externalMessageId:randomUUID(),from:buyerAddress,
    subject:"Request for quotation",body:["Dear Sir,","Please quote the following items.","1."+request+"-25NOS"].join("\n")});
   for(const type of ["INGEST_MESSAGE","EXTRACT_ENQUIRY","SOURCING_ENQUIRY"] as const)
    expect(await runNextJob("local-option-wording",{organizationId:org.id,types:[type]})).toMatchObject({ran:true,outcome:"completed"});
   const message=await db.message.findFirstOrThrow({where:{id:messageId},include:{_count:{select:{attachments:true}}}});
   const enquiry=await db.enquiry.findFirstOrThrow({where:{id:message.enquiryId!},include:{items:true}});
   expect(enquiry.items).toHaveLength(1);
   const [line]=enquiry.items;
   expect([line.description,line.quantity]).toEqual([request,25]);
   const source={enquiry,message,buyer,lines:enquiry.items,now:new Date(),excluded:false};
   const brief=sourceBackedOptions(source).get(line.id);
   expect(brief,JSON.stringify(procurementReadiness(line))).toBeDefined();
   expect(procurementReadiness(line).canRequest).toBe(false);
   const rows=await db.sourcingCandidateEvidence.findMany({where:{enquiryId:enquiry.id,enquiryItemId:line.id}});
   expect(rows.map(r=>[r.supplierId,r.source,r.qualified]).sort()).toEqual([
      [ids.get("exact"),"OPTIONS_DISCOVERY",false],[ids.get("equivalent"),"OPTIONS_DISCOVERY",false],
   ].sort());
   const result=await db.sourcingDiscoveryLine.findFirstOrThrow({where:{enquiryId:enquiry.id,enquiryItemId:line.id}});
   expect(JSON.parse(result.resultJson)).toMatchObject({action:"OPTIONS_DISCOVERY",qualified:[],optionObservations:2,stockQty:null});
   for(const r of rows){
    const s=await db.supplier.findUniqueOrThrow({where:{id:r.supplierId!}});
    const packet=prepareSourceOptions(brief!,{
     source,policy:policy as unknown as SourcingPolicyRecord,observation:readOptionsDiscoveryObservation(r)!,
     stock:{organizationId:org.id,enquiryItemId:line.id,inventoryStatus:line.inventoryStatus,matchedProductId:line.matchedProductId,
       stockMatchStatus:line.stockMatchStatus,checkedAt:line.inventoryCheckedAt,stale:line.stockIsStale,
       quantityFromStock:line.quantityFromStock,quantityToSource:line.quantityToSource!},
     mailbox:{organizationId:org.id,role:"PROCUREMENT",address:mailboxAddress,connected:true,sendEnabled:true},
     supplier:{organizationId:s.organizationId,id:s.id,name:s.name,domain:s.domain!,website:s.website!,email:s.email!,
       contacts:[],identityStatus:s.identityStatus,status:s.status,doNotContact:s.doNotContact,bounced:Boolean(s.bouncedAt),isDemo:s.isDemo},
     deniedRecipients:[],priorContacts:[],
    });
    expect(packet).toMatchObject({kind:"NONBINDING_OPTIONS",mode:"OPTIONS_ONLY",to:s.email});
    expect(packet!.text).toContain(request);
    expect(packet!.text).not.toContain(rephrased);
   }
   expect(await db.supplierOffer.count()).toBe(0);
   expect(await db.purchaseOrder.count()).toBe(0);
   expect(await db.outboundMessage.count()).toBe(0);
   expect(search).toHaveBeenCalledTimes(1);
   expect(fetch).not.toHaveBeenCalled();
   console.log("OPTIONS_WORDING_LOCAL",JSON.stringify({family,sourceLines:1,exact1:1,equivalent1:1,
     unprovedCompetingCatalogues:catalogue.length-rows.length,qualifiedCommercialOffers:0,transport:0,network:0}));
 });}finally{search.mockRestore();available.mockRestore();fetch.mockRestore();}
},90000);
