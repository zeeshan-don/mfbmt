import {randomUUID} from "node:crypto";
import ExcelJS from "exceljs";
import {it,expect,vi} from "vitest";
import {db,rawDb} from "../src/lib/db";
import {runWithTenant} from "../src/lib/tenant";
import {encryptSecret} from "../src/lib/crypto";
import {nativeReadingPreview,provisionNativeReading,pausedSalesReadingPreview,provisionPausedSalesReading,readVerifiedPausedSalesConsent} from "../src/lib/procurement/existingTenantIntakePolicy";
import {ingestInboundMessage,processInboundMessage} from "../src/lib/workflow/enquiry";
import {runNextJob} from "../src/lib/workflow/process";
it("explicit paused owner Sales reading runs only current source inspection, classification and extraction; no generic unpause or commercial actions",async()=>{
 expect(new URL(process.env.DATABASE_URL!).hostname).toBe("127.0.0.1");expect(process.env.ARGUS_TRANSPORT).toBe("recording");expect(process.env.NODE_OPTIONS).toContain("integration-net-fence");
 const org=(await rawDb.organization.create({data:{slug:"paused-fixture-"+randomUUID(),name:"Paused reading fixture"}})).id;
 const tenant=<T>(fn:()=>Promise<T>)=>runWithTenant({organizationId:org,source:"test"},fn);
 const owner=await tenant(()=>db.user.create({data:{organizationId:org,role:"OWNER",isActive:true,name:"Fixture Owner",email:randomUUID()+"@fixture.invalid",passwordHash:"fixture"}}));
 const actor={id:owner.id,organizationId:org,role:"OWNER"},sales="sales@fixture.invalid";
 const con=await tenant(()=>db.mailboxConnection.create({data:{organizationId:org,provider:"GMAIL",role:"SALES",status:"CONNECTED",address:sales,configJson:JSON.stringify({accountEmail:sales,googleSubject:"source-fixture",grantedScopes:["https://www.googleapis.com/auth/gmail.readonly"],sendingEnabled:false}),secretsJson:JSON.stringify({REFRESH_TOKEN:encryptSecret("fixture-only")})}}));
 const pause=new Date("2025-01-01T00:00:00.000Z");
 await tenant(()=>db.sourcingPolicy.create({data:{organizationId:org,commercialWorkflow:"OWNER_APPROVAL",outreachEnabled:false,sourcingMode:"LEGACY_ENQUIRY",pausedAt:pause}}));
 const n=await nativeReadingPreview(actor);expect(n?.status).toBe("AUTHORIZE");expect(await provisionNativeReading(actor,n!.stamp,true)).toBe("READY");
 const verified=()=>tenant(()=>db.$transaction(tx=>readVerifiedPausedSalesConsent(tx,org)));
 expect(await verified()).toBeNull();
 const b=new ExcelJS.Workbook(),s=b.addWorksheet("Items");s.addRow(["Sr. No.","Description","Final Qty"]);s.addRow([1,"M6 hex nut DIN 934 zinc-plated steel",10]);s.addRow([2,"M8 hex nut DIN 934 zinc-plated steel",20]);const bytes=Buffer.from(await b.xlsx.writeBuffer());
 const send=(expected="neutral_case_created",headers?:Record<string,string>)=>tenant(async()=>{const msg=await ingestInboundMessage({channel:"EMAIL",externalMessageId:randomUUID(),from:randomUUID()+"@first-buyer.invalid",to:sales,subject:"Please quote the following",body:"",headers,nativeSalesOrigin:{provider:"GMAIL",address:sales,connectionId:con.id},attachments:[{filename:"items.xlsx",buffer:bytes}]});const p=await processInboundMessage(msg.messageId);expect(p.outcome).toBe(expected);return {id:p.enquiryId,messageId:msg.messageId}});
 const run=()=>tenant(()=>runNextJob("paused-intake-fixture",{organizationId:org,types:["EXTRACT_ENQUIRY"]}));
 const lines=(id:string)=>tenant(()=>db.enquiryItem.findMany({where:{organizationId:org,enquiryId:id},orderBy:{lineNo:"asc"}}));
 const effects=()=>tenant(async()=>Promise.all([db.sourcingMessage.count(),db.supplierThread.count(),db.approval.count(),db.outboundMessage.count(),db.customerQuotation.count()]));
 const permitted=["request_read_request","request_inspect_original_attachment","request_record_case_disposition","request_save_extracted_demand","wait_for_case_event"];
 const actions:string[]=[];let phase=0,revoke=false,fault=false,governorTurns=0,guided=false,cancelGovernor=false;
 try{
 for(const [k,v] of Object.entries({ARGUS_AGENT_FIRST_ENABLED:"1",ARGUS_RESPONSES_ENABLED:"1",ARGUS_RESPONSES_MODEL:"gpt-6.2-sol",ARGUS_RESPONSES_API_KEY:"local-fixture",ARGUS_RESPONSES_INPUT_USD_PER_M:"2",ARGUS_RESPONSES_OUTPUT_USD_PER_M:"10",ARGUS_RESPONSES_MAX_CALLS:"16",ARGUS_CASE_GOVERNOR_KEY:"local-fixture",ARGUS_CASE_GOVERNOR_INPUT_USD_PER_M:"8",ARGUS_CASE_GOVERNOR_OUTPUT_USD_PER_M:"40"}))vi.stubEnv(k,v);
 vi.stubGlobal("fetch",vi.fn(async(url:unknown,init?:RequestInit)=>{
  expect(String(url)).toBe("https://api.openai.com/v1/responses");const q=JSON.parse(String(init?.body));
  if(q.model==="gpt-6.3-astra"){
   expect(fault).toBe(true);expect(q.tools.every((v:{name:string})=>["inspect_evidence","direct_corrective_action","escalate_exception"].includes(v.name))).toBe(true);
   expect(JSON.stringify(q.input)).not.toMatch(/hex nut|DIN 934|first-buyer|sales@|supplierId|warehouse/i);
   const p=JSON.parse(q.input.find((x:{role?:string;content?:string})=>x.role==="user"&&x.content?.startsWith('{"task"')).content);
   expect(p.trigger).toBe("SOURCE_VALIDATION_FAILED");expect(p.corrections).toHaveLength(1);expect(p.corrections[0].code).toBe("RECHECK_SOURCE");
   const n=governorTurns++===0?"inspect_evidence":"direct_corrective_action",a=n==="inspect_evidence"?{entity:p.evidenceIndex[0].entity}:{actionId:p.corrections[0].id,snapshotVersion:p.snapshotVersion,evidenceIds:p.corrections[0].observationIds};
   if(cancelGovernor&&n==="inspect_evidence")await tenant(()=>db.appSetting.deleteMany({where:{organizationId:org,key:"procurement.paused-sales-reading-consent.v1"}}));
   return Response.json({id:"fixture-"+randomUUID(),model:q.model,status:"completed",output:[{type:"function_call",name:n,arguments:JSON.stringify(a),call_id:"fixture_"+randomUUID()}],usage:{input_tokens:1,output_tokens:1}});
  }
  expect(q.model).toBe("gpt-6.2-sol");expect(q.tools.every((t:{name:string})=>permitted.includes(t.name))).toBe(true);
  const frame=JSON.parse(q.input.filter((x:{role?:string;content?:string})=>x.role==="user"&&x.content?.startsWith('{"task"')).at(-1).content);
  expect(frame.facts.pausedIntake).toBe(true);expect(frame.events.every((x:{lane:string})=>x.lane==="request")).toBe(true);expect(frame.facts.stockRows).toBeUndefined();
  const controlled=fault?["request_read_request","request_inspect_original_attachment","request_record_case_disposition","request_save_extracted_demand","request_read_request","request_save_extracted_demand"]:permitted;
  if(fault&&phase===4){expect(q.input.some((v:{content?:string})=>typeof v.content==="string"&&v.content.includes("governorDirective"))).toBe(true);guided=true;}
  const name=controlled[phase++],a=frame.facts.originalInspections[0];const args:Record<string,unknown>={caseEventId:frame.events[0].id,caseSourceVersion:frame.events[0].version};
  expect(q.tools.some((x:{name:string})=>x.name===name)).toBe(true);
  if(name==="request_inspect_original_attachment")Object.assign(args,{attachmentId:a.id,sha256:a.sha256});
  if(name==="request_record_case_disposition")Object.assign(args,{disposition:"DEMAND",sourceQuote:"Please quote the following"});
  if(name==="request_save_extracted_demand"){
   Object.assign(args,{sourceId:a.id,worksheetRows:fault&&phase===4?[2,2]:[2,3]});
   if(revoke){await tenant(()=>db.appSetting.deleteMany({where:{organizationId:org,key:"procurement.paused-sales-reading-consent.v1"}}));}
  }
  actions.push(name);
  return Response.json({id:"fixture-"+randomUUID(),model:q.model,status:"completed",output:[{type:"function_call",name,arguments:JSON.stringify(args),call_id:"fixture_"+phase+"_"+randomUUID()}],usage:{input_tokens:1,output_tokens:1}});
 }));
 const unconsented=await send("agent_policy_held");expect(unconsented.id).toBeUndefined();expect(actions).toHaveLength(0);
 const localCount=()=>tenant(()=>db.appSetting.count({where:{key:{startsWith:"procurement.held-sales-reading.v1:"}}}));
 await send("agent_source_held",{"List-Unsubscribe":"<mailto:unsubscribe@fixture.invalid>"});expect(await localCount()).toBe(0);
 const p=await pausedSalesReadingPreview(actor);expect(p).not.toBeNull();expect(await provisionPausedSalesReading(actor,p!.stamp,true)).toBe("READY");
 expect(await verified()).toMatchObject({mailbox:sales,pausedAt:pause.toISOString()});
 await send("agent_source_held",{"Auto-Submitted":"auto-generated"});expect(await localCount()).toBe(1);expect(actions).toHaveLength(0);
 const id=(await send()).id!;expect((await run()).outcome).toBe("completed");
 expect(actions).toEqual(permitted.slice(0,4));expect((await lines(id)).map(x=>[x.description,x.quantity,x.unit])).toEqual([["M6 hex nut DIN 934 zinc-plated steel",10,null],["M8 hex nut DIN 934 zinc-plated steel",20,null]]);
 expect((await lines(id)).every(x=>!x.inventoryCheckedAt)).toBe(true);
 const status=await tenant(()=>db.appSetting.findUniqueOrThrow({where:{organizationId_key:{organizationId:org,key:"procurement.case.v2:"+id}}}));
 expect(JSON.parse(status.value).last).toBe("INTAKE_READ_ONLY_COMPLETE");
 expect(await tenant(()=>db.sourcingPolicy.findUniqueOrThrow({where:{organizationId:org}}))).toMatchObject({pausedAt:pause,outreachEnabled:false});
 phase=0;fault=true;const repaired=(await send()).id!;
 // A real queue retry can restore a deficient ASTRA configuration without a
 // second case, a per-product review or falling back to the retired engine.
 vi.stubEnv("ARGUS_CASE_GOVERNOR_KEY","");
 const missingGovernor=await run();expect(missingGovernor.outcome).toBe("retry");expect(governorTurns).toBe(0);
 const preflight=await tenant(()=>db.sourcingEvent.findMany({where:{enquiryId:repaired,type:"PROC_CASE_MODEL_PREFLIGHT"}}));
 expect(preflight).toHaveLength(1);expect(JSON.parse(preflight[0].payloadJson)).toMatchObject({role:"governor",codes:["ASTRA_CREDENTIAL_NOT_SET"],providerInvoked:false,retryOnExistingJob:true});
 expect(await tenant(()=>db.aiUsage.count({where:{enquiryId:repaired,model:"gpt-6.3-astra"}}))).toBe(0);
 expect(await lines(repaired)).toHaveLength(0);expect(await tenant(()=>db.approval.count({where:{enquiryId:repaired}}))).toBe(0);
 vi.stubEnv("ARGUS_CASE_GOVERNOR_KEY","local-fixture");
 await tenant(()=>db.backgroundJob.update({where:{id:missingGovernor.jobId!},data:{runAfter:new Date(Date.now()-1000)}}));
 expect(await run()).toMatchObject({outcome:"completed",jobId:missingGovernor.jobId});
 expect(governorTurns).toBe(2);expect(guided).toBe(true);expect((await lines(repaired)).map(x=>x.quantity)).toEqual([10,20]);expect((await lines(repaired)).every(x=>!x.inventoryCheckedAt)).toBe(true);
 const supervised=await tenant(()=>db.sourcingEvent.findMany({where:{organizationId:org,enquiryId:repaired,type:"PROC_CASE_GOVERNOR_DIRECTIVE"}}));expect(supervised).toHaveLength(1);expect(JSON.parse(supervised[0].payloadJson).kind).toBe("correct");fault=false;
 phase=0;fault=true;cancelGovernor=true;governorTurns=0;guided=false;const deniedGov=(await send()).id!;
 expect((await run()).outcome).toBe("completed");expect(governorTurns).toBe(1);expect(guided).toBe(false);expect(await lines(deniedGov)).toHaveLength(0);
 expect(await verified()).toBeNull();expect(await tenant(()=>db.aiUsage.count({where:{enquiryId:deniedGov,model:"gpt-6.3-astra"}}))).toBe(1);
 const afterRevokedGov=await pausedSalesReadingPreview(actor);expect(afterRevokedGov).not.toBeNull();expect(await provisionPausedSalesReading(actor,afterRevokedGov!.stamp,true)).toBe("READY");
 cancelGovernor=false;fault=false;
 phase=0;revoke=true;const doomed=(await send()).id!;expect((await run()).outcome).toBe("completed");expect(await lines(doomed)).toHaveLength(0);expect(await verified()).toBeNull();
 const prior=actions.length;const denied=await send("agent_policy_held");expect(actions).toHaveLength(prior);expect(denied.id).toBeUndefined();
 const renewed=await pausedSalesReadingPreview(actor);expect(renewed).not.toBeNull();expect(await provisionPausedSalesReading(actor,renewed!.stamp,true)).toBe("READY");
 await tenant(()=>db.sourcingPolicy.update({where:{organizationId:org},data:{pausedAt:new Date("2026-12-21T09:18:41.463Z")}}));
 expect(await verified()).toBeNull();const epoch=await send("agent_policy_held");expect(actions).toHaveLength(prior);expect(epoch.id).toBeUndefined();
 expect(await effects()).toEqual([0,0,0,0,0]);
 }finally{vi.unstubAllGlobals();vi.unstubAllEnvs();}
},150000);

