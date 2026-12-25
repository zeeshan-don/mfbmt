import { describe, expect, it } from "vitest";
import {
  driveProcurementCase, type CaseFrame, type CasePorts, type ModelChoice,
  type Pick, type Receipt, type Scope, type ToolSpec, type WireItem,
} from "../src/lib/procurement/casePlanner";

// Independent control-flow contract. Real planner; scripted wire and in-memory ports.
// The latter are NOT evidence of a real model, a durable DB adapter, or physical dispatch.
const caseA: Scope = {tenant:"qa-north", enquiry:"case-01"};
const supplier = {id:"offer-8", version:"sv3", lane:"supplier" as const};
const buyer = {id:"buyer-note-4", version:"bv1", lane:"buyer" as const};
function spec(name:string, props:Record<string,unknown>={}):ToolSpec {
  return {name,description:"QA synthetic evidence",strict:true,type:"function",
    parameters:{type:"object",properties:props,required:Object.keys(props),additionalProperties:false}};
}
const pairProps = {criterion:{type:"string"},line:{type:"integer"}};
function frame():CaseFrame {
  return {revision:7, events:[supplier,buyer], operations:[
    {eventId:supplier.id,spec:spec("inspect_offer"),effect:"read"},
    {eventId:buyer.id,spec:spec("inspect_need"),effect:"read"},
    {eventId:supplier.id,spec:spec("record_rfq",pairProps),effect:"outbound"},
  ],waits:[{dependencyId:"dep_qa_open_offer",wakeOn:"SUPPLIER_REPLY_RECEIVED"}],facts:{comparison:"missing", actualsOnly:true}};
}
const choose = (name:string, param:Record<string,unknown>, call_id=name):ModelChoice =>
  ({name,arguments:JSON.stringify(param),call_id});
const forRef=(ref:{id:string;version:string}, args:Record<string,unknown>={})=>
  ({caseEventId:ref.id,caseSourceVersion:ref.version,...args});
