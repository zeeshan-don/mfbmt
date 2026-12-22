import {it,expect} from "vitest";
import {provePassiveRequisitionBody} from "../src/lib/intake/passiveRequisitionBody";
import {bindRequisitionGasket} from "../src/lib/intake/boundRequisitionGasket";
import {verifyBodySchedule} from "../src/lib/intake/bodyScheduleProof";
import {readDemandTable} from "../src/lib/intake/procurementTable";
const demand="Please quote our requisition.\nPR no\nPR line item\nBPN\nQTY\nUOM\nDescription\n\n991\n10\nA67\n2\nEA\nGASKET, PILOT, 2 IN, #300~\n";
const block=(n:string,rate:string,detail:string,stated=rate)=>[
  n+'" #'+rate+' Pilot Gasket',"NPS / Class: "+n+'" (DN 50), Class '+stated+" RF","Ring Diameters: ID 1.40 in / OD 1.72 in","Construction: "+detail,
].join("\n\n");
it("binds exact product, rating and size; ignores unrequested headings without creating demand",()=>{
  const known=block("2","300","Technical requirement A");
  const p=verifyBodySchedule(demand+"\n"+block("2","150","Never applies.")+"\n\n"+known);
  if(p.kind!=="verified")throw Error(p.kind);
  expect(p.technicalAppendix).toEqual([{row:9,from:24,to:30,basis:"exact_product_size_class"}]);
  expect(p.unresolvedContext).toBeTruthy();
  const {rows}=readDemandTable(p.table,true);
  expect(rows).toHaveLength(1);
  expect(rows[0]?.otherFields?.["Technical appendix"]?.value).toBe(known.replace(/\n\n/g,"\n"));
  expect(rows[0].quantity).toBe(2);
});
it("never binds conflicting or duplicate headings or contradicting stated ratings",()=>{
 const a=block("2","300","Technical requirement A"), b=block("2","300","Different requirement"), conflict=block("2","300","Wrong class","900");
 for(const input of [demand+"\n"+a+"\n\n"+b,demand+"\n"+conflict,demand+"\n"+a.replace("Pilot Gasket","Pilot Washer")]){
  const p=verifyBodySchedule(input);
  expect(p.kind==="verified"&&p.technicalAppendix).toEqual([]);
 }
});

const closedRow=(id:number,ref:string,size:string,rating:string,qty:number) =>
  [id,10,ref,qty,"EA","GASKET, PILOT, "+size+" IN, #"+rating+"~"].join("\n");
const closedBlock=(size:string,dn:number,rating:string,inner:string,outer:string) => [
  size+'" #'+rating+" Pilot Gasket",
  'NPS / Class:  '+size+'" (DN '+dn+'), Class '+rating+' RF (~1,480 psi max)',
  'Ring Diameters:  '+inner+'" ID / '+outer+'" OD (0.175" thk)',
  'Construction:  V-shaped 316L SS strip with flexible graphite filler, inner ring (IR), and outer centering ring (SG/IR) per ASME B16.20.',
].join("\n\n");
const preamble="Kindly provide your quotation on ex-works terms.\nPlease include data sheets, packaging details and gross weight.";
const header="\nPR no\nPR line item\nBPN\nQTY\nUOM\nDescription\n\n";
const closedDemand=preamble+header+[closedRow(914,"Y29","1/2","300/600",2),closedRow(915,"Y30","4","300/600",8)].join("\n\n");
const orderedFirst=closedBlock("1/2",15,"300/600","0.56","2.13"), orderedLast=closedBlock("4",100,"300/600","4.19","7.63");
const reference=closedBlock("3/4",20,"300/600","0.81","2.63");
const fullSource=[closedDemand,orderedFirst,reference,orderedLast,"Sincerely,\nProcurement"].join("\n\n");

it("accounts for the entire scoped appendix without turning technical dimensions or reference sizes into orders",()=>{
  const p=verifyBodySchedule(fullSource.replace(/\n/g,"\r\n"));
  if(p.kind!=="verified")throw Error(p.kind);
  expect(p.unresolvedContext).toMatch(/^The technical appendix was reconciled\./);
  const physical=fullSource.split("\n");
  expect(p.referenceAppendix?.map(span=>physical.slice(span.from-1,span.to).filter(Boolean).join("\n"))).toEqual([reference.replace(/\n\n/g,"\n")]);
  expect(p.technicalAppendix?.map(link=>link.row)).toEqual(p.spans.map(span=>span.from));
  const {rows}=readDemandTable(p.table,true);
  expect(rows.map(row=>[row.quantity,row.unit])).toEqual([[2,"pcs"],[8,"pcs"]]);
  expect(rows.map(row=>row.otherFields?.["Technical appendix"]?.value)).toEqual([orderedFirst,orderedLast].map(s=>s.replace(/\n\n/g,"\n")));
  expect(rows.some(row=>row.description.includes("3/4"))).toBe(false);
});

