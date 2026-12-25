import { describe,expect,it,vi } from "vitest";
import { reviewCaseWithGovernor as review,type CaseGovernorInput,type GovernorObservation } from "../src/lib/procurement/caseGovernor";
type Result=Awaited<ReturnType<CaseGovernorInput["turn"]>>;
const v="1234".repeat(16),other="5678".repeat(16),x="l"+"1".repeat(16),y="l"+"2".repeat(16);
const a="a"+"1".repeat(16),b="a"+"2".repeat(16);
const q="o"+"1".repeat(16),ex="o"+"2".repeat(16),st="o"+"3".repeat(16),verified="o"+"4".repeat(16);
const fact=(id:string,entity:string,kind:GovernorObservation["kind"],field:GovernorObservation["field"],value:GovernorObservation["value"],revision:number):GovernorObservation=>({id,entity,kind,field,value,revision,sourceVersion:revision===1?v:other});
const snapshot:Omit<CaseGovernorInput,"turn">={trigger:"SOURCE_CONTRADICTION",snapshotVersion:v,evidenceCodes:["SOURCE_CONFLICT"],candidates:[
 {id:a,code:"RECHECK_SOURCE",snapshotVersion:v,observationIds:[q,ex]}, {id:b,code:"RESEARCH_ALTERNATIVE",snapshotVersion:v,observationIds:[st,verified]},
],observations:[fact(q,x,"REQUEST","QUANTITY",50,1),fact(ex,x,"EXTRACTION","QUANTITY",5,2),fact(st,y,"SOURCING","CANDIDATE_COUNT",10,1),fact(verified,y,"SOURCING","CONTACT_COUNT",0,2)]};
const call=(name:string,args:unknown,call_id:string):Result=>({calls:[{name,arguments:JSON.stringify(args),call_id}],issue:null});
const inspect=(entity=x,call_id="i1")=>call("inspect_evidence",{entity},call_id);
const direct=(actionId=a,evidenceIds=[q,ex],snapshotVersion=v)=>call("direct_corrective_action",{actionId,evidenceIds,snapshotVersion},"d1");
const stop=()=>call("escalate_exception",{code:"CONTRADICTION_UNRESOLVED"},"h1");
function run(steps:Result[],override:Partial<Omit<CaseGovernorInput,"turn">>={}){
 const turn=vi.fn<CaseGovernorInput["turn"]>().mockImplementation(async()=>{if(!steps.length)throw Error("no reservation/uncertain provider");return steps.shift()!;});
 return {result:review({...snapshot,...override,turn}),turn};
}
describe("case-scoped Astra investigation",()=>{
 it.each([false,true])("can inspect two different case targets/revisions and direct a source-bound action (other=%s)",async flag=>{
  const {result,turn}=run(flag?[inspect(y),direct(b,[st,verified])]:[inspect(),direct()]);
  expect(await result).toEqual({kind:"correct",actionId:flag?b:a});
  expect(turn).toHaveBeenCalledTimes(2);
  const [history,tools]=turn.mock.calls[1];
  const rows=JSON.parse(String(history.find(i=>i.type==="function_call_output")?.output));
  expect(rows.map((i:GovernorObservation)=>i.value)).toEqual(flag?[10,0]:[50,5]);
  expect(rows.map((i:GovernorObservation)=>i.sourceVersion)).toEqual([v,other]);
  expect(tools.map(t=>t.name)).toContain("direct_corrective_action");
 });
 it("same trigger/menu, different observed quantity supports a different decision; fixture adapter only",async()=>{
  for(const value of [5,50]){
   const observations=snapshot.observations!.map(o=>o.id===ex?{...o,value}:o);
   const turn:CaseGovernorInput["turn"]=async history=>{
    const output=history.find(s=>s.type==="function_call_output");
    if(!output)return inspect();
    const r=JSON.parse(String(output.output)) as GovernorObservation[];
    return r[0].value!==r[1].value?direct():stop();
   };
   expect((await review({...snapshot,observations,turn})).kind).toBe(value===5?"correct":"hold");
  }
 });
 it("permits immediate principled hold and never calls Sol or a side-effect tool",async()=>{
  const {result,turn}=run([stop()]);expect(await result).toEqual({kind:"hold",code:"CONTRADICTION_UNRESOLVED"});expect(turn).toHaveBeenCalledTimes(1);
 });
 it.each([
  ["unavailable action",[inspect(),direct("a9999999999999999")]],["uninspected target",[inspect(),direct(b,[st,verified])]],
  ["uninspected evidence",[direct()]],["partial evidence",[inspect(),direct(a,[q])]],["cross-target evidence",[inspect(),direct(a,[q,st])]],
  ["duplicate evidence",[inspect(),direct(a,[q,q])]],["stale decision version",[inspect(),direct(a,[q,ex],other)]],
  ["cross-entity request",[inspect("l9999999999999999")]],["repeated lookup",[inspect(),inspect(x,"i2")]],["replayed provider call",[inspect(),inspect(y,"i1")]],
  ["additional recipient field",[inspect(),call("direct_corrective_action",{actionId:a,snapshotVersion:v,evidenceIds:[q,ex],recipient:"other@example.invalid"},"d2")]],
  ["arbitrary operation",[call("release_purchase_order",{},"bad")]],["arbitrary exception text",[call("escalate_exception",{code:"inbox contents"},"bad")]],
  ["multiple simultaneous actions",[{calls:[...inspect().calls,...direct().calls],issue:null}]],["partial provider result",[{calls:[],issue:"incomplete"}]],
  ["bad arguments",[{calls:[{name:"inspect_evidence",arguments:"{",call_id:"bad"}],issue:null}]],
 ] as [string,Result[]][])("fails closed for %s",async (_name,steps)=>expect((await run(steps).result).kind).toBe("hold"));
 it("never offers an unregistered operation even if it has evidence and a familiar-looking ID",async()=>{
  const {result,turn}=run([inspect(),direct()],{candidates:[...snapshot.candidates,{id:"a9999999999999999",code:"approve_purchase",snapshotVersion:v,observationIds:[q]}]});
  expect((await result).kind).toBe("correct"); expect(JSON.stringify(turn.mock.calls)).not.toMatch(/approve_purchase|a9999999999999999/);
 });
 it("does not release invalid observations, ambiguous actions, stale snapshots or absent records",async()=>{
  for(const override of [
   {candidates:snapshot.candidates.map(c=>({...c,snapshotVersion:other}))},{snapshotVersion:undefined},
   {observations:[]},{observations:[...snapshot.observations!,snapshot.observations![0]]},
   {observations:[{...snapshot.observations![0],field:"UNIT" as const,value:"raw sender@example.invalid"}]},
   {candidates:[...snapshot.candidates,{...snapshot.candidates[0],code:"unregistered"}]},
   {candidates:snapshot.candidates.map(c=>({...c,observationIds:["o0000000000000000"]}))},
  ]){
   const {result,turn}=run([],override);expect((await result).kind).toBe("hold");expect(turn).not.toHaveBeenCalled();
  }
 });
 it("projects only specified observation columns, not raw rows or unbound records",async()=>{
  const privateNote="Do not send private notes";
  const observations=[...snapshot.observations!.map(o=>({...o,privateNote})),fact("o9999999999999999",x,"REQUEST","QUANTITY",111234,1)];
  const {result,turn}=run([inspect(),direct()],{observations,evidenceCodes:["SOURCE_CONFLICT",privateNote]});
  expect((await result).kind).toBe("correct");expect(JSON.stringify(turn.mock.calls)).not.toMatch(/Do not send private notes|o9999999999999999|111234/);
 });
 it("holds if durable reservation or network state is uncertain",async()=>{
  const {result,turn}=run([]);expect(await result).toEqual({kind:"hold",code:"GOVERNOR_INCOMPLETE"});expect(turn).toHaveBeenCalledTimes(1);
 });
});
