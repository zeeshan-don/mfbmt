import { createHash,randomUUID } from "node:crypto";
import {readFileSync} from "node:fs";
import ExcelJS from "exceljs";
import { expect,it,vi } from "vitest";
import { db,rawDb } from "../src/lib/db";
import { runWithTenant } from "../src/lib/tenant";
import { encryptSecret } from "../src/lib/crypto";
import { nativeReadingPreview,provisionNativeReading,pausedSalesReadingPreview,provisionPausedSalesReading } from "../src/lib/procurement/existingTenantIntakePolicy";
import * as originalEvidence from "../src/lib/procurement/caseOriginalEvidence";
import * as officeEvidence from "../src/lib/procurement/responsesDemandOffice";
import * as investigation from "../src/lib/procurement/caseInvestigation";
import { confirmNativeWorkbookRetry,previewNativeWorkbookRetry } from "../src/lib/procurement/nativeWorkbookRetry";
import { boundedBuyerWorkbook } from "../src/lib/procurement/buyerWorkbookCells";
import { exactStoredWorkbookQuantities } from "../src/lib/procurement/workbookQuantityProof";
import { procurementUnit } from "../src/lib/catalog/procurementUnits";
import { ingestInboundMessage,processInboundMessage } from "../src/lib/workflow/enquiry";
import { runNextJob } from "../src/lib/workflow/process";

