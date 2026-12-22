import {anchorCapabilityMismatch} from "../src/lib/sourcing/anchorCapability";
import {isServiceDescription, resolveIndustrialCategory} from "../src/lib/catalog/industrialSpec";
import {describe,it,expect} from "vitest";
import {cataloguedStudAnchor,parseFastenerSpec,compareFastenerSpecs,FastenerSpecSchema} from "../src/lib/fasteners/spec";
import {productTypeIn,attachRowEvidence} from "../src/lib/ai/rowEvidence";
import {evaluateFastenerReadiness} from "../src/lib/fasteners/requirements";
import type {ExtractedItem} from "../src/lib/validation/extraction";
const spec=(description:string)=>parseFastenerSpec({description});
const name="VX3 Stud Anchor Bolt, M8 x 70 mm, Part No. VX-4837";
function observe(description:string) {
  const i:ExtractedItem={description,quantity:16,unit:"pcs",otherSpecs:{},confidence:{},missingFields:[],fastenerSpec:spec(description)};
  return attachRowEvidence([i],[{ref:"Email body row 9",text:description}])[0];
}
describe("source-bound millimetres and indexed anchors",()=>{
  it.each(["18mm fix bolt","18 mm fixing bolt","14mm bolt","fixing bolt 16mm","18mm hex bolt"])("leaves the unlabelled dimension unspecified: %s",(d)=>{
    const x=observe(d);
    expect(x.fastenerSpec?.diameter).toBeNull();
    expect(x.fastenerSpec?.lengthMm).toBeNull();
    expect(x.fastenerSpec?.provenance?.lengthMm).toBeUndefined();
    expect(x.description).toBe(d);
  });
  it("removes an inferred subtype from both provenance and its clarification wording",()=>{
    const title="14mm fixing bolt", parsed=spec(title);
    const i={description:title,quantity:6,unit:"pcs",confidence:{},missingFields:[],fastenerSpec:parsed,clarificationQuestion:"Hex bolt length is missing."};
    const [x]=attachRowEvidence([i],[{ref:"Email body row 7",text:title}]);
    expect(x.fastenerSpec.type).toBeNull();
    expect(x.fastenerSpec.provenance?.type).toBeUndefined();
    expect(x.clarificationQuestion).toMatch(/fastener type/i);
    expect(x.clarificationQuestion).not.toMatch(/hex bolt|length/i);
  });
  it("keeps explicit dimensions and separate diameter/length evidence",()=>{
    expect(spec("fix bolt, length 18 mm").lengthMm).toBe(18);
    expect(spec("18 mm long fixing bolt").lengthMm).toBe(18);
    expect(spec("Hex bolt 32 mm").lengthMm).toBe(32);
    expect(spec("M14 x 65 mm hex bolt")).toMatchObject({diameter:"M14",lengthMm:65});
    expect(spec("M16 threaded rod 2 Mtr long")).toMatchObject({diameter:"M16",lengthMm:2000});
    expect(spec("Flat washer 16mm").lengthMm).toBeNull();
  });
  it("requires the exact series, size and part in one affirmative supplier product line",()=>{
    expect(anchorCapabilityMismatch(name,name+" Request a quotation.")).toBeNull();
    for(const offered of [name.replace("4837","48370"),name+"-1",name+".1",name.replace("VX-4837","VX 4837"),name.replace("VX3","ACM"),name.replace("70 mm","60 mm"),"Accessory for "+name,name+" not available",name.replace("Anchor Bolt","Anchor\nBolt")])expect(anchorCapabilityMismatch(name,offered)).not.toBeNull();
    expect(anchorCapabilityMismatch(name,name,name.replace("4837","4838"))).not.toBeNull();
    const a="Anchor Bolt M14 x 85mm WT Boltco threaded zinc plated";
    expect(anchorCapabilityMismatch(a,"Anchor Bolt M14 X 85 mm WT Boltco threaded zinc plated")).toBeNull();
    expect(anchorCapabilityMismatch(a,a.replace("Boltco","Otherco"))).not.toBeNull();
    expect(anchorCapabilityMismatch("Flat washer M18","")).toBeNull();
  });
  it("binds the exact labelled part to its own family without inferring a maker or material",()=>{
    const x=observe(name);
    expect(x.fastenerSpec).toMatchObject({type:"STUD_ANCHOR",diameter:"M8",lengthMm:70,studAnchorIdentity:"VX3 | VX-4837",material:null});
    expect(x.sourceEvidence?.productType).toMatchObject({stated:"STUD ANCHOR BOLT",ambiguous:false});
    expect(x.missingFields).not.toContain("Product type");
    expect(evaluateFastenerReadiness(x.fastenerSpec!)).toMatchObject({canQuote:true,purchaseBlocked:true});
    expect(FastenerSpecSchema.parse(x.fastenerSpec).studAnchorIdentity).toBe("VX3 | VX-4837");
  });
  it.each(["NO "+name,"not "+name,"sleeve for "+name,name+" or similar",name+" / VX-4838",name.replace("70 mm","70 to 90 mm"),name.replace("VX-4837","TBD"),name.replace("VX-4837","0000"),name.replace("Part No.","drawing"),name.replace("Bolt,","Bolt\n"),"Kit "+name])("won't qualify a negation, missing part, accessory or cross-row reference: %s",(d)=>{
    expect(cataloguedStudAnchor(d)).toBeNull();
    expect(productTypeIn(d).stated).not.toBe("STUD ANCHOR BOLT");
  });
  it("does not turn a purchased finish into a requested coating service",()=>{
    for (const noun of ["M16 electro galvanized threaded rod","Electro-galvanised anchor bolt","Galvanized pipe"]){
      expect(isServiceDescription(noun)).toBe(false);
      expect(resolveIndustrialCategory(noun)).not.toBe("Services");
    }
    for (const work of ["Galvanizing service","Galvanising","parts to be galvanized","Galvanize supplied brackets"]){
      expect(isServiceDescription(work)).toBe(true);
      expect(resolveIndustrialCategory(work)).toBe("Services");
    }
  });
  it("keeps an anchor designation as written, apart from a plain bolt or a drop-in type",()=>{
    const named="Anchor bolt M14 x 85mm WT Boltco threaded zinc plated";
    const x=observe(named),r=x.fastenerSpec!;
    expect(r).toMatchObject({type:"DESIGNATED_ANCHOR_BOLT",diameter:"M14",lengthMm:85,anchorDesignation:"WT BOLTCO THREADED ZINC PLATED"});
    expect(x.missingFields).not.toContain("Product type");
    expect(evaluateFastenerReadiness(r)).toMatchObject({canQuote:true,purchaseBlocked:true});
    expect(compareFastenerSpecs(r,spec(named.replace("Boltco","Otherco"))).status).toBe("NO_MATCH");
    expect(compareFastenerSpecs(r,spec("Drop-in anchor M14 x 85 mm")).status).toBe("NO_MATCH");
    for (const d of ["tool for "+named,named+" or substitute","Anchor bolt M14 x 85mm",named.replace("WT Boltco","NO Boltco"),named.replace("WT Boltco","kit"),named.replace("Boltco","Boltco / Delta")]) expect(observe(d).fastenerSpec?.type).not.toBe("DESIGNATED_ANCHOR_BOLT");
  });
  it("doesn't match a different series or part, a generic anchor or a plain stud",()=>{
    const requested=spec(name);
    expect(compareFastenerSpecs(requested,spec(name.replace("4837","4937"))).status).toBe("NO_MATCH");
    expect(compareFastenerSpecs(requested,spec(name.replace("VX3","AL7"))).status).toBe("NO_MATCH");
    expect(compareFastenerSpecs(requested,spec("Drop in anchor M8 x 70 mm")).status).toBe("NO_MATCH");
    expect(compareFastenerSpecs(requested,spec("Stud bolt M8 x 70 mm")).status).toBe("NO_MATCH");
    expect(compareFastenerSpecs(requested,{...requested,studAnchorIdentity:null}).status).toBe("INSUFFICIENT");
  });
});