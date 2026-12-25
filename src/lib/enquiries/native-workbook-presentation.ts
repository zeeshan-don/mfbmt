import {db} from "../db";
import {parseJson} from "../json";
import {procurementReadiness} from "../workflow/procurementReadiness";
import {parseIndustrialSpecJson} from "../catalog/industrialSpec";
import {procurementUnit} from "../catalog/procurementUnits";
import {caseRequestSource} from "../procurement/responsesAgent";
import {exactStoredWorkbookQuantities} from "../procurement/workbookQuantityProof";

type Line=Parameters<typeof procurementReadiness>[0]&{id:string;sourceKey:string|null;sourceRef:string|null;rawText:string|null;specSource:string};
type Current={sourceId:string;sourceVersion:string;triage:string|null;attachments:Array<{id:string;sha256:string;mediaType:string}>;allowDocumentProcessing:boolean;allowPublicResearch:boolean;allowNonbindingRfq:boolean};
type Machine={version?:number;engine?:string;sourceVersion?:string;read?:boolean;demand?:boolean;phase?:string;lastCode?:string};
type Memory={version?:string;held?:boolean;last?:string;history?:Array<{action:string;event:string;version:string;ok:boolean;code:string;refs?:string[];file?:{id:string;sha:string;code:string}}>};
type StoredReceipt={type:string;payloadJson:string};
const digest=(s:unknown):s is string=>typeof s==="string"&&/^[a-f0-9]{64}$/.test(s);
const held=(code:string|undefined)=>!!code&&/HELD|RECONCIL|GOVERNOR_|CONFIGURATION|required|INVALID|STALE|CHANGED|UNAVAILABLE|FAILED|EXCEPTION|SAFETY_REVIEW|PARTIALLY_BOUND|INCOMPLETE|CALL_LIMIT|BUDGET|CONTEXT_LIMIT/i.test(code);
const xlsx="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
export type NativeWorkbookPresentation={unitUnstated:boolean;sourceUnitOnly:boolean;routineUnitOnly:boolean;caseHeld:boolean;specificationFromWorkbook:boolean;paused:boolean;researchAllowed:boolean;unitDetail:string;caseDetail:string|null};

