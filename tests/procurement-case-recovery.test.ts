import {describe,expect,it} from "vitest";
import {recovery,type Pending} from "../src/lib/procurement/caseRecovery";
import {bindChoice,driveProcurementCase,CasePreflightHold,type CaseFrame,type CasePorts} from "../src/lib/procurement/casePlanner";
const proof="7".repeat(64);
const pending=(stage:Pending["stage"],extra:Partial<Pending>={}):Pending=>({stage,job:"owned-job",attempt:1,proof,...extra});
const decision={id:"returned",issue:null,returnedModel:"gpt-6.2-sol",calls:[{name:"wait_for_case_event",call_id:"one",arguments:"{}"}]};
const receipt={event:"enq",version:proof,action:"read_request",code:"CURRENT_REQUEST",ok:true,refs:["src"]};
describe("lease loss boundaries, never guess or redispatch an uncertain action",()=>{
 for(const stage of ["RESERVED","MODEL_PENDING","SETTLED","EXECUTING","FINISHED"] as const)it("refuses takeover of live "+stage,()=>expect(recovery(pending(stage),true)).toBe("BUSY"));
 it.each([[pending("RESERVED"),"CLEAR"],[pending("MODEL_PENDING"),"HOLD_MODEL"],[pending("SETTLED",{decision}),"REUSE_DECISION"],[pending("SETTLED"),"HOLD_EFFECT"],[pending("EXECUTING",{decision}),"HOLD_EFFECT"],[pending("FINISHED",{receipt}),"COMMIT_RECEIPT"],[pending("FINISHED"),"HOLD_EFFECT"]] as const)("recovers only known evidence %#",(p,why)=>expect(recovery(p,false)).toBe(why));
 it("never guesses a legacy claim without execution proof",()=>expect(recovery(undefined,false)).toBe("HOLD_EFFECT"));
 it("does not let a repeated immutable file failure select a removed attachment ID",()=>{const spec={type:"function" as const,name:"inspect_original_attachment",strict:true as const,description:"scoped original",parameters:{properties:{attachmentId:{type:"string",enum:["remaining"]},sha256:{type:"string",enum:[proof]}}}};const frame:CaseFrame={revision:4,events:[{id:"current",version:proof,lane:"request"}],operations:[{eventId:"current",spec,effect:"read"}],facts:{}};const select=(id:string)=>bindChoice({tenant:"t",enquiry:"e"},frame,{name:"request_inspect_original_attachment",call_id:"read-again",arguments:JSON.stringify({caseEventId:"current",caseSourceVersion:proof,attachmentId:id,sha256:proof})});expect(select("already-unrenderable")).toBeNull();expect(select("remaining")?.args.attachmentId).toBe("remaining");});
 it.each([["NON_DEMAND","NON_DEMAND_ARCHIVED"],["INSUFFICIENT","ADDITIONAL_EVIDENCE_REQUIRED"],["MIXED","ADDITIONAL_EVIDENCE_REQUIRED"]])("does not buy a final no-op model turn on %s",async(triage,expected)=>{const out:string[]=[];const deny=async()=>{throw Error("unexpected call")};const ports:CasePorts={snapshot:async()=>({revision:2,events:[],operations:[],facts:{triage}}),reserve:async()=>"lease",infer:deny,settle:deny,execute:deny,interrupt:deny,close:async(_,__,code)=>{out.push(code)}};expect(await driveProcurementCase({tenant:"t",enquiry:"e"},ports)).toBe(expected);expect(out).toEqual([expected]);});
 it("time-slices only after a completed durable turn, without another model or tool call",async()=>{
  const frame:CaseFrame={revision:1,events:[{id:"a",version:proof,lane:"request"}],operations:[{eventId:"a",effect:"read",spec:{type:"function",name:"read_request",strict:true,description:"fixture",parameters:{properties:{}}}}],facts:{}};
  const calls:string[]=[];
  const ports:CasePorts={snapshot:async()=>{calls.push("snapshot");return frame},reserve:async()=>{calls.push("reserve");return "claim"},infer:async()=>{calls.push("infer");return {...decision,usage:null,items:[],calls:[{name:"request_read_request",call_id:"pick",arguments:JSON.stringify({caseEventId:"a",caseSourceVersion:proof})}]}},settle:async()=>{calls.push("settle")},execute:async()=>{calls.push("execute");return {ref:"verified",outcome:{ok:true,code:"CURRENT_REQUEST",output:"{}",refs:["source"]}}},interrupt:async()=>{throw Error("unexpected uncertainty")},close:async(_s,_c,why)=>{calls.push(why)}};
  expect(await driveProcurementCase({tenant:"t",enquiry:"e"},ports,10,0)).toBe("TURN_LIMIT");expect(calls).toEqual(["snapshot","reserve","infer","settle","execute","CURRENT_REQUEST"]);
 });
 it("a source superseded before the native action never becomes an ambiguous send",async()=>{
  const frame:CaseFrame={revision:1,events:[{id:"a",version:proof,lane:"request"}],operations:[{eventId:"a",effect:"outbound",spec:{type:"function",name:"dispatch",strict:true,description:"fixture",parameters:{properties:{}}}}],facts:{}},closed:string[]=[];
  const ports:CasePorts={snapshot:async()=>frame,reserve:async()=>"claim",infer:async()=>({...decision,usage:null,items:[],calls:[{name:"request_dispatch",call_id:"pick",arguments:JSON.stringify({caseEventId:"a",caseSourceVersion:proof})}]}),settle:async()=>{},execute:async()=>{throw new CasePreflightHold("CASE_SNAPSHOT_SUPERSEDED")},interrupt:async()=>{throw Error("unearned uncertainty")},close:async(_s,_c,why)=>{closed.push(why)}};
  expect(await driveProcurementCase({tenant:"t",enquiry:"e"},ports)).toBe("CASE_SNAPSHOT_SUPERSEDED");expect(closed).toEqual(["CASE_SNAPSHOT_SUPERSEDED"]);
 });
});
