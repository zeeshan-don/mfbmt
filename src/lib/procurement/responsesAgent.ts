import {nativeSourcingEnabled} from "../automation/nativeSourcingControl";
import {readEffectiveNativePolicyJson} from "./nativeCommercialConsent";
import {CasePreflightHold} from "./casePlanner";
import {procurementRequestSourceVersion} from "./requestSourceVersion";
import {proveNativeNamedCard,currentNativeCardSource,type NativeCardProof} from "./nativeSingleCardDemand";
import {saveNativeCardDemand} from "./responsesDemand";
import {retainPreliminaryDraftReceipt} from "./preliminaryDraftReceipt";
import {checkCaseRasterAuthorization,proveCaseRasterRows} from "./caseRasterRows";
import {authorizeCaseOriginalSelection} from "./caseOriginalEvidence";
import {readCaseTriage,caseTriageKey} from "./caseTriage";
import {nativeTurn,hasRegisteredCaseStep,enterNativeCaseStep,type CaseStep} from "./caseStep";
import {createHash} from "node:crypto";
import type {Prisma} from "@prisma/client";
import {db} from "../db";
import {requireTenantId} from "../tenant";
import {getSettingJson} from "../settings";
import {parseJson} from "../json";
import {scopeRetainedCustomerEmail,type StoredHtmlReplyScope} from "../email/inboundBody";
import {verifyNativeBodySchedule} from "../intake/bodyScheduleProof";
import type {ExtractedTable} from "../intake/documents-core";
import {lockCommercialEnquiry} from "../commercial/enquiryLock";
import {mfbmtTrackOnly,nativeSpendTrackOnly,nativeBudgetAllows} from "./nativeSpend";
import {aiBudgetStatus} from "../limits";
import {enqueueJob} from "../workflow/jobs";
import {prepareStockQuotation,bindStockDraft} from "./stockDraftEvidence";
import {calculateCoveredStockPlan} from "./responsesStockCost";
import {researchPublicLeads} from "./hostedLeadResearch";
import {sourcingCall,type SourcingResult} from "./responsesSourcing";
import {hasRecordedEmailAuthenticationFailure} from "../workflow/unknownSenderImageHold";
import {soleBuyerWorkbookCover} from "./buyerOfficeRequestScope";
import {approvedOfficeDemand,type OfficeDemand} from "./responsesDemandOffice";
import {waMediaOrigin} from "../workflow/whatsappImageReceipt";
import {approvedRaster,type RasterProof} from "./responsesRaster";
import {saveBodyDemand,readStock,sourceWorklist} from "./responsesDemand";
import {responsesTurn,AgentWireError,procurementToolSpec,intakeToolSpecs,supplierTools,publicLeadTool,stockCostTool,stockDraftTool} from "./responsesWire";

