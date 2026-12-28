import {randomUUID,createHash} from "node:crypto";
import {writeFileSync,readFileSync} from "node:fs";
import {spawnSync} from "node:child_process";
import {resolve} from "node:path";
import {importInventory,guessMapping} from "../src/lib/inventory/import";
import {expect,it,vi} from "vitest";
import {db,rawDb} from "../src/lib/db";
import {runWithTenant} from "../src/lib/tenant";
import {saveMailboxConnection} from "../src/lib/email/mailboxes";
import {syncEmailIntake} from "../src/lib/email/sync";
import {saveWorkspaceAutomationConfig} from "../src/lib/automation/workspaceControls";
import {nativeReadingPreview,provisionNativeReading} from "../src/lib/procurement/existingTenantIntakePolicy";
import {nativeCommercialPreview,provisionNativeCommercialConsent} from "../src/lib/procurement/nativeCommercialConsent";
import {setVerifiedOutreachPolicy} from "../src/lib/procurement/durableOutreachOwner";
import {runNextJob} from "../src/lib/workflow/process";
import {ingestSupplierReply} from "../src/lib/workflow/supplierReply";
import {approveAndSendApproval} from "../src/lib/workflow/approvals";
import {ingestCustomerAcceptanceReply} from "../src/lib/orders/customerAcceptance";
import {getRecordedTransportMessages,resetRecordedTransportMessages,configureRecordingTransport} from "../src/lib/unattended/transport";
import {cols,terms,fixtureMime} from "./fixtures/ordinaryProcurementMail";
import {outstandingNativeSupplierRequests} from "../src/lib/procurement/caseWait";

