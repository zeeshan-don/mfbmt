import { describe, it, expect } from "vitest";
import { verifyBodySchedule } from "../src/lib/intake/bodyScheduleProof";
import { readDemandTable } from "../src/lib/intake/procurementTable";

const cells="Please quote the items below.\n\nText\n\nQuantity\n\nUnit\n\nM10 stainless washer\n\n1,250.00\n\nPcs\n\nThreaded rod 1 m\n\n3\n\nPack\n\nThanks & regards";
const wrapped="Kindly quote the following:\nManufacturer\nPart number\nDescription\nQty\n\nDemo\nAX-9987\nIsolation valve DN50\nstainless steel\n2 EA\n\nBeta\n9AB-2\nRepair assembly\n1 kit\n\nPlease include the following in your response:\nPrice and delivery time.";
describe("complete original email body schedules",()=>{
  it("preserves every source line range, original packaging and repeated descriptions",()=>{
    const p=verifyBodySchedule(cells.replace("Threaded rod 1 m","M10 stainless washer"));
    expect(p.kind).toBe("verified");
    if(p.kind!=="verified") throw Error("not verified");
    const r=readDemandTable(p.table,true);
    expect(r.rows.map(({description,quantity,unit})=>[description,quantity,unit])).toEqual([
      ["M10 stainless washer",1250,"pcs"],["M10 stainless washer",3,"pack"],
    ]);
    expect(p.spans).toEqual([{from:9,to:13},{from:15,to:19}]);
  });
  it("keeps manufacturer, part and wrapped source cells in the same paragraph",()=>{
    const p=verifyBodySchedule(wrapped);
    expect(p.kind).toBe("verified");
    if(p.kind!=="verified") throw Error("not verified");
    expect(p.table.rows.map(r=>r.cells)).toEqual([
      ["Demo","AX-9987","Isolation valve DN50 stainless steel","2 EA"],
      ["Beta","9AB-2","Repair assembly","1 kit"],
    ]);
    expect(p.spans).toEqual([{from:7,to:11},{from:13,to:16}]);
  });
  it.each([
    cells.replace("1,250.00","1-250"),
    cells.replace("1,250.00","1,20"),cells.replace("Pack",""),
    cells.replace("Thanks & regards","Damaged row without a quantity"),
    cells+"\nP.S. Also need 24 pcs of gaskets",
    cells+"\nDescription\nQuantity\nUnit\nOther item\n20\npcs",
    cells.replace("Please quote","Do not quote"),cells.replace("Text","Forwarded message\n> Please quote\nText"),
    wrapped.replace("stainless steel\n2 EA","stainless steel\n(unreadable)"),
    wrapped.replace("AX-9987",""),
  ])("holds the entire partial, extra or ambiguous schedule",sample=>{
    expect(verifyBodySchedule(sample).kind).toBe("hold");
  });
  it("leaves unrelated correspondence to classification",()=>{
    expect(verifyBodySchedule("Could you send your catalogue?").kind).toBe("absent");
  });
});


describe("additional source columns and unknown UOMs",()=>{
  const body="Please send your best offer for the items below.\nPR\nCode\nDetails\nAdditional details\nQty\nUnit\nPlant\n507\n455\nHVAC air filter\nStainless housing\n8\nPCS\n201\n508\n489\nServo drive\n\n4\nXUQ\n201\n\nThanks and best regards,";
  it("preserves codes, empty optional cells and exact unknown unit without conversion",()=>{
    const result=verifyBodySchedule(body);
    if(result.kind!=="verified") throw Error("not verified");
    expect(result.spans).toEqual([{from:9,to:15},{from:16,to:22}]);
    expect(result.headersOriginal).toEqual(["PR","Code","Details","Additional details","Qty","Unit","Plant"]);
    const read=readDemandTable(result.table,true);
    expect(read.rows.map(r=>[r.description,r.quantity,r.unit])).toEqual([["HVAC air filter",8,"pcs"],["Servo drive",4,null]]);
    expect(read.rows[1].fields.unit.value).toBe("XUQ");
    expect(read.rows[0].otherFields?.["Additional details"]?.value).toBe("Stainless housing");
    expect(read.rows[1].otherFields?.Code?.value).toBe("489");
    expect(read.rows[1].issues).toContain("unit_missing_or_invalid");
  });
  it("does not shift a row to make an unknown or missing field fit",()=>{
    expect(verifyBodySchedule(body.replace("Servo drive\n\n4","Servo drive\n4")).kind).toBe("hold");
    expect(verifyBodySchedule(body.replace("\n4\nXUQ","\n4 or 5\nXUQ")).kind).toBe("hold");
  });
  it("marks the rest of the packet unresolved if more text follows a completed table",()=>{
    const result=verifyBodySchedule(body.replace("Thanks and best regards,","Unclassified note outside table."));
    expect(result.kind==="verified" && Boolean(result.unresolvedContext)).toBe(true);
  });
});

