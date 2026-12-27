import type {Prisma} from "@prisma/client";
import {createHash} from "node:crypto";
import type {CaseFrame,Scope} from "./casePlanner";
import type {CaseJob,Memory,Recent} from "./caseActions";
import {approveWorkloadSource} from "./caseWorkloadProof";
type Tx=Prisma.TransactionClient;
const hash=(v:unknown)=>createHash("sha256").update(JSON.stringify(v)).digest("hex");
export const ORDINARY_CASE_CALLS=24, WORKLOAD_MAX_EXTRA_CALLS=8;
type Progress={sourceId:string;version:string;digest:string;rowCount:number;pendingWorksheetRows:number[];uncheckedIds:string[];sourcingIds:string[];missingCandidateIds:string[]};
const validIds=(xs:unknown):xs is string[]=>Array.isArray(xs)&&xs.every(x=>typeof x==="string")&&new Set(xs).size===xs.length;
const unique=(xs:string[])=>[...new Set(xs)];
type Restriction={name:string;field?:string;values?:Array<string|number>};
export const workloadKey=(scope:Scope,p:Progress)=>hash(["case-verified-workload.v1",scope.tenant,scope.enquiry,p.sourceId,p.version,p.digest]);
export const workloadExtraCalls=(n:number)=>Number.isSafeInteger(n)&&n>20&&n<=50?Math.min(WORKLOAD_MAX_EXTRA_CALLS,2+2*Math.ceil((n-20)/10)):0;
// Every supplemental turn selects only an independently evidenced, unfinished
// operation. Historical successful zero-result research is also completed work;
// an old failed action or an identical repeated target does NOT create credit.
export function workloadRestrictions(p:Progress,history:Recent[]):Restriction[]{
 const h=history.filter(x=>x.event===p.sourceId&&x.version===p.version),last=h.at(-1);
 if(!last?.ok||!h.some(x=>x.ok&&x.action==="save_extracted_demand"&&x.refs.length))return [];
 const succeeded=(name:string)=>h.some(x=>x.ok&&x.action===name);
 const targeted=(name:string)=>new Set(h.filter(x=>x.action===name).flatMap(x=>validIds(x.targetLines)?x.targetLines:[]));
 const out:Restriction[]=[];
 if(p.pendingWorksheetRows.length)out.push({name:"save_extracted_demand",field:"worksheetRows",values:p.pendingWorksheetRows.slice(0,20)});
 if(p.uncheckedIds.length)out.push({name:"get_inventory_coverage",field:"lineIds",values:p.uncheckedIds.slice(0,20)});
 const researched=targeted("research_supplier_candidates"),unresearched=p.sourcingIds.filter(id=>!researched.has(id));
 if(unresearched.length)out.push({name:"research_supplier_candidates",field:"lineIds",values:unresearched.slice(0,20)});
 const searched=targeted("research_public_supplier_leads"),publicPending=p.missingCandidateIds.filter(id=>researched.has(id)&&!searched.has(id));
 if(publicPending.length)out.push({name:"research_public_supplier_leads",field:"lineIds",values:publicPending.slice(0,20)});
 if(!p.pendingWorksheetRows.length&&!p.uncheckedIds.length&&!unresearched.length){
  // Existing authoritative tools still determine whether there is an eligible
  // plan; this allowance cannot select a supplier or authorize a send.
  const inspected=h.filter(x=>x.action==="inspect_supplier_shortlist"),picked=succeeded("choose_supplier_shortlist");
  if(!picked&&!inspected.length)out.push({name:"inspect_supplier_shortlist"});
  if(!picked&&inspected.some(x=>x.ok))out.push({name:"choose_supplier_shortlist"});
  if(picked&&!succeeded("prepare_and_queue_rfq"))out.push({name:"prepare_and_queue_rfq"});
 }
 return out;
}
function usedSafe(used:Record<string,number>){return Object.keys(used).length<=8&&Object.entries(used).every(([k,n])=>/^[a-f0-9]{64}$/.test(k)&&Number.isSafeInteger(n)&&n>=0&&n<=8);}
export function scopeVerifiedWorkload(frame:CaseFrame,scope:Scope,p:Progress,m:PickMemory,base:number,total:number):CaseFrame|null{
 const maxCalls=workloadExtraCalls(p.rowCount),key=workloadKey(scope,p),used=m.eventContinuationCalls??{};
 if(base!==ORDINARY_CASE_CALLS||total<base||!maxCalls||!usedSafe(used)||m.activeEventContinuation&&m.activeEventContinuation!==key||!m.activeEventContinuation&&(used[key]??0)>=maxCalls||!Object.hasOwn(used,key)&&Object.keys(used).length>=8||!m.activeEventContinuation&&total>=base+maxCalls)return null;
 const event=frame.events.find(e=>e.id===p.sourceId&&e.version===p.version&&e.lane==="request");if(!event)return null;
 const restrictions=workloadRestrictions(p,m.history);
 const operations=frame.operations.flatMap(o=>{
  if(o.eventId!==event.id)return [];
  const r=restrictions.find(x=>x.name===o.spec.name);if(!r)return [];
  if(!r.field)return [o];
  const props=o.spec.parameters.properties as Record<string,{type?:string;items?:Record<string,unknown>}>;
  const field=props[r.field];if(field?.type!=="array")return [];
  return [{...o,spec:{...o.spec,description:o.spec.description+" For this bounded continuation select only distinct values from the enumerated unfinished source scope, up to twenty.",parameters:{...o.spec.parameters,properties:{...props,[r.field]:{...field,items:{...field.items,enum:r.values}}}}}}];
 });
 if(!operations.length)return null;
 const allowed=restrictions.filter(r=>operations.some(o=>o.spec.name===r.name));
 return {...frame,events:[event],operations,waits:[],eventContinuation:{key,maxCalls},authorizationStamp:hash([frame.authorizationStamp,key,allowed,p.digest]),facts:{...frame.facts,eventScopedContinuation:true,verifiedWorkloadContinuation:{key,sourceVersion:p.version,sourceRows:p.rowCount,allowance:maxCalls,restrictions:allowed}}};
}
type PickMemory=Pick<Memory,"history"|"activeEventContinuation"|"eventContinuationCalls">;
// JSON schema enums are hints, not enforcement: recheck array-valued scopes against
// the exact same leased frame just before any tool is executed.
export function verifiedWorkloadChoice(frame:CaseFrame,pick:import("./casePlanner").Pick){
 const w=frame.facts.verifiedWorkloadContinuation as {restrictions?:Restriction[]}|undefined;if(!w)return true;
 const r=w.restrictions?.find(x=>x.name===pick.operation.spec.name);if(!r||pick.event.lane!=="request")return false;
 if(!r.field)return true;
 const a=pick.args[r.field];return Array.isArray(a)&&a.length>=1&&a.length<=20&&unique(a.map(String)).length===a.length&&a.every(x=>r.values?.includes(x));
}
export async function currentVerifiedWorkload(tx:Tx,sc:Scope,j:CaseJob,m:Memory,frame:CaseFrame,base:number,total:number){
 if(base!==ORDINARY_CASE_CALLS||frame.facts.triage!=="DEMAND"||frame.facts.pausedIntake||frame.facts.repairResearchOnly||frame.facts.headerContentOnly||frame.facts.layoutContentOnly||frame.facts.sourceAccountingUnverified||frame.facts.rfqDispatchPending||frame.facts.pendingOwnerApproval)return null;
 // A live reply takes precedence over an older request; its immutable receipt
 // owns the existing independent event allowance.
 if(!m.activeEventContinuation&&frame.events.some(e=>e.lane==="supplier"||e.lane==="buyer"))return null;
 const p=await approveWorkloadSource(tx,sc,j,m);return p?scopeVerifiedWorkload(frame,sc,p,m,base,total):null;
}
// Hosted search has its own metered reservation and hard search-count limit.
// The extra case slot is legal only inside this exact request epoch/claim.
export async function canUseWorkloadHostedSearch(tx:Tx,sc:Scope,j:CaseJob,m:Memory,base:number,total:number,sourceId:string,sourceVersion:string,lineIds:string[]){
 if(base!==ORDINARY_CASE_CALLS||!m.claim||m.pending?.stage!=="EXECUTING"||m.pending.job!==j.jobId||m.pending.attempt!==j.attempt)return false;
 const p=await approveWorkloadSource(tx,sc,j,m);if(!p||p.sourceId!==sourceId||p.version!==sourceVersion||!validIds(lineIds)||!lineIds.length||lineIds.length>20||(m.activeEventContinuation?m.activeEventContinuation!==workloadKey(sc,p):total!==base)||total>=base+workloadExtraCalls(p.rowCount))return false;
 const decision=m.pending.decision,call=decision?.calls?.[0];if(decision?.issue!==null||decision.calls.length!==1||!call||call.name!=="request_research_public_supplier_leads")return false;
 try{const a=JSON.parse(call.arguments);if(a.caseEventId!==sourceId||a.caseSourceVersion!==sourceVersion||!validIds(a.lineIds)||JSON.stringify([...a.lineIds].sort())!==JSON.stringify([...lineIds].sort()))return false;}catch{return false;}
 const r=workloadRestrictions(p,m.history).find(r=>r.name==="research_public_supplier_leads");
 return !!r&&lineIds.every(id=>r.values?.includes(id));
}

