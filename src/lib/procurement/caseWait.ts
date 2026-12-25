import {createHash} from "node:crypto";
import type {Prisma} from "@prisma/client";
export type WaitProof={dependencyId:string;wakeOn:"WAREHOUSE_JOB_DUE"|"SUPPLIER_REPLY_RECEIVED"|"OWNER_DECISION_RECORDED"|"CUSTOMER_ACCEPTANCE_RECEIVED";dueAt?:string};
const hash=(s:string)=>createHash("sha256").update(s).digest("hex");
export async function caseWaitProofs(tx:Prisma.TransactionClient,tenant:string,enquiry:string,version:string,probe:unknown):Promise<WaitProof[]>{
 const out:WaitProof[]=[];const add=(wakeOn:WaitProof["wakeOn"],id:string,due?:Date)=>out.push({dependencyId:"dep_"+hash(JSON.stringify([tenant,enquiry,version,wakeOn,id,due?.toISOString()])).slice(0,24),wakeOn,...(due?{dueAt:due.toISOString()}:{})});
 const p=probe as {round?:number;cursor?:string}|null;if(p&&Number.isSafeInteger(p.round)&&typeof p.cursor==="string"){const k="procurement.stock.recheck:"+hash([enquiry,version,p.round,p.cursor].join("|"));const job=await tx.backgroundJob.findFirst({where:{organizationId:tenant,idempotencyKey:k,type:"PROCUREMENT_STOCK_RECHECK",status:"QUEUED"},select:{id:true,runAfter:true}});if(job)add("WAREHOUSE_JOB_DUE",job.id,job.runAfter)}
 const approvals=await tx.approval.findMany({where:{organizationId:tenant,enquiryId:enquiry,type:{in:["CUSTOMER_QUOTATION","SUPPLIER_PO"]},status:"PENDING",invalidatedAt:null,contentHash:{not:null},boundRecipient:{not:null}},select:{id:true,contentHash:true},orderBy:{id:"asc"},take:4});for(const a of approvals)add("OWNER_DECISION_RECORDED",a.id+":"+a.contentHash);
 const latest=await tx.sourcingMessage.findFirst({where:{organizationId:tenant,enquiryId:enquiry,kind:{in:["RFQ_INITIAL","NEGOTIATION"]},status:"SENT",providerMessageId:{not:null},threadId:{not:null},sentAt:{not:null}},select:{id:true,sentAt:true},orderBy:[{sentAt:"desc"},{id:"asc"}]});
 if(latest?.sentAt){const reply=await tx.sourcingMessage.findFirst({where:{organizationId:tenant,enquiryId:enquiry,kind:"PROCUREMENT_AGENT_REPLY",status:"RECEIVED",receivedAt:{gte:latest.sentAt}},select:{id:true}});if(!reply&&!approvals.length)add("SUPPLIER_REPLY_RECEIVED",latest.id)}
 const q=await tx.customerQuotation.findFirst({where:{organizationId:tenant,enquiryId:enquiry,status:"SENT",providerMessageId:{not:null},sentAt:{not:null}},select:{id:true,version:true,sentAt:true},orderBy:{version:"desc"}});if(q?.sentAt&&!approvals.length){const b=await tx.sourcingMessage.findFirst({where:{organizationId:tenant,enquiryId:enquiry,kind:"PROCUREMENT_AGENT_BUYER",status:"RECEIVED",receivedAt:{gte:q.sentAt}},select:{id:true}});if(!b)add("CUSTOMER_ACCEPTANCE_RECEIVED",q.id+":"+q.version)}
 return out;
}
// Once a bound owner approval for a supplier purchase order is pending and the only
// remaining case operations are re-reads of the unchanged buyer request, the case has no
// autonomous work left: the next step is the owner's decision. Withdraw those re-reads and
// expose the gate so the runtime parks as WAITING on the listed owner dependency instead of
// letting the planner re-read until the call budget is exhausted. Any other offered
// operation (buyer, supplier, write or outbound work) leaves the frame untouched.
export function parkForPendingOwnerDecision(f:{operations:{spec:{name:string};effect:string}[];waits?:WaitProof[];facts:Record<string,unknown>},pendingSupplierPurchaseApprovals:number):boolean{
 const owner=(f.waits??[]).filter(d=>d.wakeOn==="OWNER_DECISION_RECORDED");
 if(pendingSupplierPurchaseApprovals<1)return false;
 if(!owner.length||!f.operations.length||!f.operations.every(o=>o.effect==="read"&&o.spec.name==="read_request"))return false;
 f.operations=[];f.facts={...f.facts,pendingOwnerApproval:{status:"PENDING",next:"WAIT_FOR_OWNER_DECISION",dependencies:owner.map(d=>d.dependencyId)}};
 return true;
}