/** Display classification only, never modifies readiness, source, permissions or approvals. */
export function nativeWorkbookRowPresentation(line:Line,source:Current,machine:Machine,memory:Memory,receipts:StoredReceipt[],paused:boolean,requiresReview:boolean):NativeWorkbookPresentation|null{
 if(source.triage!=="DEMAND"||!source.allowDocumentProcessing||source.attachments.length!==1||!digest(source.sourceVersion)||machine.version!==1||machine.engine!=="RESPONSES"||machine.sourceVersion!==source.sourceVersion||!machine.read||!machine.demand||memory.version!==source.sourceVersion||!Array.isArray(memory.history)||line.retiredAt||line.reviewStatus!=="PENDING"||line.specSource!=="EXTRACTED"||line.specConfirmedAt)return null;
 const a=source.attachments[0];if(a.mediaType!==xlsx||!digest(a.sha256))return null;
 const p=parseJson<{engine?:string;sourceId?:string;sourceVersion?:string;sourceLine?:number;level?:string;descriptionEvidence?:string;quantityText?:string;unitText?:string;office?:{format?:string;attachmentId?:string;sha256?:string;rowDigest?:string;locator?:{row?:number;sheet?:string}};rowReview?:{flags?:unknown};procurementIssues?:unknown;handoff?:{digest?:string}}>(line.extractedJson,{});
 const row=p.office?.locator?.row;
 if(p.engine!=="RESPONSES"||p.level!=="VERIFIED_OFFICE_CELLS"||p.sourceId!==source.sourceId||p.sourceVersion!==source.sourceVersion||p.office?.format!=="XLSX"||p.office.attachmentId!==a.id||p.office.sha256!==a.sha256||!digest(p.office.rowDigest)||!Number.isSafeInteger(row)||!row||row<1||!p.office.locator?.sheet||!Number.isSafeInteger(p.sourceLine)||!p.sourceLine||p.sourceLine<1||line.sourceKey!=="responses:"+source.sourceId+":d:"+a.id+":"+p.sourceLine||line.sourceRef!=="attachment:"+a.id+"#row="+row||p.descriptionEvidence!==line.description||typeof p.quantityText!=="string"||!/^(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?$/.test(p.quantityText)||Number(p.quantityText.replace(/,/g,""))!==line.quantity||!line.quantity||line.quantity<=0||typeof p.unitText!=="string"||line.unit!==procurementUnit(p.unitText)||line.rawText!==[p.sourceLine,line.description,p.quantityText,p.unitText].join("\t")||p.rowReview?.flags||p.procurementIssues)return null;
 // A per-line persisted tool result is proof of actual execution. For a legacy
 // in-place handoff, the exact handoff receipt is not an AI inspection receipt:
 // require a subsequent successful current original inspection in the case ledger.
 const confirmed=receipts.some(r=>{
  const v=parseJson<{sourceId?:string;sourceVersion?:string;tool?:string;code?:string;recordIds?:string[];digest?:string;lineIds?:string[]}>(r.payloadJson,{});
  if(v.sourceVersion!==source.sourceVersion)return false;
  if(r.type==="PROC_AGENT_TOOL_RESULT")return v.sourceId===source.sourceId&&v.tool==="save_extracted_demand"&&v.code==="DEMAND_ROWS_STORED"&&Array.isArray(v.recordIds)&&v.recordIds.includes(line.id);
  return r.type==="PROC_CASE_LEGACY_WORKBOOK_HANDOFF"&&digest(p.handoff?.digest)&&v.digest===p.handoff.digest&&Array.isArray(v.lineIds)&&v.lineIds.includes(line.id)&&memory.history!.some(h=>h.ok&&h.event===source.sourceId&&h.version===source.sourceVersion&&h.action==="inspect_original_attachment"&&h.code==="ORIGINAL_CELL_EVIDENCE"&&h.file?.id===a.id&&h.file.sha===a.sha256);
 });
 if(!confirmed)return null;
 const readiness=procurementReadiness(line);if(readiness.status==="NEEDS_REVIEW"||readiness.status==="BLOCKED")return null;
 const spec=parseIndustrialSpecJson(line.industrialSpecJson),ref="workbook-row:"+row+":"+p.office.rowDigest;
 const specificationFromWorkbook=!!spec&&spec.source==="EXTRACTED"&&Object.entries(spec.attributes).filter(([,v])=>!!v).length>0&&Object.entries(spec.attributes).filter(([,v])=>!!v).every(([key])=>spec.attributeProvenance?.[key]?.source==="DOCUMENT_EXTRACTED"&&spec.attributeProvenance[key]?.ref===ref);
 const unitUnstated=p.unitText===""&&line.unit===null;
 const sourceUnitOnly=unitUnstated&&!requiresReview&&readiness.reasons.length===1&&readiness.reasons[0]==="missing:unit";
 const caseHeld=!!memory.held||held(memory.last)||held(machine.lastCode)||machine.phase==="EXCEPTION";
 const routineUnitOnly=sourceUnitOnly&&!caseHeld;
 const researchAllowed=!paused&&!caseHeld&&(source.allowPublicResearch||source.allowNonbindingRfq);
 const unitDetail="The original workbook does not state the order unit. It can be clarified through a nonbinding supplier inquiry when separately authorized. Pricing and purchase still require verified terms."+(!source.allowPublicResearch&&!source.allowNonbindingRfq?" Supplier research is not authorized for this source.":"");
 const caseDetail=[paused?"Automation is paused; no supplier research or email will start.":null,caseHeld?"The case has a separate recorded processing hold; no new supplier activity is implied.":null].filter(Boolean).join(" ")||null;
 return {unitUnstated,sourceUnitOnly,routineUnitOnly,caseHeld,specificationFromWorkbook,paused,researchAllowed,unitDetail,caseDetail};
}

/** Recheck the retained source and durable machine, without re-reading provider
 * files or performing a model call. Fail closed to the ordinary review UI. */
export async function readNativeWorkbookPresentation(org:string,enquiryId:string,lines:Line[],requiresReview:boolean){
 const empty=new Map<string,NativeWorkbookPresentation>();
 if(!lines.some(l=>l.sourceKey?.startsWith("responses:")&&l.extractedJson?.includes('"VERIFIED_OFFICE_CELLS"')))return empty;
 try{return await db.$transaction(async tx=>{
  const [owner,run,policy,events]=await Promise.all([
   tx.appSetting.findFirst({where:{organizationId:org,key:"procurement.case.v2:"+enquiryId},select:{value:true}}),
   tx.appSetting.findFirst({where:{organizationId:org,key:"procurement.agent.run.v1:"+enquiryId},select:{value:true}}),
   tx.sourcingPolicy.findFirst({where:{organizationId:org},select:{pausedAt:true}}),
   tx.sourcingEvent.findMany({where:{organizationId:org,enquiryId,type:{in:["PROC_AGENT_TOOL_RESULT","PROC_CASE_LEGACY_WORKBOOK_HANDOFF"]}},select:{type:true,payloadJson:true},orderBy:{createdAt:"desc"},take:200}),
  ]);
  if(!owner||!run||!policy)return empty;
  const source=(await caseRequestSource(tx,org,{enquiryId,jobId:"",attempt:0,workerId:""})).data;if(!source)return empty;
  const memory=parseJson<Memory>(owner.value,{}),machine=parseJson<Machine>(run.value,{});
  const provenIds=lines.filter(l=>l.sourceKey?.startsWith("responses:")&&l.extractedJson?.includes('"VERIFIED_OFFICE_CELLS"')).map(l=>l.id);
  const [stored,exact]=await Promise.all([tx.enquiryItem.findMany({where:{organizationId:org,enquiryId,id:{in:provenIds}},select:{id:true,quantity:true}}),
   exactStoredWorkbookQuantities(tx,org,enquiryId,provenIds)]);
  for(const line of lines){
   // Substitute exact PostgreSQL quantity only if the caller supplied that
   // current stored Prisma value. A stale or edited input still fails closed.
   const current=stored.find(r=>r.id===line.id),q=exact.get(line.id);
   if(!current||current.quantity!==line.quantity||q===undefined)continue;
   const view=nativeWorkbookRowPresentation({...line,quantity:q},source,machine,memory,events,!!policy.pausedAt,requiresReview);if(view)empty.set(line.id,view);
  }
  return empty;
 });}catch{return empty;}
}