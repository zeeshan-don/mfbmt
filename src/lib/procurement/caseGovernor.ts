import { z } from "zod";

const triggers = ["SOURCE_CONTRADICTION","REPEATED_NO_PROGRESS","SOURCE_VALIDATION_FAILED","RECOVERY_EXHAUSTED"] as const;
export type GovernorTrigger = typeof triggers[number];
export type GovernorChoice = {kind:"correct";actionId:string} | {kind:"hold";code:string};
const actions = new Set(["RECHECK_SOURCE","RECHECK_INVENTORY","RESEARCH_ALTERNATIVE","RECHECK_CONTACT_EVIDENCE","RECHECK_OFFER_TERMS","REVIEW_NEGOTIATION","RECOMPARE_OFFERS"]);
const codes = new Set<string>([...triggers,"SOURCE_CONFLICT","NO_CANDIDATES","NO_VERIFIED_CONTACT","OFFER_TERMS_INCOMPLETE","UNKNOWN_STOCK","MISSING_SOURCE_ROWS"]);
const reasons = ["INSUFFICIENT_EVIDENCE","CONTRADICTION_UNRESOLVED","NO_SAFE_CORRECTION"] as const;
const digest = /^[0-9a-f]{64}$/, actionId=/^a[0-9a-f]{16}$/, observationId=/^o[0-9a-f]{16}$/, entityId=/^l[0-9a-f]{16}$/;
const kinds = ["REQUEST","EXTRACTION","INVENTORY","SOURCING","OFFER","NEGOTIATION","TOOL_HISTORY"] as const;
const fields = ["QUANTITY","UNIT","CONTACT_COUNT","CANDIDATE_COUNT","ATTEMPT_COUNT","LEAD_DAYS","UNIT_PRICE","CURRENCY","MATCH_STATE","LENGTH_MM","DIAMETER_MM","STATUS","INPUT_FAILURE","SOURCE_DOC_INTENT","SOURCE_ROW_COUNT","EXPLICIT_QUANTITY_COUNT","EXPLICIT_UNIT_COUNT","PRICED_ROW_COUNT","CONTRADICTORY_SIGNAL_COUNT","SOURCE_PROOF_DIGEST","OFFER_OBSERVED_RATE_COUNT","OFFER_REQUIRED_LINE_COUNT","OFFER_DOCUMENT_COUNT","OFFER_SOURCE_STATUS","OFFER_SOURCE_DIGEST"] as const;
export type GovernorObservation = {id:string;entity:string;sourceVersion:string;kind:typeof kinds[number];field:typeof fields[number];value:number|string;revision:number};
export type GovernorCandidate = {id:string;code:string;snapshotVersion?:string;observationIds?:readonly string[]};
type Item = Record<string,unknown>;
type Turn = (input:Item[], tools:Item[])=>Promise<{calls:readonly {name:string;arguments:string;call_id:string}[];issue:string|null;items?:Item[]}>;
export type CaseGovernorInput={trigger:GovernorTrigger;candidates:ReadonlyArray<GovernorCandidate>;evidenceCodes:readonly string[];snapshotVersion?:string;observations?:readonly GovernorObservation[];turn:Turn};
const enumValues:Partial<Record<GovernorObservation["field"],readonly string[]>>={
 INPUT_FAILURE:["DUPLICATE_INVENTORY_LINE_ID","PRIOR_SUBJECT_CITATION_CONTRACT_FAILED","PRIOR_BODY_CITATION_REQUIRED"],
 SOURCE_DOC_INTENT:["DIRECT_QUOTE_REQUEST_AND_UNPRICED_SCHEDULE","UNPRICED_REQUEST_SCHEDULE_ONLY"],
 OFFER_SOURCE_STATUS:["INCOMPLETE","OBSERVATIONS_ONLY","UNVERIFIED","CONFLICT"],
 UNIT:["EA","EACH","PC","PCS","NOS","SET","SETS","PAIR","PACK","KG","M","M2","M3","L","ROLL","BOX","UNKNOWN"],
 CURRENCY:["AED","USD","EUR","GBP","INR","SAR","OMR","QAR","BHD","KWD","UNKNOWN"],
 MATCH_STATE:["EXACT","PARTIAL","CONFLICT","MISSING","UNKNOWN","VERIFIED","UNVERIFIED"],
 STATUS:["AVAILABLE","PARTIAL","UNAVAILABLE","UNKNOWN","INCOMPLETE","COMPLETE","CONFLICT","NO_RESULTS","DENIED","RETRYABLE","UNCERTAIN","UNVERIFIED","VERIFIED"]
};
function project(o:GovernorObservation):GovernorObservation|null{
 if(!observationId.test(o.id)||!entityId.test(o.entity)||!digest.test(o.sourceVersion)||!kinds.includes(o.kind)||!fields.includes(o.field)||!Number.isInteger(o.revision)||o.revision<0||o.revision>999999)return null;
 if(o.field==="INPUT_FAILURE"&&o.kind!=="TOOL_HISTORY")return null;
 const sourceProofFields=["SOURCE_DOC_INTENT","SOURCE_ROW_COUNT","EXPLICIT_QUANTITY_COUNT","EXPLICIT_UNIT_COUNT","PRICED_ROW_COUNT","CONTRADICTORY_SIGNAL_COUNT","SOURCE_PROOF_DIGEST"];
 if(sourceProofFields.includes(o.field)&&o.kind!=="REQUEST")return null;
 if(o.field.startsWith("OFFER_")&&o.kind!=="OFFER")return null;
 if(o.field==="SOURCE_PROOF_DIGEST"||o.field==="OFFER_SOURCE_DIGEST")return typeof o.value==="string"&&digest.test(o.value)?{id:o.id,entity:o.entity,sourceVersion:o.sourceVersion,kind:o.kind,field:o.field,value:o.value,revision:o.revision}:null;
 const e=enumValues[o.field];
 if(e?typeof o.value!=="string"||!e.includes(o.value):typeof o.value!=="number"||!Number.isFinite(o.value)||o.value<0||o.value>1e12)return null;
 if(o.field.endsWith("_COUNT")&&!Number.isSafeInteger(o.value))return null;
 // Explicit projection: no forwarding of surplus ORM columns, URLs, or provider text.
 return {id:o.id,entity:o.entity,sourceVersion:o.sourceVersion,kind:o.kind,field:o.field,value:o.value,revision:o.revision};
}
const tool=(name:string,description:string,properties:Item)=>({type:"function",name,description,strict:true,parameters:{type:"object",properties,required:Object.keys(properties),additionalProperties:false}});
const hold=(code:string):GovernorChoice=>({kind:"hold",code});
const inspect=z.object({entity:z.string().regex(entityId)}).strict();
const correction=z.object({actionId:z.string().regex(actionId),snapshotVersion:z.string().regex(digest),evidenceIds:z.array(z.string().regex(observationId)).min(1).max(8)}).strict();
const exception=z.object({code:z.enum(reasons)}).strict();

