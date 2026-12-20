import {describe,expect,it} from "vitest";
import {orderedScrewAssemblyDraft,proveOrderedScrewAssemblyBody} from "../src/lib/intake/orderedScrewAssembly";

const intro="Dear team,\nPlease give us best price for following items ASAP";
const assembly="SS304L Screw, 8 x 25mm, with M8 Nut and M8 Washer";
const exact=intro+"\n\n"+assembly+" - 50000 SET\n\nThanks & Regards";

describe("single authored screw set boundary",()=>{
  it("proves one physical set and separates all component roles without inheriting material or M-size",()=>{
    const p=proveOrderedScrewAssemblyBody(exact);
    expect(p).toMatchObject({rowNumber:4,quantity:50000,quantityLiteral:"50000",unit:"set",unitLiteral:"SET",
      primary:{kind:"SCREW",diameterMm:8,lengthMm:25,materialLiteral:"SS304L",threadDesignationLiteral:null},
      companions:[{kind:"NUT",sizeLiteral:"M8",materialLiteral:null},{kind:"WASHER",sizeLiteral:"M8",materialLiteral:null}]});
    if(!p) throw Error("expected one proved source row");
    const row=orderedScrewAssemblyDraft(p,"Email body row 4");
    expect(row).toMatchObject({description:assembly,quantity:50000,unit:"set",material:null,grade:null,size:null,
      clarificationQuestion:null,otherSpecs:{primaryScrewDimensions:"8 x 25mm",primaryScrewLengthMm:"25",
        primaryScrewMaterial:"SS304L",includedNut:"M8 Nut",includedWasher:"M8 Washer"}});
    expect(row.fastenerSpec).toBeUndefined();
    expect(row.otherSpecs?.primaryScrewThreadDesignation).toBeUndefined();
    expect(row.otherSpecs?.includedWasherMaterial).toBeUndefined();
    expect(row.otherSpecs?.includedNutMaterial).toBeUndefined();
    expect(row.rowReview?.flags).toEqual(["assembly_exact_supplier_verification_required"]);
  });

  it("retains one source assembly when 50,000 is unproved, without choosing 50 or 50000",()=>{
    const p=proveOrderedScrewAssemblyBody(exact.replace("50000 SET","50,000 set"));
    expect(p).toMatchObject({quantity:null,quantityLiteral:"50,000",unitLiteral:"set",quantityIssue:"quantity_notation_ambiguous"});
    if(!p) throw Error("expected physical assembly even with ambiguous count");
    expect(p.quantityInterpretations).toEqual(expect.arrayContaining([50,50000]));
    const row=orderedScrewAssemblyDraft(p,"Email body row 4");
    expect(row.quantity).toBeNull();
    expect(row.evidence?.some(e=>e.field==="quantity")).toBe(false);
    expect(row.rowReview?.flags).toContain("quantity_notation_ambiguous");
  });

  it("preserves expressly stated primary M-size and distinct companion materials",()=>{
    const p=proveOrderedScrewAssemblyBody("Kindly quote:\n"+
      "SS316 Screw, M10 × 30 mm, with SS304 M10 Nut and M10 Washer – 41001 set");
    expect(p).toMatchObject({quantity:41001,primary:{threadDesignationLiteral:"M10",lengthMm:30,materialLiteral:"SS316"},
      companions:[{kind:"NUT",materialLiteral:"SS304"},{kind:"WASHER",materialLiteral:null}]});
  });

  it.each([
    exact.replace("50000 SET","50,00 SET"),
    exact.replace("50000 SET","50.000 SET"),
    exact.replace("50000 SET","50000 PCS"),
    exact.replace(" - 50000 SET"," 50000 SET"),
    exact.replace("50000 SET","50000 SET per package"),
    exact.replace("50000 SET","50000 SET (pack of 40)"),
    exact.replace("M8 Washer","M8 Nut"),
    exact.replace("M8 Washer","M8 Washer or M10 Washer"),
    exact.replace(" - 50000 SET"," - 50000 SET\nM8 nut - 25 pcs"),
    exact.replace(" - 50000 SET"," - 50000 SET\n"+assembly+" - 2 set"),
    exact+"\nPlease also quote 25 separate washers.",
    "Please quote 25 clamps and give us best price for following items.\n"+assembly+" - 50000 set",
    "Kind reminder\n-----Original Message-----\n"+exact,
    "For reference only:\n"+assembly+" - 50000 set",
  ])("leaves mixed, malformed or historical input to the intact existing workflow",input=>{
    expect(proveOrderedScrewAssemblyBody(input)).toBeNull();
  });
});
