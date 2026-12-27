import {expect,it,vi} from "vitest";
import {randomUUID} from "node:crypto";
import ExcelJS from "exceljs";
import {env} from "../src/lib/env";
import {db,rawDb} from "../src/lib/db";
import {runWithTenant} from "../src/lib/tenant";
import {saveMailboxConnection} from "../src/lib/email/mailboxes";
import {saveWorkspaceAutomationConfig} from "../src/lib/automation/workspaceControls";
import {nativeReadingPreview,provisionNativeReading} from "../src/lib/procurement/existingTenantIntakePolicy";
import {setVerifiedOutreachPolicy} from "../src/lib/procurement/durableOutreachOwner";
import {ingestInboundMessage,processInboundMessage} from "../src/lib/workflow/enquiry";
import {runNextJob} from "../src/lib/workflow/process";
import {recoverPreliminaryPublicWaitingCases} from "../src/lib/procurement/preliminaryPublicWaitingRecovery";
import {configureRecordingTransport,getRecordedTransportMessages,resetRecordedTransportMessages} from "../src/lib/unattended/transport";

const form=(v:Record<string,string>)=>{const f=new FormData();for(const [k,x] of Object.entries(v))f.set(k,x);return f;};
it("recovers one exact effect-free old WAITING case after the preliminary provider is configured and rereads stale stock before the native agent resumes",async()=>{
 expect(process.env.ARGUS_TRANSPORT).toBe("recording");expect(new URL(process.env.DATABASE_URL!).hostname).toBe("127.0.0.1");expect(process.env.NODE_OPTIONS).toContain("integration-net-fence");
 const org=(await rawDb.organization.create({data:{name:"Waiting recovery fixture",slug:"waiting-recovery-"+randomUUID(),inventoryMode:"STOCK_FIRST"}})).id;
 const sales="sales@waiting-recovery.invalid",proc="procurement@waiting-recovery.invalid",subject="Please quote attached workbook";
 const expected=Array.from({length:19},(_,i)=>[i+1,["Gate","Ball","Check"][i%3]+" valve DN"+(25+i*5)+" SS316 API 600",i+1,""]);
 const b=new ExcelJS.Workbook(),sheet=b.addWorksheet("Requested items");sheet.addRows([["Line","Product description","Quantity","Unit"],...expected]);const bytes=Buffer.from(await b.xlsx.writeBuffer());
 for(const [k,v] of Object.entries({ARGUS_RESPONSES_ENABLED:"1",ARGUS_AGENT_FIRST_ENABLED:"1",ARGUS_RESPONSES_MODEL:"gpt-6.2-sol",ARGUS_RESPONSES_API_KEY:"fixture-only",ARGUS_RESPONSES_INPUT_USD_PER_M:"2",ARGUS_RESPONSES_OUTPUT_USD_PER_M:"10",ARGUS_RESPONSES_MAX_TURNS:"16",ARGUS_RESPONSES_MAX_CALLS:"24",ARGUS_RESPONSES_PUBLIC_SEARCH:"1",ARGUS_RESPONSES_SEARCH_FEE_USD:"",WEB_SEARCH_PROVIDER:"tavily",TAVILY_API_KEY:""}))vi.stubEnv(k,v);
 const prior={WEB_SEARCH_PROVIDER:env.WEB_SEARCH_PROVIDER,TAVILY_API_KEY:env.TAVILY_API_KEY,SERPER_API_KEY:env.SERPER_API_KEY,BRAVE_SEARCH_API_KEY:env.BRAVE_SEARCH_API_KEY};Object.assign(env,{WEB_SEARCH_PROVIDER:"tavily",TAVILY_API_KEY:"",SERPER_API_KEY:"",BRAVE_SEARCH_API_KEY:""});
 resetRecordedTransportMessages();configureRecordingTransport({mode:"record"});
 const steps=["read_request","inspect_original_attachment","record_case_disposition","save_extracted_demand","get_inventory_coverage","research_public_supplier_leads","schedule_warehouse_recheck","wait"];
 const calls:string[]=[];let recoveryMode=false,recoveryTurns=0;const scope={organizationId:org,types:["EXTRACT_ENQUIRY"] as const};
 try{await runWithTenant({organizationId:org,source:"test"},async()=>{
  const owner=await db.user.create({data:{name:"Fixture owner",email:randomUUID()+"@fixture.invalid",role:"OWNER",isActive:true,passwordHash:"fixture"}}),actor={id:owner.id,organizationId:org,role:"OWNER"};
  const boxes=[];for(const [role,address] of [["SALES",sales],["PROCUREMENT",proc]] as const)boxes.push(await saveMailboxConnection({role,provider:"GMAIL",address,status:"CONNECTED",config:{accountEmail:address,googleSubject:"fixture-"+role,grantedScopes:["https://www.googleapis.com/auth/gmail.readonly",...(role==="PROCUREMENT"?["https://www.googleapis.com/auth/gmail.send"]:[])],sendingEnabled:role==="PROCUREMENT"},secrets:{ACCESS_TOKEN:"fixture-only",REFRESH_TOKEN:"fixture-only",EXPIRES_AT:String(Date.now()+3600000)}}));
  await db.sourcingPolicy.create({data:{organizationId:org,commercialWorkflow:"OWNER_APPROVAL",outreachEnabled:true}});
  const limit=await db.appSetting.create({data:{organizationId:org,key:"commercial.limits",value:JSON.stringify({monthlyAiBudgetAed:30,webSearchEnabled:true})}});
  expect((await saveWorkspaceAutomationConfig({sourcing:"auto",mail:"auto",negotiation:"off"},{id:owner.id,label:"Fixture owner",role:"OWNER"},org)).config.mail).toBe("auto");
  const preview=await nativeReadingPreview(actor);expect(preview).toMatchObject({status:"AUTHORIZE"});expect(await provisionNativeReading(actor,preview!.stamp,true)).toBe("READY");
  expect(await setVerifiedOutreachPolicy(actor,form({mode:"enable",mailboxConnectionId:boxes[1].id,maxRecipientsPerEnquiry:"3",maxSendsPerEnquiry:"6",maxSendsPerDay:"20",validDays:"1",confirm:"yes",negotiation:"no",preliminaryOptions:"yes"}))).toMatchObject({ok:true,enabled:true});
  const intake=await ingestInboundMessage({channel:"EMAIL",externalMessageId:randomUUID(),from:"buyer@fixture.invalid",to:sales,subject,body:"",nativeSalesOrigin:{provider:"GMAIL",connectionId:boxes[0].id,address:sales},attachments:[{filename:"fixture.xlsx",buffer:bytes}]});
  const admitted=await processInboundMessage(intake.messageId);expect(admitted.outcome).toBe("neutral_case_created");const id=admitted.enquiryId!,ownKey="procurement.case.v2:"+id,runKey="procurement.agent.run.v1:"+id;
  const setting=(key:string)=>db.appSetting.findFirstOrThrow({where:{organizationId:org,key}});
  vi.stubGlobal("fetch",async(input:RequestInfo|URL,init?:RequestInit)=>{
    const url=new URL(typeof input==="string"||input instanceof URL?input.toString():input.url);expect(url.href).toBe("https://api.openai.com/v1/responses");
    const q=JSON.parse(String(init?.body));expect(q.model).toBe("gpt-6.2-sol");
    const frame=JSON.parse(q.input.filter((v:{role?:string;content?:string})=>v.role==="user"&&v.content?.startsWith('{"task"')).at(-1).content),e=frame.events[0],offered=q.tools.map((x:{name:string})=>x.name);
    const next=recoveryMode?(recoveryTurns++===0?"get_inventory_coverage":"recovery-safe-hold"):steps[calls.length];
    const name=next==="wait"||next==="recovery-safe-hold"?"wait_for_case_event":"request_"+next;
    expect(offered,JSON.stringify({calls,next,recoveryMode,recoveryTurns,recent:frame.facts.recent,offered})).toContain(name);
    const args:Record<string,unknown>=next==="wait"?{dependencyId:frame.waitDependencies[0].dependencyId,wakeOn:frame.waitDependencies[0].wakeOn}:next==="recovery-safe-hold"?{dependencyId:"HOLD",wakeOn:"SAFETY_REVIEW"}:{caseEventId:e.id,caseSourceVersion:e.version},a=frame.facts.originalInspections?.[0];
    if(next==="wait")expect(args).toMatchObject({wakeOn:"WAREHOUSE_JOB_DUE"});
    if(next==="inspect_original_attachment")Object.assign(args,{attachmentId:a.id,sha256:a.sha256});
    if(next==="record_case_disposition")Object.assign(args,{disposition:"DEMAND",sourceQuote:subject});
    if(next==="save_extracted_demand")Object.assign(args,{sourceId:a.id,worksheetRows:expected.map((_,i)=>i+2)});
    if(next==="get_inventory_coverage"||next==="research_public_supplier_leads")Object.assign(args,{lineIds:frame.facts.stockRows.map((r:{lineId:string})=>r.lineId)});
    if(recoveryMode&&next==="get_inventory_coverage"){
      expect(frame.facts.preliminaryPublicRecovery).toBe(true);
      expect(frame.facts.preliminaryRecoveryStockLineIds).toHaveLength(19);
      expect(offered.filter((x:string)=>x.startsWith("request_"))).toEqual(["request_get_inventory_coverage"]);
      args.lineIds=frame.facts.preliminaryRecoveryStockLineIds;
    }
    if(recoveryMode&&next==="recovery-safe-hold")expect(offered).toContain("request_research_public_supplier_leads");
    calls.push(name);return Response.json({id:"fixture-"+calls.length,model:q.model,status:"completed",output:[{type:"function_call",name,arguments:JSON.stringify(args),call_id:"fixture-"+calls.length}],usage:{input_tokens:1,output_tokens:1}});
  });
  const initial=await runNextJob("old-waiting-fixture",scope);expect(initial.outcome).toBe("completed");
  let mem=JSON.parse((await setting(ownKey)).value);expect(mem.last,JSON.stringify(mem.history)).toBe("WAITING");expect(mem.history.some((r:{code:string;ok:boolean})=>r.code==="PUBLIC_SEARCH_NOT_CONFIGURED"&&!r.ok)).toBe(true);
  vi.stubEnv("TAVILY_API_KEY","fixture-only");Object.assign(env,{TAVILY_API_KEY:"fixture-only"});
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
  const revived=await Promise.all([recoverPreliminaryPublicWaitingCases(scope),recoverPreliminaryPublicWaitingCases(scope)]);
  expect(revived.reduce((a,b)=>a+b,0)).toBe(1);
  const after=JSON.parse((await setting(ownKey)).value);expect(after).toMatchObject({last:"PRELIMINARY_PUBLIC_RECOVERY_READY",calls:mem.calls,charge:mem.charge,history:mem.history,version:mem.version,revision:mem.revision+1});expect(after.lastProof).toBeUndefined();
  expect(await rows()).toEqual(beforeRows);expect(await usage()).toEqual(beforeUsage);expect(await bill()).toEqual(beforeBill);expect(calls).toHaveLength(called);
  expect(await db.backgroundJob.count({where:{organizationId:org,idempotencyKey:{startsWith:"preliminary-public-waiting-recovery:v1:"}}})).toBe(1);
  expect(await db.sourcingEvent.count({where:{organizationId:org,enquiryId:id,type:"PROC_CASE_PRELIMINARY_WAITING_RECOVERY"}})).toBe(1);
  expect(await recoverPreliminaryPublicWaitingCases(scope)).toBe(0);
  recoveryMode=true;expect((await runNextJob("recovery-fixture",scope)).outcome).toBe("completed");
  expect(recoveryTurns).toBe(2);const fresh=await rows();expect(fresh.map(r=>[r.id,r.sourceKey,r.description,r.quantity,r.unit,r.extractedJson])).toEqual(beforeRows.map(r=>[r.id,r.sourceKey,r.description,r.quantity,r.unit,r.extractedJson]));
  expect(fresh.every(r=>{const v=JSON.parse(r.matchedStockJson!);return v.coverage.status==="UNKNOWN"&&v.coverage.toSource===null&&Date.now()-Date.parse(v.coverage.checkedAt)<900000})).toBe(true);
  expect(await bill()).toEqual(beforeBill);expect(await db.outboundMessage.count()).toBe(0);expect(await db.approval.count()).toBe(0);expect(await db.sourcingMessage.count()).toBe(0);expect(getRecordedTransportMessages()).toHaveLength(0);
  expect(await recoverPreliminaryPublicWaitingCases(scope)).toBe(0);
 });}finally{Object.assign(env,prior);vi.unstubAllGlobals();vi.unstubAllEnvs();configureRecordingTransport(null);}
},180000);