describe("wrapped indexed body schedules", () => {
  const source = [
    "Please quote the items below.",
    "Number Description Unit of Measure Quantity ExternalNote",
    "1 M12 x 50 hex bolt DIN 933 A2-70 Each 23 ;Item Text: retain bag label.",
    "2 M8 nut DIN 934 Number 105 ;Item Text: 42 mm outer packing diameter.",
    "Best regards,"
  ].join("\n");
  it("links an exact source unit and quantity with the preserved written note", () => {
    expect(verifyBodySchedule(source)).toMatchObject({kind:"verified",table:{rows:[
      {rowNumber:3,cells:["1","M12 x 50 hex bolt DIN 933 A2-70","Each","23",";Item Text: retain bag label."]},
      {rowNumber:4,cells:["2","M8 nut DIN 934","Number","105",";Item Text: 42 mm outer packing diameter."]}
    ]}});
  });
  it.each([
    source.replace("2 M8 nut","3 M8 nut"),
    source.replace("2 M8 nut","1 M8 nut"),
    source.replace(" 105 ;Item Text:", " ;Item Text:"),
    source.replace(" ;Item Text: 42 mm outer packing diameter.",""),
    source.replace("Best regards,", "Best regards,\nPlease also quote 7 pcs."),
    "Only for reference\n" + source.replace("Please quote the items below.","-----Original Message-----"),
  ])("holds a lost/duplicate boundary or quoted/extra demand", (changed) => {
    expect(verifyBodySchedule(changed)).toMatchObject({kind:"hold"});
  });
});
describe("other complete authored body formats", () => {
  const numbered = ["Please quote these items.", "", "1.Hex bolt M12 x 40 grade A2-70-14NOS",
    "", "2.Hex nut M12 grade 8 - 6 pcs", "", "Best regards,", "Sender"].join("\n");
  const set = ["Kindly provide your best quotation for the items below.", "SL# Description QTY/SET Price",
    "01 Hex bolt A4-80 + 2 Hex nut class 8 + 3 Flat washer steel", "Size: M12 x 40", "Certificate required: EN 10204 3.1",
    "12 SET", "Best regards,", "Sender"].join("\n");
  it("binds only the quantity after the delimiter and preserves numbered product wording", () => {
    const proof=verifyBodySchedule(numbered);
    expect(proof.kind).toBe("verified");
    if (proof.kind !== "verified") throw Error("proof not verified");
    expect(readDemandTable(proof.table,true).rows.map(r=>[r.description,r.quantity,r.unit])).toEqual([
      ["Hex bolt M12 x 40 grade A2-70",14,"pcs"], ["Hex nut M12 grade 8",6,"pcs"]]);
  });
  it("keeps an explicitly ordered kit together instead of ordering the per-set quantities separately", () => {
    const proof=verifyBodySchedule(set);
    expect(proof).toMatchObject({kind:"verified",spans:[{from:3,to:6}],unresolvedContext:expect.any(String)});
    if (proof.kind !== "verified") throw Error("proof not verified");
    const [row]=readDemandTable(proof.table,true).rows;
    expect(row).toMatchObject({description:"01 Hex bolt A4-80 + 2 Hex nut class 8 + 3 Flat washer steel",unit:"set",quantity:12});
    expect(row.otherFields?.["Set specifications"]?.value).toBe("Size: M12 x 40\nCertificate required: EN 10204 3.1");
  });
  it.each([
    numbered.replace("2.Hex", "3.Hex"),
    numbered.replace(" - 6 pcs",""),
    numbered+"\nPlease also quote 4 sets.",
    set.replace("12 SET","Quantities pending"),
    set.replace("12 SET","12 SET\nAlso quote 4 pcs."),
    set.replace("Certificate required:", "Size:"),
    set.replace(" + 2 Hex", " or 2 Hex"),
  ])("holds rather than guessing at missing or conflicting rows", source => {
    expect(verifyBodySchedule(source)).toMatchObject({kind:"hold"});
  });
});

