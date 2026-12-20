import {describe,expect,it,vi} from "vitest";
import {
  prepareGasketSkuEvidence,publishPreparedGasketSkuEvidence,
  type GasketSkuObservation,
} from "../src/lib/unattended/gasketSkuEvidencePublisher";
import {verifyGasketCandidateEvidence} from "../src/lib/unattended/requisitionGasketQualification";

const now=new Date("2026-07-03T11:00:00.000Z");
const collected="2026-07-03T09:00:00.000Z";
const contacted="2026-07-02T09:00:00.000Z";
const productUrl="https://gasket.example/products/fixture";
const contactUrl="https://gasket.example/contact";
const scope={organizationId:"gasket-tenant",enquiryId:"gasket-enquiry",enquiryItemId:"gasket-demand",
  supplierId:"fixture-supplier",recipient:"quotes@gasket.example"};
const requirements={
  product:{seriesLabel:"Fixture gasket",npsInLiteral:"1/2",dnLiteral:"15",pressureClassExact:"300/600",
    facing:"RF",pressureMaxAsWritten:"~1,480 psi max" as string|null},
  ringDimensions:{idIn:"0.57",odIn:"2.12",thicknessIn:"0.175"},
  construction:{windingStrip:{shapeLiteral:"V-shaped",materialLiteral:"316L SS"},fillerLiteral:"flexible graphite",
    innerRingDesignation:"IR",outerCenteringRingDesignation:"SG/IR",standardLiteral:"ASME B16.20"},
};
const binding={requirements,rowBindingSha256:"8".repeat(64),specificationSha256:"9".repeat(64)};
const supplier={id:scope.supplierId,organizationId:scope.organizationId,name:"Fictional supplier",status:"ACTIVE",
  doNotContact:false,bouncedAt:null,isDemo:false,website:"https://gasket.example",domain:"gasket.example",email:scope.recipient,contacts:[]};
const contactProvenance={hasPublicEmail:true,contactCheckStatus:"CHECKED",verificationStatus:"VERIFIED_PUBLIC_EMAIL",
  verifiedEmail:scope.recipient,officialContactUrl:contactUrl,pages:[{status:"PUBLIC_PAGE",sourceUrl:contactUrl,
    retrievedAt:contacted,emails:[scope.recipient,"public-other@gasket.example"],phones:["555-555-1234"]}]};
