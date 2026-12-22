import { beforeEach, describe, expect, it, vi } from "vitest";
import { discoverEnquiryLines } from "../src/lib/unattended/discovery";
import { exactOfficialObservation, officialObservationEvidenceId } from "../src/lib/unattended/officialEvidenceFreshness";
import {
  type GasketRequirementsForQualification,
  verifyGasketCandidateEvidence,
} from "../src/lib/unattended/requisitionGasketQualification";
import { requisitionGasketDiscoveryHeld } from "../src/lib/intake/requisitionGasketHold";
import { procurementReadiness } from "../src/lib/workflow/procurementReadiness";

const testDb=vi.hoisted(()=>({
  enquiry:vi.fn(), records:vi.fn(), upsert:vi.fn(), update:vi.fn(), event:vi.fn(),
  historic:vi.fn(), inventory:vi.fn(),
}));
vi.mock("../src/lib/db",()=>({db:{
  sourcingPolicy: {findFirst:async()=>({maxItemsPerEnquiry:10})},
  enquiry:{findUnique:testDb.enquiry},
  enquiryItem:{findMany:testDb.records},
  sourcingDiscoveryLine:{upsert:testDb.upsert,update:testDb.update},
  sourcingEvent:{create:testDb.event},
  excludedContact:{findMany:async()=>[]},
  sourcingCandidateEvidence:{findMany:testDb.historic},
}}));
vi.mock("../src/lib/inventory/check",()=>({applyInventoryCheck:testDb.inventory}));

const now=new Date("2026-07-03T11:00:00.000Z");
const collected="2026-07-03T09:00:00.000Z";
const sku="PILOT-A-17";
const supplierId="synthetic-supplier";
const scope={organizationId:"synthetic-tenant",enquiryId:"new-gasket",enquiryItemId:"gasket-actual-1",supplierId,recipient:"sales@gasket.example"};
const sourceUrl="https://gasket.example/catalogue/pilot-a-17";
const officialContactUrl="https://gasket.example/contact";
const contact={
  hasPublicEmail:true, contactCheckStatus:"CHECKED",verificationStatus:"VERIFIED_PUBLIC_EMAIL",
  verifiedEmail:scope.recipient,officialContactUrl,pages:[{status:"PUBLIC_PAGE",sourceUrl:officialContactUrl,
    retrievedAt:collected,emails:[scope.recipient]}],
};
const requirements:GasketRequirementsForQualification={
  product:{seriesLabel:"Pilot P",npsInLiteral:"1/2",dnLiteral:"15",pressureClassExact:"300/600",facing:"RF"},
  ringDimensions:{idIn:"0.57",odIn:"2.12",thicknessIn:"0.175"},
  construction:{windingStrip:{shapeLiteral:"V-shaped",materialLiteral:"316L SS"},fillerLiteral:"flexible graphite",
    innerRingDesignation:"IR",outerCenteringRingDesignation:"SG/IR",standardLiteral:"ASME B16.20"},
};
const binding={requirements,rowBindingSha256:"a".repeat(64),specificationSha256:"b".repeat(64)};
const supplier={id:supplierId,organizationId:scope.organizationId,website:"https://gasket.example",domain:"gasket.example",email:scope.recipient,contacts:[]};
const body=[
  "SKU: "+sku,"Series: Pilot P","NPS: 1/2","DN: 15","Pressure class: 300/600","Facing: RF",
  "Ring ID (in): 0.57","Ring OD (in): 2.12","Thickness (in): 0.1750","Winding strip shape: V",
  "Winding strip material: SS316L","Filler: flexible graphite","Inner ring designation: IR",
  "Outer centering ring designation: SG/IR","Standard: ASME B16.20",
].join("\n");
const official=exactOfficialObservation({sourceUrl,observedProductAt:collected,capabilityText:body,email:scope.recipient,contact},now);
if (!official) throw Error("synthetic official example could not be read");
const base={
  id:officialObservationEvidenceId({...scope, observation:official}),
  organizationId:scope.organizationId,enquiryId:scope.enquiryId,enquiryItemId:scope.enquiryItemId,
  supplierId,qualified:true,source:"SEARCH",
};
const proof={
  version:1,skuRecordKey:sku,recipient:scope.recipient,
  rowBindingSha256:binding.rowBindingSha256,specificationSha256:binding.specificationSha256,
};
const stored={observedProductPage:true,sourceUrl,observedProductAt:collected,capabilityText:body,contactProvenance:contact,gasketSkuV1:proof};
const fixture=()=>({binding,scope,supplier,now,evidence:{...base,evidenceJson:JSON.stringify(stored)}});
function withText(capabilityText:string){
  return {...fixture(),evidence:{...base,evidenceJson:JSON.stringify({...stored,capabilityText})}};
}