const POLICY="procurement.agent.v1",promptVersion="procurement.v1.read";
type Policy={enabled?:boolean;processor?:string;allowSalesText?:boolean;allowSalesImages?:boolean;allowSalesDocuments?:boolean;stockRecheckSeconds?:number;allowWhatsAppText?:boolean;allowWhatsAppImages?:boolean;whatsAppNumberId?:string;allowPublicResearch?:boolean;allowNonbindingRfq?:boolean;allowCommercialData?:boolean;stockQuotationTerms?:unknown;mailbox?:string};
type Job={enquiryId:string;jobId:string;workerId:string;attempt:number};
type State={boundMedia?:Record<string,string>;version:1;engine:"RESPONSES";sourceVersion:string;phase:string;calls:number;read:boolean;demand?:boolean;stock?:boolean;remainingInputs?:number;sourceAccountingUnverified?:boolean;uncheckedRows?:number;unknownStockCount?:number;probe?:Probe;probeRounds?:number;retryTools?:string;researched?:boolean;ranked?:string;rfq?:boolean;rfqReceipt?:string;pricedStock?:string;pendingStockDraft?:string;boundStockDraft?:string;lastCode:string|null;nextAt?:string;lastResponseId?:string;model?:string};
type Tx=Prisma.TransactionClient;
const h=(s:string)=>createHash("sha256").update(s).digest("hex");
const key=(id:string)=>"procurement.agent.run.v1:"+id;
const tenantPolicy=()=>getSettingJson<Policy|null>(POLICY,null);
export async function hasResponsesPolicy(){return (await tenantPolicy())?.enabled===true}
const journalId=(org:string,enq:string,version:string,op:string)=>"pa_"+h(JSON.stringify([org,enq,version,op]));
async function append(tx:Tx,org:string,j:Job,s:State,op:string,type:string,data:Record<string,unknown>){
 await tx.sourcingEvent.createMany({data:[{id:journalId(org,j.enquiryId,s.sourceVersion,op),organizationId:org,enquiryId:j.enquiryId,type:"PROC_AGENT_"+type,payloadJson:JSON.stringify({v:1,promptVersion,sourceVersion:s.sourceVersion,...data})}],skipDuplicates:true});
}
async function leased<T>(org:string,j:Job,fn:(tx:Tx)=>Promise<T>){
 return db.$transaction(async tx=>{
  await lockCommercialEnquiry(tx,j.enquiryId);
  const lease=await tx.backgroundJob.updateMany({where:{id:j.jobId,organizationId:org,status:"PROCESSING",lockedBy:j.workerId,attempts:j.attempt,leaseExpiresAt:{gt:new Date()}},data:{lockedBy:j.workerId}});
  if(lease.count!==1)throw Error("PROCUREMENT_JOB_LEASE_LOST");
  return fn(tx);
 });
}
async function loadState(tx:Tx,j:Job){const r=await tx.appSetting.findFirst({where:{key:key(j.enquiryId)}});return r?parseJson<State|null>(r.value,null):null}
async function put(tx:Tx,org:string,j:Job,s:State){const value=JSON.stringify(s),k=key(j.enquiryId);await tx.appSetting.upsert({where:{organizationId_key:{organizationId:org,key:k}},create:{organizationId:org,key:k,value},update:{value}})}
export async function caseRequestSource(tx:Tx,org:string,j:Job){
 const marker=await tx.appSetting.findUnique({where:{organizationId_key:{organizationId:org,key:caseTriageKey(j.enquiryId)}},select:{value:true}}),origin=parseJson<{sourceId?:string}>(marker?.value??null,{}).sourceId;
 const m=await tx.message.findFirst({where:{organizationId:org,enquiryId:j.enquiryId,...(marker?{id:origin??"missing-neutral-source"}:{})},select:{id:true,externalMessageId:true,toPhoneNumberId:true,fromAddress:true,receivedAt:true,processingStatus:true,channel:true,direction:true,body:true,bodyHash:true,bodyTablesJson:true,subject:true,bodyRetained:true,classification:true,rawMeta:true,skipReason:true,attachments:{select:{id:true,messageId:true,filename:true,sha256:true,sizeBytes:true,mimeType:true},orderBy:{id:"asc"}}}});
 const p=parseJson<Policy|null>(await readEffectiveNativePolicyJson(tx,org),null);
 if(!m)return {code:"SOURCE_MISSING" as const,version:h("absent"),data:null};
 const v=procurementRequestSourceVersion(m);
 const hold=(code:string)=>({code,version:v,data:null});
 if(!p?.enabled||p.processor!=="OPENAI_RESPONSES"||(m.channel==="WHATSAPP"?p.allowWhatsAppText!==true:p.allowSalesText!==true))return hold("PROCESSOR_PERMISSION_MISSING");
 const commercial=await tx.sourcingPolicy.findFirst({where:{organizationId:org},select:{commercialWorkflow:true,outreachEnabled:true,pausedAt:true}});
 // Incremental rollout: the new path cannot own new business effects alongside an enabled legacy sender.
 let triage:Awaited<ReturnType<typeof readCaseTriage>>=null;if(marker){try{triage=await readCaseTriage(tx,org,j.enquiryId,m.id)}catch{return hold("TRIAGE_SOURCE_CHANGED_OR_REVOKED")}if(!triage)return hold("TRIAGE_SOURCE_CHANGED_OR_REVOKED");}
 const headerContentOnly=triage?.headerContentOnly===true;
 let readOnlySource=!!(triage?.heldReplay||triage?.repairReadOnly||headerContentOnly);
 let repairResearchOnly:string|null=null;
 if(triage?.repairReadOnly){
  const promotion=await import("./workbookResearchPromotion");
  if(await tx.appSetting.findUnique({where:{organizationId_key:{organizationId:org,key:promotion.workbookResearchPromotionKey(j.enquiryId)}},select:{key:true}})){
   const r=await promotion.readWorkbookResearchPromotion(tx,org,j.enquiryId,m.id,j.jobId||undefined);
   if(!r)return hold("WORKBOOK_RESEARCH_SCOPE_REVOKED");
   repairResearchOnly=r.digest;
  }
 }
 const pausedConsent=!!commercial?.pausedAt&&m.channel==="EMAIL"&&!!triage?await (await import("./existingTenantIntakePolicy")).readVerifiedPausedSalesConsent(tx,org):null;
 const pausedRead=!!pausedConsent&&pausedConsent.mailbox.toLowerCase()===p.mailbox?.toLowerCase();
 if(commercial?.commercialWorkflow!=="OWNER_APPROVAL"||(commercial.outreachEnabled&&p.allowNonbindingRfq!==true&&!readOnlySource&&!pausedRead))return hold("COMMERCIALLY_ISOLATED_POLICY_REQUIRED");
 if(!["EMAIL","WHATSAPP"].includes(m.channel)||m.direction!=="INBOUND"||m.skipReason||!m.bodyRetained||m.body===null||(!m.body.trim()&&!m.attachments.length)||m.bodyHash!==h(m.body)||m.body.length>48000||(!triage&&!["RFQ","AVAILABILITY"].includes(m.classification??"")))return hold("CURRENT_AUTHORIZED_REQUEST_NOT_PROVEN");
 const meta=parseJson<{nativeSalesOrigin?:{connectionId:string;address:string;provider:string};excludedCategory?:unknown;emailHeaders?:Record<string,string>;attachmentFetchIncomplete?:boolean;authoredInlineAttachmentAmbiguous?:boolean;bodyTruncated?:boolean;htmlReplyScope?:StoredHtmlReplyScope;simpleBodyTable?:boolean}|null>(m.rawMeta,null);
 if(!meta||meta.excludedCategory||meta.attachmentFetchIncomplete||meta.authoredInlineAttachmentAmbiguous||meta.bodyTruncated||hasRecordedEmailAuthenticationFailure(meta.emailHeaders)||((await import("./caseTriage")).headerContentOnlyScope(meta.emailHeaders)&&!headerContentOnly))return hold("SOURCE_SCOPE_NEEDS_RECHECK");
 const wa=m.channel==="WHATSAPP";
 if(wa){
  const x=parseJson<{whatsappProcurementReceipt?:{version:number;kind:string;number:string;payloadSha:string;receivedAt:string};pendingMedia?:unknown[];mediaFailures?:unknown[];whatsappReplyToId?:string}>(m.rawMeta,{}),r=x.whatsappProcurementReceipt;
  if(!r||r.version!==1||!["text","image"].includes(r.kind)||!p.whatsAppNumberId||r.number!==p.whatsAppNumberId||m.toPhoneNumberId!==r.number||!m.externalMessageId||r.receivedAt!==m.receivedAt.toISOString()||m.receivedAt>new Date()||!/^[a-f0-9]{64}$/.test(r.payloadSha)||x.pendingMedia?.length||x.mediaFailures?.length||x.whatsappReplyToId)return hold("UNVERIFIED_WHATSAPP_CHANNEL");
  const account=await tx.integration.findFirst({where:{organizationId:org,key:"WHATSAPP",status:"CONNECTED"},select:{id:true}}),receipt=await tx.webhookEvent.findFirst({where:{organizationId:org,provider:"WHATSAPP",externalId:m.externalMessageId,payloadHash:r.payloadSha,status:{in:["QUEUED","PROCESSED"]}},select:{id:true}});
  if(!account||!receipt||(r.kind==="text"?m.attachments.length!==0:m.attachments.length!==1||(!triage&&!waMediaOrigin(m,m.attachments[0]))))return hold("UNVERIFIED_WHATSAPP_ORIGINAL");
 }else{
 const origin=meta.nativeSalesOrigin;
 if(!origin||!p.mailbox||origin.address.toLowerCase()!==p.mailbox.toLowerCase())return hold("UNVERIFIED_SALES_CHANNEL");
 const configured=await tx.mailboxConnection.findFirst({where:{id:origin.connectionId,organizationId:org,role:"SALES",status:"CONNECTED",provider:origin.provider,address:{equals:origin.address,mode:"insensitive"}},select:{id:true}});
 if(!configured)return hold("UNVERIFIED_SALES_CHANNEL");
 }
 const authored=scopeRetainedCustomerEmail(m.body,m.subject,meta.htmlReplyScope);
 // An empty body with retained attachments (e.g. an attached RFQ workbook) is a complete scope.
  if(authored.ambiguousHtml||(!authored.body.trim()&&!m.attachments.length)||m.attachments.length>24)return hold("CURRENT_SCOPE_INCOMPLETE");
 // Only a business channel explicitly authorized for this processor may release current authored text.
 // Sender/contact records, headers, URLs to private storage and prior correspondence are never returned.
 const redactContacts=(s:string)=>s.replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi,"[contact withheld]").replace(/\b(?:tel(?:ephone)?|mob(?:ile)?|fax)\s*[:.]\s*\+?[\d ()-]{6,}/gi,"[contact withheld]");
 let nativeBodyTableVerified=false,layoutContentOnly=false;
 if(!wa&&m.bodyTablesJson&&!authored.disregardArchivedTables){
  try{
   const tables=parseJson<ExtractedTable[]|null>(m.bodyTablesJson,null);
   if(Array.isArray(tables)&&tables.length===1){const proof=verifyNativeBodySchedule(authored.body,tables,meta.simpleBodyTable===true);
    nativeBodyTableVerified=proof.kind==="verified"&&proof.table.header.length===3&&!proof.table.rows.some(r=>r.cells.some(c=>redactContacts(c)!==c));}
  }catch{/* unverified layout remains source text only */}
  if(!nativeBodyTableVerified){
   // A newsletter, account notification or ordinary marketing layout may
   // contain many presentation tables. It is still eligible for a scoped
   // Sol disposition, but never for product binding from those tables.
   if(!triage||triage.state==="DEMAND"||m.attachments.length||!authored.body.trim())return hold("CURRENT_HTML_TABLE_NOT_VERIFIED");
   layoutContentOnly=true;readOnlySource=true;
  }
 }

 const sourcingResearchEnabled=!commercial.pausedAt&&await nativeSourcingEnabled(tx,org);
 const result={code:"CURRENT_REQUEST",version:v,data:{sourceId:m.id,sourceVersion:v,triage:triage?.state??null,headerContentOnly,layoutContentOnly,readOnlyHeldReplay:readOnlySource,repairResearchOnly,commercialScopeDigest:h(JSON.stringify(p)),body:redactContacts(authored.body),nativeBodyTableVerified,allowDocumentProcessing:!wa&&p.allowSalesDocuments===true,allowImageProcessing:wa?p.allowWhatsAppImages===true:p.allowSalesImages===true,allowCommercialData:!commercial.pausedAt&&!readOnlySource&&p.allowCommercialData===true,stockRecheckSeconds:Number.isInteger(p.stockRecheckSeconds)&&p.stockRecheckSeconds!>=30&&p.stockRecheckSeconds!<=86400?p.stockRecheckSeconds!:900,sourcingResearchEnabled,allowPublicResearch:sourcingResearchEnabled&&!readOnlySource&&p.allowPublicResearch===true,stockDraftEnabled:!commercial.pausedAt&&!readOnlySource&&Boolean(p.stockQuotationTerms)&&p.allowCommercialData===true,allowNonbindingRfq:!commercial.pausedAt&&!readOnlySource&&p.allowNonbindingRfq===true&&commercial.outreachEnabled,subject:wa?"":redactContacts(authored.subject??""),hasQuotedHistory:authored.hasHistoricalBody,attachments:m.attachments.map(a=>({id:a.id,sha256:a.sha256,bytes:a.sizeBytes,mediaType:a.mimeType,role:"NOT_YET_CLASSIFIED"}))}};
 if(!await (await import("./caseRasterRows")).currentDeclaredRasterSource(tx,org,j.enquiryId,result.data))return hold("CURRENT_DECLARED_RASTER_CHANGED");
 if(!await currentNativeCardSource(tx,org,j.enquiryId,result.data))return hold("CURRENT_CARD_ORIGINAL_CHANGED");
 return result;
}
const source=caseRequestSource;
export async function runResponsesExtraction(j:Job,step?:CaseStep):Promise<{ok:true;message:string}|null>{
 if(!hasRegisteredCaseStep(step))return {ok:true,message:"PROCUREMENT_V1_EXECUTION_RETIRED: Native case worker required."};
 const org=await requireTenantId();
 const held=(reason:string)=>({ok:true as const,message:"Procurement agent ownership held: "+reason});
 if(!await enterNativeCaseStep(step,org,j,"request"))return held("NATIVE_CASE_STEP_NOT_CURRENT");
 const existing=await db.appSetting.findUnique({where:{organizationId_key:{organizationId:org,key:key(j.enquiryId)}},select:{value:true}});
 if(!existing)return held("OWNED_EXECUTION_MACHINE_MISSING");
 if(!decodeExistingResponsesState(existing.value))return held("INVALID_EXISTING_MACHINE");
 if((await db.sourcingPolicy.findFirst({where:{organizationId:org},select:{pausedAt:true}}))?.pausedAt&&!(step?.pausedReading&&step.authorize))return {ok:true,message:"Procurement intake held: automation remains paused."};
 const permitted=<T>(fn:(tx:Tx)=>Promise<T>)=>leased(org,j,async tx=>{
  if(step?.authorize)await step.authorize(tx);
  else if((await tx.sourcingPolicy.findFirst({where:{organizationId:org},select:{pausedAt:true}}))?.pausedAt)throw Error("PROCUREMENT_AUTOMATION_PAUSED");
  return fn(tx);
 });
 const source=async(tx:Tx,tenant:string,job:Job)=>{const v=await caseRequestSource(tx,tenant,job);if(!step?.pausedReading||!v.data)return v;
  return {...v,data:{...v.data,allowCommercialData:false,sourcingResearchEnabled:false,allowPublicResearch:false,stockDraftEnabled:false,allowNonbindingRfq:false}};
 };
 if(step?.pausedReading&&!["read_request","save_extracted_demand"].includes(step.tool))throw Error("PAUSED_INTAKE_ACTION_NOT_ALLOWED");
 const ready=await permitted(async tx=>{
  const row=await tx.appSetting.findUnique({where:{organizationId_key:{organizationId:org,key:key(j.enquiryId)}},select:{value:true}});
  const s=decodeExistingResponsesState(row?.value);
  if(!s)return null;

  const current=await source(tx,org,j);
  if(step&&step.expectedVersion!==current.version)throw Error("CASE_SOURCE_CHANGED");
  if(s.sourceVersion!==current.version||!current.data){s.phase="EXCEPTION";s.lastCode=s.sourceVersion!==current.version?"SOURCE_VERSION_CHANGED":current.code;await put(tx,org,j,s)}
  return s;
 });
 if(!ready)return held("OWNERSHIP_MISSING_OR_CHANGED");
 const result=(code:string)=>({ok:true as const,message:"Procurement agent checkpoint: "+code});
 if(ready.phase==="EXCEPTION"||(!step||step.tool!=="read_request")&&(ready.phase==="WAITING_SUPPLIER"||ready.phase==="AWAITING_QUOTATION_APPROVAL"))return result(ready.lastCode??ready.phase);
 if(ready.nextAt&&new Date(ready.nextAt)>new Date())return result("WAITING_RETRY");
 const cfg=step.config;
 const cap=(v:string|undefined,d:number,max:number)=>v&&/^\d+$/.test(v)?Math.max(1,Math.min(max,Number(v))):d;
 const maxCalls=cap(process.env.ARGUS_RESPONSES_MAX_CALLS,24,96),maxTurns=cap(process.env.ARGUS_RESPONSES_MAX_TURNS,8,16);
 const stop=async(code:string,retry=false,delay=0)=>permitted(async tx=>{
  const s=await loadState(tx,j);if(!s)throw Error("AGENT_STATE_MISSING");
  const willRetry=retry&&s.calls<maxCalls;
  s.phase=willRetry?"RETRY_SCHEDULED":"EXCEPTION";s.lastCode=code;
  if(willRetry){const due=new Date(Date.now()+Math.max(delay,Math.min(900000,5000*2**s.calls)+Math.floor(Math.random()*2000)));s.nextAt=due.toISOString();await enqueueJob({type:"EXTRACT_ENQUIRY",payload:{enquiryId:j.enquiryId},idempotencyKey:"proc-agent-resume:"+j.enquiryId+":"+s.sourceVersion+":"+s.calls,runAfter:due},tx)}
  await put(tx,org,j,s);await append(tx,org,j,s,"status:"+s.calls+":"+code,"CHECKPOINT",{phase:s.phase,code,nextAt:s.nextAt??null});return result(code);
 });
 if(!cfg)return stop("MODEL_PROJECT_CONFIGURATION_REQUIRED");
 let raster:RasterProof|null=null,office:OfficeDemand|null=null,card:NativeCardProof|null=null;
 if(step?.tool==="save_extracted_demand"||step?.tool==="read_request"||step?.tool==="get_inventory_coverage"){const current=await permitted(tx=>source(tx,org,j));if(!current.data||current.version!==step.expectedVersion)throw Error("CASE_SOURCE_CHANGED");const sourceId=step.args?.sourceId,att=(step.tool==="read_request"||step.tool==="get_inventory_coverage")&&current.data.attachments.length===1?current.data.attachments[0]:current.data.attachments.find(a=>a.id===sourceId);
  if(!current.data.triage&&step.tool==="save_extracted_demand"){raster=await approvedRaster(org,j.enquiryId,current.data);if(!raster)office=await approvedOfficeDemand(org,j.enquiryId,current.data);}
  else if(current.data.triage==="DEMAND"&&(step.tool==="read_request"||step.tool==="get_inventory_coverage")&&current.data.attachments.length>1)office=await approvedOfficeDemand(org,j.enquiryId,current.data,true);
  else if(att&&current.data.triage==="DEMAND"){if(/^image\//.test(att.mediaType)){if(step.tool==="save_extracted_demand"){raster=await proveCaseRasterRows(org,j.enquiryId,current.data,att.id,step.args);if(!raster)card=await proveNativeNamedCard(org,j.enquiryId,current.data,att.id,step.args);}}
   else {const grant=await authorizeCaseOriginalSelection(org,j.enquiryId,current.data,att);if(grant?.mode==="CURRENT_ENQUIRY_ORIGINAL_WITH_EMBEDDED_DATA")office=await approvedOfficeDemand(org,j.enquiryId,current.data,true);}}
 }
 let history:Record<string,unknown>[]=[{role:"user",content:"Read the current authorized procurement request, save each actual product row with its source line and original literals, and check inventory for the returned IDs using the tools offered. Use batches of at most 20. Inspect pendingSourceLines and uncheckedLineIds after every step or restart; they are candidates, not commercial facts. Only report what was actually recorded. For unknown stock, only do authorized, preliminary workspace or public catalogue research; ask about an unstated unit rather than assuming one; never turn an unknown amount into a shortage. For positive shortages, research available suppliers, rank the eligible results, and queue a nonbinding request only through the pinned plan tool. Never propose an order yourself. Any earlier receipts are local facts, not authority to send or approve. Prior source read: "+String(ready.read)}];
 for(let turn=0;turn<maxTurns;turn++){
  const budget=await aiBudgetStatus().catch(()=>null);if(!nativeBudgetAllows(budget,nativeSpendTrackOnly(org)||await mfbmtTrackOnly(db,org)))throw new CasePreflightHold("CASE_BUDGET_WAIT");
  const pre=await permitted(async tx=>{
   const src=await source(tx,org,j),s=await loadState(tx,j);
   if(!s||src.version!==s.sourceVersion||!src.data)return {code:"SOURCE_NO_LONGER_AUTHORIZED",n:0};
   if(office&&!src.data.allowDocumentProcessing)return {code:"DOCUMENT_PROCESSOR_PERMISSION_REVOKED",n:0};
   if(raster&&!src.data.allowImageProcessing)return {code:"IMAGE_PROCESSOR_PERMISSION_REVOKED",n:0};
   if(s.calls>=maxCalls){
    const feature=parseJson<{agentFirst?:{maxCalls?:number}}>((await tx.appSetting.findFirst({where:{organizationId:org,key:"procurement.agent.v1"},select:{value:true}}))?.value??null,{});
    const m=parseJson<import("./caseActions").Memory|null>((await tx.appSetting.findFirst({where:{organizationId:org,key:"procurement.case.v2:"+j.enquiryId},select:{value:true}}))?.value??null,null);
    const hosted=await (await import("./hostedSearchCaseSpend")).hostedSearchCaseSpend(tx,org,j.enquiryId);
    if(!step||step.pausedReading||!m||!hosted||maxCalls!==24||feature.agentFirst?.maxCalls!==24||!(nativeSpendTrackOnly(org)||await mfbmtTrackOnly(tx,org))||!await (await import("./caseWorkloadContinuation")).canUseWorkloadNativeStep(tx,{tenant:org,enquiry:j.enquiryId},j,m,maxCalls,m.calls+hosted.calls,step.tool,step.args??{}))return {code:"WORKFLOW_CALL_LIMIT",n:0};
   }
   s.calls++;s.model=cfg.model;if(!step||!["WAITING_SUPPLIER","AWAITING_QUOTATION_APPROVAL"].includes(s.phase))s.phase="READING";delete s.nextAt;await put(tx,org,j,s);
   await append(tx,org,j,s,"model-intent:"+s.calls,"MODEL_INTENT",{ordinal:s.calls,model:cfg.model,effort:cfg.effort});return {code:"OK",n:s.calls,read:s.read,demand:s.demand,stock:s.stock,publicLeads:src.data.allowPublicResearch,researchEnabled:src.data.sourcingResearchEnabled,localRepairResearch:!!src.data.repairResearchOnly,commercial:src.data.allowCommercialData&&!s.sourceAccountingUnverified&&!s.remainingInputs&&!s.uncheckedRows,pricedStock:src.data.stockDraftEnabled&&!s.sourceAccountingUnverified&&!s.remainingInputs&&!s.uncheckedRows?s.pricedStock:undefined,researched:s.researched,ranked:s.ranked,rfq:src.data.allowNonbindingRfq};
  });
  if(pre.code!=="OK")return stop(pre.code);
  let reply:Awaited<ReturnType<typeof responsesTurn>>;try{reply=await nativeTurn(step,responsesTurn,cfg,history,[...procurementToolSpec,...(pre.read?[intakeToolSpecs[0]]:[]),...(pre.demand?[intakeToolSpecs[1]]:[]),...(pre.commercial&&pre.stock?[stockCostTool]:[]),...(pre.pricedStock?[stockDraftTool]:[]),...(pre.publicLeads&&pre.stock?[publicLeadTool]:[]),...(pre.researchEnabled&&(pre.rfq||pre.publicLeads||pre.localRepairResearch)&&pre.stock?[supplierTools[0]]:[]),...(pre.rfq&&pre.researched?[supplierTools[1]]:[]),...(pre.rfq&&pre.ranked?[supplierTools[2]]:[])])}catch(e){const err=e instanceof AgentWireError?e:new AgentWireError("MODEL_RESPONSE_INVALID");return stop(err.code,err.retryable,err.retryAfterMs)}
  const material=new Map<string,SourcingResult>();
  if(!reply.issue&&reply.calls.length===1){
   const call=reply.calls[0],publicSearch=pre.publicLeads&&pre.stock&&call.name==="research_public_supplier_leads",allowed=publicSearch||(pre.researchEnabled&&(pre.rfq||pre.publicLeads||pre.localRepairResearch)&&call.name==="research_supplier_candidates"&&pre.stock)||pre.rfq&&((call.name==="rank_supplier_candidates"&&pre.researched)||(call.name==="prepare_and_queue_rfq"&&pre.ranked));
   if(allowed){
    const src=await permitted(async tx=>{const src=await source(tx,org,j),s=await loadState(tx,j);if(!s||src.version!==s.sourceVersion||s.calls!==pre.n||!src.data||!(publicSearch?src.data.allowPublicResearch:call.name==="research_supplier_candidates"?(src.data.sourcingResearchEnabled&&(src.data.allowNonbindingRfq||src.data.allowPublicResearch||src.data.repairResearchOnly)):src.data.allowNonbindingRfq))return null;await append(tx,org,j,s,"supplier-intent:"+pre.n,"TOOL_INTENT",{callId:call.call_id,tool:call.name,argumentsHash:h(call.arguments)});return src.data});
    if(src){
     let args:unknown;try{args=JSON.parse(call.arguments)}catch{}
     try{const r=publicSearch?await researchPublicLeads(org,j,src,args):await sourcingCall(org,j,src,call.name,args,pre.ranked);if(publicSearch&&["PUBLIC_SEARCH_BUDGET_HELD","PUBLIC_CASE_BUDGET_HELD","PUBLIC_SEARCH_BUDGET_NOT_VERIFIED"].includes(r.code))throw new CasePreflightHold("CASE_BUDGET_WAIT");material.set(call.call_id,r)}
     catch(e){if(e instanceof CasePreflightHold)throw e;const msg=e instanceof Error?e.message:"";const deterministic=/^(DURABLE_OUTREACH_[A-Z_]+|SHORTLIST_[A-Z_]+|OUTREACH_GRANT_CHANGED|AGENT_PLAN_OR_LEASE_CHANGED|AGENT_COVERAGE_CHANGED|VERIFIED_NATIVE_SHORTLIST_REQUIRED)$/.test(msg);material.set(call.call_id,{ok:false,code:deterministic?msg:"SUPPLIER_SERVICE_RECHECK_REQUIRED",retryable:!deterministic,recordIds:[],evidenceRefs:[src.sourceId]})}
    }
   }
  }
  const outputs=await permitted(async tx=>{
   const src=await source(tx,org,j),s=await loadState(tx,j);
   if(!s||s.calls!==pre.n||s.sourceVersion!==src.version||!src.data)throw Error("AGENT_SCOPE_CHANGED");
   s.lastResponseId=reply.id;
   const usage=reply.usage;
   const out:Record<string,unknown>[]=[];
   if(!reply.issue)for(const call of reply.calls){
    let args:unknown;try{args=JSON.parse(call.arguments)}catch{args=undefined}
    const operation=h(JSON.stringify([org,j.enquiryId,src.version,call.name,h(call.arguments)]));
    let envelope:{ok:boolean;code:string;data?:unknown;evidenceRefs:string[];recordIds:string[];retryable:boolean}={ok:false,code:"TOOL_NOT_ALLOWED",evidenceRefs:[],recordIds:[],retryable:false};
    if(call.name==="read_request"){
     if(args&&typeof args==="object"&&!Array.isArray(args)&&Object.keys(args).length===0){envelope={ok:true,code:src.code,data:src.data,evidenceRefs:[src.data.sourceId],recordIds:[],retryable:false};s.read=true}else envelope.code="INVALID_ARGUMENTS";
    }else if(pre.read&&s.read&&call.name==="save_extracted_demand"){
     const attachment=src.data.attachments.find(a=>a.id===(args as {sourceId?:string})?.sourceId);
     let canWrite=true;if(step&&src.data.triage&&attachment){canWrite=src.data.triage==="DEMAND"&&(raster?await checkCaseRasterAuthorization(org,j.enquiryId,src.data,attachment.id,tx):card?src.data.allowImageProcessing===true:office?(await authorizeCaseOriginalSelection(org,j.enquiryId,src.data,attachment,tx))?.mode==="CURRENT_ENQUIRY_ORIGINAL_WITH_EMBEDDED_DATA":false);}
     if(!canWrite){envelope.code="ORIGINAL_ROW_PROOF_INSUFFICIENT";}else{const priorBodyCount=!attachment&&!src.data.attachments.length?await tx.enquiryItem.count({where:{organizationId:org,enquiryId:j.enquiryId,retiredAt:null,sourceKey:{startsWith:"responses:"+src.data.sourceId+":"}}}):null;const bodyExtensionHeld=priorBodyCount!==null&&(s.rfq||s.boundStockDraft||s.pendingStockDraft)&&(await sourceWorklist(tx,org,j.enquiryId,src.data,null)).remainingSourceLineCount>0;if(bodyExtensionHeld){envelope.code="SOURCE_ADDITION_REQUIRES_EFFECT_RECONCILIATION";}else{envelope=card?await saveNativeCardDemand(tx,org,j.enquiryId,src.data,card,args):await saveBodyDemand(tx,org,j.enquiryId,src.data,args,src.data.allowImageProcessing?raster:null,src.data.allowDocumentProcessing?office:null);if(envelope.ok){s.demand=true;if(priorBodyCount!==null&&await tx.enquiryItem.count({where:{organizationId:org,enquiryId:j.enquiryId,retiredAt:null,sourceKey:{startsWith:"responses:"+src.data.sourceId+":"}}})>priorBodyCount){s.stock=false;s.researched=false;delete s.ranked;delete s.pricedStock;}}}
      if(step&&attachment&&src.data.triage&&envelope.ok&&(raster||office||card)){const pending=await sourceWorklist(tx,org,j.enquiryId,src.data,raster,office);if(!pending.pendingSources.some(p=>p.sourceId===attachment.id)){s.boundMedia??={};s.boundMedia[attachment.id]=attachment.sha256;}}}
    }else if(pre.demand&&s.demand&&call.name==="get_inventory_coverage"){
     envelope=await readStock(tx,org,j.enquiryId,src.data,args);if(envelope.ok)s.stock=true;
    }
    if(pre.commercial&&pre.stock&&s.stock&&call.name==="calculate_commercial_plan"){const calc=await calculateCoveredStockPlan(tx,org,j.enquiryId,src.data,args);envelope=calc;s.pricedStock=calc.ok&&"digest" in calc.data&&calc.data.pricingState==="PRICED"?calc.data.digest:undefined;}
    if(pre.pricedStock&&call.name==="prepare_customer_quotation"&&s.pricedStock===pre.pricedStock){envelope=await prepareStockQuotation(tx,org,j.enquiryId,src.data,args,s.pricedStock);if(envelope.ok)s.pendingStockDraft=envelope.recordIds[0];}
    const supplierResult=material.get(call.call_id);
    if(supplierResult&&(call.name==="research_public_supplier_leads"?src.data.allowPublicResearch:call.name==="research_supplier_candidates"?(src.data.sourcingResearchEnabled&&(src.data.allowNonbindingRfq||src.data.allowPublicResearch||src.data.repairResearchOnly)):src.data.allowNonbindingRfq)){
     envelope=supplierResult;if(envelope.retryable)s.retryTools=envelope.code;else if(call.name==="research_public_supplier_leads"||envelope.ok)delete s.retryTools;
     if(envelope.ok&&call.name==="research_supplier_candidates"){
      const evidence=envelope.code==="PRELIMINARY_RESEARCH_ONLY"?envelope.data:(envelope.data as {preliminary?:unknown}|undefined)?.preliminary;
      if(evidence){const receipt=await retainPreliminaryDraftReceipt(tx,org,j.enquiryId,src.data.sourceId,src.version,evidence);
       if(receipt)envelope={...envelope,recordIds:[...envelope.recordIds,receipt]};}
     }
     if(envelope.ok&&call.name==="research_supplier_candidates"&&envelope.code==="SUPPLIER_RESEARCH_RECORDED")s.researched=true;
     if(envelope.ok&&call.name==="rank_supplier_candidates")s.ranked=(envelope.data as {planDigest:string}).planDigest;
     if(envelope.ok&&call.name==="prepare_and_queue_rfq"){s.rfq=true;s.rfqReceipt=envelope.code;}
    }
    if(envelope.ok&&["read_request","save_extracted_demand","get_inventory_coverage"].includes(call.name)){
     const cursor=await sourceWorklist(tx,org,j.enquiryId,src.data,src.data.allowImageProcessing?raster:null,src.data.allowDocumentProcessing?office:null);
     // A body-only cursor cannot establish the count of unread attachment rows.
     // Reconstruct the authorized workbook on inventory turns; if reconstruction
     // is unavailable, preserve the last physical count instead of replacing it
     // with zero. Unverified workbook evidence cannot become commercial readiness.
     const attachmentEvidence=!!(office||raster||card),attachments=src.data.attachments;
     const soleWorkbook=attachments.length===1&&attachments[0].mediaType==="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"&&(!src.data.body.trim()||soleBuyerWorkbookCover(src.data));
     const coveredMedia=attachments.length>0&&attachments.every(a=>s.boundMedia?.[a.id]===a.sha256);
     if(attachments.length&&!attachmentEvidence&&call.name==="get_inventory_coverage"){
       if(soleWorkbook)s.sourceAccountingUnverified=true;
       if(s.remainingInputs!==undefined)s.remainingInputs=Math.max(s.remainingInputs,cursor.remainingSourceLineCount);
       else if(coveredMedia)s.remainingInputs=cursor.remainingSourceLineCount;
     }else{
       s.remainingInputs=cursor.remainingSourceLineCount;
       if(soleWorkbook&&office)s.sourceAccountingUnverified=false;
       else if(soleWorkbook&&!office)s.sourceAccountingUnverified=true;
     }
     s.uncheckedRows=cursor.uncheckedLineCount;s.unknownStockCount=cursor.unknownStockCount;
     envelope.data={...(envelope.data as Record<string,unknown>),...cursor,remainingSourceLineCount:s.sourceAccountingUnverified?(s.remainingInputs||null):s.remainingInputs??null,sourceAccountingUnverified:!!s.sourceAccountingUnverified,...(office&&src.data.allowDocumentProcessing&&call.name==="read_request"?{demandDocument:{id:office.id,format:office.format,sha256:office.sha256,rows:office.rows.map((r,i)=>({sourceLine:i+1,description:r.cells[1],quantityText:r.cells[2],unitText:r.cells[3],sourceRow:r.locator.row}))}}:{})};
    }
    const good=envelope.ok;
    await append(tx,org,j,s,"call:"+pre.n+":"+call.call_id,"TOOL_RESULT",{callId:call.call_id,operation,tool:good?call.name:"rejected",recordIds:envelope.recordIds,code:envelope.code,sourceId:src.data.sourceId});
    const text=JSON.stringify(envelope);
    const pixels=good&&call.name==="read_request"&&raster&&src.data.allowImageProcessing&&raster.version===src.version?raster:null;
    const output=pixels?[{type:"input_text",text},{type:"input_image",image_url:pixels.image,detail:"high"}]:text;
    out.push({type:"function_call_output",call_id:call.call_id,output});
   }
   await append(tx,org,j,s,"model-result:"+pre.n,"MODEL_RESULT",{ordinal:pre.n,responseId:reply.id,model:cfg.model,inputTokens:usage?.input_tokens??null,outputTokens:usage?.output_tokens??null,issue:reply.issue});
   if(!reply.issue&&!out.length){s.phase=s.boundStockDraft?"AWAITING_QUOTATION_APPROVAL":s.rfq?"WAITING_SUPPLIER":s.stock?"INVENTORY_OBSERVED":s.demand?"INVENTORY_PENDING":s.read?"READ_AWAITING_EXTRACTION":"EXCEPTION";s.lastCode=s.boundStockDraft?"CUSTOMER_DRAFT_BOUND_FOR_OWNER":s.rfq?(s.rfqReceipt==="RFQ_ACCEPTED_BY_TRANSPORT"?"RFQ_ACCEPTED_WAITING_REPLY":"RFQ_RECORDED_WAITING_REPLY"):s.stock?"INVENTORY_OBSERVED":s.demand?"INVENTORY_NOT_YET_CHECKED":s.read?"DEMAND_NOT_YET_PERSISTED":"NO_VALID_TOOL_ACTION";if(s.sourceAccountingUnverified||s.remainingInputs||s.uncheckedRows){s.phase="PARTIAL_WORKLIST";s.lastCode="SOURCE_OR_INVENTORY_ROWS_OUTSTANDING";}}
   if(!step?.pausedReading&&!out.length&&!reply.issue&&s.unknownStockCount&&!s.sourceAccountingUnverified&&!s.remainingInputs&&!s.uncheckedRows)await planStockProbe(tx,org,j,s,src.data.stockRecheckSeconds);
   await put(tx,org,j,s);return out;
  });
  if(reply.issue)return stop(reply.issue);
  for(const entry of outputs){if(typeof entry.output!=="string")continue;const v=parseJson<{code?:string;recordIds?:string[]}>(entry.output,{});if(v.code!=="STOCK_DRAFT_NEEDS_BINDING"||!v.recordIds?.[0])continue;
   const id=v.recordIds[0],allowed=await permitted(async tx=>{const s=await loadState(tx,j),src=await source(tx,org,j);return s?.pendingStockDraft===id&&src.data?.stockDraftEnabled&&src.version===s.sourceVersion});
   const bound=allowed?await bindStockDraft(id,org,j.enquiryId):{ok:false,code:"DRAFT_SCOPE_CHANGED",recordIds:[],evidenceRefs:[],retryable:false};entry.output=JSON.stringify(bound);
   await permitted(async tx=>{const s=await loadState(tx,j);if(!s||s.pendingStockDraft!==id)return;if(bound.ok){s.boundStockDraft=id;delete s.pendingStockDraft;}await put(tx,org,j,s);await append(tx,org,j,s,"stock-draft-bound:"+pre.n,"DRAFT_BINDING",{code:bound.code,recordIds:bound.recordIds});});
  }
  if(step){if(outputs.length!==1)throw Error("CASE_TOOL_RESULT_MISSING");step.finish(outputs[0].output);return result("CASE_ACTION_RETURNED");}
  if(!outputs.length){const saved=await permitted(tx=>loadState(tx,j));if(saved?.retryTools)return stop(saved.retryTools,true);if(saved?.phase==="PARTIAL_WORKLIST")return stop("SOURCE_OR_INVENTORY_ROWS_OUTSTANDING",true);return result("NO_COMMERCIAL_COMPLETION");}
  history=[...history,...reply.items,...outputs];
 }
 return stop("TURN_BUDGET_CHECKPOINT",true);
}

/** A persisted execution machine is ownership, not a tenant policy or classifier result. */
export function decodeExistingResponsesState(raw:string|null|undefined):State|null{
 const s=parseJson<State|null>(raw,null);
 if(!s||s.version!==1||s.engine!=="RESPONSES"||typeof s.sourceVersion!=="string"||!/[a-f0-9]{64}/.test(s.sourceVersion)||s.sourceVersion.length!==64||!Number.isSafeInteger(s.calls)||s.calls<0||typeof s.read!=="boolean"||typeof s.phase!=="string"||!s.phase||!(s.lastCode===null||typeof s.lastCode==="string"))return null;
 return s;
}
type Probe={round:number;due:string;cursor:string;resolved:number};
const probeOperation=(j:Job,s:State,p:Probe)=>"procurement.stock.recheck:"+h([j.enquiryId,s.sourceVersion,p.round,p.cursor].join("|"));
async function planStockProbe(tx:Tx,org:string,j:Job,s:State,delaySeconds:number){
 if(s.probe||!s.unknownStockCount||s.boundStockDraft||(s.probeRounds??0)>=2)return;
 const policy=await tx.sourcingPolicy.findFirst({where:{organizationId:org},select:{pausedAt:true}});if(!policy||policy.pausedAt)return;
 const p={round:(s.probeRounds??0)+1,due:new Date(Date.now()+delaySeconds*1000).toISOString(),cursor:"",resolved:0};s.probe=p;
 await enqueueJob({type:"PROCUREMENT_STOCK_RECHECK",payload:{enquiryId:j.enquiryId,version:s.sourceVersion,round:String(p.round),cursor:p.cursor},idempotencyKey:probeOperation(j,s,p),runAfter:new Date(p.due)},tx);
 await tx.jobProgressEvent.create({data:{organizationId:org,enquiryId:j.enquiryId,jobId:j.jobId,state:"INVENTORY",message:s.unknownStockCount+" line(s) have unconfirmed stock. A warehouse recheck is scheduled; no shortage or purchase is assumed.",detailJson:JSON.stringify({nextAt:p.due,round:p.round})}});
}
// This tool schedules a qualified warehouse read only; no outreach or commercial action follows from the timer itself.
export async function caseScheduleWarehouseRead(tx:Tx,org:string,j:Job,version:string){
 const s=await loadState(tx,j),src=await source(tx,org,j);
 if(!src.data||!s||src.version!==version||s.sourceVersion!==version||!s.unknownStockCount||s.sourceAccountingUnverified||s.remainingInputs||s.uncheckedRows||s.boundStockDraft||s.probe||(s.probeRounds??0)>=2)return {ok:false,code:"WAREHOUSE_RECHECK_NOT_CURRENT"};
 await planStockProbe(tx,org,j,s,src.data.stockRecheckSeconds);if(!s.probe)return {ok:false,code:"WAREHOUSE_RECHECK_NOT_AUTHORIZED"};
 await put(tx,org,j,s);return {ok:true,code:"WAREHOUSE_RECHECK_SCHEDULED"};
}
export async function runProcurementStockRecheck(j:Job,version:string,round:number,cursor:string){
 const org=await requireTenantId();return leased(org,j,async tx=>{
  const s=await loadState(tx,j),src=await source(tx,org,j),p=s?.probe;
  if(!s||!p||s.sourceVersion!==version||src.version!==version||p.round!==round||p.cursor!==cursor)return {ok:true,message:"Obsolete warehouse recheck skipped."};
  if(!src.data||p.due>new Date().toISOString()){return {ok:false,message:"Current warehouse check permission or due time is not established."};}
  const policy=await tx.sourcingPolicy.findFirst({where:{organizationId:org},select:{pausedAt:true}});
  if(!policy||policy.pausedAt||s.boundStockDraft){delete s.probe;await put(tx,org,j,s);return {ok:true,message:"Warehouse recheck no longer authorized or needed."};}
  const page=await tx.enquiryItem.findMany({where:{organizationId:org,enquiryId:j.enquiryId,retiredAt:null,sourceKey:{startsWith:"responses:"+src.data.sourceId+":"},...(cursor?{id:{gt:cursor}}:{})},select:{id:true,matchedStockJson:true},orderBy:{id:"asc"},take:21});
  const batch=page.slice(0,20),unknown=batch.filter(r=>{const e=parseJson<{sourceVersion?:string;coverage?:{status?:string}}>(r.matchedStockJson,{});return e.sourceVersion===version&&e.coverage?.status==="UNKNOWN"});
  if(unknown.length){const receipt=await readStock(tx,org,j.enquiryId,src.data,{lineIds:unknown.map(r=>r.id)});if(!receipt.ok)throw Error("WAREHOUSE_SOURCE_RECHECK_REQUIRED");const data=receipt.data as {lines:{status:string}[]};p.resolved+=data.lines.filter(r=>r.status!=="UNKNOWN").length;}
  if(page.length>20){p.cursor=batch.at(-1)!.id;await enqueueJob({type:"PROCUREMENT_STOCK_RECHECK",payload:{enquiryId:j.enquiryId,version,round:String(round),cursor:p.cursor},idempotencyKey:probeOperation(j,s,p)},tx);}
  else{const counts=await sourceWorklist(tx,org,j.enquiryId,src.data,null);s.unknownStockCount=counts.unknownStockCount;s.probeRounds=round;delete s.probe;
   await tx.jobProgressEvent.create({data:{organizationId:org,enquiryId:j.enquiryId,jobId:j.jobId,state:"INVENTORY",message:"Warehouse recheck "+round+": "+p.resolved+" newly resolved; "+counts.unknownStockCount+" still unknown.",detailJson:JSON.stringify({round,knownNow:p.resolved,unknown:counts.unknownStockCount})}});
   if(p.resolved&&!s.rfq&&!s.boundStockDraft){s.phase="INVENTORY_OBSERVED";s.lastCode="WAREHOUSE_INFORMATION_CHANGED";await enqueueJob({type:"EXTRACT_ENQUIRY",payload:{enquiryId:j.enquiryId},idempotencyKey:"procurement.stock.updated:"+h([j.enquiryId,version,round].join("|"))},tx);}
   await planStockProbe(tx,org,j,s,src.data.stockRecheckSeconds);
  }
  await put(tx,org,j,s);return {ok:true,message:"Recorded local stock recheck; no supplier or buyer was contacted."};
 });
}
