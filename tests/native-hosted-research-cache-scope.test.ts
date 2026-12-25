import {expect,it,vi} from "vitest";
import {randomUUID} from "node:crypto";
import {db,rawDb} from "../src/lib/db";
import {runWithTenant} from "../src/lib/tenant";
import {saveMailboxConnection} from "../src/lib/email/mailboxes";
import {nativeReadingPreview,provisionNativeReading} from "../src/lib/procurement/existingTenantIntakePolicy";
import {ingestInboundMessage,processInboundMessage} from "../src/lib/workflow/enquiry";
import {runNextJob} from "../src/lib/workflow/process";
import {linkedPublicCatalogues} from "../src/lib/procurement/hostedLeadBridge";
import {getRecordedTransportMessages,resetRecordedTransportMessages} from "../src/lib/unattended/transport";
it("native hosted supplier research reuses only current case evidence, distinct same-tenant and foreign enquiries do new research, expires fail closed",async()=>{
 expect(process.env.ARGUS_TRANSPORT).toBe("recording");expect(new URL(process.env.DATABASE_URL!).hostname).toBe("127.0.0.1");expect(process.env.NODE_OPTIONS).toContain("integration-net-fence");
 const org=(await rawDb.organization.create({data:{name:"Public cache fixture",slug:"hosted-cache-"+randomUUID()}})).id,other=(await rawDb.organization.create({data:{name:"Foreign cache fixture",slug:"other-hosted-cache-"+randomUUID()}})).id;
 const sales="sales@hosted-cache.invalid",buyer="buyer@private-cache.invalid",intro="Please quote the following items.",body=[intro,"Description","Quantity","Unit","M12 x 50 hex bolt DIN 933 A2-70","40","PCS"].join("\n");
 for(const [k,v] of Object.entries({ARGUS_RESPONSES_ENABLED:"1",ARGUS_AGENT_FIRST_ENABLED:"1",ARGUS_RESPONSES_MODEL:"gpt-6.2-sol",ARGUS_RESPONSES_API_KEY:"fixture-only",ARGUS_RESPONSES_INPUT_USD_PER_M:"2",ARGUS_RESPONSES_OUTPUT_USD_PER_M:"10",ARGUS_RESPONSES_MAX_TURNS:"16",ARGUS_RESPONSES_MAX_CALLS:"24",ARGUS_RESPONSES_PUBLIC_SEARCH:"1",ARGUS_RESPONSES_SEARCH_FEE_USD:"0.01",WEB_SEARCH_PROVIDER:"none"}))vi.stubEnv(k,v);
 const setup=async(organizationId:string)=>runWithTenant({organizationId,source:"test"},async()=>{
  const owner=await db.user.create({data:{organizationId,role:"OWNER",isActive:true,name:"Owner",email:randomUUID()+"@fixture.invalid",passwordHash:"fixture"}});
  const mailbox=await saveMailboxConnection({role:"SALES",provider:"GMAIL",address:sales,status:"CONNECTED",config:{accountEmail:sales,googleSubject:"fixture-"+organizationId,grantedScopes:["https://www.googleapis.com/auth/gmail.readonly"]},secrets:{ACCESS_TOKEN:"fixture-only",REFRESH_TOKEN:"fixture-only",EXPIRES_AT:String(Date.now()+3600000)}});
  await db.sourcingPolicy.create({data:{organizationId,commercialWorkflow:"OWNER_APPROVAL",outreachEnabled:false}});await db.appSetting.create({data:{organizationId,key:"commercial.limits",value:JSON.stringify({monthlyAiBudgetAed:30,webSearchEnabled:true})}});
  const actor={id:owner.id,organizationId,role:"OWNER"},preview=await nativeReadingPreview(actor);expect(preview?.status).toBe("AUTHORIZE");expect(await provisionNativeReading(actor,preview!.stamp,true)).toBe("READY");return mailbox.id;
 });
 const results:Array<{org:string;enquiry:string;line:string;version:string;url:string}>=[];let hosted=0;
 resetRecordedTransportMessages();
 try{
  const home=await setup(org),away=await setup(other);
  for(const [i,organizationId,box] of [[0,org,home],[1,org,home],[2,other,away]] as const){await runWithTenant({organizationId,source:"test"},async()=>{
   const intake=await ingestInboundMessage({channel:"EMAIL",externalMessageId:randomUUID(),from:buyer,to:sales,subject:"Request for quotation",body,nativeSalesOrigin:{provider:"GMAIL",address:sales,connectionId:box}}),admitted=await processInboundMessage(intake.messageId);expect(admitted.outcome).toBe("neutral_case_created");const enquiry=admitted.enquiryId!;
   const ownUrl=`https://catalogue-${i}.fixture.test/metric`,calls:string[]=[],outcomes:Array<{code:string;data?:{cache?:boolean;sources?:Array<{url:string}>}}>=[];let version="",line="";
   vi.stubGlobal("fetch",async(input:RequestInfo|URL,init?:RequestInit)=>{
    const u=new URL(typeof input==="string"||input instanceof URL?input.toString():input.url);expect(u.href).toBe("https://api.openai.com/v1/responses");expect(init?.method).toBe("POST");const q=JSON.parse(String(init?.body));expect(q.model).toBe("gpt-6.2-sol");
    if(q.tools.some((x:{type:string})=>x.type==="web_search")){hosted++;expect(q.input).not.toMatch(/M12|DIN 933|A2-70|private-cache|@/i);return Response.json({id:"hosted-"+hosted,status:"completed",usage:{input_tokens:45,output_tokens:11},output:[{type:"web_search_call",status:"completed",action:{type:"search",sources:[{type:"url",url:ownUrl}]}}]});}
    const f=JSON.parse(q.input.filter((v:{role?:string;content?:string})=>v.role==="user"&&v.content?.startsWith('{"task"')).at(-1).content),e=f.events[0];version=e.version;
    const last=q.input.filter((v:{type?:string})=>v.type==="function_call_output").at(-1);if(last&&typeof last.output==="string")outcomes.push(JSON.parse(last.output));
    const steps=["read_request","record_case_disposition","save_extracted_demand","get_inventory_coverage","research_public_supplier_leads","research_public_supplier_leads",...(i===0?["research_public_supplier_leads"]:[])],next=steps[calls.length]??"wait",name=next==="wait"?"wait_for_case_event":"request_"+next;expect(q.tools.map((t:{name:string})=>t.name)).toContain(name);
    const args:Record<string,unknown>=next==="wait"?{dependencyId:"HOLD",wakeOn:"SAFETY_REVIEW"}:{caseEventId:e.id,caseSourceVersion:e.version};
    if(next==="record_case_disposition")Object.assign(args,{disposition:"DEMAND",sourceQuote:intro});if(next==="save_extracted_demand")Object.assign(args,{sourceId:e.id,bodyRows:[5]});
    if(next==="get_inventory_coverage"||next==="research_public_supplier_leads"){line=f.facts.stockRows[0].lineId;Object.assign(args,{lineIds:[line]});}
    if(i===0&&calls.length===6){const row=await db.appSetting.findFirstOrThrow({where:{organizationId,key:{startsWith:"procurement.web.v1:"},value:{contains:enquiry}}});const value=JSON.parse(row.value);value.sources=value.sources.map((s:{retrievedAt:string})=>({...s,retrievedAt:new Date(Date.now()-86400001).toISOString()}));await db.appSetting.update({where:{organizationId_key:{organizationId,key:row.key}},data:{value:JSON.stringify(value)}});expect(await linkedPublicCatalogues(db,organizationId,enquiry,version,line)).toEqual([]);}
    calls.push(name);return Response.json({id:`fixture-${i}-${calls.length}`,model:q.model,status:"completed",output:[{type:"function_call",name,arguments:JSON.stringify(args),call_id:`fixture-${i}-${calls.length}`}],usage:{input_tokens:1,output_tokens:1}});
   });
   await runNextJob("hosted-cache-native",{organizationId,types:["EXTRACT_ENQUIRY"]});
   expect(hosted).toBe(i+1);expect(outcomes.filter(x=>x.code==="PUBLIC_CITATIONS_OBSERVED").map(x=>x.data)).toEqual([expect.objectContaining({cache:false,sources:[expect.objectContaining({url:ownUrl})]}),expect.objectContaining({cache:true,sources:[expect.objectContaining({url:ownUrl})]})]);
   if(i===0){expect(await db.sourcingEvent.count({where:{organizationId,enquiryId:enquiry,type:"PROC_CASE_TOOL_RESULT",payloadJson:{contains:"PUBLIC_RESEARCH_PREVIOUS_ATTEMPT_HELD"}}})).toBe(1);expect(await linkedPublicCatalogues(db,organizationId,enquiry,version,line)).toEqual([]);}else expect(await linkedPublicCatalogues(db,organizationId,enquiry,version,line)).toEqual([ownUrl]);
   expect(await db.aiUsage.count({where:{organizationId,enquiryId:enquiry,jobType:"procurement.web.responses"}})).toBe(1);
   for(const prior of results){expect(await linkedPublicCatalogues(db,organizationId,prior.enquiry,version,line)).toEqual([]);if(prior.org!==organizationId)expect(await linkedPublicCatalogues(db,organizationId,prior.enquiry,prior.version,prior.line)).toEqual([]);}
   results.push({org:organizationId,enquiry,line,version,url:ownUrl});expect(await db.sourcingMessage.count()).toBe(0);expect(await db.supplierOffer.count()).toBe(0);expect(getRecordedTransportMessages()).toHaveLength(0);
  });}
  console.log("NATIVE_HOSTED_CACHE_RECEIPT "+JSON.stringify({distinctCases:results.length,hostedRequests:hosted,sameCaseReuses:3,expiryHeld:true,foreignLeak:false}));
 }finally{vi.unstubAllGlobals();vi.unstubAllEnvs();}
},120000);
