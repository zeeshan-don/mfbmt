import {it,expect} from "vitest";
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