describe("a mailer wrap within an anchored additional-details cell", () => {
  const header=["Please quote these items.","PR","Code","Details","Additional details","Qty","Unit","Plant"];
  const before=["581002","68321","Bench clamp","Use base plate C41","5","PC","9020"];
  const firstNote="Machined shell with bearing seat and a replaceable outer sleeve,";
  const secondNote="Retain key 7 mm and package label.";
  const current=["581005","68388","Guide bush",firstNote,secondNote,"6","XUQ","9020"];
  const after=["581030","68420","Table liner","","14","EA","9020"];
  const source=[...header,...before,...current,...after,"","Thanks,"].join("\r\n");
  it("repairs exactly one local wrap without moving neighboring cells, changing a unit or inventing the blank note",()=>{
    const p=verifyBodySchedule(source);
    expect(p).toMatchObject({kind:"verified",spans:[{from:9,to:15},{from:16,to:23},{from:24,to:30}]});
    if(p.kind!=="verified") throw new Error("Expected the whole table to be mapped");
    expect(p.unresolvedContext).toBeUndefined();
    expect(p.table.rows.map(r=>r.cells)).toEqual([
      before, [...current.slice(0,3),firstNote+" "+secondNote,...current.slice(5)], after,
    ]);
  });
  it.each([
    source.replace(firstNote,firstNote.slice(0,-1)),
    source.replace(secondNote,"105"),
    source.replace(secondNote,"Also quote 7 pcs."),
    source.replace("Guide bush","Enlarged interference-fit guide bush for the overhung spindle head"),
    source.replace("581030\r\n68420","581005\r\n68388"),
    source.replace("581030\r\n68420","581030\r\n"),
    source.replace("14\r\nEA","14\r\n"),
    source.replace("Table liner\r\n\r\n14","Table liner\r\n14"),
    source.replace("Thanks,","Further unscoped demand"),
    source.replace("Thanks,","Thanks,\r\n19 PC"),
  ])("holds a misplaced, missing or uncertain cell rather than certifying the table", input=>{
    expect(verifyBodySchedule(input)).toMatchObject({kind:"hold"});
  });
});

const oneBladeOrder = [
  "Please quote for the below requirement.",
  ...["Line","Item","Description","Order Unit","Order Qty","Unit Cost","Line Cost","1","P244","HACKSAW BLADE 12 INCH","PCS","500","",""],
  "Additional description - 300mm Bi-Metal Hacksaw Blades 58922 - 24 TPI | HSS Bi-Metal.",
  "Best Regards,", "Procurement Desk",
].join("\n\n");
it("retains a unique adjacent additional description without adding demand or advancing commercial readiness",()=>{
  const proof=verifyBodySchedule(oneBladeOrder);
  if(proof.kind!=="verified")throw Error(proof.kind);
  expect(proof.unresolvedContext).toMatch(/outside the extracted table/);
  expect(proof.table.header.at(-1)).toBe("Additional description after table");
  const {rows}=readDemandTable(proof.table,true);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({description:"HACKSAW BLADE 12 INCH",quantity:500,unit:"pcs"});
  expect(rows[0].otherFields?.["Additional description after table"]?.value).toBe("Additional description - 300mm Bi-Metal Hacksaw Blades 58922 - 24 TPI | HSS Bi-Metal.");
});
it.each([
  oneBladeOrder.replace("24 TPI", "24 TPI, also quote 250 pcs"),
  oneBladeOrder.replace("300mm Bi-Metal Hacksaw Blades", "300mm Hydraulic Valve"),
  oneBladeOrder.replace("Best Regards,", "Additional item: Hex Nut 30 EA\n\nBest Regards,"),
  oneBladeOrder.replace("Best Regards,", "Main enquiry has two price options.\n\nBest Regards,"),
  oneBladeOrder.replace("Procurement Desk", "Procurement Desk\n\nPlease supply another 50"),
  oneBladeOrder.replace("500\n\n\n\n\n\n", "500\n\n11.90\n\n5950\n\n"),
])("never reconciles a note containing extra, competing or priced demand", (body)=>{
  const proof=verifyBodySchedule(body);
  expect(proof.kind!=="verified" || !proof.table.header.includes("Additional description after table")).toBe(true);
});