const fields={
  "Series":"Fixture gasket","NPS":"1/2","DN":"15","Pressure class":"300/600","Facing":"RF",
  "Ring ID (in)":"0.57","Ring OD (in)":"2.12","Thickness (in)":"0.175","Winding strip shape":"V-shaped",
  "Winding strip material":"316L SS","Filler":"flexible graphite","Inner ring designation":"IR",
  "Outer centering ring designation":"SG/IR","Standard":"ASME B16.20","Pressure max":"1480 psi max",
};
function product(sku="SKU-FIXTURE-91", overrides:Readonly<Record<string,string|null>>={}) {
  return {"@context":"https://schema.org","@type":"Product",sku,url:productUrl,
    additionalProperty:Object.entries({...fields,...overrides}).flatMap(([name,value])=>
      value===null?[]:[{"@type":"PropertyValue",name,value}])};
}
function html(...products:ReturnType<typeof product>[]) {
  return '<!doctype html><html><head><script type="application/ld+json">'+
    JSON.stringify({"@context":"https://schema.org","@graph":products})+
    '</script></head><body>Source page only, not an observation field.<p>secret public fixture text omitted from storage</p></body></html>';
}
function fixture(content=html(product())) {
  const observation:GasketSkuObservation={kind:"FIRST_PARTY_PUBLIC_RESOURCE",requestedUrl:productUrl,retrievedAt:collected,
    resource:{ok:true,status:"OK",finalUrl:productUrl,contentType:"text/html; charset=utf-8",body:Buffer.from(content),
      text:"Untrusted snippets are ignored.",links:[],truncated:false},contactProvenance};
  return {binding,scope,supplier,observation,now};
}
function prepared() {
  const result=prepareGasketSkuEvidence(fixture());
  if(!result) throw Error("Synthetic same-product record held");
  return result;
}
describe("narrow official gasket SKU publication",()=>{
  it("binds one closed record and records the older actual observation without retaining unrelated HTML or contacts",()=>{
    const result=prepared(), data=JSON.parse(result.evidence.evidenceJson);
    expect(result.evidence.id).toMatch(/^gasketsku_[a-f0-9]{64}$/);
    expect(result.evidence.createdAt.toISOString()).toBe(contacted);
    expect(data.gasketSkuV1).toMatchObject({version:2,rowBindingSha256:binding.rowBindingSha256,
      specificationSha256:binding.specificationSha256,recipient:scope.recipient,pressureMaxAsWritten:"1480 psi max",
      captureSha256:/^[a-f0-9]{64}$/});
    expect(result.evidence.evidenceJson).not.toMatch(/secret public fixture|public-other|555-555|Untrusted snippets/);
    expect(verifyGasketCandidateEvidence({...fixture(),evidence:result.evidence,requirePublishedEvidence:true})).toMatchObject({
      kind:"EXACT",evidenceFingerprintSha256:result.evidenceFingerprintSha256,
    });
  });
  it.each([
    {"Pressure class":"600"},{"Facing":"FF"},{"Winding strip material":"316 SS"},
    {"Pressure max":null},{"Pressure max":"1490 psi max"},{"Pressure max":"300/600"},
  ] as Readonly<Record<string,string|null>>[])("does not publish altered or missing role %j",overrides=>{
    expect(prepareGasketSkuEvidence(fixture(html(product("SKU-FIXTURE-91",overrides))))).toBeNull();
  });
  it("does not use split neighbouring records or choose between two exact same-page matches",()=>{
    expect(prepareGasketSkuEvidence(fixture(html(product("SKU-91",{"Winding strip material":null}),
      product("SKU-92",{"Pressure max":null}))))).toBeNull();
    expect(prepareGasketSkuEvidence(fixture(html(product("SKU-91"),product("SKU-92"))))).toBeNull();
  });
  it("does not infer maximum from class or accept an approximate value for an exact source maximum",()=>{
    const exact={...binding,requirements:{...requirements,product:{...requirements.product,pressureMaxAsWritten:"1,480 psi max"}}};
    expect(prepareGasketSkuEvidence({...fixture(html(product("SKU-91",{"Pressure max":"~1480 psi max"}))),binding:exact})).toBeNull();
    const absent={...binding,requirements:{...requirements,product:{...requirements.product,pressureMaxAsWritten:null}}};
    expect(prepareGasketSkuEvidence({...fixture(html(product("SKU-91",{"Pressure max":null}))),binding:absent})).not.toBeNull();
  });
  it("holds non-first-party, redirected, incomplete, future or stale observations",()=>{
    const f=fixture(),o=f.observation;
    for(const observation of [{...o,requestedUrl:"https://directory.example/fixture"},
      {...o,resource:{...o.resource,finalUrl:"https://gasket.example/products/neighbor"}},
      {...o,resource:{...o.resource,finalUrl:"https://gasket.example/products/fixture?duplicate=1"}},
      {...o,resource:{...o.resource,truncated:true}},
      {...o,resource:{...o.resource,contentType:"text/plain"}},
      {...o,resource:{...o.resource,body:Buffer.alloc(50,255)}},
      {...o,retrievedAt:"2026-07-04T11:00:00.000Z"},{...o,retrievedAt:"2026-06-30T11:00:00.000Z"},
      {...o,contactProvenance:{...contactProvenance,officialContactUrl:"https://directory.example/contact"}},
      {...o,contactProvenance:{...contactProvenance,pages:[{...contactProvenance.pages[0],retrievedAt:"2026-06-30T11:00:00.000Z"}]}}]){
      expect(prepareGasketSkuEvidence({...f,observation})).toBeNull();
    }
  });
  it("requires current exact active supplier from this tenant and no contact exclusion",()=>{
    const f=fixture();
    for(const substitute of [{...supplier,organizationId:"other-tenant"},{...supplier,id:"other-supplier"},
      {...supplier,doNotContact:true},{...supplier,status:"INACTIVE"},{...supplier,bouncedAt:now},
      {...supplier,isDemo:true},{...supplier,email:"other@gasket.example"}]){
      expect(prepareGasketSkuEvidence({...f,supplier:substitute})).toBeNull();
    }
    expect(prepareGasketSkuEvidence({...f,scope:{...scope,recipient:"public-other@gasket.example"}})).toBeNull();
  });
  it("re-verifies stored publication against row, spec, contact, and immutable capture identity",()=>{
    const result=prepared(), data=JSON.parse(result.evidence.evidenceJson), f=fixture();
    const base={...f,evidence:result.evidence,requirePublishedEvidence:true as const};
    for(const changed of [{...base,scope:{...scope,enquiryItemId:"different-row"}},
      {...base,binding:{...binding,specificationSha256:"d".repeat(64)}},
      {...base,evidence:{...result.evidence,evidenceJson:JSON.stringify({...data,gasketSkuV1:{...data.gasketSkuV1,version:1}})}},
      {...base,evidence:{...result.evidence,evidenceJson:JSON.stringify({...data,gasketSkuV1:{...data.gasketSkuV1,captureSha256:"c".repeat(64)}})}},
      {...base,evidence:{...result.evidence,evidenceJson:JSON.stringify({...data,gasketSkuV1:{...data.gasketSkuV1,pressureMaxAsWritten:null}})}}]){
      expect(verifyGasketCandidateEvidence(changed).kind).not.toBe("EXACT");
    }
  });
  it("only saves objects issued by the collector in this action and never updates a collided row",async()=>{
    const result=prepared();
    const createMany=vi.fn().mockResolvedValue({count:0}),findFirst=vi.fn().mockResolvedValue(result.evidence);
    const db={sourcingCandidateEvidence:{createMany,findFirst}} as unknown as Parameters<typeof publishPreparedGasketSkuEvidence>[0];
    expect(await publishPreparedGasketSkuEvidence(db,{...result},now)).toBeNull();
    expect(await publishPreparedGasketSkuEvidence(db,result,new Date("2026-07-05T10:00:00Z"))).toBeNull();
    expect(createMany).not.toHaveBeenCalled();
    expect(await publishPreparedGasketSkuEvidence(db,result,now)).toEqual({id:result.evidence.id,
      evidenceFingerprintSha256:result.evidenceFingerprintSha256});
    expect(createMany).toHaveBeenCalledWith({data:[result.evidence],skipDuplicates:true});
    findFirst.mockResolvedValue({...result.evidence,evidenceJson:"{}"});
    expect(await publishPreparedGasketSkuEvidence(db,result,now)).toBeNull();
    expect(findFirst).toHaveBeenCalledWith(expect.objectContaining({where:expect.objectContaining({
      id:result.evidence.id,organizationId:scope.organizationId,enquiryId:scope.enquiryId,enquiryItemId:scope.enquiryItemId,
    })}));
  });
});
