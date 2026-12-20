import {describe,it,expect} from "vitest";
import {matchBoundRodListing} from "../src/lib/sourcing/metricRodEvidence";
import {missingPublicCapability} from "../src/lib/unattended/publicCapability";
const desired="M14 Electro galvanized Threaded Rod Grd 5.6 2Mtr long";
const exact="Threaded rod electro-galvanised grade 5.6 M14 2000 mm";
describe("rod listing dimensions remain attached to their own product",()=>{
  it("accepts reordering only when the whole metric diameter/length/grade/finish tuple agrees",()=>{
    expect(matchBoundRodListing(desired,"M14",exact)).toBe(true);
    expect(missingPublicCapability({description:desired,size:"M14"},{},exact)).toBeNull();
    expect(matchBoundRodListing(desired,"M14",exact+" Request a quotation for this product.")).toBe(true);
  });
  it.each([exact.replace("M14","M16"),exact.replace("2000","2100"),exact.replace("5.6","5.8"),exact.replace("electro-galvanised","zinc or electro-galvanised"),"not "+exact,exact+" x 10",exact+" pack of 8",exact+" / other","Tool for "+exact,exact+"\n"+"threaded rod M16","M14\nthreaded rod zinc coated grade 5.6 2000 mm",exact.replace("grade","type")])("rejects mismatches and ambiguous catalogue text: %s",s=>{
    expect(matchBoundRodListing(desired,"M14",s)).toBe(false);
  });
  it("does not mistake the proven length for nominal thread diameter", async()=>{
    const {offeredSpecMismatch}=await import("../src/lib/unattended/discovery");
    const item={description:desired,size:"M14",grade:null,material:null,standard:null};
    expect(await offeredSpecMismatch(item,{size:"2000 mm"},exact)).toBeNull();
    expect(await offeredSpecMismatch(item,{size:"1800 mm"},exact)).toMatch(/size/i);
    expect(await offeredSpecMismatch(item,{size:"M16"},exact)).toMatch(/size/i);
    expect(await offeredSpecMismatch(item,{size:"2000 mm"},exact.replace("M14","M16"))).toMatch(/size/i);
  });
  it("does not drop additional source requirements, accept a wrong input nominal size or change pipe roles",()=>{
    expect(matchBoundRodListing(desired+", 316L","M14",exact)).toBe(false);
    expect(matchBoundRodListing(desired,"M16",exact)).toBe(false);
    expect(matchBoundRodListing("Galvanized pipe M14","M14",exact)).toBe(false);
  });
});