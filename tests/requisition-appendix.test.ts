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