const a=()=>choose("supplier_inspect_offer",forRef(supplier));
const b=()=>choose("buyer_inspect_need",forRef(buyer));
const wait=()=>choose("wait_for_case_event",{dependencyId:"dep_qa_open_offer",wakeOn:"SUPPLIER_REPLY_RECEIVED"});
type Script = (input:WireItem[],tools:ToolSpec[],turn:number)=>Promise<ModelChoice[]>|ModelChoice[];
const receipt=(n:number):Receipt=>({ref:"receipt-"+n,outcome:{ok:true,code:"RECORDED",output:JSON.stringify({readEvidence:n}),refs:["proof-"+n]}});
function harness(decide:Script, read:()=>CaseFrame|null=frame) {
  const seen:{input:WireItem[]; tools:ToolSpec[]}[]=[], actions:Pick[]=[], steps:string[]=[];
  let serial=0, open:string|null=null, uncertain=false;
  const owns=(s:Scope)=>s.tenant===caseA.tenant&&s.enquiry===caseA.enquiry;
  const mustOwn=(s:Scope,k:string)=>{if(!owns(s)||k!==open||!k)throw Error("not owner");};
  const ports:CasePorts={
    async snapshot(s){return owns(s)?read():null;},
    async reserve(s,v){if(!owns(s)||open||uncertain||v!==read()?.revision)return null; open="claim-"+(++serial); return open;},
    async infer(input,tools){seen.push({input,tools});steps.push("infer");
      const calls=await decide(input,tools,seen.length-1);
      return {issue:null,calls,items:calls.map(c=>({type:"function_call",...c})),id:"response-"+seen.length,usage:{input_tokens:9,output_tokens:2}};},
    async settle(s,k){mustOwn(s,k);steps.push("settle");},
    async execute(s,k,rev,p){mustOwn(s,k);if(rev!==read()?.revision)throw Error("changed"); actions.push(p);steps.push("execute");return receipt(actions.length);},
    async close(s,k,code){mustOwn(s,k);steps.push(code);open=null;},
    async interrupt(s,k,reason){mustOwn(s,k);steps.push(reason);uncertain=true;open=null;},
  };
  return {ports,seen,actions,steps};
}
describe("independent case-planner control and scope (real engine, synthetic ports)",()=>{
  it("offers different lanes at the same boundary; wire choices, not the wake reason, set order",async()=>{
    const orders:string[][]=[],firstStates:unknown[]=[],firstMenus:string[][]=[];
    for(const plan of [[a(),b(),wait()],[b(),a(),wait()]]){
      const h=harness((_i,_t,n)=>[plan[n]]);
      expect(await driveProcurementCase(caseA,h.ports,4)).toBe("WAITING");
      orders.push(h.actions.map(p=>p.call.name));firstStates.push(h.seen[0].input);
      firstMenus.push(h.seen[0].tools.map(t=>t.name));
      expect(h.seen[1].input).toContainEqual({type:"function_call_output",call_id:plan[0].call_id,output:JSON.stringify({readEvidence:1})});
      expect(h.steps).toEqual(["infer","settle","execute","RECORDED","infer","settle","execute","RECORDED","infer","settle","WAITING"]);
    }
    expect(firstStates[0]).toEqual(firstStates[1]);expect(firstMenus[0]).toEqual(firstMenus[1]);
    expect(firstMenus[0]).toEqual(expect.arrayContaining([a().name,b().name,"supplier_record_rfq","wait_for_case_event"]));
    expect(orders).toEqual([[a().name,b().name],[b().name,a().name]]);
  });
  it("can wait without dispatch, even with an eligible outbound tool",async()=>{
    const h=harness(()=>[wait()]);expect(await driveProcurementCase(caseA,h.ports)).toBe("WAITING");
    expect(h.seen[0].tools.map(t=>t.name)).toContain("supplier_record_rfq");
    expect(h.actions).toHaveLength(0);expect(h.steps).toEqual(["infer","settle","WAITING"]);
  });
  const invalid = [
    ["stale version",choose(a().name,{...forRef(supplier),caseSourceVersion:"sv2"})],
    ["unrelated evidence",choose(a().name,{...forRef(supplier),caseEventId:"other-case-doc"})],
    ["wrong lane",choose(a().name,forRef(buyer))],
    ["unlisted final send",choose("buyer_send_approved_order",forRef(buyer))],
    ["extra argument",choose(b().name,forRef(buyer,{transfer:true}))],
    ["missing required argument",choose("supplier_record_rfq",forRef(supplier,{line:4}))],
    ["malformed JSON",{...a(),arguments:"{"}],
    ["array instead of object",{...a(),arguments:"[]"}],
    ["wait with arguments",choose(wait().name,forRef(buyer))],
  ] as const;
  it.each(invalid)("rejects %s without executing",async(_reason,call)=>{
    const h=harness(()=>[call]);expect(await driveProcurementCase(caseA,h.ports)).toBe(call.name==="wait_for_case_event"?"INVALID_WAIT_REVIEW":"INVALID_SELECTION");
    expect(h.actions).toHaveLength(0);
  });
  it.each([[0],[2]])("rejects %s tool selections on one turn",async(n)=>{
    const h=harness(()=>n===0?[]:[a(),b()]);expect(await driveProcurementCase(caseA,h.ports)).toBe("NO_ACTION");
    expect(h.actions).toHaveLength(0);
  });
  it.each([{tenant:"different",enquiry:caseA.enquiry},{tenant:caseA.tenant,enquiry:"different"}])("does not call a model when the scoped snapshot is unavailable",async(s)=>{
    const h=harness(()=>[a()]);expect(await driveProcurementCase(s,h.ports)).toBe("CASE_NOT_AUTHORIZED");
    expect(h.steps).toEqual([]);
  });
  it("backpressure before inference invokes no model and executes nothing",async()=>{
    const h=harness(()=>[a()]);h.ports.reserve=async()=>null;
    expect(await driveProcurementCase(caseA,h.ports)).toBe("CASE_BUSY_OR_LIMIT");expect(h.steps).toEqual([]);
  });
  it("revalidates choices against fresh evidence, not only last turn's roster",async()=>{
    const f=frame();const h=harness((_i,_t,n)=>[n===0?b():a()],()=>structuredClone(f));
    const execute=h.ports.execute;h.ports.execute=async(...args)=>{const result=await execute(...args); f.revision++;f.events=f.events.map(e=>e.id===supplier.id?{...e,version:"sv4"}:e);return result;};
    expect(await driveProcurementCase(caseA,h.ports)).toBe("INVALID_SELECTION");expect(h.actions.map(p=>p.call.name)).toEqual([b().name]);
    expect(h.seen[1].input.at(-1)?.content).toContain("sv4");
  });
  it("retains a semantic intent over call IDs and argument order; changing business arguments changes it",async()=>{
    const plan=[
      choose("supplier_record_rfq",forRef(supplier,{line:4,criterion:"lead"}),"call-1"),
      choose("supplier_record_rfq",{criterion:"lead",caseSourceVersion:supplier.version,line:4,caseEventId:supplier.id},"new-wire-id"),
      choose("supplier_record_rfq",forRef(supplier,{line:5,criterion:"lead"}),"call-3"),
    ];
    const writes=new Set<string>(), keys:string[]=[]; // In-memory idempotent adapter double, not native outbox proof.
    for (const call of plan) {
      const h=harness(()=>[call]);const execute=h.ports.execute;
      h.ports.execute=async(...args)=>{const p=args[3];keys.push(p.intent);writes.add(p.intent);return execute(...args);};
      expect(await driveProcurementCase(caseA,h.ports,1)).toBe("TURN_LIMIT");
    }
    expect(keys[0]).toBe(keys[1]);expect(keys[1]).not.toBe(keys[2]);expect(writes.size).toBe(2);
  });
  it("marks an uncertain inference and will not self-replay through a held reservation",async()=>{
    const h=harness(()=>{throw Error("test-interrupt");});
    expect(await driveProcurementCase(caseA,h.ports)).toBe("MODEL_UNCERTAIN");
    expect(await driveProcurementCase(caseA,h.ports)).toBe("CASE_BUSY_OR_LIMIT");
    expect(h.seen).toHaveLength(1);expect(h.actions).toHaveLength(0);
  });
  it("holds an uncertain dispatch and does not automatically resend across another wake",async()=>{
    const h=harness(()=>[choose("supplier_record_rfq",forRef(supplier,{line:4,criterion:"lead"}))]);
    const effects:string[]=[];h.ports.execute=async(_s,_k,_r,p)=>{effects.push(p.intent);throw Error("simulated loss after effect");};
    expect(await driveProcurementCase(caseA,h.ports)).toBe("TOOL_UNCERTAIN");
    expect(await driveProcurementCase(caseA,h.ports)).toBe("CASE_BUSY_OR_LIMIT");
    expect(effects).toHaveLength(1);expect(h.seen).toHaveLength(1);
  });
  it("does not run an effect if inference receipt cannot be persisted",async()=>{
    const h=harness(()=>[a()]);h.ports.settle=async()=>{throw Error("receipt store unavailable");};
    await expect(driveProcurementCase(caseA,h.ports)).rejects.toThrow("receipt store unavailable");
    expect(h.actions).toHaveLength(0);
  });
  it("overlapping wakes share one atomic reservation; contender does not infer or execute",async()=>{
    let entered!:()=>void,resume!:()=>void;const started=new Promise<void>(r=>{entered=r;});const gate=new Promise<void>(r=>{resume=r;});
    const h=harness(async()=>{entered();await gate;return [b()];});
    const first=driveProcurementCase(caseA,h.ports,1);await started;
    expect(await driveProcurementCase(caseA,h.ports,1)).toBe("CASE_BUSY_OR_LIMIT");
    resume();expect(await first).toBe("TURN_LIMIT");expect(h.seen).toHaveLength(1);expect(h.actions).toHaveLength(1);
  });
  it("one wake cannot execute more than 12 turns even if the model keeps requesting work",async()=>{
    const h=harness(()=>[a()]);expect(await driveProcurementCase(caseA,h.ports,9999)).toBe("TURN_LIMIT");
    expect(h.actions).toHaveLength(12);
  });
});


