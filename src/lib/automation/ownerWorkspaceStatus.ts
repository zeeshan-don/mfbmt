import "server-only";
import {cache} from "react";
import {db} from "../db";
import {parseJson} from "../json";
import {retiredProcurementApprovalTypes} from "../procurement/nativeApprovalGate";

const docTypes=["CUSTOMER_QUOTATION","SUPPLIER_PO"];
const digest=(v:unknown)=>typeof v==="string"&&/^[a-f0-9]{64}$/.test(v);
/** Read-only pending records, not permission to send. The approval action still
 * independently revalidates the document, recipient, source and current policy. */
export const ownerPendingApprovals=cache(async(org:string)=>{
 const rows=await db.approval.findMany({where:{organizationId:org,status:"PENDING",invalidatedAt:null,OR:[{expiresAt:null},{expiresAt:{gt:new Date()}}],type:{notIn:[...retiredProcurementApprovalTypes]}},select:{id:true,type:true,entityId:true,enquiryId:true,contentHash:true,boundRecipient:true,boundSender:true,boundMailboxRole:true,documentVersion:true,enquiry:{select:{archivedAt:true,organizationId:true}}}});
 const docs=rows.filter(r=>docTypes.includes(r.type)&&r.enquiryId&&r.enquiry?.organizationId===org&&!r.enquiry.archivedAt&&digest(r.contentHash)&&r.boundRecipient&&r.boundSender&&r.documentVersion&&r.boundMailboxRole===(r.type==="CUSTOMER_QUOTATION"?"SALES":"PROCUREMENT"));
 const keys=docs.flatMap(r=>["procurement.case.v2:"+r.enquiryId,"procurement.agent.run.v1:"+r.enquiryId]);
 const current=new Map(keys.length?(await db.appSetting.findMany({where:{organizationId:org,key:{in:[...new Set(keys)]}},select:{key:true,value:true}})).map(r=>[r.key,r.value]):[]);
 const [quotes,purchases]=await Promise.all([
  db.customerQuotation.findMany({where:{organizationId:org,id:{in:docs.filter(r=>r.type==="CUSTOMER_QUOTATION").map(r=>r.entityId)},status:"AWAITING_APPROVAL",sentAt:null},select:{id:true,enquiryId:true,version:true,customerEmail:true}}),
  db.purchaseOrder.findMany({where:{organizationId:org,id:{in:docs.filter(r=>r.type==="SUPPLIER_PO").map(r=>r.entityId)},status:"AWAITING_APPROVAL",sentAt:null},select:{id:true,version:true,salesOrder:{select:{organizationId:true,enquiryId:true}},supplier:{select:{organizationId:true,email:true}}}})
 ]);
 const valid=docs.filter(r=>{const exact=r.type==="CUSTOMER_QUOTATION"?quotes.some(q=>q.id===r.entityId&&q.enquiryId===r.enquiryId&&r.documentVersion==="v"+q.version&&q.customerEmail?.trim().toLowerCase()===r.boundRecipient?.trim().toLowerCase()):purchases.some(p=>p.id===r.entityId&&p.salesOrder?.organizationId===org&&p.salesOrder.enquiryId===r.enquiryId&&p.supplier.organizationId===org&&r.documentVersion==="v"+p.version&&p.supplier.email?.trim().toLowerCase()===r.boundRecipient?.trim().toLowerCase());if(!exact)return false;const m=parseJson<{version?:string;history?:unknown;revision?:number}>(current.get("procurement.case.v2:"+r.enquiryId)??null,{}),s=parseJson<{sourceVersion?:string;engine?:string}>(current.get("procurement.agent.run.v1:"+r.enquiryId)??null,{});return digest(m.version)&&m.version===s.sourceVersion&&s.engine==="RESPONSES"&&Array.isArray(m.history)&&Number.isSafeInteger(m.revision);});
 const other=rows.filter(r=>!docTypes.includes(r.type)&&(!r.enquiry||r.enquiry.organizationId===org&&!r.enquiry.archivedAt));
 const ids=[...valid,...other].map(r=>r.id);return {ids,quotation:valid.filter(r=>r.type==="CUSTOMER_QUOTATION").length,purchase:valid.filter(r=>r.type==="SUPPLIER_PO").length,other:other.length,total:ids.length};
});

export function ownerHoldDescription(code:string|undefined){
 if(code==="SUPPLIER_RESPONSE_EXPIRED")return "A supplier did not answer by the response deadline. No further commercial commitment was made; a later verified reply can still be processed.";
 if(/RECONCILIATION_REQUIRED/.test(code??""))return "Argus cannot verify whether the previous action finished. It is preserving the record and will not repeat an uncertain operation.";
 if(/BUDGET|LIMIT|RATE_LIMIT/.test(code??""))return "The authorized processing or service allowance has been reached. Argus cannot safely continue using more resources.";
 if(/CONFIGURATION|AUTHORITY|PERMISSION|MODEL_ACCESS/.test(code??""))return "A required connection, processing permission or service setting is not currently established.";
 if(/SOURCE|ATTACHMENT|EXTRACT|INVALID_SELECTION/.test(code??""))return "Argus could not reconcile the original request with the recorded product or document evidence.";
 return "Argus could not establish enough current evidence for the next step. The case is held without further commercial commitments.";
}

