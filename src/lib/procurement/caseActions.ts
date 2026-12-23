import {createHash} from "node:crypto";
import type {Prisma} from "@prisma/client";
import {caseRequestSource} from "./responsesAgent";
import {caseBuyerScope,caseBuyerTools,runResponsesBuyer} from "./buyerEvent";
import {caseSupplierScope,caseSupplierTools,runResponsesReply} from "./responsesReply";
import {runResponsesExtraction} from "./responsesAgent";
import {procurementToolSpec,intakeToolSpecs,stockCostTool,stockDraftTool,supplierTools,publicLeadTool,type AgentWireConfig} from "./responsesWire";
import type {CaseFrame,Pick,Reply,Receipt,Scope,ToolSpec} from "./casePlanner";
import type {CaseStep} from "./caseStep";
import {parseJson} from "../json";

type Tx=Prisma.TransactionClient;
export type CaseJob={enquiryId:string;jobId:string;workerId:string;attempt:number};
export type Recent={event:string;version:string;action:string;code:string;ok:boolean;refs:string[]};
export type Memory={revision:number;version:string;calls:number;charge:number;last:string;history:Recent[];claim?:string;held?:boolean;resultKey?:string;eventFingerprint?:string};
export const hash=(v:string)=>createHash("sha256").update(v).digest("hex");
type Stored={sourceVersion?:string;read?:boolean;demand?:boolean;stock?:boolean;pricedStock?:string;researched?:boolean;ranked?:string;rfq?:boolean;boundStockDraft?:string;uncheckedRows?:number;remainingInputs?:number};
export async function buildCaseFrame(tx:Tx,scope:Scope,j:CaseJob,m:Memory):Promise<CaseFrame|null>{
 const tenant=scope.tenant, enq=scope.enquiry, src=await caseRequestSource(tx,tenant,j);
 if(!src.data||src.version!==m.version)return null;
 const row=await tx.appSetting.findFirst({where:{organizationId:tenant,key:"procurement.agent.run.v1:"+enq}});
 const s=parseJson<Stored|null>(row?.value??null,null);if(!s||s.sourceVersion!==src.version)return null;
 const f:CaseFrame={revision:m.revision,events:[],operations:[],facts:{recent:m.history.slice(-18),remainingSourceRows:s.remainingInputs??null,uncheckedStock:s.uncheckedRows??null}};
 const add=(id:string,version:string,lane:"request"|"supplier"|"buyer",tools:Record<string,unknown>[])=>{
  f.events.push({id,version,lane});for(const spec of tools){const n=String(spec.name);
   f.operations.push({eventId:id,spec:spec as ToolSpec,effect:n==="prepare_and_queue_rfq"||n==="plan_and_queue_negotiation"?"outbound":/^(read_|get_)/.test(n)?"read":"write"});}
 };
 const ready=!s.uncheckedRows&&!s.remainingInputs;
 add(src.data.sourceId,src.version,"request",[...procurementToolSpec,...(s.read?[intakeToolSpecs[0]]:[]),...(s.demand?[intakeToolSpecs[1]]:[]),
  ...(s.stock&&ready&&src.data.allowCommercialData?[stockCostTool]:[]),...(s.pricedStock&&ready&&src.data.stockDraftEnabled&&!s.boundStockDraft?[stockDraftTool]:[]),
  ...(src.data.allowPublicResearch&&s.stock?[publicLeadTool]:[]),...(src.data.allowNonbindingRfq&&s.stock&&!s.rfq?[supplierTools[0]]:[]),
  ...(src.data.allowNonbindingRfq&&s.researched&&!s.rfq?[supplierTools[1]]:[]),...(src.data.allowNonbindingRfq&&s.ranked&&!s.rfq?[supplierTools[2]]:[])]);
 const sources=await tx.sourcingMessage.findMany({where:{organizationId:tenant,enquiryId:enq,kind:{in:["PROCUREMENT_AGENT_REPLY","PROCUREMENT_AGENT_BUYER"]},status:"RECEIVED"},select:{id:true,kind:true},orderBy:[{receivedAt:"desc"},{id:"asc"}],take:33});
 if(sources.length>32)return null; // don't silently discard unvisited evidence
 for(const x of sources){
  const ej={...j,eventId:x.id};
  if(x.kind==="PROCUREMENT_AGENT_REPLY"){
   const p=await caseSupplierScope(tx,tenant,ej);if(!p)continue;
   const st=await tx.appSetting.findFirst({where:{organizationId:tenant,key:"procurement.reply.result:"+x.id}});
   const receipt=parseJson<{sourceVersion?:string;phase?:string;recordIds?:string[];plan?:unknown;boundQuote?:string;negotiationId?:string}>(st?.value??null,{});
   const recorded=receipt.sourceVersion===p.d.sourceVersion&&!!receipt.recordIds?.length, read=m.history.some(r=>r.event===x.id&&r.version===p.d.sourceVersion&&r.action==="read_supplier_reply"&&r.ok);
   const [get,save,negotiate,cost,draft]=caseSupplierTools;
   add(x.id,p.d.sourceVersion,"supplier",[get,...(!recorded&&read?[save]:[]),...(recorded&&!receipt.negotiationId?[negotiate]:[]),...(recorded&&p.allowCommercialData?[cost]:[]),...(recorded&&p.allowCommercialData&&receipt.plan&&!receipt.boundQuote?[draft]:[])]);
  }else{
   const p=await caseBuyerScope(tx,tenant,ej);if(!p)continue;const [get,po,explicit,counter,prepare]=caseBuyerTools;
   const read=m.history.some(r=>r.event===x.id&&r.version===p.s.hash&&r.action==="read_customer_acceptance"&&r.ok);
   const accepted=m.history.some(r=>r.event===x.id&&r.version===p.s.hash&&r.ok&&["record_customer_acceptance","record_issued_quote_acceptance"].includes(r.action));
   add(x.id,p.s.hash,"buyer",[get,...(read&&!accepted?[po,explicit,counter]:[]),...(accepted?[prepare]:[])]);
  }
 }
 return f;
}
export async function executeNativeCaseAction(j:CaseJob,p:Pick,cfg:AgentWireConfig,reply:Reply,readProven:boolean):Promise<Receipt>{
 if(reply.issue||reply.calls.length!==1||reply.calls[0].call_id!==p.call.call_id||reply.calls[0].name!==p.call.name)throw Error("CASE_DECISION_MISMATCH");
 let output:unknown,used=false;
 const step:CaseStep={config:cfg,expectedVersion:p.event.version,readProven,tool:p.operation.spec.name,
  consume:(offered)=>{if(used||!offered.some(x=>x.name===p.operation.spec.name))throw Error("CASE_NATIVE_PRECONDITION");used=true;
   const call={type:"function_call" as const,id:p.call.id,call_id:p.call.call_id,name:p.operation.spec.name,arguments:JSON.stringify(p.args)};
   return {id:reply.id,usage:null,calls:[call],items:[],issue:null};},
  finish:(value)=>{if(output!==undefined)throw Error("CASE_RESULT_ALREADY_RECORDED");output=value;}
 };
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
