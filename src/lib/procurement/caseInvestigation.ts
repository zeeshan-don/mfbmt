import type {Prisma} from "@prisma/client";
import {hash,type Memory} from "./caseActions";
import type {CaseFrame,Scope} from "./casePlanner";
import type {GovernorObservation,GovernorCandidate,GovernorTrigger} from "./caseGovernor";
import {caseRequestSource} from "./responsesAgent";
import {exactPriorAttachmentNeutralHistory} from "./attachmentNeutralRecovery";
import {attachmentRequestSubject} from "./defaultIntakePolicy";
import {authorizeCaseOriginalSelection} from "./caseOriginalEvidence";
import {parseJson} from "../json";
import {sourceWorklist} from "./responsesDemand";
import {parsePlaintextDemandTable} from "./responsesPlaintextTable";
type Tx=Prisma.TransactionClient;
/** Three identical successful save codes do not imply a loop when the native
 * receipts carry disjoint rows of the same still-current original. Prove this
 * from persisted scoped rows and literal source locators, not a model claim. */
async function verifiedDemandBatchProgress(tx:Tx,sc:Scope,m:Memory,f:CaseFrame,prior:Memory["history"]){
 const last=prior.at(-1),active=last&&f.events.find(e=>e.lane==="request"&&e.id===last.event&&e.version===last.version);
 if(!last||!active||active.version!==m.version||f.facts.triage!=="DEMAND"||prior.length!==3||!prior.every(r=>r.ok&&r.action==="save_extracted_demand"&&["DEMAND_ROWS_STORED","SOURCE_ROWS_PARTIALLY_BOUND"].includes(r.code)&&r.event===active.id&&r.version===active.version&&r.refs.length>0&&r.refs.length<=20))return false;
 const refs=prior.flatMap(r=>r.refs),unique=new Set(refs);if(unique.size!==refs.length||refs.some(id=>typeof id!=="string"||!id))return false;
 if(m.history.slice(0,-3).some(r=>r.event===active.id&&r.version===active.version&&r.action==="save_extracted_demand"&&r.refs.some(id=>unique.has(id))))return false;
 const original=await caseRequestSource(tx,sc.tenant,{enquiryId:sc.enquiry,jobId:"",workerId:"",attempt:0}),src=original.data;
 if(!src||original.version!==active.version||src.sourceVersion!==active.version||src.sourceId!==active.id||src.triage!=="DEMAND")return false;
 const prefix="responses:"+src.sourceId+":";
 const rows=await tx.enquiryItem.findMany({where:{organizationId:sc.tenant,enquiryId:sc.enquiry,id:{in:refs},retiredAt:null,sourceKey:{startsWith:prefix}},select:{id:true,sourceKey:true,sourceRef:true,extractedJson:true}});
 if(rows.length!==refs.length||new Set(rows.map(r=>r.id)).size!==refs.length||new Set(rows.map(r=>r.sourceKey)).size!==refs.length||new Set(rows.map(r=>r.sourceRef)).size!==refs.length)return false;
 const lineCount=src.body.split(/\r?\n/).length;
 return rows.every(r=>{
  const e=parseJson<{engine?:string;sourceId?:string;sourceVersion?:string;sourceLine?:number;office?:{attachmentId?:string;sha256?:string;locator?:{row?:number;sheet?:string};deterministicPacket?:boolean};raster?:{attachmentId?:string;sha256?:string}}>(r.extractedJson,{});
  if(!unique.has(r.id)||e.engine!=="RESPONSES"||e.sourceId!==active.id||e.sourceVersion!==active.version||!Number.isSafeInteger(e.sourceLine)||e.sourceLine!<1||!r.sourceRef)return false;
  if(e.office||e.raster){if(e.office&&e.raster)return false;const a=e.office??e.raster!,current=src.attachments.find(x=>x.id===a.attachmentId&&x.sha256===a.sha256),row=e.office?e.office.locator?.row:e.sourceLine;
   return !!current&&Number.isSafeInteger(row)&&row!>0&&r.sourceKey===prefix+(e.office?"d:":"a:")+current.id+":"+e.sourceLine&&r.sourceRef===(e.office?.deterministicPacket&&e.office.locator?.sheet?"attachment:"+current.id+"#sheet="+encodeURIComponent(e.office.locator.sheet)+"&row="+row:"attachment:"+current.id+"#row="+row);}
  const start="message:"+src.sourceId+"#L";
  if(!r.sourceRef.startsWith(start)||r.sourceKey!==prefix+e.sourceLine||e.sourceLine!>lineCount)return false;
  const span=/^(\d+)(?:-L(\d+))?$/.exec(r.sourceRef.slice(start.length));
  return !!span&&Number(span[1])===e.sourceLine&&(!span[2]||Number(span[2])>=e.sourceLine!&&Number(span[2])<=lineCount);
 });
}
/** A sequence of bounded ordinary-offer saves is progress only when exact
 * disjoint persisted rows of the same immutable authenticated reply prove it. */
