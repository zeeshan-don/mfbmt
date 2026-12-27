import {expect,it,vi} from "vitest";
import {randomUUID} from "node:crypto";
import {db,rawDb} from "../src/lib/db";
import {runWithTenant} from "../src/lib/tenant";
import {saveMailboxConnection} from "../src/lib/email/mailboxes";
import {nativeReadingPreview,provisionNativeReading} from "../src/lib/procurement/existingTenantIntakePolicy";
import {ingestInboundMessage,processInboundMessage} from "../src/lib/workflow/enquiry";
import {runNextJob} from "../src/lib/workflow/process";
import {getRecordedTransportMessages,resetRecordedTransportMessages} from "../src/lib/unattended/transport";

type Mode="retry"|"sourcing-off"|"denied"|"paused"|"exhausted"|"revoked"|"case-exhausted"|"case-cumulative"|"provider-cap"|"mfbmt-track"|"monthly-track"|"monthly-track-case-cap";
it.each(["retry","sourcing-off","denied","paused","exhausted","revoked","case-exhausted","case-cumulative","provider-cap","mfbmt-track","monthly-track","monthly-track-case-cap"] as Mode[])("native public research recording via verified owner setup: %s",async mode=>{
 expect(new URL(process.env.DATABASE_URL!).hostname).toBe("127.0.0.1");expect(process.env.ARGUS_TRANSPORT).toBe("recording");expect(process.env.NODE_OPTIONS).toContain("integration-net-fence");
 const org=mode==="mfbmt-track"?"org_mfbmt":(await rawDb.organization.create({data:{name:"Public research recording fixture",slug:"public-research-"+randomUUID()}})).id;
 const sales="sales@public-research.invalid",buyer="buyer@private-origin.invalid",intro="Please quote the following items.",body=[intro,"Description","Quantity","Unit","M12 x 50 hex bolt DIN 933 A2-70","40","PCS"].join("\n");
 const calls:string[]=[],outcomes:Array<{code:string;data?:unknown;ok?:boolean}>=[];let hosted=0,restored=false;
 for(const [k,v] of Object.entries({ARGUS_RESPONSES_ENABLED:"1",ARGUS_AGENT_FIRST_ENABLED:"1",ARGUS_RESPONSES_MODEL:"gpt-6.2-sol",ARGUS_RESPONSES_API_KEY:"recording-only",ARGUS_RESPONSES_INPUT_USD_PER_M:"2",ARGUS_RESPONSES_OUTPUT_USD_PER_M:"10",ARGUS_RESPONSES_MAX_TURNS:"16",ARGUS_RESPONSES_MAX_OUTPUT_TOKENS:"512",ARGUS_RESPONSES_MAX_CALLS:"24",ARGUS_RESPONSES_PUBLIC_SEARCH:"1",ARGUS_RESPONSES_SEARCH_FEE_USD:mode==="provider-cap"?"0.10":"0.01",WEB_SEARCH_PROVIDER:"none"}))vi.stubEnv(k,v);
 if(mode.startsWith("monthly-track")){vi.stubEnv("ARGUS_NATIVE_SPEND_TRACK_ONLY","1");vi.stubEnv("ARGUS_RESPONSES_OUTREACH_GRANT",undefined);vi.stubEnv("ARGUS_CONTROLLED_MAIL_ROUTE",undefined);}
 if(mode==="mfbmt-track"){vi.stubEnv("ARGUS_MFBMT_UNCAPPED_ORGANIZATION_ID",org);vi.stubEnv("ARGUS_RESPONSES_OUTREACH_GRANT",undefined);vi.stubEnv("ARGUS_CONTROLLED_MAIL_ROUTE",undefined);}
 resetRecordedTransportMessages();
 try{await runWithTenant({organizationId:org,source:"test"},async()=>{
 const owner=await db.user.create({data:{organizationId:org,role:"OWNER",isActive:true,name:"Owner",email:randomUUID()+"@fixture.invalid",passwordHash:"fixture"}});
 const mailbox=await saveMailboxConnection({role:"SALES",provider:"GMAIL",address:sales,status:"CONNECTED",config:{accountEmail:sales,googleSubject:"fixture-sales",grantedScopes:["https://www.googleapis.com/auth/gmail.readonly"]},secrets:{ACCESS_TOKEN:"fixture-only",REFRESH_TOKEN:"fixture-only",EXPIRES_AT:String(Date.now()+3600000)}});
 await db.sourcingPolicy.create({data:{organizationId:org,commercialWorkflow:"OWNER_APPROVAL",outreachEnabled:false}});
 await db.appSetting.create({data:{organizationId:org,key:"commercial.limits",value:JSON.stringify({monthlyAiBudgetAed:30,webSearchEnabled:mode!=="denied"})}});
 const actor={id:owner.id,organizationId:org,role:"OWNER"};const preview=await nativeReadingPreview(actor);expect(preview).toMatchObject({status:"AUTHORIZE",webResearch:mode!=="denied"});expect(await provisionNativeReading(actor,preview!.stamp,true)).toBe("READY");
 if(mode==="sourcing-off")await db.appSetting.create({data:{organizationId:org,key:"workspace.automation.controls.v1",value:JSON.stringify({sourcing:"off",mail:"auto",negotiation:"auto"})}});
 const policyRow=await db.appSetting.findFirstOrThrow({where:{organizationId:org,key:"procurement.agent.v1"}}),originalPolicy=JSON.parse(policyRow.value);
 const caseCap=mode==="mfbmt-track"?0.00001:mode==="monthly-track-case-cap"?0.00001:mode==="case-exhausted"?0.04:mode==="case-cumulative"?0.08:mode==="provider-cap"?0.12:null;
 if(caseCap!==null)await db.appSetting.update({where:{organizationId_key:{organizationId:org,key:policyRow.key}},data:{value:JSON.stringify({...originalPolicy,agentFirst:{...originalPolicy.agentFirst,maxUsd:caseCap}})}});
 if(mode==="mfbmt-track"||mode.startsWith("monthly-track"))await db.aiUsage.create({data:{organizationId:org,jobType:"recording.prior",model:"fixture",provider:"fixture",estimatedCostUsd:15}});
 const intake=await ingestInboundMessage({channel:"EMAIL",externalMessageId:randomUUID(),from:buyer,to:sales,subject:"Request for quotation",body,nativeSalesOrigin:{provider:"GMAIL",address:sales,connectionId:mailbox.id}});
 const admitted=await processInboundMessage(intake.messageId);expect(admitted.outcome).toBe("neutral_case_created");const id=admitted.enquiryId;if(!id)throw Error("No native case");
 vi.stubGlobal("fetch",async(input:RequestInfo|URL,init?:RequestInit)=>{
  const url=new URL(typeof input==="string"||input instanceof URL?input.toString():input.url);if(url.href!=="https://api.openai.com/v1/responses"||init?.method!=="POST")throw Error("Unexpected external access denied");
  const q=JSON.parse(String(init.body));expect(q.model).toBe("gpt-6.2-sol");expect(q.store).toBe(false);
  if(q.tools.some((x:{type:string})=>x.type==="web_search")){
   hosted++;expect(["retry","revoked","exhausted","case-exhausted","case-cumulative","provider-cap","mfbmt-track","monthly-track","monthly-track-case-cap"]).toContain(mode);expect(q.max_tool_calls).toBe(1);expect(q.input).toContain("Industrial Fasteners");expect(q.input).not.toMatch(/M12|DIN 933|A2-70|\b40\b|private-origin|@/i);
   if(["retry","case-cumulative"].includes(mode)&&hosted===1)return Response.json({error:"recorded transient failure"},{status:503});
   if(mode==="revoked"){const row=await db.appSetting.findFirstOrThrow({where:{organizationId:org,key:"procurement.agent.v1"}});await db.appSetting.update({where:{organizationId_key:{organizationId:org,key:row.key}},data:{value:JSON.stringify({...JSON.parse(row.value),allowPublicResearch:false})}});}
   return Response.json({id:"hosted-"+hosted,status:"completed",usage:{input_tokens:45,output_tokens:11},output:[{type:"web_search_call",status:"completed",action:{type:"search",sources:[{type:"url",url:"https://catalogue-vendor.test/catalogue/metric?tracking=1"},{type:"url",url:"http://127.0.0.1/private"}]}}]});
  }
  const frame=JSON.parse(q.input.filter((v:{role?:string;content?:string})=>v.role==="user"&&v.content?.startsWith('{"task"')).at(-1).content),e=frame.events[0];
  const last=q.input.filter((v:{type?:string})=>v.type==="function_call_output").at(-1);if(last&&typeof last.output==="string")outcomes.push(JSON.parse(last.output));
  const steps=["read_request","record_case_disposition","save_extracted_demand","get_inventory_coverage"],next=steps[calls.length]??((mode==="retry"||mode==="case-cumulative")&&hosted<2||restored&&hosted<1||!["denied","sourcing-off"].includes(mode)&&calls.length===4||mode==="retry"&&calls.length===6?"research_public_supplier_leads":"wait");
  const name=next==="wait"?"wait_for_case_event":"request_"+next;
  expect(q.tools.some((t:{name:string})=>t.name===name),JSON.stringify({next,calls,tools:q.tools.map((t:{name:string})=>t.name),recent:frame.facts.recent})).toBe(true);
  if(["denied","sourcing-off"].includes(mode)&&calls.length>=4){expect(q.tools.some((t:{name:string})=>t.name==="request_research_public_supplier_leads")).toBe(false);expect(q.tools.some((t:{name:string})=>t.name==="request_research_supplier_candidates")).toBe(false);}
  const args:Record<string,unknown>=next==="wait"?{dependencyId:"HOLD",wakeOn:"SAFETY_REVIEW"}:{caseEventId:e.id,caseSourceVersion:e.version};
  if(next==="record_case_disposition")Object.assign(args,{disposition:"DEMAND",sourceQuote:intro});
  if(next==="save_extracted_demand")Object.assign(args,{sourceId:e.id,bodyRows:[5]});
  if(next==="get_inventory_coverage"||next==="research_public_supplier_leads")Object.assign(args,{lineIds:frame.facts.stockRows.map((r:{lineId:string})=>r.lineId)});
  if(next==="research_public_supplier_leads"&&mode==="paused")await db.sourcingPolicy.update({where:{organizationId:org},data:{pausedAt:new Date()}});
  if(next==="research_public_supplier_leads"&&mode==="exhausted"&&!restored)await db.appSetting.update({where:{organizationId_key:{organizationId:org,key:"commercial.limits"}},data:{value:JSON.stringify({monthlyAiBudgetAed:0,webSearchEnabled:true})}});
  calls.push(name);return Response.json({id:"fixture-"+calls.length,model:q.model,status:"completed",output:[{type:"function_call",name,arguments:JSON.stringify(args),call_id:"call-"+calls.length}],usage:{input_tokens:1,output_tokens:1}});
 });
 let job=await runNextJob("native-public-recording",{organizationId:org,types:["EXTRACT_ENQUIRY"]});
 if(["exhausted","case-exhausted","case-cumulative","provider-cap"].includes(mode)){
  const held=JSON.parse((await db.appSetting.findFirstOrThrow({where:{organizationId:org,key:"procurement.case.v2:"+id}})).value);expect(held.last).toBe("CASE_BUDGET_WAIT");expect(held.held).not.toBe(true);expect(job.outcome).toBe("retry");expect(hosted).toBe(mode==="case-cumulative"?1:0);
  const before=await db.aiUsage.findMany({where:{organizationId:org,enquiryId:id,jobType:"procurement.web.responses"}});expect(before).toHaveLength(hosted);if(mode==="provider-cap"){expect(calls.at(-1)).toBe("request_research_public_supplier_leads");expect(await db.sourcingEvent.count({where:{organizationId:org,enquiryId:id,type:"PROC_CASE_TOOL_INTENT",payloadJson:{contains:"request_research_public_supplier_leads"}}})).toBe(1);}
  console.log("NATIVE_SEARCH_BUDGET_WAIT "+JSON.stringify({mode,hosted,last:held.last,caseCap,plannerUsd:held.charge,reservations:before.map(x=>x.estimatedCostUsd),job:job.outcome}));
  await db.appSetting.update({where:{organizationId_key:{organizationId:org,key:"commercial.limits"}},data:{value:JSON.stringify({monthlyAiBudgetAed:30,webSearchEnabled:true})}});
  if(caseCap!==null)await db.appSetting.update({where:{organizationId_key:{organizationId:org,key:policyRow.key}},data:{value:policyRow.value}});
  const retry=await db.backgroundJob.findFirstOrThrow({where:{organizationId:org,type:"EXTRACT_ENQUIRY",status:"QUEUED"}});await db.backgroundJob.update({where:{id:retry.id},data:{runAfter:new Date(Date.now()-1000)}});restored=true;job=await runNextJob("native-public-restored",{organizationId:org,types:["EXTRACT_ENQUIRY"]});
 }
 const state=await db.appSetting.findFirstOrThrow({where:{organizationId:org,key:"procurement.case.v2:"+id}}),events=await db.sourcingEvent.findMany({where:{organizationId:org,enquiryId:id},select:{type:true,payloadJson:true}}),usage=await db.aiUsage.findMany({where:{organizationId:org,enquiryId:id,jobType:"procurement.web.responses"},orderBy:{createdAt:"asc"}});
 console.log("NATIVE_PUBLIC_RESEARCH_RECEIPT "+JSON.stringify({mode,job:job.outcome,calls,hosted,outcomes:outcomes.map(x=>x.code),usage:usage.map(x=>({success:x.success,cost:x.estimatedCostUsd,input:x.inputTokens,output:x.outputTokens})),state:JSON.parse(state.value).last,events:events.filter(e=>e.type.includes("TOOL")).map(e=>JSON.parse(e.payloadJson))}));
 expect(await db.enquiryItem.count({where:{organizationId:org,enquiryId:id,retiredAt:null}})).toBe(1);expect(getRecordedTransportMessages()).toHaveLength(0);expect(await db.customerQuotation.count()).toBe(0);expect(await db.salesOrder.count()).toBe(0);expect(await db.purchaseOrder.count()).toBe(0);expect(await db.sourcingMessage.count({where:{organizationId:org,enquiryId:id}})).toBe(0);expect(await db.supplierOffer.count({where:{organizationId:org,enquiryItem:{enquiryId:id}}})).toBe(0);
 expect(hosted).toBe(["retry","case-cumulative"].includes(mode)?2:["revoked","exhausted","case-exhausted","provider-cap","mfbmt-track","monthly-track","monthly-track-case-cap"].includes(mode)?1:0);expect(usage).toHaveLength(hosted);
 if(mode==="retry"){expect(usage[0]).toMatchObject({success:false,inputTokens:0,outputTokens:0});expect(Number(usage[0].estimatedCostUsd)).toBeCloseTo(0.04456,8);expect(usage[1]).toMatchObject({success:true,inputTokens:45,outputTokens:11});expect(Number(usage[1].estimatedCostUsd)).toBeCloseTo(0.0102,8);expect(outcomes.filter(x=>x.code==="PUBLIC_CITATIONS_OBSERVED")).toHaveLength(2);expect(outcomes.filter(x=>x.code==="PUBLIC_CITATIONS_OBSERVED").map(x=>x.data)).toEqual([expect.objectContaining({cache:false,eligibility:"UNVERIFIED_RESEARCH_ONLY",recipientCount:0,sources:[expect.objectContaining({url:"https://catalogue-vendor.test/catalogue/metric"})]}),expect.objectContaining({cache:true})]);}
 if(mode==="monthly-track"||mode==="monthly-track-case-cap"){expect(outcomes.some(x=>x.code==="PUBLIC_CITATIONS_OBSERVED")).toBe(true);expect(await db.aiUsage.count({where:{organizationId:org,jobType:"recording.prior"}})).toBe(1);}
 if(mode==="mfbmt-track"){expect(Number(usage[0].estimatedCostUsd)).toBeCloseTo(0.0102,8);expect(JSON.parse(state.value).charge).toBeGreaterThan(caseCap!);expect(outcomes.some(x=>x.code==="PUBLIC_CITATIONS_OBSERVED")).toBe(true);}
 if(mode==="provider-cap")expect(Number(usage[0].estimatedCostUsd)).toBeCloseTo(0.1002,8);
 if(mode==="revoked"){expect(usage[0].success).toBe(false);expect(await db.appSetting.count({where:{organizationId:org,key:{startsWith:"procurement.web.line.v1:"}}})).toBe(0);}
 });}finally{vi.unstubAllGlobals();vi.unstubAllEnvs();}
},120000);