import {enqueueJob} from "../src/lib/workflow/jobs";
import {caseRequestSource} from "../src/lib/procurement/responsesAgent";
import {sourceWorklist} from "../src/lib/procurement/responsesDemand";
import {checkInventoryForItem} from "../src/lib/inventory/check";
import {industrialSpecFromFields} from "../src/lib/catalog/industrialSpec";
it.runIf(!!process.env.ARGUS_SYNTHETIC_PAID_SNAPSHOT)("replays the preserved synthetic paid snapshot through a disposable DB and recorded model choices only",async()=>{
 const u=new URL(process.env.DATABASE_URL??"invalid://missing"),dump=process.env.ARGUS_SYNTHETIC_PAID_SNAPSHOT;
 if(u.hostname!=="127.0.0.1"||!/^\/argus_vt_[0-9a-f]{12}_test_[0-9a-f]{16}$/.test(u.pathname)||process.env.DATABASE_URL!==process.env.TEST_DATABASE_URL||process.env.ARGUS_TRANSPORT!=="recording"||!process.env.NODE_OPTIONS?.includes("integration-net-fence")||!dump||createHash("sha256").update(readFileSync(dump)).digest("hex")!=="54988b06040dd2cbb9800ee1766b924191e8e97fa1e7a1810ab3f46a6a93402f")throw Error("exact synthetic snapshot and dedicated clone required");
 const durl=new URL(u);durl.search="";const restored=spawnSync("C:/Program Files/PostgreSQL/16/bin/pg_restore.exe",["--clean","--if-exists","--no-owner","--no-privileges","--dbname="+durl.href,dump],{timeout:120000,windowsHide:true,encoding:"utf8"});expect(restored.status,restored.stderr).toBe(0);
 for(const k of ["ARGUS_NATIVE_SPEND_TRACK_ONLY","ARGUS_MFBMT_UNCAPPED_ORGANIZATION_ID","ARGUS_NATIVE_CAP_ORGANIZATION_IDS","ARGUS_CONTROLLED_REAL","ARGUS_CONTROLLED_ENV_FILE","ARGUS_CONTROLLED_GATE_DIR"])vi.stubEnv(k,undefined);
 for(const [k,v] of Object.entries({ARGUS_AGENT_FIRST_ENABLED:"1",ARGUS_RESPONSES_ENABLED:"1",ARGUS_RESPONSES_MODEL:"gpt-6.2-sol",ARGUS_RESPONSES_API_KEY:"fixture-only",ARGUS_RESPONSES_INPUT_USD_PER_M:"2",ARGUS_RESPONSES_OUTPUT_USD_PER_M:"10",ARGUS_RESPONSES_MAX_CALLS:"27",ARGUS_RESPONSES_MAX_OUTPUT_TOKENS:"1200",ARGUS_RESPONSES_PUBLIC_SEARCH:"0",WEB_SEARCH_PROVIDER:"none",ARGUS_NATIVE_OUTBOUND_REVIEW_RECORDING:"1",ARGUS_CASE_GOVERNOR_KEY:"fixture-only",ARGUS_CASE_GOVERNOR_INPUT_USD_PER_M:"8",ARGUS_CASE_GOVERNOR_OUTPUT_USD_PER_M:"40"}))vi.stubEnv(k,v);
 const org=(await rawDb.organization.findFirstOrThrow({where:{name:"Controlled real-model fixture"}})).id,salt=randomUUID().slice(0,8);let snapshots=0,caseId:string|undefined,firstIncomplete=false,outputRetrySeen=false;
 const products=[["M6 zinc-plated steel washer DIN 125",30,30,0.5],["M8 zinc-plated steel hex nut DIN 934",40,10,0.6],["M10 x 40 zinc-plated steel hex bolt DIN 933",25,0,1.5],["M12 stainless steel A4 hex nut DIN 934",12,0,1.8],["3/4 inch SS316 Class 150 gate valve",4,0,48],["1/2 inch SS316 threaded coupling BSP",10,5,3],["M16 x 70 stainless steel A4 hex bolt DIN 933",15,0,4]].map(([description,quantity,stock,cost])=>({description:String(description),quantity:Number(quantity),stock:Number(stock),cost:Number(cost),unit:"PCS"}));
 const coverage=[[1,2,3,6],[3,4,5]],prices=[{1:.9,2:1.5,3:1.8,6:4},{3:1.7,4:48,5:4}] as Array<Record<number,number>>;
 const mids=(id:string)=>"<"+id+"-"+salt+"@fixture.test>",trace:Array<{model:string;tool:string;bytes:number;menu?:string[];outputCap:number;inputUpper:number;reservedUpperUsd:number}>=[];
 const replyIntent=new Map<string,"a"|"b-incomplete"|"a-revised"|"b-complete">(),handled=new Set<string>(),reads=new Map<string,any>();let buyerEventId:string|undefined;
 const receipt=(label:string,meta:object)=>{const dir=process.env.ARGUS_INTEGRATION_RECEIPT_DIR;if(!dir)throw Error("Receipt directory required");writeFileSync(resolve(dir,"replay-"+label+".json"),JSON.stringify(meta,null,2));};
 resetRecordedTransportMessages();configureRecordingTransport({mode:"record"});
 try{await runWithTenant({organizationId:org,source:"test"},async()=>{
  const owner=await db.user.findFirstOrThrow({where:{role:"OWNER"}}),boxes=[await db.mailboxConnection.findFirstOrThrow({where:{role:"SALES"}}),await db.mailboxConnection.findFirstOrThrow({where:{role:"PROCUREMENT"}})],sales=boxes[0].address,proc=boxes[1].address;
  const original=await db.message.findFirstOrThrow({where:{direction:"INBOUND",channel:"EMAIL"}}),buyer=original.fromAddress!,vendors=(await db.supplier.findMany({where:{email:{not:null}},orderBy:{email:"asc"}})).map(s=>s.email!);
  caseId=original.enquiryId!;const id=caseId;expect(vendors).toHaveLength(2);expect(id).toBeTruthy();
  const saved=await db.enquiryItem.findMany({where:{enquiryId:id},orderBy:{lineNo:"asc"}});expect(saved.map(r=>r.lineNo)).toEqual([1,2,3,4,7]);const oldIds=saved.map(r=>r.id);const priorUsage=await db.aiUsage.findMany({where:{enquiryId:id}});expect(priorUsage).toHaveLength(7);
  const priorCase=JSON.parse((await db.appSetting.findFirstOrThrow({where:{key:"procurement.case.v2:"+id}})).value),priorState=JSON.parse((await db.appSetting.findFirstOrThrow({where:{key:"procurement.agent.run.v1:"+id}})).value);expect(priorCase.calls).toBe(7);expect(priorState.remainingInputs).toBe(2);expect(await db.sourcingMessage.count()).toBe(0);expect(await db.approval.count()).toBe(0);
  const current=await db.$transaction(tx=>caseRequestSource(tx,org,{enquiryId:id,jobId:"",workerId:"",attempt:0}));expect(current.data).toBeTruthy();expect(current.version).toBe(priorCase.version);expect(current.data!.body).toContain("5. 3/4 inch SS316 Class 150 gate valve - 4 PCS");
  const cursor=await db.$transaction(tx=>sourceWorklist(tx,org,id,current.data!,null));expect(cursor.pendingSourceLines).toEqual([6,7]);const historicalResearch=priorCase.history.find((h:any)=>h.action==="research_supplier_candidates").targetLines as string[];
  const choose=(event:any,tool:string,args:Record<string,unknown>={})=>({name:event.lane+"_"+tool,args:{caseEventId:event.id,caseSourceVersion:event.version,...args}});
  vi.stubGlobal("fetch",async(input:RequestInfo|URL,init?:RequestInit)=>{
    const url=new URL(typeof input==="string"||input instanceof URL?input.toString():input.url);if(url.href!=="https://api.openai.com/v1/responses"||init?.method!=="POST")throw Error("No external request allowed in clone replay");const q=JSON.parse(String(init.body)),menu=q.tools.map((t:any)=>t.name);
    const record=(name:string,args:unknown)=>{expect(menu).toContain(name);const bytes=Buffer.byteLength(String(init.body));trace.push({model:q.model,tool:name,bytes,menu,outputCap:q.max_output_tokens,inputUpper:bytes+8192,reservedUpperUsd:((bytes+8192)*(q.model==="gpt-6.2-sol"?2.5:10)+q.max_output_tokens*(q.model==="gpt-6.2-sol"?10:40))/1e6});return Response.json({id:"recorded-"+randomUUID(),model:q.model,status:"completed",output:[{type:"function_call",name,arguments:JSON.stringify(args),call_id:randomUUID()}],usage:{input_tokens:50,output_tokens:30}})};
    if(q.model==="gpt-6.3-astra"){
      if(menu.includes("record_outbound_verdict"))return record("record_outbound_verdict",{decision:"PASS",issue:"NONE",draftExcerpt:""});
      const c=JSON.parse(q.input.find((v:any)=>v.role==="user"&&typeof v.content==="string"&&v.content.startsWith('{"task"')).content),choice=c.corrections?.[0];
      if(menu.includes("direct_corrective_action")&&choice)return record("direct_corrective_action",{actionId:choice.id,snapshotVersion:c.snapshotVersion,evidenceIds:choice.observationIds});
      if(menu.includes("inspect_evidence"))return record("inspect_evidence",{entity:c.evidenceIndex[0].entity});
      return record("escalate_exception",{code:"INSUFFICIENT_EVIDENCE"});
    }
    expect(q.model).toBe("gpt-6.2-sol");const f=JSON.parse(q.input.filter((v:any)=>v.role==="user"&&typeof v.content==="string"&&v.content.startsWith('{"task"')).at(-1).content),latest=q.input.filter((v:any)=>v.type==="function_call_output").at(-1),out=typeof latest?.output==="string"?JSON.parse(latest.output):null;
    const request=f.events.find((e:any)=>e.lane==="request"),wait=f.waitDependencies?.find((d:any)=>["SUPPLIER_REPLY_RECEIVED","SUPPLIER_FOLLOWUP_DUE","OWNER_DECISION_RECORDED"].includes(d.wakeOn));
    let picked:any={name:"wait_for_case_event",args:wait?{dependencyId:wait.dependencyId,wakeOn:wait.wakeOn}:{dependencyId:"HOLD",wakeOn:"SAFETY_REVIEW"}};
    const accept=f.events.find((e:any)=>e.lane==="buyer"&&e.id===buyerEventId);
    if(accept){const r=f.facts.recent?.find((h:any)=>h.event===accept.id&&h.action==="record_issued_quote_acceptance"&&h.ok);if(r&&menu.includes("buyer_prepare_purchase_approval"))picked=choose(accept,"prepare_purchase_approval",{reviewId:r.refs[0]});else if(out?.data?.sourceVersion&&out.data.quote&&menu.includes("buyer_record_issued_quote_acceptance"))picked=choose(accept,"record_issued_quote_acceptance",{sourceVersion:out.data.sourceVersion,quoteNumber:out.data.quote.number,quoteVersion:out.data.quote.version});else if(menu.includes("buyer_read_customer_acceptance"))picked=choose(accept,"read_customer_acceptance");return record(picked.name,picked.args);}
    const reply=f.events.find((e:any)=>e.lane==="supplier"&&replyIntent.has(e.id)&&!handled.has(e.id));
    if(reply){const type=replyIntent.get(reply.id),recent=f.facts.recent?.filter((h:any)=>h.event===reply.id)??[],did=(action:string)=>recent.some((h:any)=>h.action===action&&h.ok);if(out?.code==="CURRENT_SUPPLIER_REPLY"&&out.data)reads.set(reply.id,out.data);const proof=reads.get(reply.id);
      if(type==="b-incomplete"&&menu.includes("supplier_ask_supplier_clarification")){picked=choose(reply,"ask_supplier_clarification");handled.add(reply.id);}
      else if(!proof&&menu.includes("supplier_read_supplier_reply"))picked=choose(reply,"read_supplier_reply");
      else if(type!=="b-incomplete"&&proof?.verifiedRows?.length&&!did("record_supplier_offers")&&menu.includes("supplier_record_supplier_offers"))picked=choose(reply,"record_supplier_offers",{sourceVersion:reply.version,rows:proof.verifiedRows.map((r:any)=>({lineId:proof.lines.find((l:any)=>l.lineNo===r.lineNo).id,description:r.description,quantityText:String(r.quantity),unitText:r.unit,priceText:r.price,currency:r.currency,sourceLine:r.sourceLine}))});
      else if(type==="a"&&did("record_supplier_offers")&&menu.includes("supplier_plan_and_queue_negotiation")){const ids=recent.find((h:any)=>h.action==="record_supplier_offers"&&h.ok).refs;picked=choose(reply,"plan_and_queue_negotiation",{offerIds:ids,request:"BEST_PRICE_AND_LEAD_TIME"});handled.add(reply.id);}
      else if((type==="a-revised"||type==="b-complete")&&did("record_supplier_offers")){
        const complete=await db.sourcingOfferVersion.findMany({where:{enquiryId:id,status:"VALID",eligible:true},select:{id:true,enquiryItemId:true}});if(new Set(complete.map(o=>o.enquiryItemId)).size<6){handled.add(reply.id);}
        else if(out?.code==="COST_CANDIDATE_REQUIRES_RELEASE"&&menu.includes("supplier_prepare_customer_quotation"))picked=choose(reply,"prepare_customer_quotation",{planId:out.recordIds[0],inputHash:out.data.inputHash});
        else if(menu.includes("supplier_calculate_commercial_plan"))picked=choose(reply,"calculate_commercial_plan",{offerIds:complete.map(o=>o.id)});
      }
      return record(picked.name,picked.args);
    }
    if(request&&f.facts.sourceBindingIncomplete){expect(menu).not.toContain("request_get_inventory_coverage");expect(menu).not.toContain("request_prepare_and_queue_rfq");expect(f.facts.pendingSourceLines).toEqual([6,7]);picked=choose(request,"save_extracted_demand",{sourceId:request.id,sourceVersion:request.version,rows:products.slice(4,6).map((p,i)=>({sourceLine:i+6,description:p.description,quantityText:String(p.quantity),unitText:p.unit}))});}
    else if(request&&menu.includes("request_get_inventory_coverage")&&!trace.some(t=>t.tool==="request_get_inventory_coverage")){picked=choose(request,"get_inventory_coverage",{lineIds:f.facts.stockRows.map((r:any)=>r.lineId)});}
    else if(request&&menu.includes("request_research_supplier_candidates")&&!trace.some(t=>t.tool==="request_research_supplier_candidates")){const missing=f.facts.stockRows.filter((r:any)=>(r.toSource>0||r.status==="UNKNOWN")&&!historicalResearch.includes(r.lineId));expect(missing).toHaveLength(2);picked=choose(request,"research_supplier_candidates",{lineIds:missing.map((r:any)=>r.lineId)});}
    else if(request&&menu.includes("request_inspect_supplier_shortlist")&&!trace.some(t=>t.tool==="request_inspect_supplier_shortlist")){picked=choose(request,"inspect_supplier_shortlist");}
    else if(request&&out?.code==="SHORTLIST_CANDIDATES_INSPECTED"&&menu.includes("request_choose_supplier_shortlist")){
      const schema=q.tools.find((t:any)=>t.name==="request_choose_supplier_shortlist").parameters.properties;expect(schema.lineChoices).toBeTruthy();expect(out.data.lines).toHaveLength(4);expect(out.data.uncovered.length).toBeGreaterThanOrEqual(2);expect(out.data.lines.every((l:any)=>l.candidates.every((c:any)=>!c.candidateId&&c.evidence.every((e:any)=>!e.evidenceId)))).toBe(true);
      if(!firstIncomplete){firstIncomplete=true;const bytes=Buffer.byteLength(String(init.body));trace.push({model:q.model,tool:"RECORDED_TRUNCATION",bytes,outputCap:q.max_output_tokens,inputUpper:bytes+8192,reservedUpperUsd:((bytes+8192)*2.5+q.max_output_tokens*10)/1e6});return Response.json({id:"recorded-truncation",model:q.model,status:"incomplete",incomplete_details:{reason:"max_output_tokens"},output:[{type:"function_call",name:"request_choose_supplier_shortlist",call_id:"partial-never-execute",arguments:"{"}],usage:{input_tokens:50,output_tokens:1200,output_tokens_details:{reasoning_tokens:1100}}});}
      expect(f.facts.modelOutputRecoveryPending).toBe(true);outputRetrySeen=true;picked=choose(request,"choose_supplier_shortlist",{evidenceVersion:out.data.evidenceVersion,lineChoices:out.data.lines.map((l:any)=>l.candidates.map((c:any)=>`${c.candidateOrdinal}/${c.evidence[0].evidenceOrdinal}/${c.evidence[0].reasonCodes.indexOf("PRODUCT_MATCH")+1}`).join(";")||"-")});
    }else if(request&&trace.some(t=>t.tool==="request_choose_supplier_shortlist")){picked={name:"wait_for_case_event",args:{dependencyId:"HOLD",wakeOn:"SAFETY_REVIEW"}};}
    return record(picked.name,picked.args);
  });
  const wake=await enqueueJob({type:"EXTRACT_ENQUIRY",payload:{enquiryId:id},idempotencyKey:"synthetic-clone-replay-of-settled-source:"+id});expect(wake.created).toBe(true);
  const scope={organizationId:org,types:["INGEST_MESSAGE","EXTRACT_ENQUIRY","PROCUREMENT_AGENT_REPLY","PROCUREMENT_AGENT_BUYER"] as const};
  const drain=async(done:()=>Promise<boolean>,limitMs=120000)=>{const until=Date.now()+limitMs;while(Date.now()<until&&!await done()){const result=await runNextJob("controlled-worker-"+snapshots++,scope);if(!result.ran){const soon=await db.backgroundJob.count({where:{status:"QUEUED",type:{in:[...scope.types]},runAfter:{lte:new Date(Date.now()+30000)}}});if(!soon&&!await done())throw Error("Autonomous milestone absent after eligible queue drained");await new Promise(r=>setTimeout(r,500));}}if(!await done())throw Error("Autonomous milestone timeout");};
  await drain(async()=>trace.some(t=>t.tool==="wait_for_case_event"));
  const seven=await db.enquiry.findUniqueOrThrow({where:{id},include:{items:{where:{retiredAt:null},orderBy:{lineNo:"asc"}}}});expect(seven.items.map(r=>[r.description,r.quantity,r.unit])).toEqual(products.map(p=>[p.description,p.quantity,"pcs"]));expect(seven.items.filter(r=>oldIds.includes(r.id))).toHaveLength(5);
  const uncertain=seven.items.filter(r=>JSON.parse(r.matchedStockJson??"{}").coverage?.status==="UNKNOWN");expect(uncertain.map(r=>r.lineNo)).toEqual([5,6]);const diagnostics=await Promise.all(uncertain.map(async r=>({lineNo:r.lineNo,details:await checkInventoryForItem(r.id),literalIndustrySpec:industrialSpecFromFields(r.lineNo===5?"Valves":"Fittings",{description:r.description})})));receipt("inventory-diagnostics",diagnostics);expect(diagnostics.every(d=>d.details.matchStatus===null)).toBe(true);
  expect(outputRetrySeen).toBe(false);expect(await db.sourcingMessage.count()).toBe(0);expect(await db.approval.count()).toBe(0);expect(await db.customerQuotation.count()).toBe(0);expect(await db.purchaseOrder.count()).toBe(0);expect(await db.billableEnquiryUsage.count({where:{enquiryId:id}})).toBe(1);
  const immutableOld=await db.aiUsage.findMany({where:{id:{in:priorUsage.map(x=>x.id)}}});expect(immutableOld).toHaveLength(7);for(const old of priorUsage)expect(immutableOld.find(row=>row.id===old.id)?.estimatedCostUsd).toBe(old.estimatedCostUsd);
  const memory=JSON.parse((await db.appSetting.findFirstOrThrow({where:{key:"procurement.case.v2:"+id}})).value);expect(memory.last).toBe("SAFETY_REVIEW_REQUIRED");expect(memory.history.filter((h:any)=>h.action==="choose_supplier_shortlist"&&h.ok)).toHaveLength(0);expect(memory.history.filter((h:any)=>h.action==="save_extracted_demand"&&h.code==="DEMAND_ROWS_STORED")).toHaveLength(1);
  receipt("exact-recovered-hold",{caseId,rows:7,oldIdsRetained:5,priorRealUsageRetained:7,unknownStock:uncertain.map(r=>r.lineNo),compactSelection:false,recordedTruncationRecovery:false,recordedMessages:0,approvalCount:0,decision:"Source binding corrected; genuinely incomplete industrial specifications remain UNKNOWN and require clarification, no commercial effect manufactured"});
 });}finally{
   await runWithTenant({organizationId:org,source:"test"},async()=>{receipt("final",{caseId,trace,usage:await db.aiUsage.findMany({select:{model:true,jobType:true,inputTokens:true,cachedInputTokens:true,outputTokens:true,estimatedCostUsd:true,success:true,error:true,latencyMs:true}}),jobs:await db.backgroundJob.findMany({select:{type:true,status:true,progress:true,lastError:true,attempts:true}}),cases:await db.enquiry.findMany({select:{id:true,status:true}}),rows:await db.enquiryItem.findMany({select:{lineNo:true,description:true,quantity:true,unit:true,matchedStockJson:true}}),approvals:await db.approval.findMany({select:{type:true,status:true,boundRecipient:true}}),quoteCount:await db.customerQuotation.count(),purchaseCount:await db.purchaseOrder.count(),outbound:await db.sourcingMessage.findMany({select:{kind:true,status:true,recipient:true,body:true}}),offers:await db.sourcingOfferVersion.findMany(),settings:await db.appSetting.findMany({where:{OR:[{key:{startsWith:"procurement.case.v2:"}},{key:{startsWith:"procurement.agent.run.v1:"}},{key:{startsWith:"procurement.native.outbound-review.v1:"}}]},select:{key:true,value:true}}),recorded:getRecordedTransportMessages(),events:await db.sourcingEvent.findMany({select:{type:true,payloadJson:true}})});});
   if(false){const dumpUrl=new URL(u);dumpUrl.search="";const dump=spawnSync("C:/Program Files/PostgreSQL/16/bin/pg_dump.exe",["--no-owner","--no-privileges","--format=custom","--file="+resolve(process.env.ARGUS_INTEGRATION_RECEIPT_DIR!,"isolated-case.dump"),"--dbname="+dumpUrl.href],{timeout:60000,windowsHide:true});receipt("dump",{status:dump.status,error:dump.error?.message??null});}
   configureRecordingTransport(null);vi.restoreAllMocks();vi.unstubAllEnvs();vi.unstubAllGlobals();
 }
},480000);
