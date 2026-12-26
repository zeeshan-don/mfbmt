import {expect,it,vi} from "vitest";
import {randomUUID} from "node:crypto";
import {db,rawDb} from "../src/lib/db";
import {runWithTenant} from "../src/lib/tenant";
import {saveMailboxConnection} from "../src/lib/email/mailboxes";
import {saveWorkspaceAutomationConfig} from "../src/lib/automation/workspaceControls";
import {nativeReadingPreview,provisionNativeReading} from "../src/lib/procurement/existingTenantIntakePolicy";
import {ingestInboundMessage,processInboundMessage} from "../src/lib/workflow/enquiry";
import {runNextJob} from "../src/lib/workflow/process";
import {linkedPublicCatalogues} from "../src/lib/procurement/hostedLeadBridge";
import {setPublicPageFetcherForTests} from "../src/lib/sourcing/pages";
import {getRecordedTransportMessages,resetRecordedTransportMessages} from "../src/lib/unattended/transport";
type Mode="alternative"|"incomplete"|"revoked"|"tampered"|"tampered-child"|"limit"|"reference-only";
it.each(["alternative","incomplete","revoked","tampered","tampered-child","limit","reference-only"] as Mode[])("native hosted contact-negative recovery: %s",async mode=>{
 expect(process.env.ARGUS_TRANSPORT).toBe("recording");expect(new URL(process.env.DATABASE_URL!).hostname).toBe("127.0.0.1");expect(process.env.NODE_OPTIONS).toContain("integration-net-fence");
 const org=(await rawDb.organization.create({data:{name:"Contact negative fixture",slug:"contact-alt-"+randomUUID(),inventoryMode:"SOURCING_FIRST"}})).id;
 const sales="sales@contact-alt.invalid",proc="proc@contact-alt.invalid",buyer="buyer@private-alt.invalid",intro="Please quote the following items.",product="Gate valve DN25 SS316 API 600",body=[intro,"Description","Quantity","Unit",product,"10","PCS"].join("\n");
 const queries:string[]=[],calls:string[]=[],outcomes:Array<{code:string;data?:{settledHostedNegativeLineIds?:string[];cache?:boolean}}>=[];
 const hostA=mode+"-irrelevant.fixture.test",hostB=mode+"-alternative.fixture.test",urlA="https://"+hostA+"/catalogue/dn25",urlB="https://"+hostB+"/catalogue/dn25";
 let line="",version="",baseKey="",baseValue="";
 for(const [k,v] of Object.entries({ARGUS_RESPONSES_ENABLED:"1",ARGUS_AGENT_FIRST_ENABLED:"1",ARGUS_RESPONSES_MODEL:"gpt-6.2-sol",ARGUS_RESPONSES_API_KEY:"fixture-only",ARGUS_RESPONSES_INPUT_USD_PER_M:"2",ARGUS_RESPONSES_OUTPUT_USD_PER_M:"10",ARGUS_RESPONSES_MAX_TURNS:"16",ARGUS_RESPONSES_MAX_CALLS:"24",ARGUS_RESPONSES_PUBLIC_SEARCH:"1",ARGUS_RESPONSES_SEARCH_FEE_USD:"0.01",WEB_SEARCH_PROVIDER:"none",ARGUS_CASE_GOVERNOR_KEY:"fixture-only",ARGUS_CASE_GOVERNOR_INPUT_USD_PER_M:"8",ARGUS_CASE_GOVERNOR_OUTPUT_USD_PER_M:"40"}))vi.stubEnv(k,v);
 resetRecordedTransportMessages();
 setPublicPageFetcherForTests(async href=>{
  const u=new URL(href);expect([hostA,hostB]).toContain(u.hostname);
  if(mode==="incomplete"&&u.hostname===hostA)return {ok:false,text:"",status:"FAILED",note:"HTTP 429"};
  const sell=u.hostname===hostB&&mode!=="reference-only",productPage=u.pathname.startsWith("/catalogue/"),email="sales@"+u.hostname;
  const text=productPage?(sell?"We manufacture and supply "+product+". Request a quote.":"Technical comparison index, for reference only. This dealer does not sell the examples below. "+product):"Sales contact: "+email;
  return {ok:true,status:"OK",finalUrl:href,text,html:"<p>"+text+"</p>"+(productPage?'<a href="/contact">Contact sales</a>':'<a href="mailto:'+email+'">'+email+'</a>'),links:productPage?[u.origin+"/contact"]:[]};
 });
 try{await runWithTenant({organizationId:org,source:"test"},async()=>{
  const owner=await db.user.create({data:{organizationId:org,role:"OWNER",isActive:true,name:"Owner",email:randomUUID()+"@fixture.invalid",passwordHash:"fixture"}});
  await db.contact.create({data:{email:buyer,kind:"CUSTOMER"}});
  let boxId="";
  for(const [role,address] of [["SALES",sales],["PROCUREMENT",proc]] as const){const box=await saveMailboxConnection({role,provider:"GMAIL",address,status:"CONNECTED",config:{accountEmail:address,googleSubject:"fixture-"+role,sendingEnabled:role==="PROCUREMENT",grantedScopes:["https://www.googleapis.com/auth/gmail.readonly",...(role==="PROCUREMENT"?["https://www.googleapis.com/auth/gmail.send"]:[])]},secrets:{ACCESS_TOKEN:"fixture-only",REFRESH_TOKEN:"fixture-only",EXPIRES_AT:String(Date.now()+3600000)}});if(role==="SALES")boxId=box.id;}
  await db.sourcingPolicy.create({data:{organizationId:org,commercialWorkflow:"OWNER_APPROVAL",outreachEnabled:true,sourcingMode:"LEGACY_ENQUIRY",escalationJson:JSON.stringify({allowFreshSearch:true,competitionTarget:3,maxContactsPerLine:3})}});
  await saveWorkspaceAutomationConfig({sourcing:"auto",mail:"auto",negotiation:"off"},{id:owner.id,role:"OWNER",label:"Fixture owner"},org);
  await db.appSetting.create({data:{organizationId:org,key:"commercial.limits",value:JSON.stringify({monthlyAiBudgetAed:30,webSearchEnabled:true})}});
  const actor={id:owner.id,organizationId:org,role:"OWNER"},preview=await nativeReadingPreview(actor);expect(preview?.status).toBe("AUTHORIZE");expect(await provisionNativeReading(actor,preview!.stamp,true)).toBe("READY");
  if(mode==="limit"){const p=await db.appSetting.findFirstOrThrow({where:{organizationId:org,key:"procurement.agent.v1"}});await db.appSetting.update({where:{organizationId_key:{organizationId:org,key:p.key}},data:{value:JSON.stringify({...JSON.parse(p.value),publicSearchLimit:1})}});}
  const intake=await ingestInboundMessage({channel:"EMAIL",externalMessageId:randomUUID(),from:buyer,to:sales,subject:"Request for quotation",body,nativeSalesOrigin:{provider:"GMAIL",address:sales,connectionId:boxId}}),admitted=await processInboundMessage(intake.messageId);expect(admitted.outcome).toBe("neutral_case_created");const enquiry=admitted.enquiryId!;
  vi.stubGlobal("fetch",async(input:RequestInfo|URL,init?:RequestInit)=>{
    const url=new URL(typeof input==="string"||input instanceof URL?input.toString():input.url);expect(url.href).toBe("https://api.openai.com/v1/responses");expect(init?.method).toBe("POST");const q=JSON.parse(String(init?.body));expect(q.model).toBe("gpt-6.2-sol");
    if(q.tools.some((x:{type:string})=>x.type==="web_search")){
      queries.push(q.input);expect(q.input).not.toMatch(/DN25|SS316|API 600|private-alt|@/i);
      return Response.json({id:"hosted-"+queries.length,status:"completed",usage:{input_tokens:45,output_tokens:11},output:[{type:"web_search_call",status:"completed",action:{type:"search",sources:[{type:"url",url:queries.length===1?urlA:urlB}]}}]});
    }
    const f=JSON.parse(q.input.filter((v:{role?:string;content?:string})=>v.role==="user"&&v.content?.startsWith('{"task"')).at(-1).content),e=f.events[0];version=e.version;
    const last=q.input.filter((v:{type?:string})=>v.type==="function_call_output").at(-1);if(last&&typeof last.output==="string")outcomes.push(JSON.parse(last.output));
    const steps=["read_request","record_case_disposition","save_extracted_demand","get_inventory_coverage","research_public_supplier_leads","research_supplier_candidates","research_public_supplier_leads",...(["alternative","reference-only","tampered-child"].includes(mode)?["research_supplier_candidates","research_public_supplier_leads"]:[])],next=steps[calls.length]??"wait",name=next==="wait"?"wait_for_case_event":"request_"+next;expect(q.tools.map((t:{name:string})=>t.name)).toContain(name);
    const args:Record<string,unknown>=next==="wait"?{dependencyId:"HOLD",wakeOn:"SAFETY_REVIEW"}:{caseEventId:e.id,caseSourceVersion:e.version};
    if(next==="record_case_disposition")Object.assign(args,{disposition:"DEMAND",sourceQuote:intro});if(next==="save_extracted_demand")Object.assign(args,{sourceId:e.id,bodyRows:[5]});
    if(["get_inventory_coverage","research_public_supplier_leads","research_supplier_candidates"].includes(next)){line=f.facts.stockRows[0].lineId;Object.assign(args,{lineIds:[line]});}
    if(calls.length===6){
     const original=await db.appSetting.findFirstOrThrow({where:{organizationId:org,key:{startsWith:"procurement.web.v1:"},value:{contains:enquiry}}});baseKey=original.key;baseValue=original.value;
     const proof=await db.appSetting.findFirst({where:{organizationId:org,key:{startsWith:"procurement.web.negative.v1:"}}});
     if(mode==="incomplete")expect(proof).toBeNull();
     else {expect(proof).toBeTruthy();expect(outcomes.at(-1)?.data?.settledHostedNegativeLineIds).toEqual([line]);}
     if(mode==="tampered")await db.appSetting.update({where:{organizationId_key:{organizationId:org,key:proof!.key}},data:{value:JSON.stringify({...JSON.parse(proof!.value),discoveryDigest:"0".repeat(64)})}});
     if(mode==="revoked")await db.sourcingPolicy.update({where:{organizationId:org},data:{pausedAt:new Date()}});
    }
    if(mode==="tampered-child"&&calls.length===8){
     const child=await db.appSetting.findFirstOrThrow({where:{organizationId:org,key:{startsWith:"procurement.web.v1:",not:baseKey},value:{contains:enquiry}}});
     const value=JSON.parse(child.value);expect(value.prior.baseKey).toBe(baseKey);
     await db.appSetting.update({where:{organizationId_key:{organizationId:org,key:child.key}},data:{value:JSON.stringify({...value,prior:{...value.prior,baseDigest:"0".repeat(64)}})}});
     expect(await linkedPublicCatalogues(db,org,enquiry,version,line)).toEqual([]);
    }
    calls.push(name);return Response.json({id:"fixture-"+calls.length,model:q.model,status:"completed",output:[{type:"function_call",name,arguments:JSON.stringify(args),call_id:"fixture-"+calls.length}],usage:{input_tokens:1,output_tokens:1}});
  });
  await runNextJob("hosted-contact-negative-native",{organizationId:org,types:["EXTRACT_ENQUIRY"]});
  const expected=["alternative","reference-only","tampered-child"].includes(mode)?2:1;expect(queries).toHaveLength(expected);expect(queries[0]).toContain("official manufacturer or distributor catalogue");
  if(expected===2){expect(queries[1]).toContain("alternative official industrial distributor line cards");
   expect(await linkedPublicCatalogues(db,org,enquiry,version,line)).toEqual(mode==="tampered-child"?[]:[urlB]);
   expect(outcomes.filter(x=>x.code==="PUBLIC_CITATIONS_OBSERVED").map(x=>x.data?.cache)).toEqual(mode==="tampered-child"?[false,false]:[false,false,true]);
   if(mode==="tampered-child")expect(outcomes.map(x=>x.code)).toContain("PUBLIC_RESEARCH_PREVIOUS_ATTEMPT_HELD");
  }
  else expect(await linkedPublicCatalogues(db,org,enquiry,version,line)).toEqual([urlA]);
  expect((await db.appSetting.findUniqueOrThrow({where:{organizationId_key:{organizationId:org,key:baseKey}}})).value).toBe(baseValue);
  const usage=await db.aiUsage.findMany({where:{organizationId:org,enquiryId:enquiry,jobType:"procurement.web.responses"}});expect(usage).toHaveLength(expected);expect(usage.every(r=>r.success&&Number(r.estimatedCostUsd)>0)).toBe(true);
  const qualified=await db.sourcingCandidateEvidence.count({where:{organizationId:org,enquiryId:enquiry,qualified:true}});if(["alternative","tampered-child"].includes(mode))expect(qualified).toBeGreaterThan(0);else expect(qualified).toBe(0);
  if(mode==="limit")expect(outcomes.map(x=>x.code)).toContain("PUBLIC_SEARCH_LIMIT");
  expect(await db.sourcingMessage.count()).toBe(0);expect(await db.supplierOffer.count()).toBe(0);expect(getRecordedTransportMessages()).toHaveLength(0);
 });}finally{setPublicPageFetcherForTests(null);vi.unstubAllGlobals();vi.unstubAllEnvs();}
},120000);
