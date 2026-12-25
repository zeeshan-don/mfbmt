import {describe,expect,it} from "vitest";
import {driveProcurementCase,type CaseFrame,type CasePorts,type ModelChoice,type Scope,type ToolSpec} from "../src/lib/procurement/casePlanner";
import {parkForPendingOwnerDecision,type WaitProof} from "../src/lib/procurement/caseWait";
import {buildQuoteTerms,quoteValiditySentence} from "../src/lib/pdf/terms";

// Regression for CASE-2026-0003: after buyer acceptance, prepare_purchase_approval created
// PO-2026-0001 and its bound pending SUPPLIER_PO owner approval. The frame then offered only
// request_read_request, Sol re-read the unchanged request five times, and the case ended in
// CASE_SCOPE_OR_BUDGET_HELD at 25/25 calls instead of parking for the owner's PO decision.
const scope:Scope={tenant:"qa-trial",enquiry:"case-2026-0003"};
const request={id:"req-1",version:"rv1",lane:"request" as const};
const readSpec:ToolSpec={type:"function",name:"read_request",description:"read",strict:true,parameters:{type:"object",properties:{},required:[],additionalProperties:false}};
const ownerWait:WaitProof={dependencyId:"dep_owner_po",wakeOn:"OWNER_DECISION_RECORDED"};
function postPoFrame(extra:CaseFrame["operations"]=[]):CaseFrame{
 return {revision:20,events:[request,{id:"buyer-1",version:"bv1",lane:"buyer"}],operations:[{eventId:request.id,spec:readSpec,effect:"read"},...extra],waits:[ownerWait],facts:{recent:[{action:"prepare_purchase_approval",code:"ACCEPTED_ORDER_AND_PURCHASE_APPROVALS_PREPARED",ok:true}]}};
}
function harness(read:()=>CaseFrame,choose:(n:number)=>ModelChoice,maxCalls=25,startCalls=20){
 let calls=startCalls,open:string|null=null,serial=0;const closed:{code:string;proof?:WaitProof}[]=[],inferred:number[]=[],executed:string[]=[];
 const ports:CasePorts={
  snapshot:async()=>read(),
  reserve:async()=>{open="c"+(++serial);return open;},
  infer:async()=>{if(calls>=maxCalls){closed.push({code:"CASE_SCOPE_OR_BUDGET_HELD"});open=null;const {CasePreflightHold}=await import("../src/lib/procurement/casePlanner");throw new CasePreflightHold("CASE_SCOPE_OR_BUDGET_HELD");}
   calls++;inferred.push(calls);const c=choose(inferred.length-1);return {issue:null,calls:[c],items:[{type:"function_call",...c}],id:"r"+calls,usage:{input_tokens:1,output_tokens:1}};},
  settle:async()=>{},
  execute:async(_s,_c,_r,p)=>{executed.push(p.operation.spec.name);return {ref:p.intent,outcome:{ok:true,code:"CURRENT_REQUEST",output:"{}",refs:[]}};},
  close:async(_s,_c,code,proof)=>{closed.push({code,proof});open=null;},
  interrupt:async()=>{open=null;},
 };
 return {ports,closed,inferred,executed,calls:()=>calls};
}
const reread=():ModelChoice=>({name:"request_read_request",arguments:JSON.stringify({caseEventId:request.id,caseSourceVersion:request.version}),call_id:"c"});

