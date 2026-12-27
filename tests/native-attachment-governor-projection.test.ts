import {expect,it,vi} from "vitest";
import {reviewCaseWithGovernor,type CaseGovernorInput,type GovernorObservation} from "../src/lib/procurement/caseGovernor";
type Row=GovernorObservation;
const source="1".repeat(64),snap="2".repeat(64),entity="l"+"3".repeat(16),actionId="a"+"4".repeat(16);
const observations:Row[]=([
 ["REQUEST","SOURCE_DOC_INTENT","DIRECT_QUOTE_REQUEST_AND_UNPRICED_SCHEDULE"],["REQUEST","SOURCE_ROW_COUNT",47],["REQUEST","EXPLICIT_QUANTITY_COUNT",47],["REQUEST","EXPLICIT_UNIT_COUNT",47],["REQUEST","PRICED_ROW_COUNT",0],["REQUEST","CONTRADICTORY_SIGNAL_COUNT",0],["REQUEST","SOURCE_PROOF_DIGEST","a".repeat(64)],["TOOL_HISTORY","INPUT_FAILURE","PRIOR_SUBJECT_CITATION_CONTRACT_FAILED"]
] as Array<[Row["kind"],Row["field"],Row["value"]]>).map(([kind,field,value],i)=>({id:"o"+String(i+1).padStart(16,"0"),sourceVersion:source,entity,kind,field,value,revision:2}));
const packet={trigger:"SOURCE_VALIDATION_FAILED" as const,snapshotVersion:snap,evidenceCodes:["SOURCE_VALIDATION_FAILED"],observations,candidates:[{id:actionId,code:"RECHECK_SOURCE",snapshotVersion:snap,observationIds:observations.map(r=>r.id)}]};
const pick=(name:string,args:unknown)=>({calls:[{name,arguments:JSON.stringify(args),call_id:name}],issue:null});
it("projects the verified physical unpriced request evidence, rather than only a status label",async()=>{
 const turn=vi.fn<CaseGovernorInput["turn"]>().mockImplementation(async(input,tools)=>{
  const output=input.find(x=>x.type==="function_call_output");
  if(!output){expect(tools.map(t=>t.name)).toContain("inspect_evidence");return pick("inspect_evidence",{entity});}
  const got=JSON.parse(String(output.output));expect(got).toEqual(observations);expect(JSON.stringify(got)).not.toContain("customer@example.invalid");
  return pick("direct_corrective_action",{actionId,snapshotVersion:snap,evidenceIds:got.map((r:Row)=>r.id)});
 });
 expect(await reviewCaseWithGovernor({...packet,observations:observations.map(o=>({...o,secret:"customer@example.invalid"})),turn})).toEqual({kind:"correct",actionId});expect(turn).toHaveBeenCalledTimes(2);
});
it.each([
 ["priced","PRICED_ROW_COUNT",1],["contradictory","CONTRADICTORY_SIGNAL_COUNT",1],["missing unit","EXPLICIT_UNIT_COUNT",46],["missing quantity","EXPLICIT_QUANTITY_COUNT",46],["bad digest","SOURCE_PROOF_DIGEST","not-a-digest"],["incoherent count","SOURCE_ROW_COUNT",101],["invalid prior contract","INPUT_FAILURE","DUPLICATE_INVENTORY_LINE_ID"],["wrong document","SOURCE_DOC_INTENT","INVOICE"]
])("refuses malformed or contradictory source proof (%s) before spending",async(_name,field,value)=>{
 const turn=vi.fn<CaseGovernorInput["turn"]>();expect((await reviewCaseWithGovernor({...packet,observations:observations.map(r=>r.field===field?{...r,value}:r),turn})).kind).toBe("hold");expect(turn).not.toHaveBeenCalled();
});
it("retains a genuine model's decision to hold on independently valid request evidence",async()=>{
 const turn=vi.fn<CaseGovernorInput["turn"]>().mockResolvedValueOnce(pick("inspect_evidence",{entity})).mockResolvedValueOnce(pick("escalate_exception",{code:"INSUFFICIENT_EVIDENCE"}));
 expect(await reviewCaseWithGovernor({...packet,turn})).toEqual({kind:"hold",code:"INSUFFICIENT_EVIDENCE"});expect(turn).toHaveBeenCalledTimes(2);
});
