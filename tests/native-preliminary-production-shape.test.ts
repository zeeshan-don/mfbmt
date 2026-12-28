import {expect,it,vi} from "vitest";
import {randomUUID} from "node:crypto";
import ExcelJS from "exceljs";
import {env} from "../src/lib/env";
import {setPublicPageFetcherForTests} from "../src/lib/sourcing/pages";
import {ingestSupplierReply} from "../src/lib/workflow/supplierReply";
import {dispatchPendingForEnquiry} from "../src/lib/unattended/planning";
import {db,rawDb} from "../src/lib/db";
import {runWithTenant} from "../src/lib/tenant";
import {saveMailboxConnection} from "../src/lib/email/mailboxes";
import {saveWorkspaceAutomationConfig} from "../src/lib/automation/workspaceControls";
import {nativeReadingPreview,provisionNativeReading} from "../src/lib/procurement/existingTenantIntakePolicy";
import {setVerifiedOutreachPolicy} from "../src/lib/procurement/durableOutreachOwner";
import {ingestInboundMessage,processInboundMessage} from "../src/lib/workflow/enquiry";
import {runNextJob} from "../src/lib/workflow/process";
import {enqueueJob} from "../src/lib/workflow/jobs";
import {recoverPreliminaryPublicWaitingCases} from "../src/lib/procurement/preliminaryPublicWaitingRecovery";
import {configureRecordingTransport,getRecordedTransportMessages,resetRecordedTransportMessages} from "../src/lib/unattended/transport";