it("rejects an invented wait, permits one corrected decision, and never forces an action",async()=>{
 const invalid=()=>choose("wait_for_case_event",{dependencyId:"dep_fabricated",wakeOn:"SUPPLIER_REPLY_RECEIVED"});
 const h=harness((_,__,n)=>[n===0?invalid():wait()]);expect(await driveProcurementCase(caseA,h.ports)).toBe("WAITING");expect(h.actions).toHaveLength(0);expect(h.steps.filter(x=>x==="infer")).toHaveLength(2);expect(h.steps).toContain("UNSUPPORTED_WAIT");
 const mismatch=harness(()=>[choose("wait_for_case_event",{dependencyId:"dep_qa_open_offer",wakeOn:"OWNER_DECISION_RECORDED"})]);expect(await driveProcurementCase(caseA,mismatch.ports)).toBe("INVALID_WAIT_REVIEW");expect(mismatch.actions).toHaveLength(0);expect(mismatch.seen).toHaveLength(2);
 const unsafe=harness(()=>[choose("wait_for_case_event",{dependencyId:"HOLD",wakeOn:"SAFETY_REVIEW"})]);expect(await driveProcurementCase(caseA,unsafe.ports)).toBe("SAFETY_REVIEW_REQUIRED");expect(unsafe.actions).toHaveLength(0);
});