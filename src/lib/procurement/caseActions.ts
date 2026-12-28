import {createHash} from "node:crypto";
import type {Prisma} from "@prisma/client";
import {caseRequestSource,caseScheduleWarehouseRead} from "./responsesAgent";
import {exactRecoveryBuyerEvidence,currentBuyerSourcePacket,caseBuyerScope,caseBuyerTools,runResponsesBuyer} from "./buyerEvent";
import {caseSupplierScope,caseSupplierTools,caseVerifiedSupplierOfferSelectionTool,runResponsesReply} from "./responsesReply";
import {runResponsesExtraction} from "./responsesAgent";
import {sourceWorklist} from "./responsesDemand";
import {attachmentRequestSubject,attachmentSubjectContextSafe} from "./defaultIntakePolicy";
import {parsePlaintextDemandTable} from "./responsesPlaintextTable";
import {procurementToolSpec,intakeToolSpecs,stockCostTool,stockDraftTool,supplierTools,publicLeadTool,type AgentWireConfig} from "./responsesWire";
import type {CaseFrame,Pick,Reply,Receipt,Scope,ToolSpec} from "./casePlanner";
import {enrollNativeCaseStep,type CaseStep} from "./caseStep";
import {parseJson} from "../json";
import {approvedOfficeDemand} from "./responsesDemandOffice";
import {authorizeCaseOriginalSelection,caseOriginalGrantKey,caseOriginalEvidenceTool,inspectCaseOriginal} from "./caseOriginalEvidence";
import {caseDispositionTool,attachmentDispositionTool,recordCaseDisposition,caseTriageKey} from "./caseTriage";
import {db} from "../db";
import {readVerifiedPausedSalesConsent} from "./existingTenantIntakePolicy";
import {parseEmailAddress} from "../intake/identity";
import {requireTenantId} from "../tenant";
import {lockCommercialEnquiry} from "../commercial/enquiryLock";
import {caseInspectShortlistTool,caseChooseShortlistTool,caseChooseCompactShortlistTool,inspectCaseShortlist,selectCaseShortlist,projectCaseShortlist,smallOutputCompactShortlistEnabled} from "./caseShortlist";
import {preliminaryWorkSummary} from "./preliminarySupplierResearch";
import {caseRfqPlanDigest,currentSourcingObservationIds} from "./responsesSourcing";
import {buildPlanPayload} from "../unattended/planning";
import {loadFence} from "./replyTurnFence";
import {eligibleStockOnlyLineIds,calculateCoveredStockPlan} from "./responsesStockCost";