it.each([
  ["unassigned extra line",fullSource.replace("Sincerely,","Quote additional units from the middle section.\n\nSincerely,")],
  ["unassigned extra on the closing",fullSource+" 5 EA"],
  ["extra demand after footer",fullSource+"\nAnother request follows"],
  ["unrecognized directive in lead",fullSource.replace(preamble,preamble+"\nInclude the old frame order too.")],
  ["unrecognized purchase instruction in a typed line",fullSource.replace("316L SS strip","316L SS strip incl. 50 EA")],
  ["trailing buying clause in construction",fullSource.replace("ASME B16.20.","ASME B16.20. Supply 3 extra.")],
  ["a required field removed",fullSource.replace(/Ring Diameters:[^\n]+\n\n/,"")],
  ["overlapping ordered definition",fullSource.replace(orderedFirst,orderedFirst+"\n\n"+orderedFirst)],
  ["missing ordered section",fullSource.replace(orderedLast,"")],
  ["reversed ordered definitions",[closedDemand,orderedLast,reference,orderedFirst].join("\n\n")],
  ["different series in the extra section",fullSource.replace(reference,reference.replace("Pilot Gasket","Test Gasket"))],
  ["different construction in the extra section",fullSource.replace(reference,reference.replace("316L","304L"))],
  ["same diameter with conflicting class",fullSource.replace(reference,closedBlock("1/2",15,"150","0.56","2.13"))],
  ["same diameter written as a different fraction",fullSource.replace(reference,closedBlock("2/4",16,"300/600","0.56","2.13"))],
  ["same DN with a different diameter",fullSource.replace(reference,closedBlock("3/4",15,"300/600","0.81","2.63"))],
  ["unclear size mark",fullSource.replace('3/4" #','3/4? #')],
  ["conflicting class line",fullSource.replace('Class 300/600 RF','Class 300 RF')],
  ["construction as missing-positive-spec",fullSource.replace('flexible graphite filler','any preferred filler')],
  ["footer second request",fullSource+"\nPlease provide a second quote"],
])("retains the scope hold for %s", (_title,source)=>{
  const p=verifyBodySchedule(source);
  expect(p.kind==="hold" || (p.kind==="verified" && !!p.unresolvedContext && !p.referenceAppendix)).toBe(true);
});

it("keeps bounded physical continuations inside their exact technical cell",()=>{
  const body=fullSource.replace("on ex-works terms","on\nex-works terms")
    .replaceAll("with flexible graphite filler,","with flexible graphite filler,\n")
    .replaceAll("300/600 RF (~1,480 psi max)","300/600 RF\n(~1,480 psi max)");
  const p=verifyBodySchedule(body);
  if(p.kind!=="verified")throw Error(p.kind);
  expect(p.unresolvedContext).toMatch(/^The technical appendix was reconciled\./);
  expect(p.referenceAppendix).toHaveLength(1);
  const {rows}=readDemandTable(p.table,true);
  expect(rows[0]?.otherFields?.["Technical appendix"]?.value).toContain("per ASME B16.20.");
  expect(rows[0]?.otherFields?.["Technical appendix"]?.value).toContain("RF\n(~1,480 psi max)");
  const withAmbiguousSpacing=verifyBodySchedule(body.replace("RF\n(~1","RF\n\n(~1"));
  expect(withAmbiguousSpacing.kind==="verified" && withAmbiguousSpacing.unresolvedContext).toBeTruthy();
});