describe("pending owner PO approval gate parks the case instead of re-reading",()=>{
 it("reproduces the loop when the gate is not signalled: repeated read_request exhausts the budget",async()=>{
  const h=harness(()=>postPoFrame(),reread,25,20);
  expect(await driveProcurementCase(scope,h.ports,10)).toBe("CASE_SCOPE_OR_BUDGET_HELD");
  expect(h.executed).toEqual(Array(5).fill("read_request"));expect(h.calls()).toBe(25);
 });
 it("signals the pending owner approval and waits on the owner dependency without any model call",async()=>{
  const f=postPoFrame();expect(parkForPendingOwnerDecision(f,1)).toBe(true);
  expect(f.operations).toEqual([]);expect(f.facts.pendingOwnerApproval).toEqual({status:"PENDING",next:"WAIT_FOR_OWNER_DECISION",dependencies:["dep_owner_po"]});
  const h=harness(()=>f,reread,25,20);
  expect(await driveProcurementCase(scope,h.ports,10)).toBe("WAITING");
  expect(h.inferred).toEqual([]);expect(h.executed).toEqual([]);expect(h.calls()).toBe(20);
  expect(h.closed).toEqual([{code:"WAITING",proof:ownerWait}]);
 });
 it("also parks an already budget-exhausted case at the owner gate without spending a call",async()=>{
  const f=postPoFrame();parkForPendingOwnerDecision(f,1);
  const h=harness(()=>f,reread,25,25);
  expect(await driveProcurementCase(scope,h.ports,10)).toBe("WAITING");expect(h.inferred).toEqual([]);
 });
 it("does not park while buyer, supplier, write or outbound work is still offered",()=>{
  const buyerRead:CaseFrame["operations"][number]={eventId:"buyer-1",spec:{...readSpec,name:"read_customer_acceptance"},effect:"read"};
  const write:CaseFrame["operations"][number]={eventId:request.id,spec:{...readSpec,name:"calculate_commercial_plan"},effect:"write"};
  for(const extra of [[buyerRead],[write]]){const f=postPoFrame(extra);expect(parkForPendingOwnerDecision(f,1)).toBe(false);expect(f.operations).toHaveLength(2);expect(f.facts.pendingOwnerApproval).toBeUndefined();}
 });
 it("does not park without a bound pending owner approval dependency",()=>{
  const f=postPoFrame();f.waits=[{dependencyId:"dep_sup",wakeOn:"SUPPLIER_REPLY_RECEIVED"}];
  expect(parkForPendingOwnerDecision(f,1)).toBe(false);expect(f.operations).toHaveLength(1);
  const g=postPoFrame();g.waits=[];expect(parkForPendingOwnerDecision(g,1)).toBe(false);
 });
 it("leaves the customer-quotation approval gate unchanged when no supplier PO approval is pending",()=>{
  const f=postPoFrame();expect(parkForPendingOwnerDecision(f,0)).toBe(false);expect(f.operations).toHaveLength(1);expect(f.facts.pendingOwnerApproval).toBeUndefined();
 });
 it("keeps the previous no-eligible-action outcome when nothing signalled an owner gate",async()=>{
  const f=postPoFrame();f.operations=[];
  const h=harness(()=>f,reread);expect(await driveProcurementCase(scope,h.ports,10)).toBe("NO_ELIGIBLE_CASE_ACTION");
 });
});

describe("quotation terms validity matches the stored validityDate",()=>{
 // CASE-2026-0003 QT-2026-0001: issued 2026-12-24 15:53:21 UTC, validityDate 2026-12-25 03:53:21 UTC
 // (customerQuoteTerms.validHours=12), while terms said "valid for 14 days from the date of issue".
 const org={name:"Argus Mail Trial",quotationValidityDays:14,timezone:"Asia/Dubai",taxEnabled:false};
 const validity=new Date("2026-12-25T03:53:21.516Z");
 it("states the exact validity instant in the business time zone instead of the default day count",()=>{
  const terms=buildQuoteTerms(org,validity);
  expect(terms.split("\n")[0]).toBe("Quotation valid until 25 Dec 2026, 07:53 Asia/Dubai.");
  expect(terms).not.toContain("14 days");
  expect(terms).toContain("This quotation is not an invoice and does not reserve stock.");
 });
 it("uses the organization time zone and falls back to the day-count sentence only without a validity date",()=>{
  expect(quoteValiditySentence({...org,timezone:"Asia/Calcutta"},validity)).toBe("Quotation valid until 25 Dec 2026, 09:23 Asia/Calcutta.");
  expect(quoteValiditySentence(org,null)).toBe("Quotation valid for 14 days from the date of issue.");
  expect(quoteValiditySentence(null)).toBe("Quotation valid for 14 days from the date of issue.");
 });
 it("never promises a later instant than validityDate (minute precision rounds down)",()=>{
  const v=new Date("2026-12-25T03:53:59.999Z");const s=quoteValiditySentence(org,v);
  expect(s).toBe("Quotation valid until 25 Dec 2026, 07:53 Asia/Dubai.");
 });
});
