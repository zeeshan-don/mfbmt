import {createHash,randomUUID} from "node:crypto";
import {readFileSync,writeFileSync} from "node:fs";
import {spawnSync} from "node:child_process";
import {resolve} from "node:path";
import {expect,it,vi} from "vitest";
import {db,rawDb} from "../src/lib/db";
import {runWithTenant} from "../src/lib/tenant";
import {runNextJob} from "../src/lib/workflow/process";
import {enqueueJob} from "../src/lib/workflow/jobs";
import {recoverModelUncertainCase} from "../src/lib/procurement/caseOwnerRecovery";




import {configureRecordingTransport,resetRecordedTransportMessages,getRecordedTransportMessages} from "../src/lib/unattended/transport";

import {reconcileRealContinuationDeniedReservation,stoppedContinuationSeals,stoppedDenialAction} from "./fixtures/realContinuationDeniedReconcile";

it.runIf(process.env.ARGUS_QUOTE_CONTINUITY_OFFLINE==="1")("exact real stopped snapshot: original capped allowance, recorded authentic buyer proof only",async()=>{
 const url=new URL(process.env.DATABASE_URL??"invalid://missing");
 if(url.hostname!=="127.0.0.1"||!/^\/argus_vt_[0-9a-f]{12}_test_[0-9a-f]{16}$/.test(url.pathname)||process.env.DATABASE_URL!==process.env.TEST_DATABASE_URL||process.env.ARGUS_TRANSPORT!=="recording"||!process.env.NODE_OPTIONS?.includes("integration-net-fence")||process.env.ARGUS_CONTROLLED_REAL||process.env.ARGUS_CONTROLLED_GATE_DIR||process.env.ARGUS_CONTROLLED_ENV_FILE)throw Error("Only isolated offline recording allowed");
 const {ARGUS_ENDED_DUMP:dump,ARGUS_ENDED_GATE:gate,ARGUS_ENDED_FINAL:final,ARGUS_ENDED_HARNESS:harness,ARGUS_ENDED_PRIOR_GATE:historicalGate}=process.env;
 const material={dump:readFileSync(dump!),gate:readFileSync(gate!),final:readFileSync(final!),harness:readFileSync(harness!),historicalGate:readFileSync(historicalGate!)};
 for(const [k,v] of Object.entries(stoppedContinuationSeals))expect(createHash("sha256").update(material[k as keyof typeof material]).digest("hex")).toBe(v);
 const dir=process.env.ARGUS_INTEGRATION_RECEIPT_DIR!;const receipt=(name:string,o:unknown)=>writeFileSync(resolve(dir,"controlled-"+name+".json"),JSON.stringify(o,null,2));
 url.search="";const restored=spawnSync("C:/Program Files/PostgreSQL/16/bin/pg_restore.exe",["--clean","--if-exists","--no-owner","--no-privileges","--dbname="+url.href,dump!],{timeout:120000,windowsHide:true,encoding:"utf8"});expect(restored.status,restored.stderr).toBe(0);
 const org=(await rawDb.organization.findFirstOrThrow({where:{name:"Controlled real-model fixture"}})).id,id=JSON.parse(material.final.toString()).caseId;
 for(const k of ["ARGUS_NATIVE_SPEND_TRACK_ONLY","ARGUS_MFBMT_UNCAPPED_ORGANIZATION_ID","ARGUS_NATIVE_CAP_ORGANIZATION_IDS"])vi.stubEnv(k,undefined);
 for(const [k,v] of Object.entries({ARGUS_AGENT_FIRST_ENABLED:"1",ARGUS_RESPONSES_ENABLED:"1",ARGUS_RESPONSES_MODEL:"gpt-6.2-sol",ARGUS_RESPONSES_API_KEY:"fixture-only",ARGUS_RESPONSES_INPUT_USD_PER_M:"2",ARGUS_RESPONSES_OUTPUT_USD_PER_M:"10",ARGUS_RESPONSES_MAX_CALLS:"27",ARGUS_RESPONSES_MAX_OUTPUT_TOKENS:"1200",ARGUS_RESPONSES_PUBLIC_SEARCH:"0",WEB_SEARCH_PROVIDER:"none",ARGUS_NATIVE_OUTBOUND_REVIEW_RECORDING:"1",ARGUS_CASE_GOVERNOR_KEY:"fixture-only",ARGUS_CASE_GOVERNOR_INPUT_USD_PER_M:"8",ARGUS_CASE_GOVERNOR_OUTPUT_USD_PER_M:"40"}))vi.stubEnv(k,v);
 const ceiling=27, extraLimit=1;const trace:any[]=[],modelFrames:any[]=[],workers:any[]=[];let offlineEnabled=false,buyerEventId="";
 const sales=(await rawDb.mailboxConnection.findFirstOrThrow({where:{organizationId:org,role:"SALES"}})).address;
 vi.stubGlobal("fetch",async(input:RequestInfo|URL,init?:RequestInit)=>{
 const u=new URL(typeof input==="string"||input instanceof URL?input.toString():input.url),token=new Headers(init?.headers).get("authorization");
 if(u.href==="https://api.openai.com/v1/responses"&&init?.method==="POST"){
   if(!offlineEnabled)throw Error("Held clone must not dispatch a model");
   const q=JSON.parse(String(init.body)),menu=q.tools.map((x:any)=>x.name),bytes=Buffer.byteLength(String(init.body)),frame=q.input.filter((x:any)=>x.role==="user"&&typeof x.content==="string"&&x.content.startsWith('{"task"')).at(-1),f=frame?JSON.parse(frame.content):null,latest=q.input.filter((v:any)=>v.type==="function_call_output").at(-1),out=typeof latest?.output==="string"?JSON.parse(latest.output):null;
   modelFrames.push({model:q.model,menu,bytes,input:q.input});
   const emit=(name:string,args:unknown)=>{expect(menu).toContain(name);const isSol=q.model==="gpt-6.2-sol";expect(trace.filter(t=>t.model===q.model).length).toBeLessThan(isSol?extraLimit:2);trace.push({model:q.model,tool:name,bytes,outputCap:q.max_output_tokens,inputUpper:bytes+8192,reservedUpperUsd:((bytes+8192)*(isSol?2.5:10)+q.max_output_tokens*(isSol?10:40))/1e6,args});return Response.json({id:"recorded-"+randomUUID(),model:q.model,status:"completed",output:[{type:"function_call",name,arguments:JSON.stringify(args),call_id:randomUUID()}],usage:{input_tokens:50,output_tokens:30}})};
   if(q.model==="gpt-6.3-astra"){expect(menu).toEqual(["record_outbound_verdict"]);return emit("record_outbound_verdict",{decision:"PASS",issue:"NONE",draftExcerpt:""});}
   expect(q.model).toBe("gpt-6.2-sol");const event=f?.events.find((e:any)=>e.lane==="buyer"&&e.id===buyerEventId);if(!event)throw Error("No current exact authenticated buyer event available; no unrelated action permitted");
   const bind=(tool:string,args:object={})=>emit("buyer_"+tool,{caseEventId:event.id,caseSourceVersion:event.version,...args});
   const previous=f.facts.recent?.find((h:any)=>h.event===event.id&&h.action==="record_issued_quote_acceptance"&&h.ok);
   if(previous&&menu.includes("buyer_prepare_purchase_approval"))return bind("prepare_purchase_approval",{reviewId:previous.refs[0]});
   if(out?.data?.sourceVersion&&out.data.quote&&menu.includes("buyer_record_issued_quote_acceptance"))return bind("record_issued_quote_acceptance",{sourceVersion:out.data.sourceVersion,quoteNumber:out.data.quote.number,quoteVersion:out.data.quote.version});
   if(menu.includes("buyer_read_customer_acceptance"))return bind("read_customer_acceptance");
   throw Error("No lawful buyer action available; recorded fixture will not fabricate completion");
 }
 if(u.href==="https://oauth2.googleapis.com/token"&&init?.method==="POST"){const p=new URLSearchParams(String(init.body));expect(p.get("grant_type")).toBe("refresh_token");expect(p.get("refresh_token")).toBe("fixture-only");return Response.json({access_token:"overnight-sales",expires_in:3600});}
 if(u.href==="https://openidconnect.googleapis.com/v1/userinfo"&&token==="Bearer overnight-sales")return Response.json({sub:"overnight-sales-subject",email:sales,email_verified:true});
 throw Error("External request denied: "+u.origin);
 });
 resetRecordedTransportMessages();configureRecordingTransport({mode:"record"});
 const memory=async()=>JSON.parse((await db.appSetting.findFirstOrThrow({where:{key:"procurement.case.v2:"+id}})).value);
 try{await runWithTenant({organizationId:org,source:"test"},async()=>{
 const owner=await db.user.findFirstOrThrow({where:{role:"OWNER"}}),actor={id:owner.id,organizationId:org,role:"OWNER"},prior=await memory(),policyRow=await db.appSetting.findFirstOrThrow({where:{key:"procurement.agent.v1"}}),pol=JSON.parse(policyRow.value),limits=JSON.parse((await db.appSetting.findFirstOrThrow({where:{key:"commercial.limits"}})).value),priorUsage=await db.aiUsage.findMany({where:{enquiryId:id},orderBy:{id:"asc"}});
 expect(prior).toMatchObject({held:true,last:"MODEL_UNCERTAIN",calls:26,charge:.369318,pending:{stage:"MODEL_PENDING"}});expect(pol.agentFirst).toMatchObject({maxCalls:27,maxUsd:.75});expect(limits.monthlyAiBudgetAed).toBe(3);expect(priorUsage.filter(x=>x.success&&x.model==="gpt-6.2-sol")).toHaveLength(25);expect(priorUsage.filter(x=>x.success&&x.model==="gpt-6.3-astra")).toHaveLength(5);expect(await db.billableEnquiryUsage.count()).toBe(1);
 const quote=await db.customerQuotation.findFirstOrThrow({where:{enquiryId:id,status:"SENT"},include:{items:true}}),buyerEvent=await db.sourcingMessage.findFirstOrThrow({where:{enquiryId:id,kind:"PROCUREMENT_AGENT_BUYER"}}),source=JSON.parse(buyerEvent.decisionJson),review=await db.customerAcceptanceReview.findFirstOrThrow({where:{id:source.review}}),priorMessages=await db.sourcingMessage.findMany({where:{enquiryId:id},orderBy:{id:"asc"}});
 buyerEventId=buyerEvent.id;expect(buyerEvent.body).toBe("Confirmed, please proceed.");expect(quote.items).toHaveLength(7);expect(Number(quote.total)).toBeCloseTo(471.24,2);expect(Number(quote.internalCostTotal)).toBeCloseTo(392.66,2);expect(review.status).toBe("PENDING");expect(await db.approval.count({where:{type:"CUSTOMER_QUOTATION",status:"APPROVED"}})).toBe(1);expect(await db.salesOrder.count()).toBe(0);expect(await db.purchaseOrder.count()).toBe(0);
 const scope={organizationId:org,types:["PROCUREMENT_AGENT_BUYER","EXTRACT_ENQUIRY"] as const};
 const wake=await enqueueJob({type:"PROCUREMENT_AGENT_BUYER",payload:{enquiryId:id,eventId:buyerEvent.id},idempotencyKey:"fixture-hold-proof:"+id,runAfter:new Date()});
 const first=await runNextJob("fixture-held-proof",scope);workers.push(first);expect(trace).toHaveLength(0);expect(await memory()).toEqual(prior);expect(await db.salesOrder.count()).toBe(0);expect(await db.purchaseOrder.count()).toBe(0);
 receipt("unchanged-limit-hold",{prior,policy:pol.agentFirst,limits,wake,worker:first,successfulSol:25,successfulAstra:5,newProviderAttempts:0,buyerEvent,review,quoteId:quote.id});
 // Explicit test-only count diagnostic; independent paid gate exhausted; no paid calls.
 expect(await reconcileRealContinuationDeniedReservation({org,id,ownerId:owner.id,material:{...material,gate:Buffer.concat([material.gate,Buffer.from("tampered")])}})).toBe(false);
 expect(await reconcileRealContinuationDeniedReservation({org,id,ownerId:owner.id,material})).toBe(true);
 expect(await reconcileRealContinuationDeniedReservation({org,id,ownerId:owner.id,material})).toBe(true);
 expect(await db.auditLog.count({where:{action:stoppedDenialAction}})).toBe(1);expect(await memory()).toMatchObject({calls:26,charge:.321032,held:true});
 const consent=await db.appSetting.findFirstOrThrow({where:{key:"procurement.commercial-consent.v1"}}),readingConsent=await db.appSetting.findFirstOrThrow({where:{key:"procurement.reading-consent.v1"}});
 const recovery=await recoverModelUncertainCase({enquiryId:id,actor:{id:owner.id,label:"Offline synthetic owner",role:"OWNER"},reason:"Sealed exact local count denial proven never dispatched; audit retained; diagnostic only.",mailboxVerified:false,reconciliations:[]});expect(recovery).toMatchObject({ok:true,released:true,priorHold:"MODEL_UNCERTAIN",newState:"OWNER_RECOVERED"});
 receipt("proposed-diagnostic",{old:27,unchangedMonetaryCaps:true,recovery,memory:await memory(),realModels:0});
 offlineEnabled=true;
 const until=Date.now()+45000;while(Date.now()<until){const r=await runNextJob("fixture-recorded-buyer-"+workers.length,scope);workers.push(r);if((await memory()).calls>=27||!r.ran||(await memory()).held)break;}
 expect(trace.filter(t=>t.model==="gpt-6.2-sol")).toHaveLength(1);expect(trace.find(t=>t.model==="gpt-6.2-sol")?.tool).toBe("buyer_read_customer_acceptance");expect(trace.filter(t=>t.model==="gpt-6.3-astra")).toHaveLength(0);
 expect(await memory()).toMatchObject({calls:27});expect(await db.salesOrder.count()).toBe(0);expect(await db.purchaseOrder.count()).toBe(0);expect(await db.stockReservation.count({where:{status:"ACTIVE"}})).toBe(3);expect(await db.billableEnquiryUsage.count()).toBe(1);expect(getRecordedTransportMessages()).toHaveLength(0);
 expect(await db.appSetting.findFirstOrThrow({where:{key:"procurement.agent.v1"}})).toEqual(policyRow);expect(await db.appSetting.findFirstOrThrow({where:{key:"procurement.commercial-consent.v1"}})).toEqual(consent);expect(await db.appSetting.findFirstOrThrow({where:{key:"procurement.reading-consent.v1"}})).toEqual(readingConsent);
 receipt("current-capped-proof",{quoteId:quote.id,total:quote.total,internal:quote.internalCostTotal,buyerEventId,reviewId:review.id,modelUse:"RECORDED_ONLY",ceiling,realIndependentSolRemaining:0,memory:await memory(),newSends:getRecordedTransportMessages(),explicitExclusion:"Existing independent real-gate Sol25 exhausted. One remaining app attempt exercised only at recording boundary. No allowance extension, approval, purchase or completion claimed."});
 });}finally{await runWithTenant({organizationId:org,source:"test"},async()=>receipt("final",{trace,modelFrames,workers,memory:await memory(),usage:await db.aiUsage.findMany(),jobs:await db.backgroundJob.findMany(),quotes:await db.customerQuotation.findMany({include:{items:true}}),sales:await db.salesOrder.findMany({include:{lines:true}}),pos:await db.purchaseOrder.findMany({include:{lines:true}}),approvals:await db.approval.findMany(),stock:await db.stockReservation.findMany(),buyer:await db.customerAcceptanceReview.findMany(),messages:await db.sourcingMessage.findMany(),billable:await db.billableEnquiryUsage.findMany(),recorded:getRecordedTransportMessages()}));configureRecordingTransport(null);vi.restoreAllMocks();vi.unstubAllEnvs();vi.unstubAllGlobals();}
},480000);
