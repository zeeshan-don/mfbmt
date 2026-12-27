import {describe,it,expect,vi} from "vitest";
import {scopeVerifiedWorkload,verifiedWorkloadChoice,workloadExtraCalls,workloadKey,workloadRestrictions} from "../src/lib/procurement/caseWorkloadContinuation";
import {effectiveStructuredOutputConfig,responsesTurn,type AgentWireConfig} from "../src/lib/procurement/responsesWire";
import {expandCompactShortlist,validateCaseChoice} from "../src/lib/procurement/caseShortlist";
import type {CaseFrame,Scope,Pick} from "../src/lib/procurement/casePlanner";
import type {Recent} from "../src/lib/procurement/caseActions";
const sc:Scope={tenant:"tenant",enquiry:"case"},version="a".repeat(64),sourceId="source";
const p={sourceId,version,digest:"d".repeat(64),rowCount:47,pendingWorksheetRows:[],uncheckedIds:[],sourcingIds:["a","b","c"],missingCandidateIds:["c"]};
const hist=(action:string,ok=true,targets:string[]=[],refs:string[]=[]):Recent=>({event:sourceId,version,action,ok,code:ok?"RECORDED":"ERROR",targetLines:targets,refs});
const frame=(names:string[]):CaseFrame=>({revision:1,events:[{id:sourceId,version,lane:"request"}],authorizationStamp:"authority",facts:{triage:"DEMAND",stockRows:Array.from({length:47},(_,i)=>({lineId:"line-"+i,status:"CONFIRMED_SHORT"}))},waits:[],operations:names.map(name=>({eventId:sourceId,effect:name==="prepare_and_queue_rfq"?"outbound":"read",spec:{name,type:"function",description:name,strict:true,parameters:{type:"object",properties:["research_supplier_candidates","research_public_supplier_leads","get_inventory_coverage"].includes(name)?{lineIds:{type:"array",items:{type:"string"}}}:{},required:[],additionalProperties:false}}}))});
const history=[hist("save_extracted_demand",true,[],["a","b","c"]),hist("research_supplier_candidates",true,["a","b"])];
describe("immutable source workload continuation",()=>{
 it("scopes only new checked lines, never extends explicit or spent ceiling",()=>{
  const f=frame(["research_supplier_candidates","read_request","prepare_and_queue_rfq"]);
  const m={history};
  const x=scopeVerifiedWorkload(f,sc,p,m,24,24)!;
  expect(x.eventContinuation).toEqual({key:workloadKey(sc,p),maxCalls:8});
  expect(x.operations.map(o=>o.spec.name)).toEqual(["research_supplier_candidates"]);
  expect((x.operations[0].spec.parameters.properties as {lineIds:{items:{enum:string[]}}}).lineIds.items.enum).toEqual(["c"]);
  const pick:Pick={event:x.events[0],operation:x.operations[0],args:{lineIds:["c"]},intent:"fixture",call:{name:"request_research_supplier_candidates",arguments:"{}",call_id:"fixture"}};
  expect(verifiedWorkloadChoice(x,pick)).toBe(true);expect(verifiedWorkloadChoice(x,{...pick,args:{lineIds:["a","c"]}})).toBe(false);expect(verifiedWorkloadChoice(x,{...pick,args:{lineIds:["c","c"]}})).toBe(false);
  expect(scopeVerifiedWorkload(f,sc,p,m,12,24)).toBeNull();expect(scopeVerifiedWorkload(f,sc,p,m,25,24)).toBeNull();expect(scopeVerifiedWorkload(f,sc,p,m,24,32)).toBeNull();
  expect(scopeVerifiedWorkload(f,sc,p,{...m,eventContinuationCalls:{[workloadKey(sc,p)]:8}},24,30)).toBeNull();
  expect(scopeVerifiedWorkload(f,sc,p,{...m,activeEventContinuation:"e".repeat(64)},24,24)).toBeNull();
  expect(workloadExtraCalls(20)).toBe(0);expect(workloadExtraCalls(21)).toBe(4);expect(workloadExtraCalls(47)).toBe(8);expect(workloadExtraCalls(51)).toBe(0);
 });
 it("repeated/failed or other source progress cannot mint another turn",()=>{
  expect(workloadRestrictions(p,[...history,hist("research_supplier_candidates",false,["c"])] )).toEqual([]);
  expect(workloadRestrictions(p,[hist("save_extracted_demand",true,[],[])] )).toEqual([]);
  const m={history:[...history,hist("research_supplier_candidates",true,["c"])]};
  const x=scopeVerifiedWorkload(frame(["research_supplier_candidates","research_public_supplier_leads","inspect_supplier_shortlist"]),sc,p,m,24,25)!;
  expect(x.operations.map(o=>o.spec.name)).toEqual(["research_public_supplier_leads","inspect_supplier_shortlist"]);
  const after={history:[...m.history,hist("research_public_supplier_leads",true,["c"]),hist("inspect_supplier_shortlist"),hist("choose_supplier_shortlist",true,[],["supplier"])]};
  expect(scopeVerifiedWorkload(frame(["research_supplier_candidates","research_public_supplier_leads","inspect_supplier_shortlist","prepare_and_queue_rfq"]),sc,p,after,24,28)?.operations.map(o=>o.spec.name)).toEqual(["prepare_and_queue_rfq"]);
  expect(scopeVerifiedWorkload(frame(["prepare_and_queue_rfq"]),sc,p,{history:[...after.history,hist("prepare_and_queue_rfq")]},24,29)).toBeNull();
 });
 it("actual shortlist validator keeps an uncovered fourth supplier family deferred under three recipients",()=>{
  const options=Array.from({length:4},(_,i)=>({candidateId:String(i+1).repeat(64),supplierId:"supplier"+i,address:"supplier"+i+"@fixture.invalid",matchedSpecificationCount:1,evidence:[{evidenceId:"evidence"+i,reasonCodes:["PRODUCT_MATCH" as const],digest:"b".repeat(64),observed:1}]}));
  const lines=Array.from({length:47},(_,i)=>({lineId:"item"+i,limit:1,options:[options[i%4]]}));
  const snap={version,scopeVersion:version,grant:"standing:fixture",lines,maxDistinctRecipients:3};
  const selection={evidenceVersion:version,lines:lines.map((l,i)=>({lineId:l.lineId,choices:i%4===3?[]:[{candidateId:l.options[0].candidateId,evidenceId:l.options[0].evidence[0].evidenceId,reasonCodes:["PRODUCT_MATCH"]}]}))};
  const encoded:{evidenceVersion:string;lineChoices:string[]}={evidenceVersion:version,lineChoices:lines.map((_,i)=>i%4===3?"-":"1/1/1")};expect(JSON.stringify(encoded).length).toBeLessThan(600);
  expect(expandCompactShortlist(snap,encoded)).toEqual(selection);
  expect(()=>validateCaseChoice(snap,{...encoded,evidenceVersion:"e".repeat(64)})).toThrow();
  expect(()=>validateCaseChoice(snap,{...encoded,lineChoices:encoded.lineChoices.slice(1)})).toThrow();
  const badOrdinal=structuredClone(encoded);badOrdinal.lineChoices[0]="2/1/1";expect(()=>validateCaseChoice(snap,badOrdinal)).toThrow();
  const accepted=validateCaseChoice(snap,encoded);expect([...new Set([...accepted.chosen.values()].flat())]).toHaveLength(3);
  expect(accepted.choice.lines.filter(l=>!l.choices.length)).toHaveLength(11);
  const fourth=structuredClone(selection);fourth.lines[3].choices=[{candidateId:options[3].candidateId,evidenceId:options[3].evidence[0].evidenceId,reasonCodes:["PRODUCT_MATCH"]}];
  expect(()=>validateCaseChoice(snap,fourth)).toThrow("SHORTLIST_RECIPIENT_CAP_EXCEEDED");
  const wrong=structuredClone(selection);wrong.lines[0].choices=[];expect(()=>validateCaseChoice(snap,wrong)).toThrow("SHORTLIST_UNJUSTIFIED_DEFERRAL");
 });
});
it("large current structured decision expands only implicit default and accepts its bounded actual wire result",async()=>{
 const cfg:AgentWireConfig={purpose:"case_planner",key:"fixture-only",model:"gpt-6.2-sol",effort:"medium",maxOutput:2048,timeoutMs:2000,inputRate:2,outputRate:10},tools=[{name:"request_choose_supplier_shortlist"}];
 const f=frame(["choose_supplier_shortlist"]);
 try{
  vi.stubEnv("ARGUS_RESPONSES_MAX_OUTPUT_TOKENS",undefined);vi.stubEnv("ARGUS_RESPONSES_OUTREACH_GRANT",undefined);vi.stubEnv("ARGUS_CONTROLLED_MAIL_ROUTE",undefined);
  const effective=effectiveStructuredOutputConfig(cfg,f,tools);expect(effective.maxOutput).toBe(12000);
  const args=JSON.stringify({evidenceVersion:version,lines:Array.from({length:47},(_,i)=>({lineId:"item-"+i,choices:Array.from({length:3},(_,j)=>({candidateId:String(j+1).repeat(64),evidenceId:"evidence-"+i+"-"+j,reasonCodes:["PRODUCT_MATCH"]}))}))});
  expect(args.length).toBeGreaterThan(12000);
  vi.stubGlobal("fetch",async(input:RequestInfo|URL,init?:RequestInit)=>{
   expect(String(input)).toBe("https://api.openai.com/v1/responses");
   expect(JSON.parse(String(init?.body)).max_output_tokens).toBe(12000);
   return Response.json({id:"fixture",model:cfg.model,status:"completed",output:[{type:"function_call",name:"request_choose_supplier_shortlist",arguments:args,call_id:"fixture"}],usage:{input_tokens:100,output_tokens:5000}});
  });
  const r=await responsesTurn(effective,[],tools);expect(r.issue).toBeNull();expect(r.calls[0].arguments).toBe(args);
  vi.stubEnv("ARGUS_RESPONSES_MAX_OUTPUT_TOKENS","2048");expect(effectiveStructuredOutputConfig(cfg,f,tools).maxOutput).toBe(2048);
  vi.stubEnv("ARGUS_RESPONSES_MAX_OUTPUT_TOKENS",undefined);vi.stubEnv("ARGUS_RESPONSES_OUTREACH_GRANT","controlled");expect(effectiveStructuredOutputConfig(cfg,f,tools).maxOutput).toBe(2048);
 }finally{vi.unstubAllGlobals();vi.unstubAllEnvs();}
});
