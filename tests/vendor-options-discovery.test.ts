
import { expect,it,vi } from "vitest";
import { db } from "../src/lib/db";
import { runWithTenant } from "../src/lib/tenant";
import { discoverEnquiryLines } from "../src/lib/unattended/discovery";
import { buildPlanPayload } from "../src/lib/unattended/planning";
import { procurementReadiness } from "../src/lib/workflow/procurementReadiness";
import { webSearchAdapter } from "../src/lib/sourcing/adapters/web";
import type { SourcingCandidate } from "../src/lib/sourcing/types";
import { createHash } from "node:crypto";
import { verifyBodySchedule } from "../src/lib/intake/bodyScheduleProof";
import { readDemandTable } from "../src/lib/intake/procurementTable";
import { parseFastenerSpec } from "../src/lib/fasteners/spec";
const sha=(s:string)=>createHash("sha256").update(s).digest("hex");
function example(description="DIN 931 HEX BOLT M12 metric coarse",missing=["Length"]){
 const body=["Please quote these items.","","Description","Quantity","Unit",description,"25","EA","Thanks"].join("\n");
 const proof=verifyBodySchedule(body);if(proof.kind!=="verified")throw Error("unproved fixture");
 const row=readDemandTable(proof.table,true).rows[0],span=proof.spans[0];
 const extracted= {procurementEvidence:{...row,sourceDocumentId:"M",filename:"Email body"},rowReview:{flags:[]},procurementIssues:[]};
 const line={id:"L",lineNo:1,description:row.description,quantity:row.quantity,unit:row.unit,category:"Fasteners",
   specSource:"EXTRACTED",reviewStatus:"NEEDS_CLARIFICATION",retiredAt:null,missingFields:JSON.stringify(missing),
   extractedJson:JSON.stringify(extracted),fastenerSpecJson:JSON.stringify(parseFastenerSpec({description})),
   sourceKey:JSON.stringify(["M","body-schedule",span.from,span.to])};
 const report={procurement:{bodyVerification:{method:"original_body_cells",scope:"source_body_rows_only",completeBody:true,spans:proof.spans},
  roles:[{sourceDocumentId:"M",role:"PROCUREMENT_DEMAND",decision:"EXTRACT_ROWS"}],issues:[],verification:[]}};
 const enquiry={id:"E",organizationId:"T",channel:"EMAIL",rawText:body,status:"NEEDS_REVIEW",classification:"RFQ",classificationConfidence:.95,
   archivedAt:null,isDemo:false,customerEmail:"buyer@example.test",extractedJson:JSON.stringify(report),responseDeadline:null};
 const message={id:"M",enquiryId:"E",organizationId:"T",channel:"EMAIL",direction:"INBOUND",classification:"RFQ",subject:"Quote request",
   fromAddress:"buyer@example.test",bodyHash:sha(body),bodyRetained:true,body,bodyTablesJson:null,rawMeta:null,_count:{attachments:0}};
 const buyer={kind:"CUSTOMER",organizationId:"T",email:"buyer@example.test"};
 return {enquiry,message,buyer,lines:[line],excluded:false,now:new Date("2026-01-01")};
}

const org="org_mfbmt";
const buyerEmail="buyer@example.test";
const briefDescription="DIN 931 HEX BOLT M12 metric coarse";
const supplierAddress=(host:string)=>"trade@"+host+".example";
const lead=(host:string,options:{stale?:boolean;miss?:boolean;directory?:boolean}={}):SourcingCandidate=>{
  const origin="https://"+host+".example", sourceUrl=origin+"/products/threaded-bolts",contact=origin+"/contact";
  const email=supplierAddress(host),observedAt=new Date(Date.now()-(options.stale?49*3600000:20000)).toISOString();
  const text=options.miss?"Our current products\nOnly unrelated metal roofing.":"Our current products\n"+briefDescription+" available in various lengths.\nOptions by enquiry.";
  return {adapter:"PUBLIC_WEB",sourceUrl,supplierName:host,title:"Threaded bolt options",retrievedAt:new Date(),
    evidence:{listingType:options.directory?"DIRECTORY_LISTING":"SUPPLIER_SITE",
      firstPartyListing:{sourceUrl,text,observedAt},publicContacts:{contactCheckStatus:"CHECKED",emailSourceUrls:{[email]:contact}},
      contactProvenance:[{status:"PUBLIC_PAGE",sourceUrl:contact,emails:[email],retrievedAt:observedAt}]}};
};