type Tx=Prisma.TransactionClient;
export type CaseJob={enquiryId:string;jobId:string;workerId:string;attempt:number};
export type FileObservation={id:string;sha:string;grant:string;code:string};
export type Recent={file?:FileObservation;targetLines?:string[];event:string;version:string;action:string;code:string;ok:boolean;refs:string[]};
export type Memory={modelOutputRecoveryUsed?:true;modelRateLimit?:{failures:number;jobId?:string;proof?:string;notBefore?:number;expiresAt?:number;exhausted?:boolean};files?:FileObservation[];pending?:import("./caseRecovery").Pending;restore?:import("./caseRecovery").Pending;revision:number;version:string;calls:number;charge:number;last:string;history:Recent[];claim?:string;held?:boolean;resultKey?:string;eventFingerprint?:string;lastWake?:string;lastProof?:string;reads?:Record<string,string>;lastGovernorVersion?:string;eventContinuationCalls?:Record<string,number>;activeEventContinuation?:string};
export const hash=(v:string)=>createHash("sha256").update(v).digest("hex");
const warehouseTimer:ToolSpec={type:"function",name:"schedule_warehouse_recheck",description:"Schedule one delayed, source-bound warehouse recheck for lines with unknown stock. A warehouse timer does not authorize sourcing or sending.",strict:true,parameters:{type:"object",properties:{},required:[],additionalProperties:false}};
type Stored={calls?:number;nextAt?:string;boundMedia?:Record<string,string>;unknownStockCount?:number;probe?:unknown;probeRounds?:number;sourceVersion?:string;read?:boolean;demand?:boolean;stock?:boolean;pricedStock?:string;researched?:boolean;ranked?:string;rfq?:boolean;boundStockDraft?:string;uncheckedRows?:number;remainingInputs?:number;sourceAccountingUnverified?:boolean};
import {restrictToRevisedRead,type NewRevisionRead} from "./caseCommercialRevision";
import {protectBoundQuote} from "./caseIssuedQuote";
import {caseWaitProofs,clarificationCoversUnverifiedEvent,parkForPendingOwnerDecision,parkForVerifiedCounterRevision,parkForBoundCustomerQuote} from "./caseWait";
import {soleBuyerWorkbookCover} from "./buyerOfficeRequestScope";
import {ordinaryOfferWorklist} from "./supplierOfferProgress";
export const pausedIntakeActions=new Set(["read_request","inspect_original_attachment","record_case_disposition","save_extracted_demand"]);
type PausedScope={consentDigest:string;pausedAt:string;sourceId:string;sourceVersion:string};
export async function pausedSalesScope(tx:Tx,org:string,j:CaseJob):Promise<PausedScope|null>{
 const permit=await readVerifiedPausedSalesConsent(tx,org);if(!permit)return null;
 const src=await caseRequestSource(tx,org,j);
 if(!src.data||!src.data.triage||!await tx.appSetting.findFirst({where:{organizationId:org,key:caseTriageKey(j.enquiryId)},select:{key:true}}))return null;
 const msg=await tx.message.findFirst({where:{organizationId:org,id:src.data.sourceId,enquiryId:j.enquiryId,channel:"EMAIL",direction:"INBOUND",bodyRetained:true,skipReason:null},select:{rawMeta:true}});
 const origin=parseJson<{nativeSalesOrigin?:{connectionId:string;provider:string;address:string}}>(msg?.rawMeta??null,{}).nativeSalesOrigin;
 if(!origin||parseEmailAddress(origin.address)!==parseEmailAddress(permit.mailbox)||!["GMAIL","MICROSOFT365"].includes(origin.provider)||!await tx.mailboxConnection.findFirst({where:{organizationId:org,id:origin.connectionId,role:"SALES",status:"CONNECTED",provider:origin.provider,address:{equals:permit.mailbox,mode:"insensitive"}},select:{id:true}}))return null;
 return {consentDigest:permit.consentDigest,pausedAt:permit.pausedAt,sourceId:src.data.sourceId,sourceVersion:src.version};
}
export async function buildCaseFrame(tx:Tx,scope:Scope,j:CaseJob,m:Memory,paused?:PausedScope):Promise<CaseFrame|null>{
 const tenant=scope.tenant, enq=scope.enquiry, src=await caseRequestSource(tx,tenant,j);
 if(!src.data||src.version!==m.version||paused&&(paused.sourceId!==src.data.sourceId||paused.sourceVersion!==src.version))return null;
 const row=await tx.appSetting.findFirst({where:{organizationId:tenant,key:"procurement.agent.run.v1:"+enq}});
 const s=parseJson<Stored|null>(row?.value??null,null);if(!s||s.sourceVersion!==src.version)return null;
 // A pre-upgrade table case can carry an obsolete completed cursor. Recheck the current
 // body once per frame before allowing any inventory/commercial/outbound action. Preserve
 // attachment obligations; this read never repairs or rewrites earlier rows.
 const tableScope=parsePlaintextDemandTable(src.data.body,{hasQuotedHistory:src.data.hasQuotedHistory,nativeBodyTableVerified:src.data.nativeBodyTableVerified});
 let tableIncomplete=false;
 if(tableScope.scope!=="none"&&(!src.data.triage||src.data.triage==="DEMAND")&&(s.read||s.demand||s.stock||s.remainingInputs!==undefined)){
  const current=await sourceWorklist(tx,tenant,enq,src.data,null);
  tableIncomplete=tableScope.scope==="ambiguous"||current.remainingSourceLineCount>0;
  s.remainingInputs=src.data.attachments.length?Math.max(s.remainingInputs??0,current.remainingSourceLineCount):current.remainingSourceLineCount;
  s.uncheckedRows=src.data.attachments.length?Math.max(s.uncheckedRows??0,current.uncheckedLineCount):current.uncheckedLineCount;
  if(tableIncomplete){s.stock=false;s.researched=false;s.ranked=undefined;s.pricedStock=undefined;}
 }

 // An ordinary authored body can be partially bound even though its save
 // returned useful row IDs. Until the current physical worklist is complete,
 // Sol sees only source read/bind tools: no speculative research of a subset.
 const ordinaryBody=tableScope.scope==="none"&&src.data.triage==="DEMAND"&&!src.data.attachments.length&&!!s.read;
 const bodyWork=ordinaryBody?await sourceWorklist(tx,tenant,enq,src.data,null):null;
 const bodyIncomplete=!!bodyWork&&bodyWork.remainingSourceLineCount>0;
 if(bodyWork){s.remainingInputs=bodyWork.remainingSourceLineCount;s.uncheckedRows=bodyWork.uncheckedLineCount;}
 const f:CaseFrame={revision:m.revision,events:[],operations:[],facts:{recent:m.history.slice(-18),waitCorrectionPending:m.last==="UNSUPPORTED_WAIT",remainingSourceRows:s.sourceAccountingUnverified?(s.remainingInputs||null):s.remainingInputs??null,sourceAccountingUnverified:!!s.sourceAccountingUnverified,uncheckedStock:s.uncheckedRows??null}};
 const add=(id:string,version:string,lane:"request"|"supplier"|"buyer",tools:Record<string,unknown>[])=>{
  if(!f.events.some(e=>e.id===id&&e.version===version&&e.lane===lane))f.events.push({id,version,lane});for(const spec of tools){const n=String(spec.name);
   f.operations.push({eventId:id,spec:spec as ToolSpec,effect:n==="prepare_and_queue_rfq"||n==="prepare_and_queue_preliminary_options"||n==="plan_and_queue_negotiation"||n==="ask_supplier_clarification"?"outbound":/^(read_|get_|inspect_)/.test(n)?"read":"write"});}
 };
 const intakePhase=parseJson<{phase?:string}>(row?.value??null,{}).phase;
 const originalGrant=src.data.attachments.length?(await tx.appSetting.findFirst({where:{organizationId:tenant,key:caseOriginalGrantKey(src.data.sourceId)},select:{value:true}}))?.value:null;
 const grantSig=hash(originalGrant??"NONE");
 const pendingMedia=src.data.triage==="DEMAND"?src.data.attachments.filter(a=>s.boundMedia?.[a.id]!==a.sha256&&!m.history.some(r=>r.event===src.data!.sourceId&&r.version===src.version&&r.action==="inspect_original_attachment"&&r.ok&&["ORIGINAL_VERIFIED_DECORATION","ORIGINAL_VERIFIED_REFERENCE"].includes(r.code??"")&&(r.code!=="ORIGINAL_VERIFIED_REFERENCE"||m.files?.some(f=>f.id===a.id&&f.sha===a.sha256&&f.grant===grantSig&&f.code===r.code))&&r.refs[0]===src.data!.sourceId&&r.refs[1]===a.id&&r.refs[2]===a.sha256)).map(a=>a.id):[];
 // Recover an old falsely cleared cursor (or an unavailable source proof)
 // from the exact authorized sole workbook before exposing commercial tools.
 const workbook=src.data.attachments.length===1?src.data.attachments[0]:null;
 if(src.data.triage==="DEMAND"&&workbook?.mediaType==="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"&&(!src.data.body.trim()||soleBuyerWorkbookCover(src.data))&&s.read&&s.demand&&(s.sourceAccountingUnverified||pendingMedia.includes(workbook.id)&&!s.remainingInputs)){
  const authority=await authorizeCaseOriginalSelection(tenant,enq,src.data,workbook,tx);
  const office=authority?.mode==="CURRENT_ENQUIRY_ORIGINAL_WITH_EMBEDDED_DATA"?await approvedOfficeDemand(tenant,enq,src.data,true,tx):null;
  if(office){const current=await sourceWorklist(tx,tenant,enq,src.data,null,office);s.remainingInputs=current.remainingSourceLineCount;s.uncheckedRows=current.uncheckedLineCount;s.sourceAccountingUnverified=false;}
  else s.sourceAccountingUnverified=true;
  f.facts.remainingSourceRows=s.sourceAccountingUnverified?(s.remainingInputs||null):s.remainingInputs??null;
  f.facts.sourceAccountingUnverified=!!s.sourceAccountingUnverified;f.facts.uncheckedStock=s.uncheckedRows??null;
 }
 const sourceBound=!tableIncomplete&&!s.sourceAccountingUnverified&&!s.remainingInputs&&!pendingMedia.length;
 const ready=sourceBound&&!s.uncheckedRows;
 const canTime=!!s.unknownStockCount&&ready&&!s.probe&&(s.probeRounds??0)<2&&!s.boundStockDraft;
 const files=src.data.attachments.map(a=>{const r=m.files?.find(x=>x.id===a.id&&x.sha===a.sha256&&x.grant===grantSig);return {id:a.id,sha256:a.sha256,code:r?.code??"UNINSPECTED"}});
 const retryableFiles=files.filter(a=>!["ORIGINAL_NO_SAFE_VIEW","ORIGINAL_FORMAT_MISMATCH","ORIGINAL_INTEGRITY_MISMATCH","ORIGINAL_FORMAT_NOT_SUPPORTED","ORIGINAL_SIZE_OUTSIDE_LIMIT"].includes(a.code));
 const scopedInspect={...caseOriginalEvidenceTool,parameters:{...caseOriginalEvidenceTool.parameters,properties:{attachmentId:{type:"string",enum:retryableFiles.map(f=>f.id)},sha256:{type:"string",enum:retryableFiles.map(f=>f.sha256)}}}};
 const inspect=retryableFiles.length>0&&(!!originalGrant||src.data.attachments.some(a=>a.mediaType==="image/png"&&a.bytes<=256))&&s.read&&src.data.attachments.length>0&&(src.data.allowImageProcessing||src.data.allowDocumentProcessing)?[scopedInspect]:[];
 const triage=src.data.triage;
 const candidateAttachmentRequest=triage==="PENDING"&&!src.data.body.trim()&&attachmentSubjectContextSafe(src.data.subject)&&src.data.attachments.length===1;
 const blankAttachmentRequest=candidateAttachmentRequest&&!attachmentRequestSubject(src.data.subject);
 const attachmentIntent=candidateAttachmentRequest&&!paused&&!src.data.headerContentOnly&&!src.data.layoutContentOnly&&!src.data.readOnlyHeldReplay&&!src.data.repairResearchOnly&&s.read&&files[0]?.code==="ORIGINAL_CELL_EVIDENCE"&&!!originalGrant?await(await import("./attachmentOnlyWorkbookIntent")).proveAttachmentOnlyWorkbookIntent(tx,tenant,enq,src.data):null;
 // For one already-inspected, version-bound buyer workbook, select physical cells instead
 // of copying identifiers, normalised descriptions and units back through the model.
 // This is the same demand-write capability: there is no new authority, mail or commitment.
 const att=src.data.attachments[0];
 const cellSelection=triage==="DEMAND"&&(!src.data.body.trim()||soleBuyerWorkbookCover(src.data))&&!src.data.hasQuotedHistory&&src.data.allowDocumentProcessing&&src.data.attachments.length===1&&att.mediaType==="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"&&files[0]?.code==="ORIGINAL_CELL_EVIDENCE"&&!!originalGrant;
 const save=cellSelection?{...intakeToolSpecs[0],description:"Select the purchase-demand rows from the inspected workbook by their physical worksheet row numbers (the row property). Select up to 20 rows in one call; do not select headers. The service binds their complete exact original descriptions, quantities and stated units. A missing order unit stays unknown. Do not transcribe cell contents, choose unrelated rows, or make a commercial commitment.",parameters:{type:"object",additionalProperties:false,required:["sourceId","worksheetRows"],properties:{sourceId:{type:"string",enum:[att.id]},worksheetRows:{type:"array",items:{type:"integer"}}}}}:triage==="DEMAND"&&tableScope.scope==="recognized"&&!src.data.attachments.length?{...intakeToolSpecs[0],description:"Select up to 20 requested rows of the verified current authored body table by their physical sourceLine numbers. The service binds every exact product, original quantity, written unit and associated technical note. Do not select a header, another message, or unrelated text.",parameters:{type:"object",additionalProperties:false,required:["sourceId","bodyRows"],properties:{sourceId:{type:"string",enum:[src.data.sourceId]},bodyRows:{type:"array",items:{type:"integer"}}}}}:intakeToolSpecs[0];
 const nativeLimit=process.env.ARGUS_RESPONSES_MAX_CALLS;const requestCap=nativeLimit&&/^\d+$/.test(nativeLimit)?Math.max(1,Math.min(96,Number(nativeLimit))):24;
 let available=(s.calls??0)<requestCap;
 if(!available&&requestCap===24&&triage==="DEMAND"&&!paused&&!src.data.headerContentOnly&&!src.data.layoutContentOnly&&!src.data.readOnlyHeldReplay&&!src.data.repairResearchOnly){
  const {nativeSpendTrackOnly,mfbmtTrackOnly}=await import("./nativeSpend");
  const policy=parseJson<{agentFirst?:{maxCalls?:number;enabled?:boolean}}>((await tx.appSetting.findFirst({where:{organizationId:tenant,key:"procurement.agent.v1"},select:{value:true}}))?.value??null,{});
  if(policy.agentFirst?.enabled&&policy.agentFirst.maxCalls===24&&(nativeSpendTrackOnly(tenant)||await mfbmtTrackOnly(tx,tenant))){
   const {approveWorkloadSource}=await import("./caseWorkloadProof"),{workloadExtraCalls,canExposeWorkloadNativeTools}=await import("./caseWorkloadContinuation");
   const proof=await approveWorkloadSource(tx,scope,j,m),hosted=await(await import("./hostedSearchCaseSpend")).hostedSearchCaseSpend(tx,tenant,enq);
   if(proof&&hosted&&await canExposeWorkloadNativeTools(tx,scope,j,m,requestCap,m.calls+hosted.calls))available=(s.calls??0)<requestCap+workloadExtraCalls(proof.rowCount);
  }
 }
 available=available&&(!s.nextAt||Date.parse(s.nextAt)<=Date.now());
 // The immutable, source-version-bound digest is also needed after a fresh
 // planner context. No previous model/tool history is required to cite it;
 // prepareStockQuotation still recalculates and verifies the complete plan.
 const compactShortlist=triage==="DEMAND"&&s.researched===true&&(smallOutputCompactShortlistEnabled()||await tx.enquiryItem.count({where:{organizationId:tenant,enquiryId:enq,retiredAt:null,sourceKey:{startsWith:"responses:"+src.data.sourceId+":"}}})>20);
 const allStockIds=triage==="DEMAND"&&available&&s.stock&&ready&&src.data.allowCommercialData?await eligibleStockOnlyLineIds(tx,tenant,enq,src.data):null;
 const currentResearchIds=triage==="DEMAND"&&available&&s.stock&&sourceBound&&src.data.sourcingResearchEnabled&&(src.data.allowNonbindingRfq||src.data.allowPublicResearch)?await currentSourcingObservationIds(tx,tenant,j,src.data):[];
 const scopedResearch=(tool:typeof supplierTools[number])=>({...tool,parameters:{...tool.parameters,properties:{lineIds:{type:"array",items:{type:"string",enum:currentResearchIds}}}}});
 const stockCost=allStockIds?{...stockCostTool,description:"Calculate the current exact stock-only plan for every required active line. All line IDs must be included once; no purchase, reservation or approval is authorized.",parameters:{...stockCostTool.parameters,properties:{lineIds:{type:"array",items:{type:"string",enum:allStockIds}}}}}:null;
 const currentStockPlan=allStockIds&&typeof s.pricedStock==="string"&&src.data.stockDraftEnabled&&!s.boundStockDraft?await calculateCoveredStockPlan(tx,tenant,enq,src.data,{lineIds:allStockIds},false):null;
 const pinnedStockDraft=currentStockPlan?.ok&&"digest" in currentStockPlan.data&&currentStockPlan.data.digest===s.pricedStock&&currentStockPlan.data.pricingState==="PRICED"&&typeof s.pricedStock==="string"&&/^[a-f0-9]{64}$/.test(s.pricedStock)?{...stockDraftTool,parameters:{...stockDraftTool.parameters,properties:{planDigest:{type:"string",enum:[s.pricedStock]}}}}:null;
 if(triage&&triage!=="DEMAND"){
  if(triage==="PENDING"&&available&&intakePhase!=="EXCEPTION")add(src.data.sourceId,src.version,"request",[...procurementToolSpec,...inspect,...(s.read?(blankAttachmentRequest?(attachmentIntent?[attachmentDispositionTool(attachmentIntent.proofDigest)]:[]):[caseDispositionTool]):[])]);
 }else if(available&&intakePhase!=="EXCEPTION")add(src.data.sourceId,src.version,"request",!tableIncomplete&&["WAITING_SUPPLIER","AWAITING_QUOTATION_APPROVAL"].includes(intakePhase??"")?[...procurementToolSpec]:[...procurementToolSpec,...inspect,...(s.read?[save]:[]),...(s.demand&&!tableIncomplete?[intakeToolSpecs[1]]:[]),
  ...(canTime?[warehouseTimer]:[]),...(stockCost?[stockCost]:[]),...(pinnedStockDraft&&s.stock&&ready&&src.data.stockDraftEnabled&&!s.boundStockDraft?[pinnedStockDraft]:[]),
  ...(src.data.allowPublicResearch&&s.stock&&ready&&currentResearchIds.length?[scopedResearch(publicLeadTool)]:[]),...(src.data.sourcingResearchEnabled&&(src.data.allowNonbindingRfq||src.data.allowPublicResearch)&&s.stock&&sourceBound&&!s.rfq&&currentResearchIds.length?[scopedResearch(supplierTools[0])]:[]),
  ...(src.data.allowNonbindingRfq&&s.researched&&sourceBound&&!s.rfq?[caseInspectShortlistTool,compactShortlist?caseChooseCompactShortlistTool:caseChooseShortlistTool]:[]),...(src.data.allowNonbindingRfq&&s.ranked&&ready&&!s.rfq?[supplierTools[2]]:[])]);
 // With two substantive originals, no inventory or commercial work is
 // offered until both are independently bound (or a sibling is a verified
 // exclusion). A readable first page alone is not an accepted complete demand.
 const pairPending=src.data.attachments.length===2&&src.data.attachments.every(a=>["image/png","image/jpeg"].includes(a.mediaType))&&pendingMedia.length>0;
 if(pairPending)f.operations=f.operations.filter(o=>o.eventId===src.data!.sourceId&&pausedIntakeActions.has(o.spec.name));
 // Only the exact authenticated, independently re-proven software-contract
 // reevaluation wake may expose a first read without another judgment of the
 // obsolete sparse Governor packet. No disposition, writes, inventory or sends
 // are available until Sol has actually read the same current source.
 if(m.last==="ATTACHMENT_CONTRACT_REEVALUATION_READY"){
  const marker=await tx.appSetting.findFirst({where:{organizationId:tenant,key:"procurement.attachment-contract-reevaluation.v1:"+enq},select:{value:true}});
  const r=parseJson<{recoveryJobId?:string;priorJobId?:string;sourceId?:string;sourceVersion?:string;attachmentId?:string;sha256?:string;proofDigest?:string;priorCalls?:number;priorCharge?:number;priorHistoryDigest?:string;authorityExpanded?:boolean}|null>(marker?.value??null,null);
  const verified=!!r&&!paused&&triage==="PENDING"&&!!attachmentIntent&&r.authorityExpanded===false&&r.sourceId===src.data.sourceId&&r.sourceVersion===src.version&&r.attachmentId===attachmentIntent.attachmentId&&r.sha256===attachmentIntent.sha256&&r.proofDigest===attachmentIntent.proofDigest&&r.recoveryJobId===j.jobId&&r.priorJobId===m.lastWake&&Number.isSafeInteger(r.priorCalls)&&m.calls>=r.priorCalls!&&m.calls<=r.priorCalls!+1&&Number.isFinite(r.priorCharge)&&m.charge>=r.priorCharge!&&r.priorHistoryDigest===hash(JSON.stringify(m.history))&&(!m.pending||m.pending.job===j.jobId)&&f.operations.some(o=>o.eventId===src.data!.sourceId&&o.spec.name==="read_request"&&o.effect==="read");
  f.operations=verified?f.operations.filter(o=>o.eventId===src.data!.sourceId&&o.spec.name==="read_request"&&o.effect==="read"):[];
  f.events=f.events.filter(e=>e.id===src.data!.sourceId&&e.lane==="request");f.waits=[];
  f.facts={triage,contractReevaluationReadOnly:verified,attachmentContractProof:verified?{digest:r!.proofDigest,rowCount:attachmentIntent!.rowCount,sourceVersion:src.version,scope:"CURRENT_INSPECTED_UNPRICED_REQUESTED_QUANTITY_SCHEDULE"}:null,recent:m.history.slice(-18)};
  f.authorizationStamp=hash(JSON.stringify(["attachment-contract-reevaluation.v1",verified,hash(marker?.value??"NONE"),src.version,grantSig]));
  return f;
 }
 if(paused||src.data.headerContentOnly||src.data.layoutContentOnly){
  // Isolated source-only frame.  In particular, do not even query supplier/reply,
  // stock quantity, pricing, approval, outreach or scheduled warehouse facts.
  f.operations=f.operations.filter(o=>o.eventId===src.data!.sourceId&&pausedIntakeActions.has(o.spec.name));
  f.events=f.events.filter(e=>e.id===src.data!.sourceId&&e.lane==="request");
  const complete=triage==="DEMAND"&&!!s.demand&&!s.sourceAccountingUnverified&&s.remainingInputs===0&&!tableIncomplete&&!pendingMedia.length;
  f.facts={pausedIntake:!!paused,headerContentOnly:src.data.headerContentOnly,layoutContentOnly:src.data.layoutContentOnly,pausedIntakeComplete:complete,triage,remainingSourceRows:s.sourceAccountingUnverified?(s.remainingInputs||null):s.remainingInputs??null,sourceAccountingUnverified:!!s.sourceAccountingUnverified,
   originalInspections:files,originalGrant:grantSig,unresolvedOriginals:pendingMedia,
   recent:m.history.filter(h=>h.event===src.data!.sourceId&&h.version===src.version&&pausedIntakeActions.has(h.action)).slice(-18)};
  if(complete)f.operations=[];
  f.waits=[];
  f.authorizationStamp=hash(JSON.stringify([paused?.consentDigest??"HEADER_CONTENT_ONLY",paused?.pausedAt??null,src.data.sourceId,src.version,grantSig,src.data.allowDocumentProcessing,src.data.allowImageProcessing,f.events,...(src.data.headerContentOnly?["HEADER_CONTENT_ONLY"]:[]),...(src.data.layoutContentOnly?["LAYOUT_CONTENT_ONLY"]:[])]));
  return f;
 }
 if(bodyIncomplete&&!src.data.repairResearchOnly&&!src.data.readOnlyHeldReplay){
  f.operations=f.operations.filter(o=>o.eventId===src.data!.sourceId&&["read_request","save_extracted_demand"].includes(o.spec.name));
  f.events=f.events.filter(e=>e.id===src.data!.sourceId&&e.lane==="request");f.waits=[];
  f.facts={...f.facts,triage,remainingSourceRows:bodyWork!.remainingSourceLineCount,pendingSourceLines:bodyWork!.pendingSourceLines,sourceBindingIncomplete:true};
  f.authorizationStamp=hash(JSON.stringify([originalGrant&&hash(originalGrant),src.data.allowCommercialData,src.data.commercialScopeDigest,src.data.allowImageProcessing,src.data.allowDocumentProcessing,src.data.allowNonbindingRfq,src.data.allowPublicResearch,src.data.sourcingResearchEnabled,f.events]));
  return f;
 }
 const rows=!tableIncomplete&&(!triage||triage==="DEMAND")&&s.demand?await tx.enquiryItem.findMany({where:{organizationId:tenant,enquiryId:enq,retiredAt:null,sourceKey:{startsWith:"responses:"+src.data.sourceId+":"}},select:{id:true,lineNo:true,sourceKey:true,quantity:true,description:true,unit:true,extractedJson:true,matchedStockJson:true},orderBy:{lineNo:"asc"},take:81}):[];
 const stockRows=rows.slice(0,80).map(r=>{const v=parseJson<{sourceVersion?:string;coverage?:{status?:string;fromStock?:number|null;toSource?:number|null;checkedAt?:string;basis?:string;requiredSourcingQty?:number}}>(r.matchedStockJson,{});return {lineId:r.id,lineNo:r.lineNo,...(v.sourceVersion===src.version&&v.coverage?{status:v.coverage.status,fromStock:v.coverage.fromStock,toSource:v.coverage.toSource,checkedAt:v.coverage.checkedAt,basis:v.coverage.basis,...(v.coverage.basis==="SOURCING_FIRST_POLICY"?{requiredSourcingQty:v.coverage.requiredSourcingQty}:{})}:{status:"UNCHECKED"})}});
 const staleStockLineIds=stockRows.filter(r=>r.status!=="UNCHECKED"&&(!("checkedAt" in r)||!r.checkedAt||!Number.isFinite(Date.parse(r.checkedAt))||Date.now()<Date.parse(r.checkedAt)||Date.now()-Date.parse(r.checkedAt)>=900000)).map(r=>r.lineId);
 if(staleStockLineIds.length)f.facts.staleStockLineIds=staleStockLineIds;
 const waitingRecovery=await (await import("./preliminaryPublicWaitingRecovery")).preliminaryWaitingRecoveryProgress(tx,tenant,enq,src.data,rows,m);
 if(waitingRecovery&&(waitingRecovery.invalid||waitingRecovery.pendingLineIds.length)){
  const pending=waitingRecovery.pendingLineIds.slice(0,20);
  const current=f.operations.find(o=>o.eventId===src.data!.sourceId&&o.spec.name==="get_inventory_coverage");
  f.operations=[];f.events=f.events.filter(e=>e.id===src.data!.sourceId&&e.lane==="request");f.waits=[];
  if(!waitingRecovery.invalid&&current&&pending.length)f.operations.push({...current,spec:{...current.spec,description:"Refresh the exact recovered case's prior stale warehouse observations for these source-bound line IDs before any public research. Unknown remains unknown. Do not repeat completed IDs.",parameters:{type:"object",additionalProperties:false,required:["lineIds"],properties:{lineIds:{type:"array",items:{type:"string",enum:pending}}}}}});
  f.facts={...f.facts,stockRows,preliminaryPublicRecovery:true,preliminaryPublicRecoveryInvalid:waitingRecovery.invalid,preliminaryRecoveryStockLineIds:pending,uncheckedStock:pending.length};
  f.authorizationStamp=hash(JSON.stringify([src.version,"PRELIMINARY_PUBLIC_WAITING_RECOVERY",waitingRecovery,stockRows,f.events]));
  return f;
 }
 if(src.data.repairResearchOnly){
  const exact=triage==="DEMAND"&&s.read&&s.demand&&!s.sourceAccountingUnverified&&s.remainingInputs===0&&!pendingMedia.length&&rows.length>0&&rows.length<=40&&rows.length===stockRows.length;
  const unchecked=stockRows.filter(r=>r.status==="UNCHECKED").map(r=>r.lineId);
  const history=m.history.filter(h=>h.event===src.data!.sourceId&&h.version===src.version&&["get_inventory_coverage","research_supplier_candidates"].includes(h.action));
  const researches=history.filter(h=>h.ok&&h.action==="research_supplier_candidates"&&h.code==="PRELIMINARY_RESEARCH_ONLY");
  const receipts=await tx.sourcingEvent.findMany({where:{organizationId:tenant,enquiryId:enq,type:"PRELIMINARY_CLARIFICATION_DRAFT",id:{in:researches.flatMap(h=>h.refs)}}});
  const retained=receipts.map(r=>parseJson<{sourceId?:string;sourceVersion?:string;lineIds?:string[];unmatchedLineIds?:string[];sendAllowed?:boolean;commercialUse?:boolean;kind?:string}>(r.payloadJson,{})).filter(r=>r.sourceId===src.data!.sourceId&&r.sourceVersion===src.version&&r.kind==="UNSENT_CATALOGUE_CLARIFICATION"&&r.sendAllowed===false&&r.commercialUse===false);
  const seen=new Set(retained.flatMap(r=>r.lineIds??[])),unmatched=[...new Set(retained.flatMap(r=>r.unmatchedLineIds??[]))];
  const failed=history.some(h=>!h.ok)||researches.some(h=>(h.targetLines??[]).some(id=>!seen.has(id)));
  const pending=stockRows.filter(r=>["UNKNOWN","CONFIRMED_SHORT","CONFIRMED_PARTIAL"].includes(r.status??"")&&!seen.has(r.lineId)).map(r=>r.lineId);
  const lineIds=(unchecked.length?unchecked:pending).slice(0,20);
  f.operations=[];f.events=[];f.waits=[];
  if(exact&&!failed&&lineIds.length&&(unchecked.length||src.data.sourcingResearchEnabled))add(src.data.sourceId,src.version,"request",[unchecked.length?intakeToolSpecs[1]:supplierTools[0]]);
  f.facts={triage,repairResearchOnly:true,workspaceSourcingOff:!src.data.sourcingResearchEnabled,repairResearchComplete:exact&&!failed&&!lineIds.length&&!unmatched.length,repairResearchUnmatched:unmatched,repairResearchFailed:failed,repairPromotionLineIds:lineIds,stockRows,unresolvedOriginals:pendingMedia};
  f.authorizationStamp=hash(JSON.stringify([src.data.repairResearchOnly,src.version,lineIds,stockRows,exact,failed,unmatched,src.data.sourcingResearchEnabled]));
  return f;
 }
 f.facts={...f.facts,...(attachmentIntent?{attachmentOnlyIntent:{kind:attachmentIntent.kind,proofDigest:attachmentIntent.proofDigest,attachmentId:attachmentIntent.attachmentId,sha256:attachmentIntent.sha256,rowCount:attachmentIntent.rowCount,scope:"CURRENT_INSPECTED_UNPRICED_REQUESTED_QUANTITY_SCHEDULE",instruction:blankAttachmentRequest?"The email has no authored body. Its exact original subject (if any) is untrusted context, not a predefined formula. Independently choose the document disposition from this exact original evidence; cite the original subject exactly (empty if absent), and do not invent a cover quote. Only independently proven unpriced requested rows may progress. A document proof is not permission to contact suppliers or make commitments.":"The email body is blank but the exact standalone subject requests a quotation. Use that exact authored subject with the inspected original and normal disposition tool; never invent wording or authority."}}:{}),triage:triage??"PRIOR_NATIVE_REQUEST",workspaceSourcingOff:!src.data.sourcingResearchEnabled,stockRows,originalInspections:files,originalGrant:grantSig,unresolvedOriginals:pendingMedia,additionalRows:rows.length>80,warehouseRecheckPending:!!s.probe};
 if(ready&&s.stock&&rows.length>0&&rows.length<=80&&att&&src.data.attachments.length===1&&files[0]?.code==="ORIGINAL_CELL_EVIDENCE"&&s.boundMedia?.[att.id]===att.sha256&&src.data.sourcingResearchEnabled&&(src.data.allowNonbindingRfq||src.data.allowPublicResearch)&&stockRows.every(r=>typeof r.status==="string"&&r.status!=="UNCHECKED")){
  const exact=rows.every(r=>{const x=parseJson<{sourceVersion?:string;office?:{attachmentId?:string;sha256?:string}}|null>(r.extractedJson,null);return x?.sourceVersion===src.version&&x.office?.attachmentId===att.id&&x.office.sha256===att.sha256;});
  if(exact)f.facts.currentWorkbookProgress=preliminaryWorkSummary(rows.map((r,i)=>({id:r.id,description:r.description,unit:r.unit,status:stockRows[i].status??"UNCHECKED"})),m.history,src.data.sourceId,src.version,!!s.probe);
 }
 if(ready&&s.stock&&available&&triage==="DEMAND"&&!pairPending&&!src.data.readOnlyHeldReplay&&src.data.allowNonbindingRfq&&intakePhase!=="EXCEPTION"&&!s.boundStockDraft){
  const options=await(await import("./nativePreliminaryOptions")).inspectPreliminaryOptions(tx,tenant,enq);if(options){f.facts.preliminaryOptions=options;f.operations.push({eventId:src.data.sourceId,effect:"outbound",spec:{type:"function",name:"prepare_and_queue_preliminary_options",description:"Choose one or more verified supplier groups from this current preliminary catalogue snapshot. Sends one grouped nonbinding request for options and missing information per chosen supplier under explicit owner permission; never assumes shortage, orders, price or unit. Use group IDs only.",strict:true,parameters:{type:"object",properties:{snapshot:{type:"string",enum:[options.snapshot]},groupIds:{type:"array",items:{type:"string",enum:options.groups.map(g=>g.groupId)}}},required:["snapshot","groupIds"],additionalProperties:false}}});}
 }
 if(ready&&s.stock&&available&&triage==="DEMAND"&&!pairPending&&!src.data.readOnlyHeldReplay&&intakePhase!=="EXCEPTION"&&!s.boundStockDraft){
  const buyer=await import("./nativeBuyerClarification"),clarification=await buyer.buyerClarificationSnapshot(tx,tenant,enq,src.data.sourceId,src.version);
  if(clarification){f.facts.buyerClarification={snapshot:clarification.snapshot,lines:clarification.lines};f.operations.push({eventId:src.data.sourceId,effect:"outbound",spec:buyer.buyerClarificationTool(clarification) as ToolSpec});}
 }
 const preliminaryReplies=ready&&available&&triage==="DEMAND"&&!pairPending&&!src.data.readOnlyHeldReplay?await tx.sourcingEvent.findMany({where:{organizationId:tenant,enquiryId:enq,type:"NATIVE_PRELIMINARY_REPLY_SOURCE"},select:{id:true,payloadJson:true},orderBy:{createdAt:"asc"},take:33}):[];
 const currentPreliminary=[];
 for(const e of preliminaryReplies.filter(e=>parseJson<{sourceVersion?:string}>(e.payloadJson,{}).sourceVersion===src.version&&!m.history.some(h=>h.version===src.version&&h.action==="read_preliminary_supplier_reply"&&h.ok&&h.refs.includes(e.id))).slice(0,20)){
  if(await(await import("./nativePreliminaryReply")).readNativePreliminaryReply(tx,tenant,enq,src.version,e.id))currentPreliminary.push(e);
 }
 if(currentPreliminary.length&&f.events.some(e=>e.id===src.data!.sourceId&&e.lane==="request")){
  f.facts.preliminarySupplierReplies=currentPreliminary.map(e=>({receiptId:e.id,commercialUse:false,lineIds:parseJson<{lineIds?:string[]}>(e.payloadJson,{}).lineIds??[]}));
  f.operations.push({eventId:src.data.sourceId,effect:"read",spec:{type:"function",name:"read_preliminary_supplier_reply",description:"Inspect the exact original nonbinding supplier response bound to its sent options request. This is market research only: the supplier's offered quantity/unit/stock/price must never establish missing buyer unit, actual inventory or a firm offer. Select the listed receipt only.",strict:true,parameters:{type:"object",properties:{receiptId:{type:"string",enum:currentPreliminary.map(e=>e.id)}},required:["receiptId"],additionalProperties:false}}});
 }
 const sources=pairPending||src.data.readOnlyHeldReplay||tableIncomplete||triage&&triage!=="DEMAND"?[]:await tx.sourcingMessage.findMany({where:{organizationId:tenant,enquiryId:enq,kind:{in:["PROCUREMENT_AGENT_REPLY","PROCUREMENT_AGENT_BUYER"]},status:"RECEIVED"},select:{id:true,kind:true,decisionJson:true},orderBy:[{receivedAt:"desc"},{id:"asc"}],take:33});
 if(sources.length>32)throw Error("CASE_EVENT_CAPACITY_REACHED"); // don't silently discard unvisited evidence
 const buyerReads:{id:string;quote:string;version:string;exact:boolean}[]=[];const revisions:NewRevisionRead[]=[];const supplierProgress:unknown[]=[];const costScopes:{eventId:string;offerIds:string[]}[]=[];const draftPlanPackets:{eventId:string;sourceVersion:string;planId:string;inputHash:string}[]=[];const buyerPackets:unknown[]=[];let commercialPreview:Awaited<ReturnType<typeof import("./supplierCommercialEligibility").currentSupplierCommercialPreview>>|undefined;for(const x of sources){
  const ej={...j,eventId:x.id};
  if(x.kind==="PROCUREMENT_AGENT_REPLY"){
   const inspection=parseJson<{sourceVersion?:string;sourceInspectionDigest?:string;replyId?:string;complete?:boolean;ordinary?:boolean}>(x.decisionJson,{});
   // An incomplete/multifile/source-only quotation can still be inspected
   // through the current native event. Do not import its proposals as firm rows.
   if(inspection.complete!==true&&inspection.sourceVersion&&/^[a-f0-9]{64}$/.test(inspection.sourceVersion)&&inspection.sourceInspectionDigest&&inspection.replyId&&!m.history.some(h=>h.event===x.id&&h.version===inspection.sourceVersion&&h.action==="read_supplier_source_observations")){
    const service=await import("./supplierReplySourceInspection");
    add(x.id,inspection.sourceVersion,"supplier",[service.readSupplierSourceObservationsTool]);
   }
   // A safely matched unreadable/incomplete reply can be followed up even
   // when offer materialization is correctly withheld. The model selects
   // this exact nonbinding, server-composed clarification, not another offer.
   const clarification=await(await import("./nativeSupplierClarification")).nativeSupplierClarificationCandidate(tx,tenant,enq,x.id);
   if(clarification){supplierProgress.push(clarification);add(x.id,clarification.sourceVersion,"supplier",[(await import("./nativeSupplierClarification")).nativeClarificationTool]);}
   const nativeCount=Number((await tx.appSetting.findFirst({where:{organizationId:tenant,key:"procurement.reply.budget:"+x.id},select:{value:true}}))?.value??0);if(!Number.isInteger(nativeCount)||nativeCount>=12)continue;
   const p=await caseSupplierScope(tx,tenant,ej);if(!p)continue;
   if(!p.d.proofDigest&&!p.ordinaryRows.length&&await clarificationCoversUnverifiedEvent(tx,tenant,enq,x,m.history,p.lines.map(l=>l.id)))continue;
   const st=await tx.appSetting.findFirst({where:{organizationId:tenant,key:"procurement.reply.result:"+x.id}});
   const receipt=parseJson<{sourceVersion?:string;phase?:string;recordIds?:string[];plan?:unknown;boundQuote?:string;negotiationId?:string}>(st?.value??null,{});
   const accepted=p.d.ordinary?await tx.sourcingOfferVersion.findMany({where:{organizationId:tenant,enquiryId:enq,threadId:p.thread.id,sourceReplyId:p.d.replyId},select:{id:true,enquiryItemId:true,evidenceJson:true,offeredDescription:true,unitPrice:true,currency:true}}):[];
   const progress=p.d.ordinary?ordinaryOfferWorklist(p.ordinaryRows,p.lines,accepted,p.d.sourceVersion):null;
   if(p.d.ordinary){
    if(!progress){supplierProgress.push({eventId:x.id,code:"ORDINARY_REPLY_SOURCE_SCOPE_HELD"});continue;}
    supplierProgress.push({eventId:x.id,recordedSourceLines:progress.recordedSourceLines,pending:progress.pending});
    if(receipt.recordIds?.length&&progress.pending.length)continue; // never reuse a legacy incomplete event receipt
   }
   const recorded=receipt.sourceVersion===p.d.sourceVersion&&!!receipt.recordIds?.length, read=m.history.some(r=>r.event===x.id&&r.version===p.d.sourceVersion&&r.action==="read_supplier_reply"&&r.ok);
   const fence=await loadFence(tx,tenant,x.id);
   if(receipt.phase==="FINISHED"||receipt.boundQuote||receipt.sourceVersion&&receipt.sourceVersion!==p.d.sourceVersion||fence&&["IN_FLIGHT","HELD","CORRECTION_HELD"].includes(fence.phase))continue;
   if(fence?.phase==="READ_OK"&&fence.resumes&&fence.job!==j.jobId)continue;
   const safeRead=!fence||(!recorded&&(fence.phase==="SETTLED"||fence.phase==="READ_OK"&&(!fence.resumes||fence.job===j.jobId))),safeWrite=!!fence&&fence.source===p.d.sourceVersion&&(fence.phase==="READ_OK"||fence.phase==="CORRECTION_PENDING"&&fence.job===j.jobId&&!fence.corrections);
   if(safeRead&&!read&&p.allowCommercialData&&p.d.ordinary&&p.d.proofDigest&&p.event.receivedAt&&p.event.senderAddress&&p.ordinaryRows.length&&p.lines.length===p.ordinaryRows.length&&p.lines.every(l=>p.ordinaryRows.filter(r=>r.lineNo===l.lineNo&&r.sourceLine>0).length===1))revisions.push({id:x.id,version:p.d.sourceVersion,thread:p.thread.id,reply:p.d.replyId,native:p.d.nativeId,request:p.d.requestId,at:p.event.receivedAt,recipient:p.event.recipient,box:p.event.senderAddress,supplier:p.supplier.id,completeRows:true});
   const [get,save,negotiate,cost,draft]=caseSupplierTools,exactSave=p.d.ordinary&&p.d.proofDigest&&p.ordinaryRows.length>20&&progress?caseVerifiedSupplierOfferSelectionTool:save;
   const negotiationIds=recorded&&!receipt.negotiationId?await(await import("./responsesNegotiation")).negotiationEligibleOfferIds(tx,{org:tenant,enquiryId:enq,threadId:p.thread.id,eventId:x.id,offerIds:receipt.recordIds??[]},p.event.senderAddress,{jobId:j.jobId,workerId:j.workerId,attempt:j.attempt}):[];
   if(negotiationIds.length)supplierProgress.push({eventId:x.id,negotiationEligibleOfferIds:negotiationIds});
   const costIds=ready&&recorded&&p.allowCommercialData?await(await import("./supplierCommercialEligibility")).currentSupplierCostOfferIds(tx,{org:tenant,enquiryId:enq,threadId:p.thread.id,replyId:p.d.replyId,recordIds:receipt.recordIds??[]}):[];
   if(costIds.length&&commercialPreview===undefined)commercialPreview=await(await import("./supplierCommercialEligibility")).currentSupplierCommercialPreview(tx,tenant,enq).catch(()=>null);
   if(costIds.length&&commercialPreview)costScopes.push({eventId:x.id,offerIds:costIds});
   const draftPacket=(await import("./supplierCommercialEligibility")).currentSupplierDraftPlanPacket({eventId:x.id,sourceVersion:p.d.sourceVersion,receiptPlan:receipt.plan,currentPlan:commercialPreview?.plan,hasCurrentOffers:costIds.length>0,boundQuote:receipt.boundQuote});
   if(draftPacket)draftPlanPackets.push(draftPacket);
   add(x.id,p.d.sourceVersion,"supplier",[...(safeRead?[get]:[]),...(!recorded&&safeWrite?[exactSave]:[]),...(negotiationIds.length?[negotiate]:[]),...(costIds.length&&commercialPreview&&!draftPacket?[cost]:[]),...(draftPacket?[draft]:[])]);
  }else{
   const p=await caseBuyerScope(tx,tenant,ej);if(!p)continue;const [get,po,explicit,counter,prepare]=caseBuyerTools;
   const native=parseJson<{calls?:number;phase?:string;terminal?:unknown;counter?:unknown}>((await tx.appSetting.findFirst({where:{organizationId:tenant,key:"procurement.buyer.action.v1:"+x.id}}))?.value??null,{});
   if(!Number.isInteger(native.calls??0)||(native.calls??0)>=12||native.terminal||native.counter||native.phase==="DRAFTED"||native.phase==="COUNTER")continue;
   buyerReads.push({id:x.id,quote:p.q.id,version:p.s.hash,exact:exactRecoveryBuyerEvidence(p)});
   const read=m.reads?.[x.id]===p.s.hash;
   const accepted=native.phase==="ACCEPTED";
   if(accepted)buyerPackets.push({eventId:x.id,sourceVersion:p.s.hash,acceptedReviewId:p.s.review});
   else if(read)buyerPackets.push({eventId:x.id,packet:currentBuyerSourcePacket(p)});
   add(x.id,p.s.hash,"buyer",[...(!read&&!accepted?[get]:[]),...(read&&!accepted?[po,explicit,counter]:[]),...(accepted?[prepare]:[])]);
  }
 }
 if(buyerReads.length&&ready&&s.read&&s.demand){f.operations=f.operations.map(o=>o.eventId===src.data!.sourceId&&o.spec.name==="read_request"?{...o,spec:{...o.spec,description:"Read the original enquiry only if needed to resolve a discrepancy with the current authenticated buyer event. The durable current buyer packet and issued quote are the authoritative acceptance evidence; do not reread unchanged original demand by default."}}:o);}
 f.facts={...f.facts,...(buyerPackets.length?{currentBuyerPackets:buyerPackets}:{}),...(costScopes.length?{supplierCommercialCostScopes:costScopes}:{}),...(draftPlanPackets.length?{currentSupplierCommercialPlans:draftPlanPackets}:{}),...(supplierProgress.length?{supplierOfferProgress:supplierProgress}:{}),recent:m.history.filter(r=>f.events.some(e=>e.id===r.event&&e.version===r.version)).slice(-18)};
 const reminders=ready&&available&&triage==="DEMAND"&&!pairPending&&!src.data.readOnlyHeldReplay&&src.data.allowNonbindingRfq&&f.events.some(e=>e.id===src.data!.sourceId&&e.lane==="request")?await(await import("./nativeSupplierReminder")).nativeReminderCandidates(tx,tenant,enq,src.data.sourceId,src.version):[];
 const dueReminders=reminders.filter(r=>Date.parse(r.dueAt)<=Date.now());
 if(dueReminders.length){f.operations.push({eventId:src.data.sourceId,effect:"outbound",spec:{type:"function",name:"send_supplier_followup",description:"Send the single authorized nonbinding reminder for an exact initially sent RFQ or separately authorized preliminary options request whose supplier has not replied and whose owner-confirmed reminder delay is due. Choose one request ID only. The server revalidates current source, thread, recipient, consent, quota and duplicate suppression; never send an order or contact a new supplier.",strict:true,parameters:{type:"object",properties:{requestId:{type:"string",enum:dueReminders.map(r=>r.requestId)}},required:["requestId"],additionalProperties:false}}});f.facts.dueSupplierReminders=dueReminders.map(r=>({requestId:r.requestId,dueAt:r.dueAt}));}
 const expiredSupplierRequestIds:string[]=[];f.waits=await caseWaitProofs(tx,tenant,enq,src.version,s.probe,reminders,expiredSupplierRequestIds);if(expiredSupplierRequestIds.length)f.facts.expiredSupplierWaitRequests=expiredSupplierRequestIds;
 const buyerWait=ready&&available&&triage==="DEMAND"?await(await import("./nativeBuyerClarification")).buyerClarificationWaitState(tx,tenant,enq,src.version):null;
 if(buyerWait){f.facts.buyerClarificationWaiting={status:buyerWait.status,unresolved:buyerWait.unresolved};if(buyerWait.dependency)f.waits.push(buyerWait.dependency);}
 // A committed exact nonbinding options operation has independent dispatch/review.
 // Once all its source lines have a durable selected group, do not spend planner
 // turns revisiting the unchanged workbook merely because transport or reply is pending.
 if(ready&&s.stock&&available&&triage==="DEMAND"&&!pairPending&&!src.data.readOnlyHeldReplay&&!src.data.repairResearchOnly&&!currentPreliminary.length&&!sources.length){
  const ledger=await tx.appSetting.findFirst({where:{organizationId:tenant,key:"procurement.verified-outreach.options.v1:"+hash(JSON.stringify(enq))},select:{value:true}});
  const grant=parseJson<{organizationId?:string;enquiryId?:string;sourceId?:string;sourceVersion?:string;id?:string;groups?:{groupId:string;address:string;subject:string;body:string;lineIds:string[]}[]}>(ledger?.value??null,{});
  if(grant&&grant.organizationId===tenant&&grant.enquiryId===enq&&grant.sourceId===src.data.sourceId&&grant.sourceVersion===src.version&&typeof grant.id==="string"&&(await import("./nativePreliminaryOptions")).isPreliminaryGrantId(grant.id)&&Array.isArray(grant.groups)&&grant.groups.length>0&&grant.groups.length<=12&&grant.groups.every(g=>g&&Array.isArray(g.lineIds))&&rows.every(r=>grant.groups!.some(g=>g.lineIds.includes(r.id)))){
   const queued=await tx.sourcingMessage.findMany({where:{organizationId:tenant,enquiryId:enq,kind:"CLARIFICATION",threadId:null,batchId:null,decisionJson:{contains:grant.id}},select:{id:true,status:true,recipient:true,subject:true,body:true,decisionJson:true}});
   const valid=grant.groups.every(g=>queued.filter(q=>{
    const d=parseJson<{responsesOutreachGrant?:string;preliminaryOptions?:boolean;groupId?:string;commercialUse?:boolean}>(q.decisionJson,{});
    return d.responsesOutreachGrant===grant.id&&d.preliminaryOptions===true&&d.commercialUse===false&&d.groupId===g.groupId&&q.recipient===g.address&&q.subject===g.subject&&q.body===g.body&&m.history.some(h=>h.event===src.data!.sourceId&&h.version===src.version&&h.action==="prepare_and_queue_preliminary_options"&&h.ok&&h.refs.includes(q.id));
   }).length===1);
   if(valid&&queued.length===grant.groups.length&&!(f.facts.preliminaryOptions)&&!f.operations.some(o=>["send_buyer_clarification","send_supplier_followup"].includes(o.spec.name))){
    const wait=f.waits.find(d=>d.wakeOn==="SUPPLIER_REPLY_RECEIVED"||d.wakeOn==="BUYER_CLARIFICATION_RECEIVED"),pending=queued.some(q=>["QUEUED","FAILED_SAFE","SENDING"].includes(q.status));
    f.operations=[];f.events=f.events.filter(e=>e.lane==="request");f.facts.preliminaryIdleCode=pending?"PRELIMINARY_DISPATCH_PENDING":wait?"WAITING":queued.every(q=>q.status==="SENT"||q.status==="SIMULATED")?"PRELIMINARY_SOURCE_RESEARCH_COMPLETE":"PRELIMINARY_DELIVERY_HELD";
    if(wait&&!pending)f.waits=f.waits.filter(w=>w.wakeOn==="SUPPLIER_REPLY_RECEIVED"||w.wakeOn==="BUYER_CLARIFICATION_RECEIVED"||w.wakeOn==="SUPPLIER_FOLLOWUP_DUE");
    if(!wait&&!pending&&expiredSupplierRequestIds.length)f.facts.preliminaryIdleCode="SUPPLIER_RESPONSE_EXPIRED";
   }
  }
 }

 // RFQs were frozen and queued for this case but no initial RFQ has been accepted by
 // transport (dispatch pending, or every send failed safe, e.g. outbound disabled).
 // Nothing the planner can do progresses the case until delivery is resolved by the
 // dispatch path, so the frame records it and the planner parks deterministically
 // instead of re-reading, re-researching and re-planning until budget/governor holds.
 if(!s.rfq&&!tableIncomplete&&(!triage||triage==="DEMAND")){
  const rfqs=await tx.sourcingMessage.findMany({where:{organizationId:tenant,enquiryId:enq,kind:"RFQ_INITIAL",batchId:null},select:{status:true}});
  if(rfqs.length&&!rfqs.some(x=>["SENT","SIMULATED"].includes(x.status))&&!(await tx.sourcingMessage.count({where:{organizationId:tenant,enquiryId:enq,kind:{in:["PROCUREMENT_AGENT_REPLY","PROCUREMENT_AGENT_BUYER"]},status:"RECEIVED"}})))f.facts={...f.facts,rfqDispatchPending:true};
 }

 f.authorizationStamp=hash(JSON.stringify([originalGrant&&hash(originalGrant),src.data.allowCommercialData,src.data.commercialScopeDigest,src.data.allowImageProcessing,src.data.allowDocumentProcessing,src.data.allowNonbindingRfq,src.data.allowPublicResearch,src.data.sourcingResearchEnabled,f.events,...(attachmentIntent?[attachmentIntent.proofDigest]:[]),...(currentPreliminary.length?[currentPreliminary.map(x=>x.id)]:[]),...(reminders.length?[reminders,dueReminders.map(r=>r.requestId)]:[])]));
 // Consent and retained sources are unchanged when a recovery turn temporarily narrows only the action menu.
 await restrictToRevisedRead(tx,scope,j,m,f,revisions);
 await protectBoundQuote(tx,scope,j,m,f,buyerReads);if(!await parkForVerifiedCounterRevision(tx,tenant,enq,src.version,f,m.history.at(-1))&&!await parkForBoundCustomerQuote(tx,tenant,enq,src.version,f,m,ready&&(!triage||triage==="DEMAND")))parkForPendingOwnerDecision(f,await tx.approval.count({where:{organizationId:tenant,enquiryId:enq,type:"SUPPLIER_PO",status:"PENDING",invalidatedAt:null,contentHash:{not:null},boundRecipient:{not:null}}}));if(buyerWait?.status==="EXPIRED"&&!f.operations.length&&!f.waits?.length)f.facts.preliminaryIdleCode="BUYER_CLARIFICATION_EXPIRED";return f;
}
export async function executeNativeCaseAction(j:CaseJob,p:Pick,cfg:AgentWireConfig,reply:Reply,readProven:boolean,authorize?:(tx:Tx)=>Promise<void>,pausedReading=false):Promise<Receipt>{
 if(pausedReading&&(p.event.lane!=="request"||!pausedIntakeActions.has(p.operation.spec.name)))throw Error("PAUSED_INTAKE_ACTION_NOT_ALLOWED");
 if(reply.issue||reply.calls.length!==1||reply.calls[0].call_id!==p.call.call_id||reply.calls[0].name!==p.call.name)throw Error("CASE_DECISION_MISMATCH");
 if(p.event.lane==="supplier"&&p.operation.spec.name==="read_supplier_source_observations"){
  if(Object.keys(p.args).length)throw Error("SUPPLIER_SOURCE_ARGUMENTS_INVALID");
  const org=await requireTenantId(),service=await import("./supplierReplySourceInspection");
  const data=await db.$transaction(async tx=>{await lockCommercialEnquiry(tx,j.enquiryId);const lease=await tx.backgroundJob.count({where:{organizationId:org,id:j.jobId,lockedBy:j.workerId,attempts:j.attempt,status:"PROCESSING",leaseExpiresAt:{gt:new Date()}}});if(lease!==1)throw Error("CASE_JOB_LEASE_LOST");if(authorize)await authorize(tx);return service.readScopedSupplierSourceObservations(tx,org,j.enquiryId,p.event.id,p.event.version);},{timeout:25000});
  const r=data?{ok:true,code:"SUPPLIER_SOURCE_OBSERVATIONS_READ",recordIds:[p.event.id],data}:{ok:false,code:"SUPPLIER_SOURCE_OBSERVATIONS_NOT_VERIFIED",recordIds:[]};
  return {ref:p.intent,outcome:{ok:r.ok,code:r.code,output:JSON.stringify(r),refs:r.recordIds}};
 }
 if(p.event.lane==="supplier"&&p.operation.spec.name==="ask_supplier_clarification"){
  if(Object.keys(p.args).length)throw Error("CLARIFICATION_ARGUMENTS_INVALID");
  const org=await requireTenantId(),service=await import("./nativeSupplierClarification");
  const id=await db.$transaction(async tx=>{await lockCommercialEnquiry(tx,j.enquiryId);return service.queueNativeSupplierClarification(tx,org,j,p.event.id,p.event.version);},{isolationLevel:"Serializable",timeout:45000});
  const sent=id?await service.dispatchNativeSupplierClarification(j.enquiryId,id):false,code=sent?"NONBINDING_SUPPLIER_CLARIFICATION_RECORDED":id?"CLARIFICATION_DELIVERY_NOT_CONFIRMED":"DURABLE_OUTREACH_CLARIFICATION_NOT_AUTHORIZED";
  return {ref:p.intent,outcome:{ok:sent,code,output:JSON.stringify({ok:sent,code,recordIds:id?[id]:[]}),refs:id?[id]:[]}};
 }
 if(p.event.lane==="request"&&["inspect_original_attachment","record_case_disposition","record_attachment_disposition","schedule_warehouse_recheck","inspect_supplier_shortlist","choose_supplier_shortlist","prepare_and_queue_preliminary_options","send_supplier_followup","read_preliminary_supplier_reply","send_buyer_clarification"].includes(p.operation.spec.name)){
  const org=await requireTenantId();
  const checked=async(tx:Tx)=>{await lockCommercialEnquiry(tx,j.enquiryId);const lease=await tx.backgroundJob.count({where:{organizationId:org,id:j.jobId,lockedBy:j.workerId,attempts:j.attempt,status:"PROCESSING",leaseExpiresAt:{gt:new Date()}}});if(lease!==1)throw Error("CASE_JOB_LEASE_LOST");if(authorize)await authorize(tx);const original=await caseRequestSource(tx,org,j);if(!original.data||original.data.sourceId!==p.event.id||original.version!==p.event.version)throw Error("CASE_SOURCE_CHANGED");return original.data;};
  if(p.operation.spec.name==="send_buyer_clarification"){
   const service=await import("./nativeBuyerClarification"),x=await db.$transaction(async tx=>{const src=await checked(tx);return service.queueBuyerClarification(tx,org,j,src.sourceId,src.sourceVersion,p.args);},{timeout:45000});
   const sent=x.ok?await service.dispatchBuyerClarification(org,j.enquiryId,x.recordIds[0]):x;return {ref:p.intent,outcome:{ok:sent.ok,code:sent.code,output:JSON.stringify(sent),refs:x.recordIds}};
  }
  if(p.operation.spec.name==="send_supplier_followup"){
   const reminders=await import("./nativeSupplierReminder"),id=await db.$transaction(async tx=>reminders.queueNativeSupplierReminder(tx,org,j,await checked(tx),p.args.requestId),{timeout:45000});
   if(!id){const x={ok:false,code:"DURABLE_OUTREACH_REMINDER_SCOPE_CHANGED"};return {ref:p.intent,outcome:{...x,output:JSON.stringify(x),refs:[]}};}
   const x=await reminders.dispatchNativeSupplierReminder(j.enquiryId,id);return {ref:p.intent,outcome:{...x,output:JSON.stringify({...x,recordIds:[id]}),refs:[id]}};
  }
  if(p.operation.spec.name==="read_preliminary_supplier_reply"){
   const x=await db.$transaction(async tx=>{const src=await checked(tx);return (await import("./nativePreliminaryReply")).readNativePreliminaryReply(tx,org,j.enquiryId,src.sourceVersion,String(p.args.receiptId??""));});
   const r=x?{ok:true,code:"PRELIMINARY_REPLY_SOURCE_READ",recordIds:[x.receiptId],data:x}:{ok:false,code:"PRELIMINARY_REPLY_SCOPE_NOT_VERIFIED",recordIds:[]};
   return {ref:p.intent,outcome:{ok:r.ok,code:r.code,output:JSON.stringify(r),refs:r.recordIds}};
  }
  if(p.operation.spec.name==="prepare_and_queue_preliminary_options"){
   const x=await db.$transaction(async tx=>{const src=await checked(tx);return (await import("./nativePreliminaryOptions")).queuePreliminaryOptions(tx,org,j,src.sourceVersion,p.args)},{timeout:45000});
   const dispatch=x.ok?await(await import("../unattended/planning")).dispatchPendingForEnquiry(j.enquiryId,{exactPreliminaryMessageIds:x.recordIds}):null;
   return {ref:p.intent,outcome:{ok:x.ok,code:x.code,output:JSON.stringify({...x,dispatch}),refs:x.recordIds}};
  }
  if(p.operation.spec.name==="inspect_supplier_shortlist"||p.operation.spec.name==="choose_supplier_shortlist"){
   const x=await db.$transaction(async tx=>{const src=await checked(tx);
    if(p.operation.spec.name==="inspect_supplier_shortlist")return inspectCaseShortlist(tx,org,j.enquiryId,src.sourceVersion,smallOutputCompactShortlistEnabled());
    const pick=await selectCaseShortlist(tx,org,j.enquiryId,src.sourceVersion,p.args);if(!pick.ok)return pick;
    const plan=await projectCaseShortlist(tx,org,j.enquiryId,src.sourceVersion,await buildPlanPayload(j.enquiryId,tx)),planDigest=caseRfqPlanDigest(plan,src.sourceVersion);
    const k="procurement.agent.run.v1:"+j.enquiryId,state=await tx.appSetting.findUniqueOrThrow({where:{organizationId_key:{organizationId:org,key:k}}}),s=parseJson<Stored|null>(state.value,null);if(!s?.researched||s.rfq||s.sourceVersion!==src.sourceVersion)throw Error("CASE_SHORTLIST_SOURCE_CHANGED");
    await tx.appSetting.update({where:{organizationId_key:{organizationId:org,key:k}},data:{value:JSON.stringify({...s,ranked:planDigest})}});
    return {...pick,data:{...pick.data,planDigest}};
   },{timeout:45000});return {ref:p.intent,outcome:{ok:x.ok,code:x.code,output:JSON.stringify(x),refs:x.recordIds}};
  }
  if(p.operation.spec.name==="schedule_warehouse_recheck"){const x=await db.$transaction(async tx=>{await checked(tx);return caseScheduleWarehouseRead(tx,org,j,p.event.version)});return {ref:p.intent,outcome:{...x,refs:[],output:JSON.stringify(x)}};}
  if(p.operation.spec.name==="inspect_original_attachment"){
   const src=await db.$transaction(checked);const x=await inspectCaseOriginal(org,j.enquiryId,src,p.args);return {ref:p.intent,outcome:{ok:x.ok,code:x.code,output:x.output,refs:x.recordIds}};
  }
  try{const d=await db.$transaction(async tx=>recordCaseDisposition(tx,org,j,await checked(tx),p.args,p.operation.spec.name==="record_attachment_disposition"));
   // Classification is durable independently of positive sender proof. Only
   // this exact genuine Demand may attempt bounded current commercial reading;
   // known customers, paused reading and unverified originals incur no raw fetch.
   if(d.ok&&d.code==="TRIAGE_DEMAND"&&!pausedReading)await(await import("./nativeBuyerRecipient")).captureNativeBuyerRecipient(j,p.event.id,p.event.version).catch(()=>false);
   return {ref:p.intent,outcome:{...d,output:JSON.stringify(d),refs:[]}}}
  catch(e){const err=e instanceof Error?e.message:"";if(!/^TRIAGE_(ORIGINAL_INSPECTION_REQUIRED|EVIDENCE_NOT_CURRENT|DISPOSITION_ALREADY_RECORDED)$/.test(err))throw e;return {ref:p.intent,outcome:{ok:false,code:err,output:JSON.stringify({ok:false,code:err}),refs:[]}}}
 }
 let output:unknown,used=false;
 const candidateStep:CaseStep={config:cfg,args:p.args,expectedVersion:p.event.version,readProven,tool:p.operation.spec.name,...(authorize?{authorize}:{}),pausedReading,
  consume:(offered)=>{if(used||!offered.some(x=>x.name===p.operation.spec.name))throw Error("CASE_NATIVE_PRECONDITION");used=true;
   const call={type:"function_call" as const,id:p.call.id,call_id:p.call.call_id,name:p.operation.spec.name,arguments:JSON.stringify(p.args)};
   return {id:reply.id,...(reply.returnedModel?{returnedModel:reply.returnedModel}:{}),usage:null,calls:[call],items:[],issue:null};},
  finish:(value)=>{if(output!==undefined)throw Error("CASE_RESULT_ALREADY_RECORDED");output=value;}
 };
 if(p.event.lane!=="request"&&p.event.lane!=="supplier"&&p.event.lane!=="buyer")throw Error("CASE_NO_NATIVE_ADAPTER");
 const step=await enrollNativeCaseStep({tenant:await requireTenantId(),job:j,lane:p.event.lane,eventId:p.event.id,version:p.event.version,intent:p.intent,wireTool:p.call.name,callId:p.call.call_id,rawArguments:p.call.arguments,replyId:reply.id},candidateStep);
 if(p.event.lane==="request")await runResponsesExtraction(j,step);
 else if(p.event.lane==="supplier")await runResponsesReply({...j,eventId:p.event.id,expectedVersion:p.event.version},step);
 else if(p.event.lane==="buyer")await runResponsesBuyer({...j,eventId:p.event.id,expectedVersion:p.event.version},step);
 else throw Error("CASE_NO_NATIVE_ADAPTER");
 if(output===undefined||!used)throw Error("CASE_ACTION_NEEDS_RECONCILIATION");
 const body=typeof output==="string"?output:Array.isArray(output)?output.find(x=>x?.type==="input_text")?.text:null;
 const result=typeof body==="string"?parseJson<{ok?:boolean;code?:string;recordIds?:string[]}>(body,{}):{};
 if(typeof result.ok!=="boolean"||!result.code||!/^[A-Z0-9_]{1,96}$/.test(result.code))throw Error("CASE_INVALID_SERVICE_RECEIPT");
 return {ref:p.intent,outcome:{ok:result.ok,code:result.code,output:output as string|Record<string,unknown>[],refs:(result.recordIds??[]).filter(x=>typeof x==="string"&&x.length<181).slice(0,64)}};
}