/** Bounded reads of persisted native work, not legacy stage labels. Ordinary
 * dependency waits and recoverable owned processing are separate from holds. */
export async function ownerNativeWorkStatus(org:string,onlyIds?:readonly string[]){
 const stageById:Record<string,string>={},nativeIds:string[]=[],holds:{id:string;ref:string;detail:string}[]=[];let supplier=0,buyer=0,rechecking=0,processing=0,owner=0;
 let cursor:string|undefined;
 for(;;){
  const cases=await db.enquiry.findMany({where:{organizationId:org,archivedAt:null,status:{notIn:["IGNORED","REJECTED","CLOSED"]},...(onlyIds?{id:{in:[...onlyIds]}}:{})},orderBy:{id:"asc"},take:128,...(cursor?{cursor:{id:cursor},skip:1}:{}),select:{id:true,publicRef:true}});
  if(!cases.length)break;
  const settings=await db.appSetting.findMany({where:{organizationId:org,key:{in:cases.flatMap(e=>["procurement.case.v2:"+e.id,"procurement.agent.run.v1:"+e.id])}},select:{key:true,value:true}});
  const byKey=new Map(settings.map(s=>[s.key,s.value]));
  const owned=cases.flatMap(e=>{const m=parseJson<{version?:string;history?:unknown;last?:string;held?:boolean;claim?:string;lastProof?:string;revision?:number}>(byKey.get("procurement.case.v2:"+e.id)??null,{}),s=parseJson<{sourceVersion?:string;engine?:string}>(byKey.get("procurement.agent.run.v1:"+e.id)??null,{});return digest(m.version)&&m.version===s.sourceVersion&&s.engine==="RESPONSES"&&Array.isArray(m.history)&&Number.isSafeInteger(m.revision)?[{e,m}]:[];});
  const waiting=owned.filter(({m})=>m.last==="WAITING"&&!m.held&&!m.claim&&digest(m.lastProof));
  const dependencies=waiting.length?await db.sourcingEvent.findMany({where:{organizationId:org,enquiryId:{in:waiting.map(({e})=>e.id)},type:"PROC_CASE_WAIT_DEPENDENCY"},distinct:["enquiryId"],orderBy:[{createdAt:"desc"},{id:"desc"}],select:{enquiryId:true,payloadJson:true}}):[];
  const waitByCase=new Map(dependencies.map(d=>[d.enquiryId,parseJson<{wakeOn?:string}>(d.payloadJson,{}).wakeOn]));
  for(const {e,m} of owned){nativeIds.push(e.id);
   if(m.held||["SAFETY_REVIEW_REQUIRED","INVALID_WAIT_REVIEW","MODEL_RECONCILIATION_REQUIRED","EFFECT_RECONCILIATION_REQUIRED","CASE_CONTEXT_LIMIT","SUPPLIER_RESPONSE_EXPIRED"].includes(m.last??"")){stageById[e.id]="Needs attention";const actions:Record<string,string>={read_request:"Read original request",inspect_original_attachment:"Checked original attachment",save_extracted_demand:"Recorded requested products",get_inventory_coverage:"Checked inventory",research_supplier_candidates:"Researched suppliers",prepare_and_queue_rfq:"Prepared supplier requests",read_supplier_reply:"Read supplier reply",record_supplier_offers:"Checked supplier offers",record_verified_supplier_offers:"Checked verified supplier offers",calculate_commercial_plan:"Calculated commercial terms",prepare_customer_quotation:"Prepared quotation",read_customer_acceptance:"Checked buyer response"};const last=Array.isArray(m.history)?m.history.filter((h:unknown)=>!!h&&typeof h==="object"&&"action" in h&&typeof h.action==="string"&&actions[h.action]).at(-1) as {action:string;ok?:boolean}|undefined:undefined;holds.push({id:e.id,ref:e.publicRef,detail:ownerHoldDescription(m.last)+(last?" Last recorded work: "+actions[last.action]+(last.ok===true?".":" (not completed)."):"")});continue;}
   const wake=waitByCase.get(e.id);if(wake==="SUPPLIER_REPLY_RECEIVED"||wake==="SUPPLIER_FOLLOWUP_DUE"){supplier++;stageById[e.id]="Waiting for supplier replies";}
   else if(wake==="CUSTOMER_ACCEPTANCE_RECEIVED"){buyer++;stageById[e.id]="Waiting for customer reply";}else if(wake==="WAREHOUSE_JOB_DUE"){rechecking++;stageById[e.id]="Scheduled stock recheck";}else if(wake==="OWNER_DECISION_RECORDED"){owner++;stageById[e.id]="Awaiting owner decision";}else{processing++;if(m.claim)stageById[e.id]="Processing";}
  }
  if(cases.length<128)break;cursor=cases[cases.length-1].id;
 }
 return {nativeIds,holds,supplier,buyer,rechecking,processing,owner,stageById};
}