const form=(v:Record<string,string>)=>{const f=new FormData();for(const [k,x] of Object.entries(v))f.set(k,x);return f;};
it("production-shaped absent web flag, hosted flag disabled and missing fee: native idle recovery, Tavily grouped clarification, correlated reply and same-case native source read",async()=>{
 expect(process.env.ARGUS_TRANSPORT).toBe("recording");expect(new URL(process.env.DATABASE_URL!).hostname).toBe("127.0.0.1");expect(process.env.NODE_OPTIONS).toContain("integration-net-fence");
 const org=(await rawDb.organization.create({data:{name:"Waiting recovery fixture",slug:"waiting-recovery-"+randomUUID(),inventoryMode:"SOURCING_FIRST"}})).id;
 const sales="sales@waiting-recovery.invalid",proc="procurement@waiting-recovery.invalid",subject="Please quote attached workbook";
 const expected=Array.from({length:19},(_,i)=>[i+1,["Gate","Ball","Check","Globe","Butterfly"][i%5]+" valve DN"+(25+i*5)+" SS316 API 600",i+1,""]);
 const b=new ExcelJS.Workbook(),sheet=b.addWorksheet("Requested items");sheet.addRows([["Line","Product description","Quantity","Unit"],...expected]);const bytes=Buffer.from(await b.xlsx.writeBuffer());
 for(const [k,v] of Object.entries({ARGUS_RESPONSES_ENABLED:"1",ARGUS_AGENT_FIRST_ENABLED:"1",ARGUS_RESPONSES_MODEL:"gpt-6.2-sol",ARGUS_RESPONSES_API_KEY:"fixture-only",ARGUS_RESPONSES_INPUT_USD_PER_M:"2",ARGUS_RESPONSES_OUTPUT_USD_PER_M:"10",ARGUS_RESPONSES_MAX_TURNS:"16",ARGUS_RESPONSES_MAX_CALLS:"24",ARGUS_NATIVE_SPEND_TRACK_ONLY:"1",ARGUS_NATIVE_CAP_ORGANIZATION_IDS:",",ARGUS_RESPONSES_PUBLIC_SEARCH:"0",ARGUS_RESPONSES_SEARCH_FEE_USD:"",WEB_SEARCH_PROVIDER:"tavily",TAVILY_API_KEY:""}))vi.stubEnv(k,v);
 const prior={WEB_SEARCH_PROVIDER:env.WEB_SEARCH_PROVIDER,TAVILY_API_KEY:env.TAVILY_API_KEY,SERPER_API_KEY:env.SERPER_API_KEY,BRAVE_SEARCH_API_KEY:env.BRAVE_SEARCH_API_KEY};Object.assign(env,{WEB_SEARCH_PROVIDER:"tavily",TAVILY_API_KEY:"",SERPER_API_KEY:"",BRAVE_SEARCH_API_KEY:""});
 resetRecordedTransportMessages();configureRecordingTransport({mode:"record"});
 const steps=["read_request","inspect_original_attachment","record_case_disposition","save_extracted_demand","get_inventory_coverage","research_supplier_candidates","schedule_warehouse_recheck","research_public_supplier_leads","wait"];
 const calls:string[]=[];let recoveryMode=false,recoveryTurns=0,replyMode=false,paidSearches=0;
 const host="production-shaped-fixture-valve.test",recipient="sales@"+host,listing="https://"+host+"/catalogue/valves";
 setPublicPageFetcherForTests(async href=>{const u=new URL(href);expect(u.hostname).toBe(host);const contact=u.pathname==="/contact";const text=contact?"Sales contact: "+recipient:"We manufacture and supply gate valves, ball valves, check valves, globe valves and butterfly valves. Request a quote.";return {ok:true,status:"OK",finalUrl:href,text,html:"<p>"+text+"</p>"+(contact?'<a href="mailto:'+recipient+'">'+recipient+'</a>':'<a href="/contact">Contact sales</a>'),links:contact?[]:[u.origin+"/contact"]};});const scope={organizationId:org,types:["EXTRACT_ENQUIRY"] as const};
 try{await runWithTenant({organizationId:org,source:"test"},async()=>{
  const owner=await db.user.create({data:{name:"Fixture owner",email:randomUUID()+"@fixture.invalid",role:"OWNER",isActive:true,passwordHash:"fixture"}}),actor={id:owner.id,organizationId:org,role:"OWNER"};
  const boxes=[];for(const [role,address] of [["SALES",sales],["PROCUREMENT",proc]] as const)boxes.push(await saveMailboxConnection({role,provider:"GMAIL",address,status:"CONNECTED",config:{accountEmail:address,googleSubject:"fixture-"+role,grantedScopes:["https://www.googleapis.com/auth/gmail.readonly",...(role==="PROCUREMENT"?["https://www.googleapis.com/auth/gmail.send"]:[])],sendingEnabled:role==="PROCUREMENT"},secrets:{ACCESS_TOKEN:"fixture-only",REFRESH_TOKEN:"fixture-only",EXPIRES_AT:String(Date.now()+3600000)}}));
  await db.sourcingPolicy.create({data:{organizationId:org,commercialWorkflow:"OWNER_APPROVAL",outreachEnabled:true}});
  const limit=await db.appSetting.create({data:{organizationId:org,key:"commercial.limits",value:JSON.stringify({monthlyAiBudgetAed:30})}});
  expect((await saveWorkspaceAutomationConfig({sourcing:"auto",mail:"auto",negotiation:"off"},{id:owner.id,label:"Fixture owner",role:"OWNER"},org)).config.mail).toBe("auto");
  const preview=await nativeReadingPreview(actor);expect(preview).toMatchObject({status:"AUTHORIZE"});expect(await provisionNativeReading(actor,preview!.stamp,true)).toBe("READY");
  expect(await setVerifiedOutreachPolicy(actor,form({mode:"enable",mailboxConnectionId:boxes[1].id,maxRecipientsPerEnquiry:"3",maxSendsPerEnquiry:"6",maxSendsPerDay:"20",validDays:"1",confirm:"yes",negotiation:"no",preliminaryOptions:"yes"}))).toMatchObject({ok:true,enabled:true});
  const intake=await ingestInboundMessage({channel:"EMAIL",externalMessageId:randomUUID(),from:"buyer@fixture.invalid",to:sales,subject,body:"",nativeSalesOrigin:{provider:"GMAIL",connectionId:boxes[0].id,address:sales},attachments:[{filename:"fixture.xlsx",buffer:bytes}]});
  const admitted=await processInboundMessage(intake.messageId);expect(admitted.outcome).toBe("neutral_case_created");const id=admitted.enquiryId!,ownKey="procurement.case.v2:"+id,runKey="procurement.agent.run.v1:"+id;
  const setting=(key:string)=>db.appSetting.findFirstOrThrow({where:{organizationId:org,key}});
  vi.stubGlobal("fetch",async(input:RequestInfo|URL,init?:RequestInit)=>{
    const url=new URL(typeof input==="string"||input instanceof URL?input.toString():input.url);
    if(url.href==="https://api.tavily.com/search"){paidSearches++;expect(recoveryMode).toBe(true);const q=JSON.parse(String(init?.body));expect(String(q.query)).not.toMatch(/DN25|SS316|API 600|@/i);return Response.json({results:[{url:listing,title:"Industrial valve supplier catalogue",content:"Valve catalogue"}]});}
    expect(url.href).toBe("https://api.openai.com/v1/responses");
    const q=JSON.parse(String(init?.body));expect(q.model).toBe("gpt-6.2-sol");
    const frame=JSON.parse(q.input.filter((v:{role?:string;content?:string})=>v.role==="user"&&v.content?.startsWith('{"task"')).at(-1).content),e=frame.events[0],offered=q.tools.map((x:{name:string})=>x.name);
    const next=replyMode?(frame.facts.preliminarySupplierReplies?.length?"read_preliminary_supplier_reply":"recovery-safe-hold"):recoveryMode?(["get_inventory_coverage","research_public_supplier_leads","prepare_and_queue_preliminary_options","reply-wait"][recoveryTurns++]??"recovery-safe-hold"):steps[calls.length];
    const name=next==="wait"||next==="reply-wait"||next==="recovery-safe-hold"?"wait_for_case_event":"request_"+next;
    expect(offered,JSON.stringify({calls,next,recoveryMode,recoveryTurns,recent:frame.facts.recent,offered})).toContain(name);
    const dep=frame.waitDependencies?.find((x:{wakeOn:string})=>x.wakeOn==="SUPPLIER_REPLY_RECEIVED");
    const args:Record<string,unknown>=next==="reply-wait"?{dependencyId:dep.dependencyId,wakeOn:dep.wakeOn}:next==="wait"?{dependencyId:frame.waitDependencies[0].dependencyId,wakeOn:frame.waitDependencies[0].wakeOn}:next==="recovery-safe-hold"?{dependencyId:"HOLD",wakeOn:"SAFETY_REVIEW"}:{caseEventId:e.id,caseSourceVersion:e.version},a=frame.facts.originalInspections?.[0];
    if(next==="wait")expect(args).toMatchObject({wakeOn:"WAREHOUSE_JOB_DUE"});
    if(next==="inspect_original_attachment")Object.assign(args,{attachmentId:a.id,sha256:a.sha256});
    if(next==="record_case_disposition")Object.assign(args,{disposition:"DEMAND",sourceQuote:subject});
    if(next==="save_extracted_demand")Object.assign(args,{sourceId:a.id,worksheetRows:expected.map((_,i)=>i+2)});
    if(next==="get_inventory_coverage"||next==="research_supplier_candidates"||next==="research_public_supplier_leads")Object.assign(args,{lineIds:frame.facts.stockRows.map((r:{lineId:string})=>r.lineId)});
    if(recoveryMode&&next==="get_inventory_coverage"){
      expect(frame.facts.preliminaryPublicRecovery).toBe(true);
      expect(frame.facts.preliminaryRecoveryStockLineIds).toHaveLength(19);
      expect(offered.filter((x:string)=>x.startsWith("request_"))).toEqual(["request_get_inventory_coverage"]);
      args.lineIds=frame.facts.preliminaryRecoveryStockLineIds;
    }
    if(recoveryMode&&next==="prepare_and_queue_preliminary_options"){const groups=frame.facts.preliminaryOptions;expect(groups.groups).toHaveLength(1);expect(groups.groups[0].lineIds).toHaveLength(19);Object.assign(args,{snapshot:groups.snapshot,groupIds:[groups.groups[0].groupId]});}
    if(next==="read_preliminary_supplier_reply"){Object.assign(args,{receiptId:frame.facts.preliminarySupplierReplies[0].receiptId});expect(offered).not.toContain("supplier_record_supplier_offers");}
    calls.push(name);return Response.json({id:"fixture-"+calls.length,model:q.model,status:"completed",output:[{type:"function_call",name,arguments:JSON.stringify(args),call_id:"fixture-"+calls.length}],usage:{input_tokens:1,output_tokens:1}});
  });
  const initial=await runNextJob("old-waiting-fixture",scope);expect(initial.outcome).toBe("completed");
  let mem=JSON.parse((await setting(ownKey)).value);expect(mem.last,JSON.stringify(mem.history)).toBe("WAITING");expect(mem.history.some((r:{code:string;ok:boolean})=>r.code==="PUBLIC_SEARCH_NOT_CONFIGURED"&&!r.ok)).toBe(true);
  vi.stubEnv("TAVILY_API_KEY","fixture-only");Object.assign(env,{TAVILY_API_KEY:"fixture-only"});
  // Explicit provider-off remains an independent, effective off switch even with key present.
  Object.assign(env,{WEB_SEARCH_PROVIDER:"none"});expect(await recoverPreliminaryPublicWaitingCases(scope)).toBe(0);Object.assign(env,{WEB_SEARCH_PROVIDER:"tavily"});
  // A pending real stock timer may not compete with the rollout recovery.
  expect(await recoverPreliminaryPublicWaitingCases(scope)).toBe(0);
  // Advance both genuine native warehouse timer jobs, with no model or mail.
  for(let i=0;i<2;i++){
    const r=await setting(runKey),s=JSON.parse(r.value);expect(s.probe.round).toBe(i+1);s.probe.due=new Date(Date.now()-1000).toISOString();
    await db.appSetting.updateMany({where:{organizationId:org,key:runKey},data:{value:JSON.stringify(s)}});
    await db.backgroundJob.updateMany({where:{organizationId:org,type:"PROCUREMENT_STOCK_RECHECK",status:"QUEUED"},data:{runAfter:new Date(Date.now()-1000)}});
    expect((await runNextJob("old-warehouse-fixture",{organizationId:org,types:["PROCUREMENT_STOCK_RECHECK"]})).outcome).toBe("completed");
  }
  expect(JSON.parse((await setting(runKey)).value).probe).toBeUndefined();
  // Simulate a historical observation which is now stale; source row content and IDs stay unchanged.
  for(const r of await db.enquiryItem.findMany({where:{organizationId:org,enquiryId:id}})){
    const v=JSON.parse(r.matchedStockJson!);expect(v.coverage.status).toBe("UNKNOWN");v.coverage.checkedAt=new Date(Date.now()-3600000).toISOString();
    await db.enquiryItem.updateMany({where:{organizationId:org,id:r.id},data:{matchedStockJson:JSON.stringify(v),inventoryCheckedAt:new Date(v.coverage.checkedAt)}});
  }
  const original=(await setting(ownKey)).value;mem=JSON.parse(original);
  const rows=()=>db.enquiryItem.findMany({where:{organizationId:org,enquiryId:id},orderBy:{id:"asc"}});
  const usage=()=>db.aiUsage.findMany({where:{organizationId:org,enquiryId:id},orderBy:{id:"asc"}});
  const bill=()=>db.billableEnquiryUsage.findMany({where:{organizationId:org,enquiryId:id}});
  const beforeRows=await rows(),beforeUsage=await usage(),beforeBill=await bill(),called=calls.length;
  expect(beforeRows).toHaveLength(19);expect(beforeBill).toHaveLength(1);
  // Archive, safety hold, changed/malformed prior failure, revoked web scope, any
  // already-effective send, and foreign tenant scope must not create a wake.
  await db.enquiry.updateMany({where:{organizationId:org,id},data:{archivedAt:new Date()}});expect(await recoverPreliminaryPublicWaitingCases(scope)).toBe(0);
  await db.enquiry.updateMany({where:{organizationId:org,id},data:{archivedAt:null}});
  await db.enquiry.updateMany({where:{organizationId:org,id},data:{requiresReview:true}});expect(await recoverPreliminaryPublicWaitingCases(scope)).toBe(0);
  await db.enquiry.updateMany({where:{organizationId:org,id},data:{requiresReview:false}});
  const ownerState=(value:string)=>db.appSetting.updateMany({where:{organizationId:org,key:ownKey},data:{value}});
  await ownerState(JSON.stringify({...mem,last:"SAFETY_REVIEW_REQUIRED",held:true}));expect(await recoverPreliminaryPublicWaitingCases(scope)).toBe(0);await ownerState(original);
  await ownerState(JSON.stringify({...mem,history:mem.history.map((r:{code:string})=>r.code==="PUBLIC_SEARCH_NOT_CONFIGURED"?{...r,code:"MODEL_UNCERTAIN"}:r)}));expect(await recoverPreliminaryPublicWaitingCases(scope)).toBe(0);await ownerState(original);
  await db.appSetting.updateMany({where:{organizationId:org,key:limit.key},data:{value:JSON.stringify({monthlyAiBudgetAed:30,webSearchEnabled:false})}});expect(await recoverPreliminaryPublicWaitingCases(scope)).toBe(0);
  await db.appSetting.updateMany({where:{organizationId:org,key:limit.key},data:{value:limit.value}});
  const effect=await db.outboundMessage.create({data:{organizationId:org,operationKey:"fixture-only-old-effect",kind:"SUPPLIER_RFQ",channel:"EMAIL",recipient:"fixture@invalid.test",body:"synthetic only",status:"UNKNOWN",attempts:1,relatedType:"Enquiry",relatedId:id}});
  expect(await recoverPreliminaryPublicWaitingCases(scope)).toBe(0);await db.outboundMessage.deleteMany({where:{organizationId:org,id:effect.id}});
  expect(await recoverPreliminaryPublicWaitingCases({organizationId:"foreign-fixture",types:["EXTRACT_ENQUIRY"]})).toBe(0);

  // Use the normal idle runNextJob entry point, not a manual requeue or a
  // direct marker creation. Concurrent workers still claim exactly one wake.
  recoveryMode=true;
  const outcomes=await Promise.all([runNextJob("rollout-worker-one",scope),runNextJob("rollout-worker-two",scope)]);
  expect(outcomes.filter(x=>x.ran&&x.outcome==="completed")).toHaveLength(1);
  expect(recoveryTurns).toBe(3);expect(paidSearches).toBe(1);
  expect(await db.backgroundJob.count({where:{organizationId:org,idempotencyKey:{startsWith:"preliminary-public-waiting-recovery:v1:"}}})).toBe(1);
  const audit=await db.sourcingEvent.findFirstOrThrow({where:{organizationId:org,enquiryId:id,type:"PROC_CASE_PRELIMINARY_WAITING_RECOVERY"}});
  expect(JSON.parse(audit.payloadJson)).toMatchObject({priorCalls:mem.calls,priorCharge:mem.charge,inventoryRereadRequired:true,authorityExpanded:false,lineIds:expect.arrayContaining(beforeRows.map(r=>r.id))});
  expect(await db.sourcingEvent.count({where:{organizationId:org,enquiryId:id,type:"PROC_CASE_PRELIMINARY_WAITING_RECOVERY"}})).toBe(1);
  const fresh=await rows();expect(fresh.map(r=>[r.id,r.sourceKey,r.description,r.quantity,r.unit,r.extractedJson])).toEqual(beforeRows.map(r=>[r.id,r.sourceKey,r.description,r.quantity,r.unit,r.extractedJson]));
  expect(fresh.every(r=>{const v=JSON.parse(r.matchedStockJson!);return v.coverage.status==="UNKNOWN"&&v.coverage.toSource===null&&Date.now()-Date.parse(v.coverage.checkedAt)<900000})).toBe(true);
  expect(await bill()).toEqual(beforeBill);expect(await db.enquiry.count({where:{organizationId:org}})).toBe(1);
  expect(await db.aiUsage.count({where:{organizationId:org,enquiryId:id}})).toBeGreaterThan(beforeUsage.length);expect(calls.length).toBeGreaterThan(called);
  expect(await db.researchCostReservation.count({where:{organizationId:org,enquiryId:id,provider:"tavily",monetaryCovered:true,status:"SETTLED"}})).toBe(1);
  const sent=await db.sourcingMessage.findFirstOrThrow({where:{organizationId:org,enquiryId:id,kind:"CLARIFICATION",status:"SENT"}});
  expect(sent).toMatchObject({recipient,threadId:null,batchId:null});expect(sent.providerMessageId).toBeTruthy();expect(sent.providerThreadId).toBeTruthy();
  expect(getRecordedTransportMessages()).toHaveLength(1);for(const r of fresh)expect(getRecordedTransportMessages()[0].text).toContain(r.description);
  expect(getRecordedTransportMessages()[0].text).toContain("Line | Qty | Order unit | Product / Specification");expect(getRecordedTransportMessages()[0].text.split("\n").filter(x=>/^\d+ \| \d+ \| Not stated \|/.test(x))).toHaveLength(19);expect(getRecordedTransportMessages()[0].text.match(/This request is non-binding and does not constitute a purchase order\./g)).toHaveLength(1);
  await dispatchPendingForEnquiry(id,{exactPreliminaryMessageIds:[sent.id]});expect(getRecordedTransportMessages()).toHaveLength(1);
  // The same exact issued preliminary request has a durable response timer;
  // timeout never manufactures a supplier refusal or authorizes another send.
  const sentDeadline=await db.backgroundJob.findMany({where:{organizationId:org,type:"EXTRACT_ENQUIRY",idempotencyKey:{startsWith:"case-supplier-response-deadline:"},status:"QUEUED"}});
  expect(sentDeadline).toHaveLength(1);expect(sentDeadline[0].runAfter.valueOf()).toBe(sent.sentAt!.valueOf()+72*3600000);
  const {caseWaitProofs}=await import("../src/lib/procurement/caseWait"),caseVersion=JSON.parse((await setting(ownKey)).value).version;
  await db.enquiry.update({where:{id},data:{responseDeadline:new Date(Date.now()-1000)}});const timedOut:string[]=[];
  expect((await db.$transaction(tx=>caseWaitProofs(tx,org,id,caseVersion,null,[],timedOut))).filter(x=>x.wakeOn==="SUPPLIER_REPLY_RECEIVED")).toHaveLength(0);expect(timedOut).toContain(sent.id);expect(getRecordedTransportMessages()).toHaveLength(1);
  await db.enquiry.update({where:{id},data:{responseDeadline:null}});
  // Seed a historical 24-call memory with matching conservative historical
  // fixture usage rows; a normal scheduler wake cannot reset the counter.
  const priorAtCap=JSON.parse((await setting(ownKey)).value),extra=24-priorAtCap.calls;
  expect(extra).toBeGreaterThanOrEqual(0);
  for(let n=0;n<extra;n++)await db.aiUsage.create({data:{organizationId:org,enquiryId:id,jobType:"procurement.case.case_planner",provider:"openai",model:"gpt-6.2-sol",estimatedCostUsd:0.001,inputTokens:1,outputTokens:1,success:true,traceId:"historical-fixture-"+n}});
  await ownerState(JSON.stringify({...priorAtCap,calls:24,charge:priorAtCap.charge+extra*0.001}));
  const beforeReplyCalls=calls.length,atCapCharge=priorAtCap.charge+extra*0.001;
  const oldUsageCount=await db.aiUsage.count({where:{organizationId:org,enquiryId:id}});
  await enqueueJob({type:"EXTRACT_ENQUIRY",payload:{enquiryId:id},idempotencyKey:"fixture-timer-wake-1"});
  expect((await runNextJob("unchanged-case-at-ceiling",scope)).outcome).toBe("completed");
  expect(calls.length).toBe(beforeReplyCalls);
  expect(JSON.parse((await setting(ownKey)).value).calls).toBe(24);
  const at=new Date(Math.max(Date.now(),sent.sentAt!.valueOf()+1));if(at.getTime()>Date.now())await new Promise(r=>setTimeout(r,5));
  const incoming={provider:"GMAIL" as const,externalMessageId:"options-reply-"+randomUUID(),providerNativeReplyId:"native-options-"+randomUUID(),nativeConnectionId:boxes[1].id,providerThreadId:sent.providerThreadId,inReplyTo:sent.providerMessageId,from:recipient,mailboxRole:"PROCUREMENT",mailboxAddress:proc,subject:"Re: "+sent.subject,body:"We quote per valve, in PCS at AED 45, subject to exact specification and availability.",receivedAt:at,providerReceivedAt:at,sourcePacketComplete:true,attachmentFetchIncomplete:false,attachments:[]};
  expect(await ingestSupplierReply(incoming)).toMatchObject({handled:true,status:"MATCHED",enquiryId:id});
  expect(await ingestSupplierReply(incoming)).toMatchObject({handled:true,status:"MATCHED",duplicate:true,enquiryId:id});
  expect(await db.sourcingEvent.count({where:{organizationId:org,enquiryId:id,type:"NATIVE_PRELIMINARY_REPLY_SOURCE"}})).toBe(1);
  replyMode=true;expect((await runNextJob("rollout-reply-worker",scope)).outcome).toBe("completed");
  const done=JSON.parse((await setting(ownKey)).value);
  expect(done.calls).toBe(25);expect(done.charge).toBeGreaterThan(atCapCharge);expect(Object.values(done.eventContinuationCalls)).toEqual([1]);expect(calls.length).toBe(beforeReplyCalls+1);
  expect(await db.aiUsage.count({where:{organizationId:org,enquiryId:id}})).toBe(oldUsageCount+1);
  await enqueueJob({type:"EXTRACT_ENQUIRY",payload:{enquiryId:id},idempotencyKey:"fixture-timer-wake-2"});
  expect((await runNextJob("same-reply-already-consumed",scope)).outcome).toBe("completed");
  expect(calls.length).toBe(beforeReplyCalls+1);expect(JSON.parse((await setting(ownKey)).value).calls).toBe(25);
  expect(done.history).toEqual(expect.arrayContaining([expect.objectContaining({action:"read_preliminary_supplier_reply",code:"PRELIMINARY_REPLY_SOURCE_READ",ok:true})]));
  expect(await bill()).toEqual(beforeBill);expect((await rows()).every(r=>r.unit===null)).toBe(true);
  expect(await db.outboundMessage.count()).toBe(1);expect(await db.approval.count()).toBe(0);expect(await db.sourcingOfferVersion.count()).toBe(0);expect(await db.customerQuotation.count()).toBe(0);expect(await db.purchaseOrder.count()).toBe(0);expect(getRecordedTransportMessages()).toHaveLength(1);
  expect(await recoverPreliminaryPublicWaitingCases(scope)).toBe(0);
  console.log("PRODUCTION_SHAPED_NATIVE_RECOVERY "+JSON.stringify({lines:fresh.length,oneWake:true,oneMeteredSearch:paidSearches,groupedRecordedSend:1,exactReplyRead:true,sourceUnitsUnknown:19,firmOffers:0,approvals:0}));
 });}finally{setPublicPageFetcherForTests(null);Object.assign(env,prior);vi.unstubAllGlobals();vi.unstubAllEnvs();configureRecordingTransport(null);}
},180000);