async function verifiedSupplierBatchProgress(tx:Tx,sc:Scope,m:Memory,f:CaseFrame,prior:Memory["history"]){
 const last=prior.at(-1),active=last&&f.events.find(e=>e.lane==="supplier"&&e.id===last.event&&e.version===last.version);
 if(!last||!active||prior.length!==3||!prior.every(r=>r.ok&&["record_supplier_offers","record_verified_supplier_offers"].includes(r.action)&&r.code==="SOURCE_ROWS_PARTIALLY_RECORDED"&&r.event===active.id&&r.version===active.version&&r.refs.length>0&&r.refs.length<=20))return false;
 const refs=prior.flatMap(r=>r.refs),unique=new Set(refs);
 if(unique.size!==refs.length||m.history.slice(0,-3).some(r=>r.event===active.id&&r.version===active.version&&["record_supplier_offers","record_verified_supplier_offers"].includes(r.action)&&r.refs.some(id=>unique.has(id))))return false;
 // Frame's progress was independently rebuilt under this case lease from the
 // current reply proof and actual persisted rows, rather than a model claim.
 const event=await tx.sourcingMessage.findFirst({where:{organizationId:sc.tenant,enquiryId:sc.enquiry,id:active.id,kind:"PROCUREMENT_AGENT_REPLY",status:"RECEIVED"},select:{threadId:true,decisionJson:true}});
 const d=parseJson<{ordinary?:boolean;replyId?:string;sourceVersion?:string}>(event?.decisionJson??null,{});
 if(!event?.threadId||!d.ordinary||!d.replyId||d.sourceVersion!==active.version)return false;
 const rows=await tx.sourcingOfferVersion.findMany({where:{organizationId:sc.tenant,enquiryId:sc.enquiry,threadId:event.threadId,sourceReplyId:d.replyId,id:{in:refs}},select:{id:true,enquiryItemId:true,evidenceJson:true}});
 const progress=(f.facts.supplierOfferProgress as {eventId:string;recordedSourceLines?:number[];pending?:unknown[]}[]|undefined)?.find(x=>x.eventId===active.id);
 if(!progress?.recordedSourceLines||!progress.pending?.length||rows.length!==refs.length||new Set(rows.map(r=>r.enquiryItemId)).size!==refs.length)return false;
 const physical=rows.map(r=>parseJson<{sourceVersion?:string;sourceLine?:number}>(r.evidenceJson,{}));
 return new Set(physical.map(p=>p.sourceLine)).size===refs.length&&physical.every(p=>p.sourceVersion===active.version&&Number.isSafeInteger(p.sourceLine)&&progress.recordedSourceLines!.includes(p.sourceLine!));
}
/** Three successful *disjoint* native sourcing batches are not a loop. Prove
 * each covered current source row and its actual qualified candidate receipt;
 * unresolved/overlapping/unqualified repeated search still reaches Governor. */
