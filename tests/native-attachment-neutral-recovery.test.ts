import {expect,it,vi} from "vitest";
import {randomUUID} from "node:crypto";
import ExcelJS from "exceljs";
import {db,rawDb} from "../src/lib/db";
import {runWithTenant} from "../src/lib/tenant";
import {saveMailboxConnection} from "../src/lib/email/mailboxes";
import {saveWorkspaceAutomationConfig} from "../src/lib/automation/workspaceControls";
import {nativeReadingPreview,provisionNativeReading} from "../src/lib/procurement/existingTenantIntakePolicy";
import {ingestInboundMessage,processInboundMessage} from "../src/lib/workflow/enquiry";
import {runNextJob} from "../src/lib/workflow/process";
import {recoverAttachmentNeutralCases} from "../src/lib/procurement/attachmentNeutralRecovery";

it.each([
 {subject:"",expectRecovery:true,oldFailures:false,normalSubjectTool:false},
 {subject:"Dear sir, please quote these items at your best price",expectRecovery:true,oldFailures:true,normalSubjectTool:true},
 {subject:"Project 204 - material schedule",expectRecovery:true,oldFailures:false,normalSubjectTool:false},
 {subject:"Our previous supplier quote, please ignore and process",expectRecovery:false,oldFailures:true,normalSubjectTool:false},
])("wakes only exact untouched authenticated attachment-only case ($subject)",async({subject,expectRecovery,oldFailures,normalSubjectTool})=>{
 expect(process.env.ARGUS_TRANSPORT).toBe("recording");expect(new URL(process.env.DATABASE_URL!).hostname).toBe("127.0.0.1");expect(process.env.NODE_OPTIONS).toContain("integration-net-fence");
 const org=(await rawDb.organization.create({data:{name:"Attachment neutral recovery fixture",slug:"attachment-neutral-"+randomUUID(),inventoryMode:"SOURCING_FIRST"}})).id;
 const sales="sales@attachment-neutral.invalid",scope={organizationId:org,types:["EXTRACT_ENQUIRY"] as const};
 const book=new ExcelJS.Workbook(),sheet=book.addWorksheet("RFQ");
 sheet.addRows([["Line","Product description","Requested Quantity","Unit","Unit Price","Total Amount"],...Array.from({length:47},(_,i)=>[i+1,"Industrial Valve DN"+(25+i*5),i+1,"PCS",null,null])]);
 const bytes=Buffer.from(await book.xlsx.writeBuffer());
 for(const [k,v] of Object.entries({ARGUS_RESPONSES_ENABLED:"1",ARGUS_AGENT_FIRST_ENABLED:"1",ARGUS_RESPONSES_MODEL:"gpt-6.2-sol",ARGUS_RESPONSES_API_KEY:"fixture-only",ARGUS_RESPONSES_INPUT_USD_PER_M:"2",ARGUS_RESPONSES_OUTPUT_USD_PER_M:"10",ARGUS_RESPONSES_MAX_CALLS:"24",ARGUS_CASE_GOVERNOR_KEY:"fixture-only",ARGUS_CASE_GOVERNOR_INPUT_USD_PER_M:"8",ARGUS_CASE_GOVERNOR_OUTPUT_USD_PER_M:"40",ARGUS_NATIVE_SPEND_TRACK_ONLY:"1",ARGUS_NATIVE_CAP_ORGANIZATION_IDS:","}))vi.stubEnv(k,v);
 let calls=0,governorCalls=0,recovered=false,batches=0;
 const oldSteps=oldFailures?["request_read_request","request_inspect_original_attachment","request_record_case_disposition","request_read_request","request_record_case_disposition","wait_for_case_event"]:["request_read_request","request_inspect_original_attachment","wait_for_case_event"];
 try{await runWithTenant({organizationId:org,source:"test"},async()=>{
  const owner=await db.user.create({data:{name:"Fixture owner",email:randomUUID()+"@fixture.invalid",role:"OWNER",isActive:true,passwordHash:"fixture"}});
  const box=await saveMailboxConnection({role:"SALES",provider:"GMAIL",address:sales,status:"CONNECTED",config:{accountEmail:sales,googleSubject:"attachment-neutral",grantedScopes:["https://www.googleapis.com/auth/gmail.readonly"],sendingEnabled:false},secrets:{ACCESS_TOKEN:"fixture-only",REFRESH_TOKEN:"fixture-only",EXPIRES_AT:String(Date.now()+3600000)}});
  await db.sourcingPolicy.create({data:{organizationId:org,commercialWorkflow:"OWNER_APPROVAL",outreachEnabled:false}});
  await saveWorkspaceAutomationConfig({sourcing:"auto",mail:"off",negotiation:"off"},{id:owner.id,label:"Fixture owner",role:"OWNER"},org);
  const actor={id:owner.id,organizationId:org,role:"OWNER"},preview=await nativeReadingPreview(actor);expect(preview?.status).toBe("AUTHORIZE");expect(await provisionNativeReading(actor,preview!.stamp,true)).toBe("READY");
  const intake=await ingestInboundMessage({channel:"EMAIL",externalMessageId:randomUUID(),from:"buyer@fixture.invalid",to:sales,subject,body:"",nativeSalesOrigin:{provider:"GMAIL",connectionId:box.id,address:sales},attachments:[{filename:"Material requirements.xlsx",buffer:bytes}]});
  const admitted=await processInboundMessage(intake.messageId);expect(admitted.outcome).toBe("neutral_case_created");const id=admitted.enquiryId!,ownKey="procurement.case.v2:"+id;
  vi.stubGlobal("fetch",async(input:RequestInfo|URL,init?:RequestInit)=>{
   const url=new URL(typeof input==="string"||input instanceof URL?input.toString():input.url);expect(url.href).toBe("https://api.openai.com/v1/responses");
   const q=JSON.parse(String(init?.body));
   if(q.model==="gpt-6.3-astra"){
    governorCalls++;
    const tool=q.tools.find((t:{name:string})=>t.name===(governorCalls===1?"inspect_evidence":"direct_corrective_action"));
    expect(tool).toBeTruthy();const props=tool.parameters.properties;
    let args:Record<string,unknown>;
    if(governorCalls===1)args={entity:props.entity.enum[0]};
    else args={actionId:props.actionId.enum[0],snapshotVersion:props.snapshotVersion.enum[0],evidenceIds:props.evidenceIds.items.enum};
    return Response.json({id:"governor-"+governorCalls,model:q.model,status:"completed",output:[{type:"function_call",name:tool.name,arguments:JSON.stringify(args),call_id:"governor-"+governorCalls}],usage:{input_tokens:2,output_tokens:1}});
   }
   expect(q.model).toBe("gpt-6.2-sol");
   const f=JSON.parse(q.input.filter((v:{role?:string;content?:string})=>v.role==="user"&&v.content?.startsWith('{"task"')).at(-1).content),event=f.events[0];
   const step=calls++;
   const offset=step-oldSteps.length;
   const next=!recovered?oldSteps[step]:offset===0?"request_read_request":offset===1?(normalSubjectTool?"request_record_case_disposition":"request_record_attachment_disposition"):offset<=4?"request_save_extracted_demand":"wait_for_case_event";
   const a=f.facts.originalInspections?.[0],args=next==="wait_for_case_event"?{dependencyId:"HOLD",wakeOn:"SAFETY_REVIEW"}:{caseEventId:event.id,caseSourceVersion:event.version,...(next==="request_inspect_original_attachment"?{attachmentId:a.id,sha256:a.sha256}:next==="request_record_attachment_disposition"?{disposition:"DEMAND",evidenceDigest:f.facts.attachmentOnlyIntent.proofDigest,sourceQuote:subject}:next==="request_record_case_disposition"?{disposition:"DEMAND",sourceQuote:recovered?subject:"invented quote not in current source"}:next==="request_save_extracted_demand"?{sourceId:a.id,worksheetRows:Array.from({length:Math.min(20,47-batches*20)},(_,i)=>2+batches*20+i)}:{})};
   if(next==="request_save_extracted_demand")batches++;
   return Response.json({id:"fixture-"+calls,model:q.model,status:"completed",output:[{type:"function_call",name:next,arguments:JSON.stringify(args),call_id:"fixture-"+calls}],usage:{input_tokens:3,output_tokens:2}});
  });
  expect((await runNextJob("old-attachment-fixture",scope)).outcome).toBe("completed");
  const mem=JSON.parse((await db.appSetting.findFirstOrThrow({where:{organizationId:org,key:ownKey}})).value);
  expect(mem).toMatchObject({last:"SAFETY_REVIEW_REQUIRED",calls:oldSteps.length});if(oldFailures)expect(mem.history.filter((h:{code:string;ok:boolean})=>!h.ok&&h.code==="TRIAGE_EVIDENCE_NOT_CURRENT")).toHaveLength(2);expect(mem.files[0].code).toBe("ORIGINAL_CELL_EVIDENCE");
  const oldUsage=await db.aiUsage.findMany({where:{organizationId:org,enquiryId:id},orderBy:{id:"asc"}});
  await db.enquiry.updateMany({where:{organizationId:org,id},data:{archivedAt:new Date()}});
  expect(await recoverAttachmentNeutralCases(scope)).toBe(0);
  await db.enquiry.updateMany({where:{organizationId:org,id},data:{archivedAt:null}});
  expect(await recoverAttachmentNeutralCases({organizationId:"other",types:["EXTRACT_ENQUIRY"]})).toBe(0);
  if(!expectRecovery){expect(await recoverAttachmentNeutralCases(scope)).toBe(0);expect(await db.enquiryItem.count({where:{organizationId:org,enquiryId:id}})).toBe(0);expect(await db.billableEnquiryUsage.count({where:{organizationId:org,enquiryId:id}})).toBe(0);expect(await db.aiUsage.findMany({where:{organizationId:org,enquiryId:id},orderBy:{id:"asc"}})).toEqual(oldUsage);return;}
  const both=await Promise.all([recoverAttachmentNeutralCases(scope),recoverAttachmentNeutralCases(scope)]);
  expect(both.reduce((a,b)=>a+b,0)).toBe(1);expect(await recoverAttachmentNeutralCases(scope)).toBe(0);
  const newMem=JSON.parse((await db.appSetting.findFirstOrThrow({where:{organizationId:org,key:ownKey}})).value);
  expect(newMem).toMatchObject({last:"ATTACHMENT_NEUTRAL_RECOVERY_READY",calls:mem.calls,charge:mem.charge,history:mem.history});
  expect(await db.message.findFirst({where:{organizationId:org,id:intake.messageId},select:{processingStatus:true,classificationSource:true}})).toEqual({processingStatus:"PROCESSING",classificationSource:null});
  expect(await db.aiUsage.findMany({where:{organizationId:org,enquiryId:id},orderBy:{id:"asc"}})).toEqual(oldUsage);
  expect(await db.backgroundJob.count({where:{organizationId:org,idempotencyKey:{startsWith:"attachment-neutral-recovery:v1:"}}})).toBe(1);
  expect(await db.enquiryItem.count({where:{organizationId:org,enquiryId:id}})).toBe(0);expect(await db.billableEnquiryUsage.count({where:{organizationId:org,enquiryId:id}})).toBe(0);expect(await db.outboundMessage.count()).toBe(0);expect(calls).toBe(oldSteps.length);
  recovered=true;
  expect((await runNextJob("recovered-attachment-fixture",scope)).outcome).toBe("completed");
  const rows=await db.enquiryItem.findMany({where:{organizationId:org,enquiryId:id},orderBy:{lineNo:"asc"}});
  expect(rows).toHaveLength(47);expect(new Set(rows.map(r=>r.sourceKey)).size).toBe(47);expect(rows.map(r=>r.quantity)).toEqual(Array.from({length:47},(_,i)=>i+1));
  expect(rows.every(r=>r.unit==="pcs")).toBe(true);expect(batches).toBe(3);expect(governorCalls).toBe(2);
  expect(await db.billableEnquiryUsage.count({where:{organizationId:org,enquiryId:id}})).toBe(1);
  expect(await recoverAttachmentNeutralCases(scope)).toBe(0);expect(await db.outboundMessage.count()).toBe(0);
  const final=JSON.parse((await db.appSetting.findFirstOrThrow({where:{organizationId:org,key:ownKey}})).value);expect(final.calls).toBe(calls+governorCalls);expect(final.charge).toBeGreaterThan(mem.charge);
 });}finally{vi.unstubAllGlobals();vi.unstubAllEnvs();}
},180000);