async function runSourceRetry(bytes:Buffer,bindingFailure=false){
 expect(new URL(process.env.DATABASE_URL!).hostname).toBe("127.0.0.1");expect(process.env.ARGUS_TRANSPORT).toBe("recording");expect(process.env.NODE_OPTIONS).toContain("integration-net-fence");
 for(const [k,v] of Object.entries({ARGUS_AGENT_FIRST_ENABLED:"1",ARGUS_RESPONSES_ENABLED:"1",ARGUS_RESPONSES_MODEL:"gpt-6.2-sol",ARGUS_RESPONSES_API_KEY:"fixture-only",ARGUS_RESPONSES_INPUT_USD_PER_M:"2",ARGUS_RESPONSES_OUTPUT_USD_PER_M:"10",ARGUS_RESPONSES_MAX_CALLS:"24",ARGUS_CASE_GOVERNOR_KEY:"fixture-only",ARGUS_CASE_GOVERNOR_INPUT_USD_PER_M:"8",ARGUS_CASE_GOVERNOR_OUTPUT_USD_PER_M:"40"}))vi.stubEnv(k,v);
 const rows=await boundedBuyerWorkbook(bytes);expect(rows).toHaveLength(47);
 const org=(await rawDb.organization.create({data:{slug:"source-retry-"+randomUUID(),name:"Synthetic source retry"}})).id;
 const tenant=<T>(fn:()=>Promise<T>)=>runWithTenant({organizationId:org,source:"test"},fn);
 const u=await tenant(()=>db.user.create({data:{organizationId:org,role:"OWNER",name:"Fixture",email:randomUUID()+"@fixture.invalid",passwordHash:"fixture",isActive:true}}));
 const owner=<T>(fn:()=>Promise<T>)=>runWithTenant({organizationId:org,source:"test",userId:u.id},fn);
 const actor={id:u.id,organizationId:org,role:"OWNER"},sales="sales@fixture.invalid",pause=new Date("2025-01-01T00:00:00Z");
 const con=await tenant(()=>db.mailboxConnection.create({data:{organizationId:org,provider:"GMAIL",role:"SALES",status:"CONNECTED",address:sales,configJson:JSON.stringify({accountEmail:sales,googleSubject:"retry-fixture",grantedScopes:["https://www.googleapis.com/auth/gmail.readonly"],sendingEnabled:false}),secretsJson:JSON.stringify({REFRESH_TOKEN:encryptSecret("fixture-only")})}}));
 await tenant(()=>db.sourcingPolicy.create({data:{organizationId:org,pausedAt:pause,commercialWorkflow:"OWNER_APPROVAL",sourcingMode:"LEGACY_ENQUIRY",outreachEnabled:false}}));
 const consent=await nativeReadingPreview(actor);expect(consent?.status).toBe("AUTHORIZE");expect(await provisionNativeReading(actor,consent!.stamp,true)).toBe("READY");
 const paused=await pausedSalesReadingPreview(actor);expect(paused).not.toBeNull();expect(await provisionPausedSalesReading(actor,paused!.stamp,true)).toBe("READY");
 const cover=bindingFailure?"Please quote the items at the best price":"Dear sir, please quote the following items at your best price";
 const input=await tenant(()=>ingestInboundMessage({channel:"EMAIL",externalMessageId:randomUUID(),from:"first-buyer@fixture.invalid",to:sales,subject:"RFQ for materials",body:cover,nativeSalesOrigin:{provider:"GMAIL",address:sales,connectionId:con.id},attachments:[{filename:"request-material.xlsx",buffer:bytes}]}));
 expect((await tenant(()=>runNextJob("fixture-ingress",{organizationId:org,types:["INGEST_MESSAGE"]}))).outcome).toBe("completed");
 const id=(await tenant(()=>db.message.findUniqueOrThrow({where:{id:input.messageId}}))).enquiryId!;expect(id).toBeTruthy();
 const itemRows=()=>tenant(()=>db.enquiryItem.findMany({where:{organizationId:org,enquiryId:id},orderBy:{lineNo:"asc"}}));
 const setting=(key:string)=>tenant(()=>db.appSetting.findUniqueOrThrow({where:{organizationId_key:{organizationId:org,key}}}));
 const attachments=()=>tenant(()=>db.attachment.findMany({where:{organizationId:org,enquiryId:id},select:{id:true,sha256:true,storagePath:true}}));
 const beforeOriginal=await attachments(),markKey="procurement.case.triage.v1:"+id,memKey="procurement.case.v2:"+id,runKey="procurement.agent.run.v1:"+id;
 const allowed=["request_read_request","request_inspect_original_attachment","request_record_case_disposition","request_save_extracted_demand","wait_for_case_event"];
 const actions:string[]=[];let phase:"old"|"retry"="old",n=0;
 const provider=vi.fn(async(url:unknown,init?:RequestInit)=>{
  expect(String(url)).toBe("https://api.openai.com/v1/responses");const q=JSON.parse(String(init?.body));expect(q.model).toBe("gpt-6.2-sol");expect(q.tools.every((t:{name:string})=>allowed.includes(t.name))).toBe(true);
  const frame=JSON.parse(q.input.filter((v:{role?:string;content?:string})=>v.role==="user"&&v.content?.startsWith('{"task"')).at(-1).content),a=frame.facts.originalInspections[0];
  expect(frame.facts.pausedIntake).toBe(true);
  const oldActions=bindingFailure?["request_read_request","request_inspect_original_attachment","request_record_case_disposition","request_save_extracted_demand","request_read_request","request_inspect_original_attachment","request_save_extracted_demand","wait_for_case_event"]:["request_read_request","request_inspect_original_attachment","wait_for_case_event"];
  const action=phase==="old"?oldActions[n++]:a.code==="UNINSPECTED"?"request_inspect_original_attachment":frame.facts.triage==="PENDING"?"request_record_case_disposition":"request_save_extracted_demand";
  expect(q.tools.some((t:{name:string})=>t.name===action)).toBe(true);
  const args:Record<string,unknown>=action==="wait_for_case_event"?{dependencyId:"HOLD",wakeOn:"SAFETY_REVIEW"}:{caseEventId:frame.events[0].id,caseSourceVersion:frame.events[0].version};
  if(action==="request_inspect_original_attachment")Object.assign(args,{attachmentId:a.id,sha256:a.sha256});
  if(action==="request_record_case_disposition")Object.assign(args,{disposition:"DEMAND",sourceQuote:cover});
  if(action==="request_save_extracted_demand"){
   expect(q.tools.find((t:{name:string})=>t.name===action).parameters.properties.worksheetRows).toBeTruthy();
   const stored=await itemRows(),group=rows!.slice(stored.length,stored.length+5);expect(group.length).toBeGreaterThan(0);Object.assign(args,{sourceId:a.id,worksheetRows:group.map(r=>r.locator.row)});
  }
  actions.push(action);return Response.json({id:"fixture-"+randomUUID(),model:q.model,status:"completed",output:[{type:"function_call",name:action,arguments:JSON.stringify(args),call_id:randomUUID()}],usage:{input_tokens:1,output_tokens:1}});
 });
 const inspection=bindingFailure?null:vi.spyOn(originalEvidence,"inspectCaseOriginal").mockResolvedValueOnce({ok:false,code:"ORIGINAL_NO_SAFE_VIEW",recordIds:[],output:JSON.stringify({ok:false,code:"ORIGINAL_NO_SAFE_VIEW",recordIds:[]})});
 // Reproduce the prior deployed projection defect through the actual intake/worker.
 // Only its old local evidence selector and missing diagnostic branch are simulated;
 // all persisted receipts, metering and new recovery are real fixture operations.
 const scopeFault=bindingFailure?vi.spyOn(officeEvidence,"approvedOfficeDemand").mockResolvedValue(null):null;
 const oldGovernor=bindingFailure?vi.spyOn(investigation,"investigateCase").mockResolvedValue(null):null;
 try{
  vi.stubGlobal("fetch",provider);
  expect((await tenant(()=>runNextJob("old-reading",{organizationId:org,types:["EXTRACT_ENQUIRY"]}))).outcome).toBe("completed");
  inspection?.mockRestore();scopeFault?.mockRestore();oldGovernor?.mockRestore();expect(actions).toEqual(bindingFailure?["request_read_request","request_inspect_original_attachment","request_record_case_disposition","request_save_extracted_demand","request_read_request","request_inspect_original_attachment","request_save_extracted_demand","wait_for_case_event"]:["request_read_request","request_inspect_original_attachment","wait_for_case_event"]);
  expect(await itemRows()).toHaveLength(0);
  const oldMem=JSON.parse((await setting(memKey)).value),oldMachine=(await setting(runKey)).value,oldMark=JSON.parse((await setting(markKey)).value);
  expect(oldMem).toMatchObject({last:"SAFETY_REVIEW_REQUIRED",calls:bindingFailure?8:3});expect(oldMem.files[0].code).toBe(bindingFailure?"ORIGINAL_CELL_EVIDENCE":"ORIGINAL_NO_SAFE_VIEW");expect(oldMark.state).toBe(bindingFailure?"DEMAND":"PENDING");
  const priorBill=await tenant(()=>db.billableEnquiryUsage.findUnique({where:{enquiryId:id}}));
  expect(!!priorBill).toBe(bindingFailure);
  if(bindingFailure){
   expect(oldMem.history.filter((h:{code:string})=>h.code==="ORIGINAL_ROW_PROOF_INSUFFICIENT")).toHaveLength(2);
   expect(await tenant(()=>db.enquiry.findUniqueOrThrow({where:{id}}))).toMatchObject({status:"NEEDS_REVIEW",classification:"RFQ"});
   // Reproduce the exact old production label; it had not yet recorded the new
   // terminal case status, while its source Message was correctly NEEDS_REVIEW.
   await tenant(()=>db.enquiry.update({where:{id},data:{status:"EXTRACTING",requiresReview:false,reviewReason:null}}));
  }
  const calls=provider.mock.calls.length,preview=await owner(()=>previewNativeWorkbookRetry(id));expect(preview).toMatchObject({rowCount:47,paused:true,spentUsd:oldMem.charge});expect(provider.mock.calls.length).toBe(calls);
  expect(await tenant(()=>previewNativeWorkbookRetry(id))).toBeNull();
  const foreign=(await rawDb.organization.create({data:{slug:"other-retry-"+randomUUID(),name:"Other fixture"}})).id;
  const foreignUser=await runWithTenant({organizationId:foreign,source:"test"},()=>db.user.create({data:{organizationId:foreign,name:"Other",role:"OWNER",email:randomUUID()+"@fixture.invalid",passwordHash:"fixture",isActive:true}}));
  expect(await runWithTenant({organizationId:foreign,source:"test",userId:foreignUser.id},()=>previewNativeWorkbookRetry(id))).toBeNull();
  await expect(owner(()=>confirmNativeWorkbookRetry(id,"0".repeat(64)))).rejects.toThrow("STALE_REVIEW");
  const originalGrantKey="procurement.original-evidence.v1:"+input.messageId,grant=(await setting(originalGrantKey)).value;
  await tenant(()=>db.appSetting.update({where:{organizationId_key:{organizationId:org,key:originalGrantKey}},data:{value:"{}"}}));expect(await owner(()=>previewNativeWorkbookRetry(id))).toBeNull();
  await tenant(()=>db.appSetting.update({where:{organizationId_key:{organizationId:org,key:originalGrantKey}},data:{value:grant}}));
  const otherJob=await tenant(()=>db.backgroundJob.create({data:{organizationId:org,type:"EXTRACT_ENQUIRY",payloadJson:JSON.stringify({enquiryId:id}),idempotencyKey:randomUUID()}}));
  expect(await owner(()=>previewNativeWorkbookRetry(id))).toBeNull();await tenant(()=>db.backgroundJob.delete({where:{id:otherJob.id}}));
  if(priorBill){
   await tenant(()=>db.billableEnquiryUsage.update({where:{id:priorBill.id},data:{sourceMessageId:"different-source"}}));expect(await owner(()=>previewNativeWorkbookRetry(id))).toBeNull();
   await tenant(()=>db.billableEnquiryUsage.update({where:{id:priorBill.id},data:{sourceMessageId:priorBill.sourceMessageId}}));
  }else{const usage=await tenant(()=>db.billableEnquiryUsage.create({data:{organizationId:org,enquiryId:id,publicRef:"CASE-FIXTURE",sourceMessageId:input.messageId,channel:"EMAIL"}}));
  expect(await owner(()=>previewNativeWorkbookRetry(id))).toBeNull();await tenant(()=>db.billableEnquiryUsage.delete({where:{id:usage.id}}));}
  const valid=await owner(()=>previewNativeWorkbookRetry(id));expect(valid?.digest).toBe(preview?.digest);
  const result=await owner(()=>confirmNativeWorkbookRetry(id,valid!.digest));expect(result.alreadyQueued).toBe(false);
  expect(await owner(()=>confirmNativeWorkbookRetry(id,valid!.digest))).toEqual({...result,alreadyQueued:true});expect(await owner(()=>previewNativeWorkbookRetry(id))).toBeNull();
  const newMem=JSON.parse((await setting(memKey)).value);expect(newMem.history).toEqual(oldMem.history);expect([newMem.calls,newMem.charge]).toEqual([oldMem.calls,oldMem.charge]);expect(newMem.files).toEqual([]);expect((await setting(runKey)).value).toBe(oldMachine);
  expect(JSON.parse((await setting(markKey)).value)).toMatchObject({state:bindingFailure?"DEMAND":"PENDING",heldReplay:oldMark.heldReplay,fingerprint:oldMark.fingerprint});expect(await attachments()).toEqual(beforeOriginal);
  expect(provider.mock.calls.length).toBe(calls);expect(await itemRows()).toHaveLength(0);
  phase="retry";
  expect((await tenant(()=>runNextJob("new-recovery-worker",{organizationId:org,types:["EXTRACT_ENQUIRY"]}))).jobId).toBe(result.jobId);
  const firstBatch=await itemRows();expect(firstBatch).toHaveLength(bindingFailure?45:40); // Retained DEMAND needs no new classification.
  const continuation=await tenant(()=>db.backgroundJob.findFirstOrThrow({where:{organizationId:org,status:"QUEUED",idempotencyKey:{startsWith:"case-continuation:"+id+":"}}}));
  await tenant(()=>db.backgroundJob.update({where:{id:continuation.id},data:{runAfter:new Date(Date.now()-1000)}}));
  expect((await tenant(()=>runNextJob("restarted-recovery-worker",{organizationId:org,types:["EXTRACT_ENQUIRY"]}))).jobId).toBe(continuation.id);
  const partial=await itemRows();expect(partial).toHaveLength(47);expect(partial.slice(0,firstBatch.length).map(r=>r.id)).toEqual(firstBatch.map(r=>r.id));
  const after=JSON.parse((await setting(memKey)).value);expect(after.calls).toBeGreaterThan(oldMem.calls);expect(after.charge).toBeGreaterThan(oldMem.charge);expect(after.last).toBe("INTAKE_READ_ONLY_COMPLETE");
  const exact=await tenant(()=>db.$transaction(tx=>exactStoredWorkbookQuantities(tx,org,id,partial.map(r=>r.id))));
  expect(new Set(partial.map(r=>r.sourceKey)).size).toBe(47);for(const [i,r] of partial.entries())expect([r.description,exact.get(r.id),r.unit]).toEqual([rows![i].cells[1],Number(rows![i].cells[2]),procurementUnit(rows![i].cells[3])]);
  expect((await tenant(()=>processInboundMessage(input.messageId))).enquiryId??id).toBe(id);expect((await itemRows()).map(r=>r.id)).toEqual(partial.map(r=>r.id));expect(await attachments()).toEqual(beforeOriginal);
  expect(await tenant(()=>db.enquiry.count({where:{organizationId:org}}))).toBe(1);expect(await tenant(()=>db.billableEnquiryUsage.count({where:{organizationId:org,enquiryId:id}}))).toBe(1);
  if(priorBill)expect(await tenant(()=>db.billableEnquiryUsage.findUnique({where:{enquiryId:id}}))).toEqual(priorBill);
  expect(await tenant(()=>db.sourcingPolicy.findUniqueOrThrow({where:{organizationId:org}}))).toMatchObject({pausedAt:pause,outreachEnabled:false});
  expect(await tenant(()=>Promise.all([db.outboundMessage.count(),db.supplierThread.count(),db.customerQuotation.count(),db.approval.count(),db.stockReservation.count()]))).toEqual([0,0,0,0,0]);
 }finally{inspection?.mockRestore();scopeFault?.mockRestore();oldGovernor?.mockRestore();vi.unstubAllGlobals();vi.unstubAllEnvs();}
}
it("recovers an earlier unreadable 47-row native case once, same source and case, existing spend and paused scope, through a fresh worker lease",async()=>{
 const book=new ExcelJS.Workbook(),sheet=book.addWorksheet("Items");
 sheet.addRow(["Line","Description","End1Size","End2Size","Required Qty","Unit",null,"Unit Price","Total","Vendor Remarks"]);
 for(let i=1;i<=47;i++)sheet.addRow([i===1?1:{formula:"A"+i+"+1",result:i},"Fixture reducing fitting "+i,i+2,i+1,i*5,"PCS"]);
 await runSourceRetry(Buffer.from(await book.xlsx.writeBuffer()));
},180000);
it("recovers a classified 47-row demand with zero product/effect rows after failed physical binding, preserving billing",async()=>{
 const book=new ExcelJS.Workbook(),sheet=book.addWorksheet("Items");sheet.addRow(["Line","Description","End1Size","End2Size","Required Qty","Unit"]);
 for(let i=1;i<=47;i++)sheet.addRow([i,"Fixture fitting "+i,i+2,i+1,i*5,"PCS"]);
 await runSourceRetry(Buffer.from(await book.xlsx.writeBuffer()),true);
},180000);
it.skipIf(!process.env.ARGUS_SS_WORKBOOK_PATH)("byte-identical authorized original recovers on its same enquiry and physical source across fresh leases",async()=>{
 const bytes=readFileSync(process.env.ARGUS_SS_WORKBOOK_PATH!);expect(createHash("sha256").update(bytes).digest("hex")).toBe(process.env.ARGUS_SS_WORKBOOK_SHA);await runSourceRetry(bytes,true);
},180000);