function boundFixture(body=fullSource,index=0) {
  const proof=verifyBodySchedule(body);
  if(proof.kind!=="verified") throw Error("synthetic body did not verify");
  const schedule=proof.spans[index], row=readDemandTable(proof.table,true).rows[index];
  const source={organizationId:"test-org",enquiryId:"test-enq",messageId:"test-msg",body,enquiryRawText:body,
    subject:"Test gasket RFQ",channel:"EMAIL",direction:"INBOUND",attachmentCount:0,nativeTableCount:0,completeRetainedBody:true};
  const line={organizationId:source.organizationId,enquiryId:source.enquiryId,itemId:"test-item-"+index,
    sourceKey:JSON.stringify([source.messageId,"body-schedule",schedule.from,schedule.to]),
    description:row.description,quantity:row.quantity,unit:row.unit,
    evidence:{sourceDocumentId:source.messageId,filename:"Email body",rowNumber:row.rowNumber,otherFields:row.otherFields}};
  return {source,line,proof};
}
it("certifies only uniquely ordered rows; technical components remain source roles",()=>{
  const {source,line,proof}=boundFixture();
  const result=bindRequisitionGasket(source,line);
  expect(result).toMatchObject({version:"requisition-gasket-appendix/v1",quantityDecimal:"2",unitRaw:"EA",unitNormalized:"pcs",
    requirements:{product:{seriesLabel:"Pilot Gasket",npsInLiteral:"1/2",dnLiteral:"15",pressureClassExact:"300/600",facing:"RF",pressureMaxAsWritten:"~1,480 psi max"},
      ringDimensions:{idIn:"0.56",odIn:"2.13",thicknessIn:"0.175"},
      construction:{windingStrip:{shapeLiteral:"V-shaped",materialLiteral:"316L SS"},fillerLiteral:"flexible graphite",
        innerRingDesignation:"IR",outerCenteringRingDesignation:"SG/IR",standardLiteral:"ASME B16.20"}}});
  expect(result?.requirements).not.toHaveProperty("material");
  expect(result?.requirements.construction).not.toHaveProperty("ringMaterial");
  expect(result?.requirements.product).not.toHaveProperty("gasketType");
  expect(proof.technicalRequirements?.size).toBe(2);
  const reference=proof.referenceAppendix?.[0];
  if(!reference) throw Error("reference scope must be provable");
  expect(proof.technicalRequirements?.has(reference.from)).toBe(false);
  expect(bindRequisitionGasket(source,{...line,sourceKey:JSON.stringify([source.messageId,"body-schedule",reference.from,reference.to])})).toBeNull();
  expect(proof.unresolvedContext).toMatch(/before outreach/);
});
it("fails closed for stale or foreign proof, changed qty/UOM, and sibling notes",()=>{
  const {source,line}=boundFixture(), sibling=boundFixture(fullSource,1).line;
  for(const invalid of [{...line,organizationId:"other-org"},{...line,enquiryId:"other-enquiry"},{...line,description:sibling.description},
    {...line,quantity:20},{...line,unit:"set"},{...line,sourceKey:sibling.sourceKey},
    {...line,evidence:{...line.evidence,sourceDocumentId:"supplier-note"}}, {...line,evidence:{...line.evidence,otherFields:sibling.evidence.otherFields}}]) {
    expect(bindRequisitionGasket(source,invalid)).toBeNull();
  }
  for(const invalid of [{...source,nativeTableCount:1},{...source,attachmentCount:1},{...source,direction:"OUTBOUND"},
    {...source,completeRetainedBody:false},{...source,body:source.body+"\nReferences changed"},
    {...source,htmlReplyScope:{authoredLineCount:null,authoredHasTable:true}}]) {
    expect(bindRequisitionGasket(invalid,line)).toBeNull();
  }
});
it("freezes source bytes separately and rejects later same-class conflicts and requests",()=>{
  const before=boundFixture(), after=boundFixture(fullSource.replace("Sincerely,","Thanks,"));
  const a=bindRequisitionGasket(before.source,before.line), b=bindRequisitionGasket(after.source,after.line);
  if(!a || !b) throw Error("both source variants must bind");
  expect(a.specificationSha256).toBe(b.specificationSha256);
  expect(a.rowBindingSha256).not.toBe(b.rowBindingSha256);
  expect(a.bodySha256).not.toBe(b.bodySha256);
  const conflict=fullSource.replace(orderedFirst,[orderedFirst,orderedFirst.replace("#300/600","#600")].join("\n\n"));
  const p=verifyBodySchedule(conflict);
  expect(p.kind==="verified"&&p.technicalRequirements).toBeUndefined();
  for(const tail of ["\nPlease treat ring as 316L anyway","\n\nFrom: previous@example.invalid\nSent: Monday\nSubject: Old specifications\n"+orderedFirst]) {
    const appended=fullSource+tail;
    expect(bindRequisitionGasket({...before.source,body:appended,enquiryRawText:appended},before.line)).toBeNull();
  }
});
it("keeps decimals numerical without float stringification and pressure class separate from advisory max",()=>{
  const exact=boundFixture(fullSource.replaceAll('0.175" thk','0.17500" thk').replaceAll(" RF (~1,480 psi max)"," RF"));
  const result=bindRequisitionGasket(exact.source,exact.line);
  expect(result?.requirements.product).toMatchObject({pressureClassExact:"300/600",pressureMaxAsWritten:null});
  expect(result?.requirements.ringDimensions.thicknessIn).toBe("0.175");
  const unrounded=boundFixture(fullSource.replace("\nY29\n2\nEA","\nY29\n2.000000000000000001\nEA"));
  expect(bindRequisitionGasket(unrounded.source,unrounded.line)).toBeNull();
});