async function verifiedResearchBatchProgress(tx:Tx,sc:Scope,m:Memory,f:CaseFrame,prior:Memory["history"]){
 const last=prior.at(-1),active=last&&f.events.find(e=>e.lane==="request"&&e.id===last.event&&e.version===last.version);
 if(!last||!active||active.version!==m.version||f.facts.triage!=="DEMAND"||prior.length!==3||!prior.every(r=>r.ok&&r.action==="research_supplier_candidates"&&r.code==="SUPPLIER_RESEARCH_RECORDED"&&r.event===active.id&&r.version===active.version&&r.targetLines?.length&&r.targetLines.length<=20&&r.refs.length))return false;
 const ids=prior.flatMap(r=>r.targetLines??[]),distinct=new Set(ids),refs=prior.flatMap(r=>r.refs);
 if(distinct.size!==ids.length||new Set(refs).size!==refs.length||m.history.slice(0,-3).some(r=>r.event===active.id&&r.version===active.version&&r.action==="research_supplier_candidates"&&r.targetLines?.some(id=>distinct.has(id))))return false;
 const original=await caseRequestSource(tx,sc.tenant,{enquiryId:sc.enquiry,jobId:"",workerId:"",attempt:0}),src=original.data;
 if(!src||src.sourceId!==active.id||original.version!==active.version||src.triage!=="DEMAND"||!src.sourcingResearchEnabled||!src.allowNonbindingRfq)return false;
 const rows=await tx.enquiryItem.findMany({where:{organizationId:sc.tenant,enquiryId:sc.enquiry,id:{in:ids},retiredAt:null,sourceKey:{startsWith:"responses:"+src.sourceId+":"}},select:{id:true,sourceKey:true,sourceRef:true,description:true,quantity:true,unit:true,extractedJson:true,matchedStockJson:true}});
 const now=Date.now();if(rows.length!==ids.length||rows.some(r=>{const e=parseJson<{engine?:string;sourceId?:string;sourceVersion?:string}>(r.extractedJson,{}),s=parseJson<{sourceVersion?:string;coverage?:{checkedAt?:string;status?:string;basis?:string}}>(r.matchedStockJson,{}),at=Date.parse(s.coverage?.checkedAt??"");return e.engine!=="RESPONSES"||e.sourceId!==active.id||e.sourceVersion!==active.version||s.sourceVersion!==active.version||!Number.isFinite(at)||at>now||now-at>=900000||!["CONFIRMED_SHORT","CONFIRMED_PARTIAL"].includes(s.coverage?.status??"")&&s.coverage?.basis!=="SOURCING_FIRST_POLICY";}))return false;
 // New native discovery receipts prove disjoint, current-row completed
 // investigations even if no verified contact was found. This is only progress
 // accounting, never positive supplier or offer eligibility. Do not treat a
 // provider-outage or uncertain/changed stock receipt as completed evidence.
 const receipts=await tx.sourcingDiscoveryLine.findMany({where:{organizationId:sc.tenant,enquiryId:sc.enquiry,id:{in:refs},status:"DONE"},select:{id:true,enquiryItemId:true,resultJson:true}});
 if(receipts.length){
  const {nativeDiscoveryScopeDigest}=await import("../unattended/discovery"),rowMap=new Map(rows.map(x=>[x.id,x]));
  return receipts.length===ids.length&&prior.every(h=>h.targetLines!.every(line=>{
   const r=rowMap.get(line),receipt=receipts.find(q=>q.enquiryItemId===line&&h.refs.includes(q.id)),x=parseJson<{action?:string;nativeReceipt?:{sourceId?:string;sourceVersion?:string;complete?:boolean;scopeDigest?:string;checkedAt?:string}}>(receipt?.resultJson??null,{});
   const n=x.nativeReceipt,age=now-Date.parse(n?.checkedAt??"");
   return !!r&&x.action==="DISCOVER"&&n?.complete===true&&n.sourceId===src.sourceId&&n.sourceVersion===src.sourceVersion&&n.scopeDigest===nativeDiscoveryScopeDigest(r,src.sourceId,src.sourceVersion)&&Number.isFinite(age)&&age>=0&&age<900000;
  }));
 }
 const evidence=await tx.sourcingCandidateEvidence.findMany({where:{organizationId:sc.tenant,enquiryId:sc.enquiry,id:{in:refs},qualified:true,supplierId:{not:null}},select:{id:true,enquiryItemId:true}});
 if(evidence.length!==refs.length)return false;const map=new Map(evidence.map(x=>[x.id,x.enquiryItemId]));
 return prior.every(r=>{const covered=new Set(r.refs.map(id=>map.get(id))),targets=new Set(r.targetLines);return covered.size===targets.size&&[...covered].every(id=>!!id&&targets.has(id));});
}
export async function investigateCase(tx:Tx,sc:Scope,m:Memory,f:CaseFrame){
 const last=m.history.at(-1);if(!last)return null;
 // The scoped frame is independently revalidated from the exact marker and
 // current original. This is a fresh read-only software-contract reevaluation,
 // not a reversal of any substantive Governor decision.
 if(m.last==="ATTACHMENT_CONTRACT_REEVALUATION_READY"&&f.facts.contractReevaluationReadOnly===true)return null;
 // A previously inspected positive attachment-only schedule was held because
 // the prior disposition contract required authored email text. A single
 // durable no-effect recovery permits Astra to investigate a current,
 // independently verified source observation, not to classify or write rows.
 if(m.last==="ATTACHMENT_NEUTRAL_RECOVERY_READY"&&m.pending&&f.facts.triage==="PENDING"){
  const [saved,source]=await Promise.all([
   tx.appSetting.findUnique({where:{organizationId_key:{organizationId:sc.tenant,key:"procurement.attachment-neutral-recovery.v1:"+sc.enquiry}},select:{value:true}}),
   caseRequestSource(tx,sc.tenant,{enquiryId:sc.enquiry,jobId:m.pending.job,workerId:"",attempt:m.pending.attempt})
  ]);
  const r=parseJson<{sourceId?:string;sourceVersion?:string;attachmentId?:string;sha256?:string;proofDigest?:string;recoveryJobId?:string;priorCalls?:number}|null>(saved?.value??null,null),proof=f.facts.attachmentOnlyIntent as {kind?:string;proofDigest?:string;attachmentId?:string;sha256?:string;rowCount?:number}|undefined;
  const active=f.events.find(e=>e.lane==="request"&&e.id===r?.sourceId&&e.version===r.sourceVersion);
  const valid=!!r&&!!active&&r.recoveryJobId===m.pending.job&&r.sourceVersion===m.version&&source.data?.sourceId===r.sourceId&&source.version===m.version&&proof?.kind==="ATTACHMENT_ONLY_WORKBOOK_REQUEST"&&proof.proofDigest===r.proofDigest&&proof.attachmentId===r.attachmentId&&proof.sha256===r.sha256&&Number.isSafeInteger(proof.rowCount)&&proof.rowCount!>0&&Number.isSafeInteger(r.priorCalls)&&m.calls>=r.priorCalls!&&m.calls-r.priorCalls!<=5&&exactPriorAttachmentNeutralHistory(m.history,active.id,active.version,source.data?.subject)&&f.operations.some(o=>o.eventId===active.id&&o.spec.name==="read_request"&&o.effect==="read");
  if(valid){
   const trigger="SOURCE_VALIDATION_FAILED" as const,entity="l"+hash(JSON.stringify([sc.tenant,sc.enquiry,active.id,active.version,"attachment-neutral-source"])).slice(0,16);
   // Project the actual independently verified original schedule facts. The proof
   // contract guarantees every counted physical row has a literal positive quantity
   // and explicit unit, all price/total/reply columns are blank, and contradictory
   // document/subject context was rejected. Do not give Astra buyer text or identities.
   const count=proof.rowCount!;
   const sourceFacts:ReadonlyArray<readonly [GovernorObservation["kind"],GovernorObservation["field"],string|number]>=[
    ["REQUEST","SOURCE_DOC_INTENT",attachmentRequestSubject(source.data?.subject)?"DIRECT_QUOTE_REQUEST_AND_UNPRICED_SCHEDULE":"UNPRICED_REQUEST_SCHEDULE_ONLY"],
    ["REQUEST","SOURCE_ROW_COUNT",count],["REQUEST","EXPLICIT_QUANTITY_COUNT",count],["REQUEST","EXPLICIT_UNIT_COUNT",count],
    ["REQUEST","PRICED_ROW_COUNT",0],["REQUEST","CONTRADICTORY_SIGNAL_COUNT",0],["REQUEST","SOURCE_PROOF_DIGEST",r.proofDigest!],
    ["TOOL_HISTORY","INPUT_FAILURE",m.history.some(h=>!h.ok&&h.code==="TRIAGE_EVIDENCE_NOT_CURRENT")?"PRIOR_SUBJECT_CITATION_CONTRACT_FAILED":"PRIOR_BODY_CITATION_REQUIRED"]
   ];
   const observations:GovernorObservation[]=sourceFacts.map(([kind,field,value])=>({id:"o"+hash(JSON.stringify([entity,kind,field,value])).slice(0,16),entity,kind,field,value,revision:m.revision,sourceVersion:active.version}));
   const snapshotVersion=hash(JSON.stringify([sc.tenant,sc.enquiry,m.revision,active,r.proofDigest,observations])),id="a"+hash(snapshotVersion+"read_request").slice(0,16);
   const candidates:GovernorCandidate[]=[{id,code:"RECHECK_SOURCE",snapshotVersion,observationIds:observations.map(o=>o.id)}];
   return {snapshotVersion,trigger,observations,candidates,options:[{id,event:active.id,version:active.version,tool:"request_read_request",code:"RECHECK_SOURCE",line:null,observationIds:observations.map(o=>o.id)}]};
  }
  return {snapshotVersion:hash("attachment-neutral-held:"+m.revision),trigger:"SOURCE_VALIDATION_FAILED" as const,candidates:[],observations:[],options:[]};
 }
 // Save arguments refer to physical source lines, not persisted item IDs. A successful
 // partial batch is progress and stays with Sol; only a positively failed body save
 // can request one bounded, already-authorized re-read of the same event.
 const sourceFailure=(r:Memory["history"][number])=>!r.ok&&r.action==="save_extracted_demand"&&(["SOURCE_ROWS_PARTIALLY_BOUND","INVALID_ARGUMENTS","DUPLICATE_SOURCE_LINE","WORKSHEET_ROW_NOT_BOUND"].includes(r.code)||r.code==="ORIGINAL_ROW_PROOF_INSUFFICIENT"&&m.history.some(h=>h.event===r.event&&h.version===r.version&&h.action==="inspect_original_attachment"&&h.ok&&h.code==="ORIGINAL_CELL_EVIDENCE"))&&!(r.targetLines?.length)&&!r.refs.length;

 // An explicitly confirmed one-time repair retains ALL old failed receipts and
 // charges. They describe the previous implementation, not a fresh model decision.
 // Skip the stale investigation only at the exact authenticated queued repair
 // checkpoint, before another provider call has been made. No reset of attempts,
 // history, grant, or safety decisions on a subsequent failure.
 if(m.last==="SOURCE_RETRY_READY"&&sourceFailure(last)&&m.files?.length===0&&m.pending?.stage==="RESERVED"&&f.facts.triage==="DEMAND"){
  const retry=parseJson<{digest?:string;actorId?:string;sourceId?:string;sourceVersion?:string;attachmentId?:string;originalSha?:string;jobId?:string;repairMode?:string;priorHistoryHash?:string;priorCalls?:number;priorCharge?:number}|null>((await tx.appSetting.findUnique({where:{organizationId_key:{organizationId:sc.tenant,key:"procurement.case.source-retry.v1:"+sc.enquiry}},select:{value:true}}))?.value??null,null);
  const original=(f.facts.originalInspections as {id:string;sha256:string;code:string}[]|undefined)??[];
  if(retry?.repairMode==="DEMAND_BINDING"&&/^[a-f0-9]{64}$/.test(retry.digest??"")&&retry.actorId&&retry.jobId===m.pending.job&&retry.sourceId===last.event&&retry.sourceVersion===last.version&&last.version===m.version&&retry.priorHistoryHash===hash(JSON.stringify(m.history))&&retry.priorCalls===m.calls&&retry.priorCharge===m.charge&&original.length===1&&original[0].id===retry.attachmentId&&original[0].sha256===retry.originalSha&&original[0].code==="UNINSPECTED"&&m.history.some(h=>h.ok&&h.event===last.event&&h.version===last.version&&h.action==="inspect_original_attachment"&&h.code==="ORIGINAL_CELL_EVIDENCE"&&h.file?.id===retry.attachmentId&&h.file?.sha===retry.originalSha&&h.file?.grant===f.facts.originalGrant)&&f.events.some(e=>e.id===last.event&&e.version===last.version&&e.lane==="request"))return null;
 }
 if(sourceFailure(last)){
  const active=f.events.find(e=>e.id===last.event&&e.version===last.version&&e.lane==="request");
  if(!active||active.version!==m.version)return null;
  const attempts=m.history.filter(r=>r.event===active.id&&r.version===active.version&&sourceFailure(r)).length;
  const held=(trigger:GovernorTrigger)=>({snapshotVersion:hash(JSON.stringify([sc.tenant,sc.enquiry,m.revision,active,trigger,attempts])),trigger,candidates:[],observations:[],options:[]});
  if(attempts!==1)return held("RECOVERY_EXHAUSTED");
  const grants=f.operations.filter(o=>o.eventId===active.id&&o.spec.name==="read_request"&&o.effect==="read"&&!Object.keys(o.spec.parameters.properties??{}).length);
  if(grants.length!==1||f.facts.triage!=="DEMAND")return held("SOURCE_VALIDATION_FAILED");
  const original=await caseRequestSource(tx,sc.tenant,{enquiryId:sc.enquiry,jobId:"",workerId:"",attempt:0});
  const data=original.data;
  if(!data||original.version!==active.version||data.sourceId!==active.id||data.sourceVersion!==active.version||data.triage!=="DEMAND"||data.hasQuotedHistory)return held("SOURCE_VALIDATION_FAILED");
  let proof:string|number;
  if(data.attachments.length){
   // Allow ONE delegated read-only reinspection, only for the same already inspected workbook,
   // current tenant/digest/grant and a failed binding. Never expose original content to a parallel processor.
   const a=data.attachments[0],grantHash=f.facts.originalGrant;
   if(data.attachments.length!==1||!data.allowDocumentProcessing||!a||a.mediaType!=="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"||typeof grantHash!=="string"||!m.history.some(h=>h.ok&&h.event===active.id&&h.version===active.version&&h.action==="inspect_original_attachment"&&h.code==="ORIGINAL_CELL_EVIDENCE"&&h.file?.id===a.id&&h.file.sha===a.sha256&&h.file.grant===grantHash)||!await authorizeCaseOriginalSelection(sc.tenant,sc.enquiry,data,a,tx))return held("SOURCE_VALIDATION_FAILED");
   proof=hash(JSON.stringify([a.id,a.sha256,grantHash]));
  }else{
   const table=parsePlaintextDemandTable(data.body,{hasQuotedHistory:data.hasQuotedHistory,nativeBodyTableVerified:data.nativeBodyTableVerified});
   if(table.scope==="ambiguous"||table.unresolved.length)return held("SOURCE_VALIDATION_FAILED");
   const work=await sourceWorklist(tx,sc.tenant,sc.enquiry,data,null);
   if(!Number.isSafeInteger(work.remainingSourceLineCount)||work.remainingSourceLineCount<=0||!work.pendingSources.length||work.pendingSources.some(p=>p.sourceId!==active.id))return held("SOURCE_VALIDATION_FAILED");
   proof=work.remainingSourceLineCount;
  }
  // Opaque event entity, no raw source content, literal values, or unpersisted line ID.
  const entity="l"+hash(JSON.stringify([sc.tenant,sc.enquiry,active.id,active.version,"request-source-recheck"])).slice(0,16);
  const observations:GovernorObservation[]=( [["STATUS","INCOMPLETE"],["ATTEMPT_COUNT",attempts]] as const).map(([field,value])=>({id:"o"+hash(JSON.stringify([entity,field,value,m.revision,active.version,last.code,proof])).slice(0,16),entity,kind:"TOOL_HISTORY",field,value,revision:m.revision,sourceVersion:active.version}));
  const observationIds=observations.map(o=>o.id),id="a"+hash(JSON.stringify([entity,m.revision,active.version,"request_read_request",proof])).slice(0,16);
  const options=[{id,event:active.id,version:active.version,tool:"request_read_request",code:"RECHECK_SOURCE",line:null,observationIds}];
  const snapshotVersion=hash(JSON.stringify([sc.tenant,sc.enquiry,m.revision,active,observations,options,proof]));
  const candidates:GovernorCandidate[]=[{id,code:"RECHECK_SOURCE",snapshotVersion,observationIds}];
  return {snapshotVersion,trigger:"SOURCE_VALIDATION_FAILED" as const,observations,candidates,options};
 }
 // An explicitly paused Sales reading exception may only use the bounded current-source retry above.
 // Never enter the general inventory/supplier/commercial investigation branch from that lane.
 if(f.facts.pausedIntake===true)return null;
 // A positively completed empty public search is not a source contradiction.
 // Sol may choose the exact same line-set's one distinct bounded catalogue
 // strategy. No generic Governor snapshot may preempt that known correction;
 // exhausted, malformed, stale or unauthorized searches still use normal review.
 if(!last.ok&&last.action==="research_public_supplier_leads"&&last.code==="PUBLIC_RESEARCH_NO_VERIFIED_SEARCH_RESULTS"&&last.targetLines?.length&&last.version===m.version&&f.events.some(e=>e.id===last.event&&e.version===last.version&&e.lane==="request")&&f.operations.some(o=>o.eventId===last.event&&o.spec.name==="research_public_supplier_leads")){
  const original=await caseRequestSource(tx,sc.tenant,{enquiryId:sc.enquiry,jobId:"",workerId:"",attempt:0});
  if(original.data&&original.version===last.version&&original.data.sourceId===last.event&&await(await import("./hostedLeadResearch")).canRetrySettledEmptyPublicResearch(tx,sc.tenant,sc.enquiry,original.data,last.targetLines))return null;
 }
 // Known offer-evidence validation failure may have one factual clarification
 // as a safe corrective action. The service verifies the exact latest native
 // event and prior sent recipient, never replaying an uncertain model call or
 // deriving a price from the earlier failed extraction.
 if(!last.ok&&["read_supplier_reply","record_supplier_offers","record_verified_supplier_offers","calculate_commercial_plan"].includes(last.action)&&/INCOMPLETE|MISSING|INVALID|NO_ELIGIBLE|NO_VERIFIED|CORRECTION|UNRESOLVED/.test(last.code)){
  const active=f.events.find(e=>e.id===last.event&&e.version===last.version&&e.lane==="supplier");
  if(active&&f.operations.some(o=>o.eventId===active.id&&o.spec.name==="ask_supplier_clarification"&&o.effect==="outbound"&&!Object.keys(o.spec.parameters.properties??{}).length)){
   const verified=await(await import("./nativeSupplierClarification")).nativeSupplierClarificationCandidate(tx,sc.tenant,sc.enquiry,active.id,true);
   if(verified?.sourceVersion===active.version){
    const entity="l"+hash(JSON.stringify([sc.tenant,sc.enquiry,active.id,active.version,"supplier-source-clarification"])).slice(0,16),attempts=m.history.filter(r=>r.event===active.id&&r.version===active.version&&r.action===last.action&&!r.ok).length;
    const observations:GovernorObservation[]=([["STATUS","INCOMPLETE"],["ATTEMPT_COUNT",attempts]] as const).map(([field,value])=>({id:"o"+hash(JSON.stringify([entity,field,value,m.revision,verified.digest])).slice(0,16),entity,kind:"TOOL_HISTORY",field,value,revision:m.revision,sourceVersion:active.version}));
    const evidence=verified.sourceInterpretation;
    const extra:Array<[GovernorObservation["field"],string|number]>=[
     ["OFFER_REQUIRED_LINE_COUNT",verified.supplierLineNos.length],
     ["OFFER_SOURCE_STATUS",evidence?.warnings.some(w=>/different|conflict/i.test(w))?"CONFLICT":evidence?.complete?"OBSERVATIONS_ONLY":evidence?"INCOMPLETE":"UNVERIFIED"],
     ["OFFER_SOURCE_DIGEST",verified.digest],
     ...(evidence?([["OFFER_OBSERVED_RATE_COUNT",evidence.observations.filter(o=>!!o.amount).length],["OFFER_DOCUMENT_COUNT",new Set(evidence.fragments.filter(x=>x.source==="DOCUMENT").map(x=>x.locator.replace(/ line \d+$/,""))).size]] as Array<[GovernorObservation["field"],number]>):[]),
    ];
    for(const [field,value] of extra)observations.push({id:"o"+hash(JSON.stringify([entity,field,value,m.revision,verified.digest])).slice(0,16),entity,kind:"OFFER",field,value,revision:m.revision,sourceVersion:active.version});
    const observationIds=observations.map(o=>o.id),id="a"+hash(JSON.stringify([entity,m.revision,verified.digest,"supplier_ask_supplier_clarification"])).slice(0,16);
    const options=[{id,event:active.id,version:active.version,tool:"supplier_ask_supplier_clarification",code:"RECHECK_OFFER_TERMS",line:null,observationIds}];
    const snapshotVersion=hash(JSON.stringify([sc.tenant,sc.enquiry,m.revision,active,verified.digest,observations,options]));
    const candidates:GovernorCandidate[]=[{id,code:"RECHECK_OFFER_TERMS",snapshotVersion,observationIds}];
    return {snapshotVersion,trigger:"SOURCE_VALIDATION_FAILED" as const,observations,candidates,options};
   }
  }
 }
 const prior=m.history.slice(-3);
 let trigger:GovernorTrigger|undefined;
 if(!last.ok&&/CONFLICT|STALE|CHANGED/.test(last.code))trigger="SOURCE_CONTRADICTION";
 else if(!last.ok&&/INCOMPLETE|MISSING|INVALID|NO_ELIGIBLE|NO_VERIFIED|CORRECTION/.test(last.code))trigger="SOURCE_VALIDATION_FAILED";
 else if(prior.length===3&&prior.every(a=>a.event===last.event&&a.action===last.action&&a.code===last.code)&&!/^get_inventory|^read_/.test(last.action)){
  if(last.action==="save_extracted_demand"&&await verifiedDemandBatchProgress(tx,sc,m,f,prior))return null;
  if(["record_supplier_offers","record_verified_supplier_offers"].includes(last.action)&&await verifiedSupplierBatchProgress(tx,sc,m,f,prior))return null;
  if(last.action==="research_supplier_candidates"&&await verifiedResearchBatchProgress(tx,sc,m,f,prior))return null;
  trigger="REPEATED_NO_PROGRESS";
 }
 if(!trigger)return null;
 const target=[...new Set(last.targetLines??[])];if(target.length>6)return {snapshotVersion:hash("over-bound:"+m.revision),trigger,candidates:[],observations:[],options:[]};
 const rows=target.length?await tx.enquiryItem.findMany({where:{id:{in:target},organizationId:sc.tenant,enquiryId:sc.enquiry,retiredAt:null},orderBy:{lineNo:"asc"},take:6,select:{id:true,quantity:true,unit:true,extractedJson:true,matchedStockJson:true,sourceRef:true}}):[];
 const original=await caseRequestSource(tx,sc.tenant,{enquiryId:sc.enquiry,jobId:"",workerId:"",attempt:0});
 const observations:GovernorObservation[]=[],sets=new Map<string,{ids:string[];line:string}>(),active=f.events.find(x=>x.id===last.event&&x.version===last.version);if(!active)return null;
 for(const r of rows){
  const ex=parseJson<{sourceVersion?:string}>(r.extractedJson??null,{});
  if(ex.sourceVersion!==m.version||!r.sourceRef)continue;
  const entity="l"+hash(sc.tenant+":"+sc.enquiry+":"+r.id).slice(0,16),ids:string[]=[];
  const add=(kind:GovernorObservation["kind"],field:GovernorObservation["field"],value:string|number,sourceVersion:string)=>{const id="o"+hash(JSON.stringify([entity,kind,field,value,sourceVersion])).slice(0,16);observations.push({id,entity,kind,field,value,revision:m.revision,sourceVersion});ids.push(id)};
  const anchor=original.data&&r.sourceRef.startsWith("message:"+original.data.sourceId+"#L")?Number(r.sourceRef.slice(("message:"+original.data.sourceId+"#L").length)):0;
  const physical=anchor>0&&original.data?.body.split(/\r?\n/)[anchor-1],literal=physical&&/\b(\d+(?:,\d{3})*(?:\.\d+)?)\s*(PCS|NOS|EA|SETS?|KG|BOX|MTR)\s*$/i.exec(physical);
  // This service-generated reason applies only to the one current-tenant line whose source is still bound.
  // Old generic failures, stale/foreign rows, and untrusted source strings cannot become this observation.
  if(!last.ok&&last.action==="get_inventory_coverage"&&last.code==="INVALID_DUPLICATE_INVENTORY_LINE_ID"&&target.length===1&&target[0]===r.id&&physical&&original.version===m.version){
   add("TOOL_HISTORY","INPUT_FAILURE","DUPLICATE_INVENTORY_LINE_ID",hash(JSON.stringify([active.id,active.version,m.revision,r.id,last.action,last.code])));
  }
  if(literal&&original.version===m.version){add("REQUEST","QUANTITY",Number(literal[1].replace(/,/g,"")),hash(JSON.stringify([m.version,anchor,literal[0]])));const unit=literal[2].toUpperCase();if(unit!=="MTR")add("REQUEST","UNIT",unit,hash(JSON.stringify([m.version,anchor,literal[0]])));}
  if(r.quantity!==null&&Number.isFinite(r.quantity))add("EXTRACTION","QUANTITY",Number(r.quantity),m.version);
  const stock=parseJson<{sourceVersion?:string;coverage?:{status?:string;fromStock?:number|null;checkedAt?:string}}>(r.matchedStockJson??null,{});
  if(stock.sourceVersion===m.version&&stock.coverage?.checkedAt){const version=hash(JSON.stringify([r.id,stock.coverage]));const status=stock.coverage.status??"";
   add("INVENTORY","STATUS",/COVERED/.test(status)?"AVAILABLE":/PARTIAL/.test(status)?"PARTIAL":/SHORT/.test(status)?"UNAVAILABLE":"UNKNOWN",version);
   if(/COVERED|PARTIAL|SHORT/.test(status)&&typeof stock.coverage.fromStock==="number")add("INVENTORY","QUANTITY",stock.coverage.fromStock,version);}
  const attempts=m.history.filter(h=>h.event===last.event&&h.action===last.action).length;
  add("TOOL_HISTORY","ATTEMPT_COUNT",attempts,hash(JSON.stringify([last.event,last.version,last.action,last.code,m.revision])));
  if(active.lane==="supplier"){const event=await tx.sourcingMessage.findFirst({where:{organizationId:sc.tenant,enquiryId:sc.enquiry,id:active.id},select:{threadId:true}});
   const offer=event?.threadId&&await tx.sourcingOfferVersion.findFirst({where:{organizationId:sc.tenant,enquiryId:sc.enquiry,enquiryItemId:r.id,threadId:event.threadId,status:"VALID"},orderBy:{version:"desc"},select:{id:true,version:true,unitPrice:true,currency:true,leadTimeDays:true}});
   if(offer){const v=hash(JSON.stringify([active.version,offer.id,offer.version]));if(offer.unitPrice!=null)add("OFFER","UNIT_PRICE",Number(offer.unitPrice),v);if(offer.leadTimeDays!=null)add("OFFER","LEAD_DAYS",offer.leadTimeDays,v);if(offer.currency&&["AED","USD","EUR","GBP","INR","SAR","OMR","QAR","BHD","KWD"].includes(offer.currency))add("OFFER","CURRENCY",offer.currency,v);}
  }
  const candidates=await tx.sourcingCandidateEvidence.count({where:{organizationId:sc.tenant,enquiryId:sc.enquiry,enquiryItemId:r.id,qualified:true}});
  add("SOURCING","CANDIDATE_COUNT",candidates,hash(JSON.stringify([r.id,m.revision,candidates])));
  sets.set(entity,{ids,line:r.id});
 }
 
 const options:{id:string;event:string;version:string;tool:string;code:string;line:string|null;observationIds:string[]}[]=[];
 const names:Record<string,string>={read_request:"RECHECK_SOURCE",get_inventory_coverage:"RECHECK_INVENTORY",research_supplier_candidates:"RESEARCH_ALTERNATIVE",read_supplier_reply:"RECHECK_OFFER_TERMS",read_customer_acceptance:"RECHECK_SOURCE",inspect_supplier_shortlist:"RECHECK_CONTACT_EVIDENCE"};
 for(const {ids,line} of [...sets.values()].slice(0,2))for(const op of f.operations){const e=f.events.find(x=>x.id===op.eventId),code=names[op.spec.name];if(!e||e.id!==active.id||!code||op.effect==="outbound"||options.length>=12)continue;
  const id="a"+hash(JSON.stringify([sc.tenant,sc.enquiry,m.revision,e.id,e.version,line,op.spec.name])).slice(0,16);
  options.push({id,event:e.id,version:e.version,tool:e.lane+"_"+op.spec.name,code,line,observationIds:ids.slice(0,8)});}
 const snapshotVersion=hash(JSON.stringify([sc.tenant,sc.enquiry,m.revision,active,observations,options]));
 const candidates:GovernorCandidate[]=options.map(x=>({id:x.id,code:x.code,snapshotVersion,observationIds:x.observationIds}));
 return {snapshotVersion,trigger,observations,candidates,options};
}
