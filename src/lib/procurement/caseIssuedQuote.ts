import type {Prisma} from "@prisma/client";import type {CaseFrame,Scope} from "./casePlanner";import type {CaseJob,Memory} from "./caseActions";import {parseJson} from "../json";
type R={id:string;quote:string;version:string;exact:boolean};
export async function protectBoundQuote(tx:Prisma.TransactionClient,s:Scope,j:CaseJob,m:Memory,f:CaseFrame,reads:R[]){
 const binding=m.history.findLast(x=>x.ok&&x.action==="prepare_customer_quotation"&&x.code==="CUSTOMER_DRAFT_BOUND_FOR_OWNER"&&x.refs.length===2);if(!binding)return;
 const [qid,aid]=binding.refs;
 const q=await tx.customerQuotation.findFirst({where:{id:qid,organizationId:s.tenant,enquiryId:s.enquiry,status:{in:["AWAITING_APPROVAL","SENT"]}},select:{id:true,version:true,status:true,sentAt:true,sentTo:true,providerMessageId:true}});if(!q)return;
 const a=await tx.approval.findFirst({where:{id:aid,organizationId:s.tenant,enquiryId:s.enquiry,entityId:qid,type:"CUSTOMER_QUOTATION",documentVersion:"v"+q.version,status:q.status==="SENT"?"APPROVED":"PENDING",boundMailboxRole:"SALES",boundRecipient:{not:null},contentHash:{not:null},invalidatedAt:null},select:{boundRecipient:true}});
 if(!a||q.status==="SENT"&&(!q.sentAt||!q.providerMessageId||a.boundRecipient!==q.sentTo))return;
 // Priced supplier events preceding this bound document cannot replace its terms. Buyer actions recheck issuer, current version and commercial guards separately.
 const prior=m.history.slice(0,m.history.indexOf(binding)+1);const oldSupplier=new Set(f.events.filter(x=>x.lane==="supplier"&&prior.some(r=>r.event===x.id&&r.version===x.version&&r.ok)).map(x=>x.id));f.operations=f.operations.filter(o=>!oldSupplier.has(o.eventId)&&(!f.events.some(e=>e.id===o.eventId&&e.lane==="request")||o.spec.name==="read_request"));
 const last=m.history.at(-1);if(!last||last.ok||last.action!=="calculate_commercial_plan"||last.code!=="OFFER_SCOPE_CHANGED"||!oldSupplier.has(last.event))return;
 const job=await tx.backgroundJob.findFirst({where:{organizationId:s.tenant,id:j.jobId,status:"PROCESSING",type:"PROCUREMENT_AGENT_BUYER",lockedBy:j.workerId,attempts:j.attempt},select:{payloadJson:true}}),wake=parseJson<{eventId?:string;enquiryId?:string}>(job?.payloadJson??null,{});
 const candidate=reads.find(r=>r.id===wake.eventId&&r.quote===qid&&r.exact);if(q.status!=="SENT"||!candidate||wake.enquiryId!==s.enquiry||m.history.some(r=>r.event===candidate.id&&r.version===candidate.version)){// Do not clear the stale-effect hold on an unsigned, conditional, duplicate or unrelated message.
 f.operations=f.operations.filter(o=>!f.events.some(e=>e.id===o.eventId&&e.lane==="buyer"));return;}
 f.events=f.events.filter(e=>e.id===candidate.id&&e.version===candidate.version&&e.lane==="buyer");f.operations=f.operations.filter(o=>o.eventId===candidate.id&&o.spec.name==="read_customer_acceptance"&&o.effect==="read");f.facts.exactIssuedQuoteReadOnly=true;f.waits=[];
}