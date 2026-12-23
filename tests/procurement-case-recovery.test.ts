import {describe,expect,it} from "vitest";
import {recovery,type Pending} from "../src/lib/procurement/caseRecovery";
import {driveProcurementCase,CasePreflightHold,type CaseFrame,type CasePorts} from "../src/lib/procurement/casePlanner";
const proof="7".repeat(64);
const pending=(stage:Pending["stage"],extra:Partial<Pending>={}):Pending=>({stage,job:"owned-job",attempt:1,proof,...extra});
const decision={id:"returned",issue:null,returnedModel:"gpt-6.2-sol",calls:[{name:"wait_for_case_event",call_id:"one",arguments:"{}"}]};
const receipt={event:"enq",version:proof,action:"read_request",code:"CURRENT_REQUEST",ok:true,refs:["src"]};
describe("lease loss boundaries, never guess or redispatch an uncertain action",()=>{
 for(const stage of ["RESERVED","MODEL_PENDING","SETTLED","EXECUTING","FINISHED"] as const)it("refuses takeover of live "+stage,()=>expect(recovery(pending(stage),true)).toBe("BUSY"));
 it.each([[pending("RESERVED"),"CLEAR"],[pending("MODEL_PENDING"),"HOLD_MODEL"],[pending("SETTLED",{decision}),"REUSE_DECISION"],[pending("SETTLED"),"HOLD_EFFECT"],[pending("EXECUTING",{decision}),"HOLD_EFFECT"],[pending("FINISHED",{receipt}),"COMMIT_RECEIPT"],[pending("FINISHED"),"HOLD_EFFECT"]] as const)("recovers only known evidence %#",(p,why)=>expect(recovery(p,false)).toBe(why));
 it("never guesses a legacy claim without execution proof",()=>expect(recovery(undefined,false)).toBe("HOLD_EFFECT"));
 it("a source superseded before the native action never becomes an ambiguous send",async()=>{
  const frame:CaseFrame={revision:1,events:[{id:"a",version:proof,lane:"request"}],operations:[{eventId:"a",effect:"outbound",spec:{type:"function",name:"dispatch",strict:true,description:"fixture",parameters:{properties:{}}}}],facts:{}},closed:string[]=[];
  const ports:CasePorts={snapshot:async()=>frame,reserve:async()=>"claim",infer:async()=>({...decision,usage:null,items:[],calls:[{name:"request_dispatch",call_id:"pick",arguments:JSON.stringify({caseEventId:"a",caseSourceVersion:proof})}]}),settle:async()=>{},execute:async()=>{throw new CasePreflightHold("CASE_SNAPSHOT_SUPERSEDED")},interrupt:async()=>{throw Error("unearned uncertainty")},close:async(_s,_c,why)=>{closed.push(why)}};
  expect(await driveProcurementCase({tenant:"t",enquiry:"e"},ports)).toBe("CASE_SNAPSHOT_SUPERSEDED");expect(closed).toEqual(["CASE_SNAPSHOT_SUPERSEDED"]);
 });
});