/**
 * Independent bounded investigation. Caller owns current tenant/event scope, per-call
 * usage reservation/settlement and durable journal. A directive references an already
 * authorized correction, never an executable command. Caller must revalidate the
 * snapshot, grants, current eligible action and lease before handing it back to Sol.
 */
export async function reviewCaseWithGovernor(input:CaseGovernorInput):Promise<GovernorChoice>{
 const ver=input.snapshotVersion,raw=input.observations;
 if(!triggers.includes(input.trigger)||input.evidenceCodes.length>64||input.candidates.length>24)return hold("GOVERNOR_SCOPE_INVALID");
 if(!ver||!digest.test(ver)||!raw?.length||raw.length>64)return hold("INSUFFICIENT_EVIDENCE");
 const facts:GovernorObservation[]=[];
 for(const record of raw){const safe=project(record);if(!safe||facts.some(f=>f.id===safe.id))return hold("GOVERNOR_SCOPE_INVALID");facts.push(safe);}
 // The source-proof projection is a single independently established document
 // scope. Mixed/malformed/contradictory packets must not become an authorized
 // recovery candidate simply because a model is willing to say yes.
 const proofFields=["SOURCE_DOC_INTENT","SOURCE_ROW_COUNT","EXPLICIT_QUANTITY_COUNT","EXPLICIT_UNIT_COUNT","PRICED_ROW_COUNT","CONTRADICTORY_SIGNAL_COUNT","SOURCE_PROOF_DIGEST"];
 if(facts.some(o=>proofFields.includes(o.field))){
  const source=facts.find(o=>o.field==="SOURCE_DOC_INTENT"),values=new Map(facts.map(o=>[o.field,o.value]));
  const count=values.get("SOURCE_ROW_COUNT");
  const all=facts.map(o=>o.id);
  if(!source||facts.length!==8||values.size!==8||!proofFields.every(k=>facts.some(o=>o.field===k))||facts.some(o=>o.entity!==source.entity||o.revision!==source.revision||o.sourceVersion!==source.sourceVersion)||typeof count!=="number"||!Number.isSafeInteger(count)||count<1||count>100||values.get("EXPLICIT_QUANTITY_COUNT")!==count||values.get("EXPLICIT_UNIT_COUNT")!==count||values.get("PRICED_ROW_COUNT")!==0||values.get("CONTRADICTORY_SIGNAL_COUNT")!==0||!["PRIOR_SUBJECT_CITATION_CONTRACT_FAILED","PRIOR_BODY_CITATION_REQUIRED"].includes(String(values.get("INPUT_FAILURE")))||input.trigger!=="SOURCE_VALIDATION_FAILED"||input.candidates.length!==1||input.candidates[0].code!=="RECHECK_SOURCE"||input.candidates[0].observationIds?.length!==all.length||!all.every(id=>input.candidates[0].observationIds?.includes(id)))return hold("INSUFFICIENT_EVIDENCE");
 }
 const byId=new Map(facts.map(o=>[o.id,o]));
 if(new Set(input.candidates.map(c=>c.id)).size!==input.candidates.length)return hold("GOVERNOR_SCOPE_INVALID");
 const allowed=input.candidates.filter(c=>actionId.test(c.id)&&actions.has(c.code)&&c.snapshotVersion===ver&&
   c.observationIds&&c.observationIds.length>0&&c.observationIds.length<=8&&new Set(c.observationIds).size===c.observationIds.length&&c.observationIds.every(k=>byId.has(k)))
   .map(c=>({id:c.id,code:c.code,observationIds:[...c.observationIds!]}));
 if(!allowed.length)return hold("NO_SAFE_CORRECTION");
 const relevant=new Set(allowed.flatMap(c=>c.observationIds)),projected=facts.filter(o=>relevant.has(o.id));
 const entities=[...new Set(projected.map(f=>f.entity))];
 const history:Item[]=[{role:"user",content:JSON.stringify({task:"Independently investigate this exception by choosing which item evidence to inspect. Compare actual source fields with extracted, stock, supplier or tool-history observations. For attachment-only requests, a verified unpriced requested-quantity schedule proof states exact row counts, explicit quantity and unit counts, count of priced rows, contradiction count, the proof digest, and whether the exact authored subject directly requests a quote; prior citation-contract failure may be a software evidence-contract issue rather than a substantive contradiction. These facts can support only a current read-only reinspection, not classification, confirmed demand, recipient authority or any commercial decision. No fact here is permission. Direct Sol to a bounded corrective action only if the inspected evidence supports it; cite the full evidence set. Hold when the facts are insufficient. Never release a document, order or message.",trigger:input.trigger,snapshotVersion:ver,signals:[...new Set(input.evidenceCodes.filter(x=>codes.has(x)))],evidenceIndex:projected.map(o=>({id:o.id,entity:o.entity,kind:o.kind,field:o.field})),corrections:allowed})}];
 const seen=new Set<string>(),inspected=new Set<string>(),seenFacts=new Set<string>();
 for(let n=0;n<4;n++){
  const unseen=entities.filter(e=>!inspected.has(e)),eligible=allowed.filter(c=>c.observationIds.every(id=>seenFacts.has(id)));
  const specs:Item[]=[tool("escalate_exception","Return an unresolved exception rather than guess.",{code:{type:"string",enum:[...reasons]}})];
  if(unseen.length&&n<3)specs.push(tool("inspect_evidence","Inspect current and prior source-linked observations for a particular item. Do not treat missing facts as zero.",{entity:{type:"string",enum:unseen}}));
  if(eligible.length)specs.push(tool("direct_corrective_action","Direct Sol to a scoped recheck supported by inspected, cited case observations. Does not perform the operation.",{actionId:{type:"string",enum:eligible.map(c=>c.id)},snapshotVersion:{type:"string",enum:[ver]},evidenceIds:{type:"array",items:{type:"string",enum:[...seenFacts]}}}));
  try{
   const r=await input.turn([...history],specs);
   if(r.issue||r.calls.length!==1)return hold("GOVERNOR_TURN_INVALID");
   const c=r.calls[0];
   if(!/^[A-Za-z0-9_.:-]{1,180}$/.test(c.call_id)||seen.has(c.call_id)||c.arguments.length>1024)return hold("GOVERNOR_TURN_INVALID");
   seen.add(c.call_id);
   const args:unknown=JSON.parse(c.arguments);
   if(c.name==="escalate_exception"){const p=exception.safeParse(args);return hold(p.success?p.data.code:"GOVERNOR_TURN_INVALID");}
   if(c.name==="direct_corrective_action"){
    const p=correction.safeParse(args);
    if(!p.success||p.data.snapshotVersion!==ver)return hold("GOVERNOR_UNSUPPORTED_CORRECTION");
    const a=eligible.find(x=>x.id===p.data.actionId),refs=new Set(p.data.evidenceIds);
    if(!a||refs.size!==p.data.evidenceIds.length||refs.size!==a.observationIds.length||!a.observationIds.every(x=>refs.has(x)))return hold("GOVERNOR_UNSUPPORTED_CORRECTION");
    return {kind:"correct",actionId:a.id};
   }
   const p=inspect.safeParse(args);
   if(c.name!=="inspect_evidence"||!p.success||!unseen.includes(p.data.entity)||n===3)return hold("GOVERNOR_TURN_INVALID");
   const rows=projected.filter(o=>o.entity===p.data.entity);inspected.add(p.data.entity);rows.forEach(o=>seenFacts.add(o.id));
   for(const x of r.items??[])if(x.type==="reasoning"&&typeof x.encrypted_content==="string"&&x.encrypted_content.length<=240000)
    history.push({type:"reasoning",...(typeof x.id==="string"&&/^[A-Za-z0-9_-]{1,180}$/.test(x.id)?{id:x.id}:{}),encrypted_content:x.encrypted_content,summary:[]});
   history.push({type:"function_call",name:c.name,arguments:JSON.stringify(p.data),call_id:c.call_id},{type:"function_call_output",call_id:c.call_id,output:JSON.stringify(rows)});
  }catch{return hold("GOVERNOR_INCOMPLETE");}
 }
 return hold("GOVERNOR_TURN_LIMIT");
}