describe("closed, exact gasket supplier capability",()=>{
  it("accepts all explicitly labelled roles from one fresh official SKU with a pinned recipient",()=>{
    const result=verifyGasketCandidateEvidence(fixture());
    expect(result).toMatchObject({kind:"EXACT",missing:[],conflicts:[],evidenceFingerprintSha256:/^[a-f0-9]{64}$/});
    const changed=verifyGasketCandidateEvidence(withText(body.replace("0.1750","0.175")));
    expect(changed.kind).toBe("EXACT");
    if (result.kind==="EXACT" && changed.kind==="EXACT") expect(changed.evidenceFingerprintSha256).not.toBe(result.evidenceFingerprintSha256);
  });
  it.each([
    ["300/600","300","flangeClass"], ["300/600","600","flangeClass"], ["300/600","600/300","flangeClass"],
    ["Facing: RF","Facing: FF","facing"], ["SS316L","SS316","windingMaterial"], ["SS316L","304L SS","windingMaterial"],
    ["shape: V","shape: W","windingShape"], ["flexible graphite","PTFE","filler"],
    ["designation: IR","designation: SG","inner"], ["SG/IR","IR","outer"],
    ["0.57","0.65","id"], ["2.12","2.55","od"], ["0.1750","0.09","thickness"],
    ["ASME B16.20","ASME B16.5","standard"], ["DN: 15","DN: 25","dn"], ["NPS: 1/2","NPS: 1","nps"],
  ])("does not qualify a conflicting role %s → %s", (before,after,field)=>{
    const result=verifyGasketCandidateEvidence(withText(body.replace(before,after)));
    expect(result.kind).toBe("MISMATCH"); expect(result.conflicts).toContain(field);
  });
  it.each([
    body.replace("300/600","300-600"), body.replace("300/600","1480 PSI"),
    body.replace("SS316L","SS316L or SS304L"), body.replace("SS316L","not SS316L"),
    body.replace(/^Ring ID \(in\):.+\n/m,""),
    body.replace("Winding strip material: SS316L","Ring material: SS316L"),
    body+"\nSKU: OTHER\nFiller: flexible graphite", body.replace("SKU: "+sku,"SKU: ANOTHER"),
    body+"\nWinding strip material: SS316L",
  ])("keeps partial, unknown or cross-SKU data only as a lead", (text)=>{
    expect(verifyGasketCandidateEvidence(withText(text)).kind).toBe("LEAD");
  });
  it("does not accept a stale, unbound observation, generic prior match, or a changed recipient",()=>{
    const retry=fixture();
    expect(verifyGasketCandidateEvidence({...retry,now:new Date("2026-07-05T09:01:00.000Z")}).kind).toBe("LEAD");
    expect(verifyGasketCandidateEvidence({...retry,binding:{...binding,rowBindingSha256:"c".repeat(64)}}).kind).toBe("LEAD");
    expect(verifyGasketCandidateEvidence({...retry,binding:{...binding,specificationSha256:"c".repeat(64)}}).kind).toBe("LEAD");
    expect(verifyGasketCandidateEvidence({...retry,scope:{...scope,enquiryItemId:"another-item"}}).kind).toBe("LEAD");
    expect(verifyGasketCandidateEvidence({...retry,scope:{...scope,organizationId:"another-tenant"}}).kind).toBe("LEAD");
    expect(verifyGasketCandidateEvidence({...retry,supplier:{...supplier,email:"changed@gasket.example"}}).kind).toBe("LEAD");
    expect(verifyGasketCandidateEvidence({...retry,evidence:{...base,evidenceJson:JSON.stringify({...stored,gasketSkuV1:undefined})}}).kind).toBe("LEAD");
    expect(verifyGasketCandidateEvidence({...retry,evidence:{...retry.evidence,source:"PRIOR_QUOTE"}}).kind).toBe("LEAD");
    expect(verifyGasketCandidateEvidence({...retry,evidence:{...retry.evidence,id:"not-this-record"}}).kind).toBe("LEAD");
    expect(verifyGasketCandidateEvidence({...retry,evidence:{...retry.evidence,evidenceJson:JSON.stringify({...stored,observedProductPage:false})}}).kind).toBe("LEAD");
  });
});

describe("unwired gasket technical appendix fails closed at normal entrypoints",()=>{
  beforeEach(()=>vi.resetAllMocks());
  const protectedRow={id:"test-line",lineNo:1,description:"Gasket, Pilot P, 1/2 in #300/600",category:"Gaskets",
    missingFields:"[]",quantity:4,unit:"pcs",inventoryStatus:"UNCHECKED",
    extractedJson:JSON.stringify({rowReview:{reviewed:true,flags:["requisition_appendix_rfq_handoff_missing"]}})};
  it("preserves the hold on pre-marker data only when there is actual appendix provenance",()=>{
    const old={...protectedRow,extractedJson:JSON.stringify({procurementEvidence:{otherFields:{"Technical appendix":{value:"Read exact scoped cell."}}}})};
    expect(requisitionGasketDiscoveryHeld(old)).toBe(true);
    expect(requisitionGasketDiscoveryHeld({...protectedRow,extractedJson:"{}"})).toBe(false);
  });
  it.each(["CONFIRMED","NEEDS_REVIEW"])("skips generic evidence, stock and provider discovery with status %s",async(reviewStatus)=>{
    const item={...protectedRow,reviewStatus};
    testDb.enquiry.mockResolvedValue({id:"test-enquiry",items:[item]});
    testDb.records.mockResolvedValue([{id:item.id}]);
    testDb.historic.mockResolvedValue([{qualified:true,source:"INTERNAL_CATALOG"}]);
    expect(procurementReadiness(item)).toMatchObject({canRequest:false,reasons:["requisition_appendix_rfq_handoff_missing"]});
    const result=await discoverEnquiryLines("test-enquiry",{lineIds:[item.id]});
    expect(result.lines).toMatchObject([{enquiryItemId:item.id,action:"CLARIFY",qualified:[],evidenceCount:0}]);
    expect(testDb.update).toHaveBeenCalledWith(expect.objectContaining({data:expect.objectContaining({status:"SKIPPED"})}));
    expect(testDb.inventory).not.toHaveBeenCalled();
    expect(testDb.historic).not.toHaveBeenCalled();
  });
});