const wrapperIntro=[
  "Dear Sales Team,",
  'Hope my email finds you well. My name is Colette, Procurement Specialist at Economic Society "Example".',
];
const wrapperFooter=[
  "Sincerely,", "Colette Example", "Sales", "Example Economic Society",
  "O: +999 12 34 567", "M: +999 23 45 678", "@: buyer@example.invalid",
  "A: Example av. 22", "Example, 111111, SampleLand",
  "All official communications from Example ES are sent only from our authorized corporate email accounts. For your security,",
  "please disregard any messages from unrecognized addresses claiming affiliation with our company. If in doubt, feel",
  "free to contact us directly for verification.",
];
const corporateRequisition=[...wrapperIntro,closedDemand,orderedFirst,reference,orderedLast,...wrapperFooter].join("\n");
it("proves the unchanged requisition row and note addresses for administrative use without widening commercial proof",()=>{
 const observed=provePassiveRequisitionBody(corporateRequisition);
 const strict=verifyBodySchedule(corporateRequisition);
 expect(strict.kind).toBe("verified");
 if(strict.kind!=="verified") throw Error("missing source rows");
 expect(strict.referenceAppendix).toBeUndefined();
 expect(strict.unresolvedContext).toMatch(/require reconciliation before outreach/);
 expect(observed?.referenceAppendix).toHaveLength(1);
 expect(observed?.spans).toEqual(strict.spans);
 expect(observed?.technicalAppendix).toEqual(strict.technicalAppendix);
 expect(observed?.table.rows).toEqual(strict.table.rows);
 expect(observed?.table.rows.map(r=>r.cells[3])).toEqual(["2","8"]);
 const line={...boundFixture().line,sourceKey:JSON.stringify(["test-msg","body-schedule",strict.spans[0].from,strict.spans[0].to]),evidence:{
   sourceDocumentId:"test-msg",filename:"Email body",rowNumber:strict.spans[0].from,
   otherFields:readDemandTable(strict.table,true).rows[0].otherFields}};
 expect(bindRequisitionGasket({...boundFixture().source,body:corporateRequisition,enquiryRawText:corporateRequisition},line)).toBeNull();
});
it.each([
  corporateRequisition.replace("Sincerely,", "Sincerely,\nAdd 50 EA"),
  corporateRequisition.replace("A: Example av. 22", "A: Additional 30 EA"),
  corporateRequisition.replace("A: Example av. 22", "A: Request 30 Bolts"),
  corporateRequisition.replace("A: Example av. 22", "A: Additional Valves av. 30"),
  corporateRequisition.replace("Colette Example", "Someone Else"),
  corporateRequisition.replace("at Economic Society", "at Supply 20 EA Economic Society"),
  corporateRequisition.replace("Please include data sheets", "Please quote the attached schedule.\nPlease include data sheets"),
  corporateRequisition.replace("free to contact us directly for verification.", "please send a second quote."),
  corporateRequisition.replace(orderedFirst,orderedFirst+"\n\n"+orderedFirst),
  corporateRequisition.replace(orderedFirst,orderedFirst.replace("V-shaped 316L","V-shaped 310L")),
  corporateRequisition+"\nInclude another pack",
])("never assigns unknown, stale, or additional demand to a signature or a technical note", (input)=>{
 expect(provePassiveRequisitionBody(input)).toBeNull();
});