/** Adapter counts native service steps in a separate machine cursor. The
 * outer model ledger remains authoritative but the legacy cursor cannot
 * prevent a genuinely leased verified-source continuation. */
export async function canExposeWorkloadNativeTools(tx:Tx,sc:Scope,j:CaseJob,m:Memory,base:number,total:number){
 if(base!==ORDINARY_CASE_CALLS||total>96||!m.claim&&total===96)return false;
 const p=await approveWorkloadSource(tx,sc,j,m);if(!p||total>base+workloadExtraCalls(p.rowCount)||!m.claim&&total===base+workloadExtraCalls(p.rowCount))return false;
 const key=workloadKey(sc,p);
 return (!m.activeEventContinuation||m.activeEventContinuation===key)&&workloadRestrictions(p,m.history).length>0;
}
export async function canUseWorkloadNativeStep(tx:Tx,sc:Scope,j:CaseJob,m:Memory,base:number,total:number,tool:string,args:Record<string,unknown>){
 if(base!==ORDINARY_CASE_CALLS||total>96||!m.claim||m.pending?.stage!=="EXECUTING"||m.pending.job!==j.jobId||m.pending.attempt!==j.attempt||!m.activeEventContinuation)return false;
 const p=await approveWorkloadSource(tx,sc,j,m);if(!p||m.activeEventContinuation!==workloadKey(sc,p)||total>base+workloadExtraCalls(p.rowCount))return false;
 const r=workloadRestrictions(p,m.history).find(x=>x.name===tool);if(!r)return false;
 if(!r.field)return true;
 const a=args[r.field];return Array.isArray(a)&&a.length>0&&a.length<=20&&unique(a.map(String)).length===a.length&&a.every(x=>r.values?.includes(x));
}