it("collects separately labelled first-party supplier options through actual discovery despite CLARIFY stock",async()=>{
  const available=vi.spyOn(webSearchAdapter,"available").mockReturnValue(true);
  const research=vi.spyOn(webSearchAdapter,"search").mockResolvedValue({adapter:"PUBLIC_WEB",label:"Synthetic verified public pages",status:"OK",queries:[],
    candidates:[lead("aal"),lead("aal"),lead("bex"),lead("foreign"),lead("old",{stale:true}),lead("empty",{miss:true}),lead("directory",{directory:true})]});
  const external=vi.spyOn(globalThis,"fetch").mockRejectedValue(new Error("Provider and delivery are forbidden in this local fixture"));
  try{await runWithTenant({organizationId:org,source:"test"},async()=>{
    const x=example(briefDescription,["Length"]), buyer=await db.contact.create({data:{organizationId:org,email:buyerEmail,kind:"CUSTOMER"}});
    const conversation=await db.conversation.create({data:{organizationId:org,channel:"EMAIL",contactId:buyer.id}});
    const enquiry=await db.enquiry.create({data:{...x.enquiry,organizationId:org,publicRef:"SYNTH-OPTIONS",contactId:buyer.id}});
    const { _count:_,...msg}=x.message;
    await db.message.create({data:{...msg,organizationId:org,enquiryId:enquiry.id,conversationId:conversation.id,
      externalMessageId:"<options-source@fixture.example>",processingStatus:"NEEDS_REVIEW"}});
    const item=await db.enquiryItem.create({data:{...x.lines[0],organizationId:org,enquiryId:enquiry.id,quantityFromStock:0,
      quantityToSource:25,inventoryStatus:"CLARIFY",matchedProductId:null,stockMatchStatus:null,stockIsStale:false,inventoryCheckedAt:new Date(Date.now()-1000)}});
    const policy=await db.sourcingPolicy.create({data:{organizationId:org,outreachEnabled:true,escalationJson:"{}"}});
    for(const host of ["aal","bex","old","empty","directory"])await db.supplier.create({data:{name:"Fixture Vendor "+host,email:supplierAddress(host),
      domain:host+".example",website:"https://"+host+".example",status:"ACTIVE",identityStatus:"VERIFIED"}});
    // A known, identical foreign supplier/contact is never a tenant-local option.
    await runWithTenant({organizationId:"org_ogs",source:"test"},async()=>{
      await db.supplier.create({data:{organizationId:"org_ogs",name:"Foreign fixture",email:supplierAddress("foreign"),domain:"foreign.example",
        website:"https://foreign.example",status:"ACTIVE",identityStatus:"VERIFIED"}});
    });
    expect((await discoverEnquiryLines(enquiry.id)).lines[0]).toMatchObject({action:"CLARIFY",qualified:[]});
    expect(research).not.toHaveBeenCalled();
    await db.sourcingPolicy.update({where:{id:policy.id},data:{escalationJson:JSON.stringify({allowSourceOptionsDiscovery:true,maxContactsPerLine:1})}});
    expect((await discoverEnquiryLines(enquiry.id)).lines[0]).toMatchObject({action:"OPTIONS_DISCOVERY",qualified:[],evidenceCount:1});
    expect(research).toHaveBeenCalledTimes(1);
    expect(research.mock.calls[0][0]).toEqual([briefDescription+" supplier product catalogue"]);
    const observations=await db.sourcingCandidateEvidence.findMany({where:{organizationId:org,enquiryId:enquiry.id}});
    const record=observations[0];
    expect(observations).toHaveLength(1);
    expect(record).toMatchObject({organizationId:org,enquiryId:enquiry.id,enquiryItemId:item.id,source:"OPTIONS_DISCOVERY",qualified:false});
    expect(JSON.parse(record.evidenceJson)).toMatchObject({purpose:"OPTIONS_ONLY",version:1,sourceMessageId:msg.id,sourceKey:item.sourceKey,
      sourceBodyHash:msg.bodyHash,policyVersion:policy.version,sourceUrl:"https://aal.example/products/threaded-bolts",
      contactProvenance:{verifiedEmail:supplierAddress("aal"),officialContactUrl:"https://aal.example/contact"}});
    const afterStock=await db.enquiryItem.findUniqueOrThrow({where:{id:item.id}});
    expect(afterStock).toMatchObject({inventoryStatus:"CLARIFY",quantityFromStock:0,matchedProductId:null});
    expect(procurementReadiness(afterStock).canRequest).toBe(false);
    const plan=await buildPlanPayload(enquiry.id);
    expect(plan.lines.some(l=>l.enquiryItemId===item.id)).toBe(false);
    expect((await discoverEnquiryLines(enquiry.id)).lines[0]).toMatchObject({action:"OPTIONS_DISCOVERY",qualified:[],evidenceCount:1});
    expect(research).toHaveBeenCalledTimes(1);
    expect(await db.sourcingCandidateEvidence.count({where:{enquiryItemId:item.id}})).toBe(1);
    await db.sourcingPolicy.update({where:{id:policy.id},data:{pausedAt:new Date(),version:policy.version+1}});
    expect((await discoverEnquiryLines(enquiry.id)).lines[0]).toMatchObject({action:"CLARIFY",qualified:[]});
    expect(research).toHaveBeenCalledTimes(1);
    await db.sourcingPolicy.update({where:{id:policy.id},data:{pausedAt:null}});
    research.mockImplementationOnce(async()=>{
      await db.sourcingPolicy.update({where:{id:policy.id},data:{pausedAt:new Date(),version:policy.version+2}});
      return {adapter:"PUBLIC_WEB",label:"Synthetic race",status:"OK",queries:[],candidates:[lead("bex")]};
    });
    expect((await discoverEnquiryLines(enquiry.id)).lines[0]).toMatchObject({action:"OPTIONS_DISCOVERY",qualified:[],evidenceCount:0});
    expect(research).toHaveBeenCalledTimes(2);
    expect(await db.sourcingCandidateEvidence.count({where:{enquiryItemId:item.id}})).toBe(1);
    expect(await db.sourcingMessage.count({where:{enquiryId:enquiry.id}})).toBe(0);
    expect(await db.outboundMessage.count()).toBe(0);
    expect(external).not.toHaveBeenCalled();
    console.log("OPTIONS_DISCOVERY_LOCAL_RECEIPT "+JSON.stringify({observations:1,ordinaryQualified:0,searchMockCalls:research.mock.calls.length,
      paidOrExternal:0,sourceBound:true,unchangedCLARIFYStock:true,pauseRaceNoPersist:true,duplicateReuse:true,outbound:0}));
  });}finally{research.mockRestore();available.mockRestore();external.mockRestore();}
},90_000);

