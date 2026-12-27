import {db} from "../db";
import {parseJson} from "../json";
type Snapshot={sourceVersion?:string;boundMedia?:Record<string,string>;phase?:string;lastCode?:string;remainingInputs?:number;sourceAccountingUnverified?:boolean;uncheckedRows?:number;unknownStockCount?:number;nextAt?:string;probe?:{due?:string}};
const reason=(phase:string|undefined,code:string|undefined)=>{const known:Record<string,string>={
 MODEL_REFUSED:"The model declined to interpret this request.",MODEL_RESPONSE_INVALID:"The model returned an unreadable result.",MODEL_PROJECT_CONFIGURATION_REQUIRED:"The configured model project is not available.",MODEL_ACCESS_REJECTED:"The model project rejected access.",MODEL_TEMPORARILY_UNAVAILABLE:"The model provider is temporarily unavailable.",MODEL_CONNECTION_UNAVAILABLE:"The model connection timed out or failed.",SOURCE_VERSION_CHANGED:"The source changed after it was read.",AI_BUDGET_NOT_VERIFIED:"There is no confirmed budget for another model call.",WORKFLOW_CALL_LIMIT:"The configured interpretation limit was reached.",SOURCE_OR_INVENTORY_ROWS_OUTSTANDING:"Some current rows still need interpretation or a stock check.",PUBLIC_RESEARCH_RETRYABLE:"Public supplier research is temporarily unavailable."};return code&&known[code]|| (phase==="EXCEPTION"?"The current source or processing permission needs checking.":null);};
export async function readProcurementProgress(org:string,enquiryId:string){
 const row=await db.appSetting.findFirst({where:{organizationId:org,key:"procurement.agent.run.v1:"+enquiryId},select:{value:true}});if(!row)return null;
 const s=parseJson<Snapshot>(row.value,{});const [policy,approvals,sent,receipts,queue,issued,ordered,activeLines]=await Promise.all([
 db.sourcingPolicy.findFirst({where:{organizationId:org},select:{pausedAt:true}}),
 db.approval.findMany({where:{organizationId:org,enquiryId,status:"PENDING",invalidatedAt:null,contentHash:{not:null},type:{in:["CUSTOMER_QUOTATION","SUPPLIER_PO"]}},select:{id:true,type:true},take:3}),
 db.sourcingMessage.count({where:{organizationId:org,enquiryId,kind:{in:["RFQ_INITIAL","RFQ_AMENDMENT"]},status:"SENT",providerMessageId:{not:null}}}),
 db.sourcingMessage.findMany({where:{organizationId:org,enquiryId,kind:{in:["RFQ_INITIAL","RFQ_AMENDMENT"]},status:"SENT",providerMessageId:{not:null}},orderBy:{sentAt:"desc"},take:3,select:{providerMessageId:true}}),
 db.sourcingMessage.count({where:{organizationId:org,enquiryId,status:{in:["UNKNOWN","UNCERTAIN","UNKNOWN_DELIVERY","SENDING"]}}}),
 db.customerQuotation.findFirst({where:{organizationId:org,enquiryId,status:"SENT",sentAt:{not:null}},orderBy:{version:"desc"},select:{quoteNumber:true,version:true}}),
 db.purchaseOrder.count({where:{organizationId:org,salesOrder:{enquiryId},status:"SENT",sentAt:{not:null}}}),
 db.enquiryItem.count({where:{organizationId:org,enquiryId,retiredAt:null}})]);
 const record=await db.appSetting.findFirst({where:{organizationId:org,key:"procurement.case.v2:"+enquiryId},select:{value:true}});
 const c=parseJson<{held?:boolean;last?:string}>(record?.value??null,{});const heldReason=c.held||c.last&&/HELD|RECONCIL|GOVERNOR_|CONFIGURATION_REQUIRED|INVALID_SELECTION|CASE_CONTEXT_LIMIT/.test(c.last)?"Current case stopped safely: "+String(c.last??"PROOF_REQUIRED")+". No further send is authorized by this state.":null;
 // Older snapshots can have a body-only zero after checking inventory.
 // Do not display this as complete for an unbound current buyer workbook.
 const triage=parseJson<{sourceVersion?:string;sourceId?:string;state?:string}>((await db.appSetting.findFirst({where:{organizationId:org,key:"procurement.case.triage.v1:"+enquiryId},select:{value:true}}))?.value??null,{});
 const currentWorkbook=triage.state==="DEMAND"&&triage.sourceVersion===s.sourceVersion&&triage.sourceId?await db.attachment.findMany({where:{organizationId:org,messageId:triage.sourceId},select:{id:true,sha256:true,mimeType:true},take:2}):[];
 const unverified=!!s.sourceAccountingUnverified||currentWorkbook.length===1&&currentWorkbook[0].mimeType==="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"&&s.boundMedia?.[currentWorkbook[0].id]!==currentWorkbook[0].sha256;
 const pendingSourceLines=unverified?(s.remainingInputs||null):s.remainingInputs??null;
 const broken=heldReason??reason(s.phase,s.lastCode),open=(pendingSourceLines??0)+(s.uncheckedRows??0);
 const stage=policy?.pausedAt?"Automation paused":queue?"Checking outbound delivery":approvals.some(a=>a.type==="SUPPLIER_PO")?"Supplier purchase awaits approval":approvals.some(a=>a.type==="CUSTOMER_QUOTATION")?"Customer quotation awaits approval":ordered?"Supplier purchase dispatched":issued?"Waiting for the buyer's response":broken||s.phase==="EXCEPTION"?"Processing needs attention":open||unverified?"Reading remaining items":sent?"Waiting for supplier responses":s.unknownStockCount?"Stock not yet confirmed":s.phase==="INVENTORY_OBSERVED"?"Stock checked":"Reading the request";
 const next=policy?.pausedAt?"Incoming records are preserved. No new dispatch while paused.":queue?"Reconcile the existing delivery receipt before sending again.":approvals.length?"Review the pending document and its exact recipient.":ordered?"Track the supplier acknowledgement.":issued?"Match the next buyer reply to "+issued.quoteNumber+" v"+issued.version+".":broken|| (s.probe?.due?"Recheck warehouse stock.":sent?"Match replies to the existing RFQs.":"Continue eligible work from the stored source.");
 const due=!policy?.pausedAt? s.phase==="RETRY_SCHEDULED"?s.nextAt:s.probe?.due:undefined;
 return {stage,next,due:due&&Number.isFinite(Date.parse(due))?new Date(due).toISOString():null,activeLines,pendingSourceLines,uncheckedRows:s.uncheckedRows??0,unconfirmedStock:s.unknownStockCount??0,sent,receiptIds:receipts.flatMap(r=>r.providerMessageId?[r.providerMessageId]:[]),approvalCount:approvals.length,reason:broken};
}
