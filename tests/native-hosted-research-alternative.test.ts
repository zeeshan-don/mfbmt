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

type Mode="alternative"|"empty-exhausted"|"revoked"|"uncertain"|"limit";
it.each(["alternative","empty-exhausted","revoked","uncertain","limit"] as Mode[])("native settled-empty search alternative is bounded and source scoped: %s",async mode=>{
 expect(process.env.ARGUS_TRANSPORT).toBe("recording");expect(new URL(process.env.DATABASE_URL!).hostname).toBe("127.0.0.1");expect(process.env.NODE_OPTIONS).toContain("integration-net-fence");
 const organizationId=(await rawDb.organization.create({data:{name:"Alternative search fixture",slug:"search-alt-"+randomUUID()}})).id;
 const sales="sales@research-alt.invalid",buyer="buyer@private-alt.invalid",intro="Please quote the following items.",body=[intro,"Description","Quantity","Unit","M12 x 50 hex bolt DIN 933 A2-70","40","PCS"].join("\n");
 const queries:string[]=[],calls:string[]=[],outcomes:Array<{code:string;data?:{cache?:boolean}}>=[];let line="",version="",governorCalls=0;
 for(const [k,v] of Object.entries({ARGUS_RESPONSES_ENABLED:"1",ARGUS_AGENT_FIRST_ENABLED:"1",ARGUS_RESPONSES_MODEL:"gpt-6.2-sol",ARGUS_RESPONSES_API_KEY:"fixture-only",ARGUS_RESPONSES_INPUT_USD_PER_M:"2",ARGUS_RESPONSES_OUTPUT_USD_PER_M:"10",ARGUS_RESPONSES_MAX_TURNS:"16",ARGUS_RESPONSES_MAX_CALLS:"24",ARGUS_RESPONSES_PUBLIC_SEARCH:"1",ARGUS_RESPONSES_SEARCH_FEE_USD:"0.01",ARGUS_CASE_GOVERNOR_KEY:"fixture-governor",ARGUS_CASE_GOVERNOR_INPUT_USD_PER_M:"8",ARGUS_CASE_GOVERNOR_OUTPUT_USD_PER_M:"40",WEB_SEARCH_PROVIDER:"none"}))vi.stubEnv(k,v);
 resetRecordedTransportMessages();
 try{await runWithTenant({organizationId,source:"test"},async()=>{
  const owner=await db.user.create({data:{organizationId,role:"OWNER",isActive:true,name:"Owner",email:randomUUID()+"@fixture.invalid",passwordHash:"fixture"}});
  const mailbox=await saveMailboxConnection({role:"SALES",provider:"GMAIL",address:sales,status:"CONNECTED",config:{accountEmail:sales,googleSubject:"search-alt-"+organizationId,grantedScopes:["https://www.googleapis.com/auth/gmail.readonly"]},secrets:{ACCESS_TOKEN:"fixture-only",REFRESH_TOKEN:"fixture-only",EXPIRES_AT:String(Date.now()+3600000)}});
  await db.sourcingPolicy.create({data:{organizationId,commercialWorkflow:"OWNER_APPROVAL",outreachEnabled:false}});
  await db.appSetting.create({data:{organizationId,key:"commercial.limits",value:JSON.stringify({monthlyAiBudgetAed:30,webSearchEnabled:true})}});
  const actor={id:owner.id,organizationId,role:"OWNER"},preview=await nativeReadingPreview(actor);expect(preview?.status).toBe("AUTHORIZE");expect(await provisionNativeReading(actor,preview!.stamp,true)).toBe("READY");
  const policy=await db.appSetting.findFirstOrThrow({where:{organizationId,key:"procurement.agent.v1"}});
  await db.appSetting.update({where:{organizationId_key:{organizationId,key:policy.key}},data:{value:JSON.stringify({...JSON.parse(policy.value),publicSearchLimit:mode==="limit"?1:3})}});
  const intake=await ingestInboundMessage({channel:"EMAIL",externalMessageId:randomUUID(),from:buyer,to:sales,subject:"Request for quotation",body,nativeSalesOrigin:{provider:"GMAIL",address:sales,connectionId:mailbox.id}}),admitted=await processInboundMessage(intake.messageId);expect(admitted.outcome).toBe("neutral_case_created");const enquiry=admitted.enquiryId!;
  const ownUrl="https://catalogue-alternative.fixture.test/fasteners";
  vi.stubGlobal("fetch",async(input:RequestInfo|URL,init?:RequestInit)=>{
    const url=new URL(typeof input==="string"||input instanceof URL?input.toString():input.url);expect(url.href).toBe("https://api.openai.com/v1/responses");expect(init?.method).toBe("POST");const q=JSON.parse(String(init?.body));if(q.model==="gpt-6.3-astra"){
      governorCalls++;
      expect(["empty-exhausted","limit"]).toContain(mode);expect(q.tools.some((t:{name:string})=>t.name==="escalate_exception")).toBe(true);
      return Response.json({id:"fixture-governor-"+governorCalls,model:q.model,status:"completed",output:[{type:"function_call",name:"escalate_exception",arguments:JSON.stringify({code:"NO_SAFE_CORRECTION"}),call_id:"fixture-governor-"+governorCalls}],usage:{input_tokens:1,output_tokens:1}});
    }
    expect(q.model).toBe("gpt-6.2-sol");
    if(q.tools.some((x:{type:string})=>x.type==="web_search")){
      queries.push(q.input);expect(q.input).toContain("Industrial Fasteners");expect(q.input).not.toMatch(/M12|DIN 933|A2-70|private-alt|@/i);
      const sources=mode==="alternative"&&queries.length===2?[{type:"url",url:ownUrl}]:[];
      return Response.json({id:"hosted-alt-"+queries.length,status:"completed",usage:{input_tokens:45,output_tokens:11},output:mode==="uncertain"?[]:[{type:"web_search_call",status:"completed",action:{type:"search",sources}}]});
    }
    const f=JSON.parse(q.input.filter((v:{role?:string;content?:string})=>v.role==="user"&&v.content?.startsWith('{"task"')).at(-1).content),e=f.events[0];version=e.version;
    const last=q.input.filter((v:{type?:string})=>v.type==="function_call_output").at(-1);if(last&&typeof last.output==="string")outcomes.push(JSON.parse(last.output));
    const steps=["read_request","record_case_disposition","save_extracted_demand","get_inventory_coverage","research_public_supplier_leads","research_public_supplier_leads",...(mode==="revoked"?[]:["research_public_supplier_leads"])],next=steps[calls.length]??"wait",name=next==="wait"?"wait_for_case_event":"request_"+next;expect(q.tools.map((t:{name:string})=>t.name)).toContain(name);
    const args:Record<string,unknown>=next==="wait"?{dependencyId:"HOLD",wakeOn:"SAFETY_REVIEW"}:{caseEventId:e.id,caseSourceVersion:e.version};
    if(next==="record_case_disposition")Object.assign(args,{disposition:"DEMAND",sourceQuote:intro});if(next==="save_extracted_demand")Object.assign(args,{sourceId:e.id,bodyRows:[5]});
    if(next==="get_inventory_coverage"||next==="research_public_supplier_leads"){line=f.facts.stockRows[0].lineId;Object.assign(args,{lineIds:[line]});}
    if(mode==="revoked"&&calls.length===5)await db.sourcingPolicy.update({where:{organizationId},data:{pausedAt:new Date()}});
    calls.push(name);return Response.json({id:"fixture-alt-"+calls.length,model:q.model,status:"completed",output:[{type:"function_call",name,arguments:JSON.stringify(args),call_id:"fixture-alt-"+calls.length}],usage:{input_tokens:1,output_tokens:1}});
  });
  await runNextJob("hosted-alternative-native",{organizationId,types:["EXTRACT_ENQUIRY"]});
  expect(queries).toHaveLength(["alternative","empty-exhausted"].includes(mode)?2:1);
  expect(queries[0]).toContain("official manufacturer or distributor catalogue");
  if(queries.length===2){expect(queries[1]).toContain("alternative official industrial distributor line cards");expect(queries[1]).not.toBe(queries[0]);}
  const outcomesCodes=outcomes.map(x=>x.code);
  if(mode==="alternative"){expect(outcomesCodes).toContain("PUBLIC_RESEARCH_NO_VERIFIED_SEARCH_RESULTS");expect(outcomes.filter(x=>x.code==="PUBLIC_CITATIONS_OBSERVED").map(x=>x.data?.cache)).toEqual([false,true]);expect(await linkedPublicCatalogues(db,organizationId,enquiry,version,line)).toEqual([ownUrl]);}
  else expect(await linkedPublicCatalogues(db,organizationId,enquiry,version,line)).toEqual([]);
  if(["empty-exhausted","limit"].includes(mode)){
   expect(governorCalls).toBe(1);
   expect(await db.sourcingEvent.count({where:{organizationId,enquiryId:enquiry,type:"PROC_CASE_GOVERNOR_DIRECTIVE",payloadJson:{contains:"NO_SAFE_CORRECTION"}}})).toBe(1);
  }else expect(governorCalls).toBe(0);
  if(mode==="uncertain"){expect(outcomesCodes).toContain("PUBLIC_RESEARCH_UNVERIFIED_RESPONSE");expect(outcomesCodes).toContain("PUBLIC_RESEARCH_PREVIOUS_ATTEMPT_HELD");}
  const usage=await db.aiUsage.findMany({where:{organizationId,enquiryId:enquiry,jobType:"procurement.web.responses"}});
  expect(usage).toHaveLength(queries.length);expect(usage.every(r=>r.estimatedCostUsd!==null&&r.estimatedCostUsd>0)).toBe(true);
  const receipt=await db.appSetting.findFirstOrThrow({where:{organizationId,key:{startsWith:"procurement.web.v1:"},value:{contains:enquiry}}});
  if(queries.length===2)expect(JSON.parse(receipt.value)).toMatchObject({attempt:2,strategy:"distribution",prior:{attempt:1,strategy:"catalogue",settledEmpty:true,responseId:"hosted-alt-1"}});
  expect(await db.sourcingMessage.count()).toBe(0);expect(await db.supplierOffer.count()).toBe(0);expect(getRecordedTransportMessages()).toHaveLength(0);
 });}finally{vi.unstubAllGlobals();vi.unstubAllEnvs();}
},120000);
