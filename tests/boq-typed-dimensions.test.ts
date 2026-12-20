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
  it("keeps explicit dimensions and separate diameter/length evidence",()=>{
    expect(spec("fix bolt, length 18 mm").lengthMm).toBe(18);
    expect(spec("18 mm long fixing bolt").lengthMm).toBe(18);
    expect(spec("Hex bolt 32 mm").lengthMm).toBe(32);
    expect(spec("M14 x 65 mm hex bolt")).toMatchObject({diameter:"M14",lengthMm:65});
    expect(spec("M16 threaded rod 2 Mtr long")).toMatchObject({diameter:"M16",lengthMm:2000});
    expect(spec("Flat washer 16mm").lengthMm).toBeNull();
  });
  it("binds the exact labelled part to its own family without inferring a maker or material",()=>{
    const x=observe(name);
    expect(x.fastenerSpec).toMatchObject({type:"STUD_ANCHOR",diameter:"M8",lengthMm:70,studAnchorIdentity:"VX3 | VX-4837",material:null});
    expect(x.sourceEvidence?.productType).toMatchObject({stated:"STUD ANCHOR BOLT",ambiguous:false});
    expect(x.missingFields).not.toContain("Product type");
    expect(evaluateFastenerReadiness(x.fastenerSpec!)).toMatchObject({canQuote:true,purchaseBlocked:true});
    expect(FastenerSpecSchema.parse(x.fastenerSpec).studAnchorIdentity).toBe("VX3 | VX-4837");
  });
  it.each(["not "+name,"sleeve for "+name,name+" or similar",name+" / VX-4838",name.replace("70 mm","70 to 90 mm"),name.replace("VX-4837","TBD"),name.replace("VX-4837","0000"),name.replace("Part No.","drawing"),name.replace("Bolt,","Bolt\n"),"Kit "+name])("won't qualify a negation, missing part, accessory or cross-row reference: %s",(d)=>{
    expect(cataloguedStudAnchor(d)).toBeNull();
    expect(productTypeIn(d).stated).not.toBe("STUD ANCHOR BOLT");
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