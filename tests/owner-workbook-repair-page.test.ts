import {readFileSync} from "node:fs";
import {basename} from "node:path";
import {createHash,randomUUID} from "node:crypto";
import {expect,it,vi} from "vitest";
import {db,rawDb} from "../src/lib/db";
import {runWithTenant} from "../src/lib/tenant";
import {encryptSecret} from "../src/lib/crypto";
import {createSession,destroySession} from "../src/lib/auth";
import {ingestInboundMessage} from "../src/lib/workflow/enquiry";
import {boundedBuyerWorkbook} from "../src/lib/procurement/buyerWorkbookCells";
import {nativeReadingPreview,provisionNativeReading,pausedSalesReadingPreview,provisionPausedSalesReading} from "../src/lib/procurement/existingTenantIntakePolicy";
import {saveSourcingPolicy} from "../src/lib/unattended/policy";
import {previewWorkbookRepairPage,confirmWorkbookRepairPage,confirmWorkbookResearchPage} from "../src/lib/procurement/legacyWorkbookRepairPage";
import {caseRequestSource} from "../src/lib/procurement/responsesAgent";
import {runNextJob} from "../src/lib/workflow/process";
import {enqueueJob} from "../src/lib/workflow/jobs";
import {workbookRepairJobKey} from "../src/lib/procurement/legacyWorkbookHandoffCommit";

const jar=vi.hoisted(()=>new Map<string,string>());
vi.mock("next/headers",()=>({cookies:async()=>({get:(k:string)=>jar.has(k)?{value:jar.get(k)}:undefined,set:(k:string,v:string)=>jar.set(k,v),delete:(k:string)=>jar.delete(k)})}));
it.skipIf(process.env.ARGUS_INCIDENT_WORKER_TEST!=="1")("signed-in owner preview/confirm verifies exact held 19 original rows and queues one pause-bound source-only worker",async()=>{
 expect(new URL(process.env.DATABASE_URL!).hostname).toBe("127.0.0.1");expect(process.env.ARGUS_TRANSPORT).toBe("recording");expect(process.env.NODE_OPTIONS).toContain("integration-net-fence");
 const original=process.env.ARGUS_VERIFIED_SAMPLE_XLSX!,raw=readFileSync(original);expect(createHash("sha256").update(raw).digest("hex")).toBe(process.env.ARGUS_VERIFIED_SAMPLE_SHA);
 const proof=await boundedBuyerWorkbook(raw);expect(proof).toHaveLength(19);
 const org=(await rawDb.organization.create({data:{slug:"repair-"+randomUUID(),name:"Repair fixture"}})).id,foreign=(await rawDb.organization.create({data:{slug:"other-repair-"+randomUUID(),name:"Other fixture"}})).id;
 const tenant=<T>(fn:()=>Promise<T>)=>runWithTenant({organizationId:org,source:"test"},fn);
 const user=async(id:string,role:string)=>runWithTenant({organizationId:id,source:"test"},()=>db.user.create({data:{organizationId:id,isActive:true,role,name:"Fixture",email:randomUUID()+"@fixture.invalid",passwordHash:"fixture"}}));
 const owner=await user(org,"OWNER"),staff=await user(org,"STAFF"),other=await user(foreign,"OWNER");
 const actor={id:owner.id,organizationId:org,role:"OWNER"},sales="repair-sales@fixture.invalid",pause=new Date("2025-01-01T00:00:00.000Z");
 const con=await tenant(()=>db.mailboxConnection.create({data:{organizationId:org,provider:"GMAIL",role:"SALES",status:"CONNECTED",address:sales,configJson:JSON.stringify({accountEmail:sales,googleSubject:"fixture-repair",grantedScopes:["https://www.googleapis.com/auth/gmail.readonly"],sendingEnabled:false}),secretsJson:JSON.stringify({REFRESH_TOKEN:encryptSecret("fixture-only")})}}));
 await tenant(()=>db.sourcingPolicy.create({data:{organizationId:org,commercialWorkflow:"OWNER_APPROVAL",outreachEnabled:false,sourcingMode:"LEGACY_ENQUIRY",pausedAt:pause}}));
 const seeded=await tenant(async()=>{
  const {messageId}=await ingestInboundMessage({channel:"EMAIL",externalMessageId:randomUUID(),from:"buyer@fixture.invalid",to:sales,subject:"Please quote the following",body:"",nativeSalesOrigin:{provider:"GMAIL",address:sales,connectionId:con.id},attachments:[{filename:basename(original),buffer:raw}]});
  const m=await db.message.findUniqueOrThrow({where:{id:messageId},include:{conversation:true,attachments:true}}),a=m.attachments[0];
  // Models a historical source with pre-cutover terminal extraction, never a
  // fresh admission workaround or a cancellation of live jobs.
  const e=await db.enquiry.create({data:{organizationId:org,publicRef:"LOCAL-REPAIR",channel:"EMAIL",contactId:m.conversation.contactId,conversationId:m.conversationId,customerEmail:m.fromAddress,rawText:"",status:"NEEDS_REVIEW",classification:"UNCLEAR",requiresReview:true,reviewReason:"Legacy held source"}});
  await db.message.update({where:{id:messageId},data:{enquiryId:e.id,processingStatus:"PROCESSED",classification:"UNCLEAR",classificationSource:"ai"}});
  await db.attachment.update({where:{id:a.id},data:{enquiryId:e.id}});
  await db.backgroundJob.updateMany({where:{organizationId:org,payloadJson:{contains:messageId}},data:{status:"COMPLETED",lockedBy:null,leaseExpiresAt:null}});
  const ids:string[]=[];for(const [i,r] of proof!.entries()){
   const item=await db.enquiryItem.create({data:{organizationId:org,enquiryId:e.id,lineNo:i+1,description:r.originalDescription,quantity:Number(r.cells[2]),unit:r.cells[3]||null,sourceKey:"old-"+i,sourceRef:"old-row-"+r.locator.row,specSource:"EXTRACTED",reviewStatus:"NEEDS_REVIEW",inventoryStatus:"UNCHECKED",sourcingStatus:"NOT_STARTED",extractedJson:JSON.stringify({procurementEvidence:{sourceDocumentId:a.id,rowNumber:r.locator.row,description:r.originalDescription},rowReview:{flags:["governor_unavailable"]}})}});ids.push(item.id);
   await db.sourcingDiscoveryLine.create({data:{organizationId:org,enquiryId:e.id,enquiryItemId:item.id,status:"SKIPPED"}});
  }
  await db.sourcingOutreachPlan.create({data:{organizationId:org,enquiryId:e.id,status:"FROZEN",lineCount:0,supplierCount:0,hash:"fixture-empty-plan",planJson:JSON.stringify({suppliers:[],lines:[],duplicateContactGroups:[]})}});
  // Old solver diagnostic: all requested rows present but no allocation authority.
  // Its "pcs" and clock placeholders are historical presentation, not source units/delivery.
  const clock=new Date("2026-01-01T00:00:00.000Z"),lines=proof!.map((r,i)=>({enquiryItemId:ids[i],lineNo:i+1,requestedQty:Number(r.cells[2]),unit:r.cells[3]||"pcs",
   stockQty:0,purchaseQty:0,supplierId:null,supplierName:null,offerVersionId:null,unitPrice:null,lineTotal:null,leadTimeDays:null,deliveryDate:clock,option:"STANDARD",status:"UNRESOLVED",reason:"No comparable offer"}));
  const coverage={totalLines:lines.length,awardedLines:0,stockCoveredLines:0,unresolvedLines:lines.length,coveredLines:0,complete:false,hardCap:47,unprocessedLines:[],
   uncovered:lines.map(l=>({enquiryItemId:l.enquiryItemId,lineNo:l.lineNo,status:l.status,reason:l.reason})),purchaseQtyTotal:0,stockQtyTotal:0,surplusQtyTotal:0,
   faster:{deadline:null,total:null,feasible:false},standardSolverStatus:"INFEASIBLE",firstComparableFeasible:false};
  const solver={standard:{status:"INFEASIBLE",total:null,nodes:0,tieBreak:"",uncoveredLines:lines.map(l=>({enquiryItemId:l.enquiryItemId,reason:l.reason})),lines:[],supplierTotals:[]},
   faster:null,firstComparable:{status:"INFEASIBLE",total:null,nodes:0,tieBreak:""},fxRates:{AED:1},expressPrices:{},standardFreightPrices:{},futureDeadline:null,clock:clock.toISOString(),overrides:{},droppedOverrides:[]};
  const allocation=await db.sourcingAllocationPlan.create({data:{organizationId:org,enquiryId:e.id,version:1,inputHash:"fixture-inert-allocation",coverageJson:JSON.stringify(coverage),linesJson:JSON.stringify(lines),solverJson:JSON.stringify(solver),lines:{create:lines.map(l=>({...l,organizationId:org}))}},include:{lines:{orderBy:[{lineNo:"asc"},{id:"asc"}]}}});
  return {enquiryId:e.id,messageId,ids,allocation};
 });
 const id=seeded.enquiryId,rows=()=>tenant(()=>db.enquiryItem.findMany({where:{organizationId:org,enquiryId:id},orderBy:{lineNo:"asc"}}));
 expect((await previewWorkbookRepairPage(id)).status).toBe("DENIED");
 await createSession({id:staff.id,organizationId:org});expect((await previewWorkbookRepairPage(id)).status).toBe("DENIED");
 expect((await confirmWorkbookRepairPage({enquiryId:id,reviewedDigest:"a".repeat(64),consentDigest:"b".repeat(64),confirmed:true})).status).toBe("DENIED");await destroySession();
 await createSession({id:other.id,organizationId:foreign});expect((await previewWorkbookRepairPage(id)).status).toBe("DENIED");await destroySession();
 await createSession({id:owner.id,organizationId:org});expect((await previewWorkbookRepairPage(id)).status).toBe("CONSENT");
 const ordinary=await nativeReadingPreview(actor);expect(ordinary?.status).toBe("AUTHORIZE");expect(await provisionNativeReading(actor,ordinary!.stamp,true)).toBe("READY");
 expect((await previewWorkbookRepairPage(id)).status).toBe("CONSENT");
 const pp=await pausedSalesReadingPreview(actor);expect(pp).not.toBeNull();expect(await provisionPausedSalesReading(actor,pp!.stamp,true)).toBe("READY");
 const first=await previewWorkbookRepairPage(id);expect(first.status).toBe("READY");if(first.status!=="READY")throw Error("preview not eligible");
 expect(first.rowCount).toBe(19);expect((await rows()).map(r=>r.id)).toEqual(seeded.ids);
 const confirm=(d:{reviewedDigest:string;consentDigest:string},confirmed=true)=>confirmWorkbookRepairPage({enquiryId:id,reviewedDigest:d.reviewedDigest,consentDigest:d.consentDigest,confirmed});
 expect((await confirm(first,false)).status).toBe("DENIED");
 const allocation=seeded.allocation,line=allocation.lines[0],editPlan=(data:Parameters<typeof db.sourcingAllocationPlan.update>[0]["data"])=>tenant(()=>db.sourcingAllocationPlan.update({where:{id:allocation.id},data}));
 const editLine=(data:Parameters<typeof db.sourcingAllocationLine.update>[0]["data"])=>tenant(()=>db.sourcingAllocationLine.update({where:{id:line.id},data}));
 for(const [change,restore] of [
  [{status:"RELEASED",releasedAt:new Date()},{status:"CANDIDATE",releasedAt:null}],
  [{standardTotal:1},{standardTotal:null}],
  [{suppliersJson:'[{"name":"Unverified"}]'},{suppliersJson:allocation.suppliersJson}],
  [{linesJson:"[]"},{linesJson:allocation.linesJson}],
  [{solverJson:JSON.stringify({...JSON.parse(allocation.solverJson),standard:{...JSON.parse(allocation.solverJson).standard,status:"TIMEOUT"}})},{solverJson:allocation.solverJson}],
  [{overridesJson:'{"unverified":"offer"}'},{overridesJson:allocation.overridesJson}],
 ] as const){await editPlan(change);expect((await previewWorkbookRepairPage(id)).status).toBe("BLOCKED");await editPlan(restore);}
 for(const [change,restore] of [[{stockQty:1},{stockQty:0}],[{purchaseQty:1},{purchaseQty:0}],[{supplierId:"unverified"},{supplierId:null}],[{requestedQty:line.requestedQty+1},{requestedQty:line.requestedQty}],[{unit:"kg"},{unit:line.unit}],[{deliveryDate:new Date("2030-01-01")},{deliveryDate:line.deliveryDate}]] as const){
  await editLine(change);expect((await previewWorkbookRepairPage(id)).status).toBe("BLOCKED");await editLine(restore);
 }
 const reservation=await tenant(()=>db.stockReservation.create({data:{organizationId:org,enquiryItemId:line.enquiryItemId,productId:"fixture-product",quantity:1,idempotencyKey:"fixture-old-reservation",expiresAt:new Date("2030-01-01")}}));
 expect((await previewWorkbookRepairPage(id)).status).toBe("BLOCKED");
 // Test-only reset in the disposable loopback database, never production data.
 await tenant(()=>db.stockReservation.delete({where:{id:reservation.id}}));
 const baseline=await tenant(()=>db.sourcingBaseline.create({data:{organizationId:org,enquiryId:id,total:1}}));
 expect((await previewWorkbookRepairPage(id)).status).toBe("BLOCKED");await tenant(()=>db.sourcingBaseline.delete({where:{id:baseline.id}}));
 const alternativeReason="Other source-only historical reason",json=JSON.parse(allocation.linesJson),coverage=JSON.parse(allocation.coverageJson);
 json[0].reason=alternativeReason;coverage.uncovered[0].reason=alternativeReason;
 await editLine({reason:alternativeReason});await editPlan({linesJson:JSON.stringify(json),coverageJson:JSON.stringify(coverage)});
 expect((await previewWorkbookRepairPage(id)).status).toBe("READY");
 expect((await confirm(first)).status).toBe("BLOCKED"); // valid but changed immutable snapshot
 await editLine({reason:line.reason});await editPlan({linesJson:allocation.linesJson,coverageJson:allocation.coverageJson});
 await tenant(()=>db.enquiryItem.update({where:{id:seeded.ids[0]},data:{quantity:123456}}));expect((await confirm(first)).status).toBe("BLOCKED");
 await tenant(()=>db.enquiryItem.update({where:{id:seeded.ids[0]},data:{quantity:Number(proof![0].cells[2])}}));
 const fresh=await previewWorkbookRepairPage(id);expect(fresh.status).toBe("READY");if(fresh.status!=="READY")throw Error("fresh preview not eligible");
 expect(await confirm(fresh)).toMatchObject({status:"COMMITTED_PAUSED",rowCount:19,sendAllowed:false});
 expect(await confirm(fresh)).toMatchObject({status:"ALREADY_COMMITTED",rowCount:19,sendAllowed:false});
 const retained=await tenant(()=>db.sourcingAllocationPlan.findUniqueOrThrow({where:{id:allocation.id},include:{lines:{orderBy:[{lineNo:"asc"},{id:"asc"}]}}}));
 expect(retained).toEqual({...allocation,status:"SUPERSEDED"});
 expect(await tenant(()=>db.auditLog.count({where:{organizationId:org,action:"enquiry.workbook_handoff_inert_allocation",entityId:allocation.id}}))).toBe(1);
 const key=workbookRepairJobKey(id,fresh.reviewedDigest);
 expect(await tenant(()=>db.backgroundJob.count({where:{organizationId:org,idempotencyKey:key}}))).toBe(1);
 expect((await previewWorkbookRepairPage(id))).toMatchObject({status:"COMMITTED",rowCount:19,jobStatus:"QUEUED"});
 const mem=await tenant(()=>db.appSetting.findUniqueOrThrow({where:{organizationId_key:{organizationId:org,key:"procurement.case.v2:"+id}}}));expect(JSON.parse(mem.value)).toMatchObject({calls:0,history:[],last:"HANDOFF_PENDING_SOURCE_REVIEW"});
 expect((await rows()).map(r=>r.id)).toEqual(seeded.ids);
 const actions:string[]=[];const order=["request_read_request","request_inspect_original_attachment","request_record_case_disposition","request_save_extracted_demand"];
 try{
 for(const [k,v] of Object.entries({ARGUS_AGENT_FIRST_ENABLED:"1",ARGUS_RESPONSES_ENABLED:"1",ARGUS_RESPONSES_MODEL:"gpt-6.2-sol",ARGUS_RESPONSES_API_KEY:"fixture-only",ARGUS_RESPONSES_INPUT_USD_PER_M:"2",ARGUS_RESPONSES_OUTPUT_USD_PER_M:"10",ARGUS_RESPONSES_MAX_CALLS:"16",ARGUS_CASE_GOVERNOR_KEY:"fixture-only",ARGUS_CASE_GOVERNOR_INPUT_USD_PER_M:"8",ARGUS_CASE_GOVERNOR_OUTPUT_USD_PER_M:"40"}))vi.stubEnv(k,v);
 vi.stubGlobal("fetch",vi.fn(async(url:unknown,init?:RequestInit)=>{
  expect(String(url)).toBe("https://api.openai.com/v1/responses");const q=JSON.parse(String(init?.body));expect(q.model).toBe("gpt-6.2-sol");expect(q.tools.every((t:{name:string})=>order.includes(t.name)||t.name==="wait_for_case_event")).toBe(true);
  const f=JSON.parse(q.input.filter((x:{role?:string;content?:string})=>x.role==="user"&&x.content?.startsWith('{"task"')).at(-1).content);expect(f.facts.pausedIntake).toBe(true);
  const name=order[actions.length],a=f.facts.originalInspections[0],args:Record<string,unknown>={caseEventId:f.events[0].id,caseSourceVersion:f.events[0].version};
  if(name==="request_inspect_original_attachment")Object.assign(args,{attachmentId:a.id,sha256:a.sha256});
  if(name==="request_record_case_disposition")Object.assign(args,{disposition:"DEMAND",sourceQuote:"Please quote the following"});
  if(name==="request_save_extracted_demand")Object.assign(args,{sourceId:a.id,worksheetRows:proof!.map(r=>r.locator.row)});
  expect(q.tools.some((t:{name:string})=>t.name===name)).toBe(true);actions.push(name);return Response.json({id:"fixture-"+randomUUID(),model:q.model,status:"completed",output:[{type:"function_call",name,arguments:JSON.stringify(args),call_id:randomUUID()}],usage:{input_tokens:1,output_tokens:1}});
 }));
 expect((await tenant(()=>runNextJob("owner-repair-fixture",{organizationId:org,types:["EXTRACT_ENQUIRY"]}))).outcome).toBe("completed");
 expect(actions).toEqual(order);expect((await rows()).map(r=>[r.id,r.description,r.quantity,r.unit])).toEqual(proof!.map((r,i)=>[seeded.ids[i],r.cells[1],Number(r.cells[2]),null]));
 expect((await rows()).every(r=>!r.inventoryCheckedAt)).toBe(true);
 expect(await tenant(()=>db.sourcingPolicy.findUniqueOrThrow({where:{organizationId:org}}))).toMatchObject({pausedAt:pause,outreachEnabled:false});
 // A later local fixture unpause cannot turn a repair scope into normal commercial work.
 await tenant(()=>db.sourcingPolicy.update({where:{organizationId:org},data:{pausedAt:null}}));
 expect((await tenant(()=>db.$transaction(tx=>caseRequestSource(tx,org,{enquiryId:id,jobId:"",workerId:"",attempt:0})))).data).toBeNull();
 await tenant(()=>enqueueJob({type:"EXTRACT_ENQUIRY",payload:{enquiryId:id},idempotencyKey:"fixture-later-repair-wake"}));
 expect((await tenant(()=>runNextJob("repair-later-fixture",{organizationId:org,types:["EXTRACT_ENQUIRY"]}))).outcome).toBe("completed");expect(actions).toEqual(order);
 expect((await previewWorkbookRepairPage(id))).toMatchObject({status:"COMMITTED",promotion:{status:"BLOCKED"}});
 // Actual owner-authorized company resume is independent of case promotion.
 await tenant(()=>saveSourcingPolicy({paused:false},{id:owner.id,label:"owner"}));
 const ready=await previewWorkbookRepairPage(id);
 expect(ready).toMatchObject({status:"COMMITTED",promotion:{status:"READY",rowCount:19}});
 if(ready.status!=="COMMITTED"||ready.promotion?.status!=="READY")throw Error("promotion preview not ready");
 const confirmResearch=(digest:string)=>confirmWorkbookResearchPage({enquiryId:id,reviewedDigest:digest,confirmed:true});
 await destroySession();await createSession({id:other.id,organizationId:foreign});
 expect((await confirmResearch(ready.promotion.reviewedDigest)).status).toBe("BLOCKED");
 await destroySession();await createSession({id:owner.id,organizationId:org});
 const consentKey={organizationId_key:{organizationId:org,key:"procurement.reading-consent.v1"}};
 const consent=await tenant(()=>db.appSetting.findUniqueOrThrow({where:consentKey}));
 await tenant(()=>db.appSetting.update({where:consentKey,data:{value:"{}"}}));
 expect((await confirmResearch(ready.promotion.reviewedDigest)).status).toBe("BLOCKED");
 await tenant(()=>db.appSetting.update({where:consentKey,data:{value:consent.value}}));
 await tenant(()=>db.enquiryItem.update({where:{id:seeded.ids[0]},data:{inventoryCheckedAt:new Date()}}));
 expect((await confirmResearch(ready.promotion.reviewedDigest)).status).toBe("BLOCKED");
 await tenant(()=>db.enquiryItem.update({where:{id:seeded.ids[0]},data:{inventoryCheckedAt:null}}));
 await tenant(()=>saveSourcingPolicy({paused:true},{id:owner.id,label:"owner"}));
 expect((await confirmResearch(ready.promotion.reviewedDigest)).status).toBe("BLOCKED");
 await tenant(()=>saveSourcingPolicy({paused:false},{id:owner.id,label:"owner"}));
 expect((await confirmResearch(ready.promotion.reviewedDigest)).status).toBe("BLOCKED");
 await tenant(()=>db.enquiryItem.update({where:{id:seeded.ids[0]},data:{quantity:99999}}));
 expect((await confirmResearch(ready.promotion.reviewedDigest)).status).toBe("BLOCKED");
 await tenant(()=>db.enquiryItem.update({where:{id:seeded.ids[0]},data:{quantity:Number(proof![0].cells[2])}}));
 const final=await previewWorkbookRepairPage(id);if(final.status!=="COMMITTED"||final.promotion?.status!=="READY")throw Error("promotion fresh preview not ready");
 await tenant(async()=>{const supplier=await db.supplier.create({data:{organizationId:org,name:"Local catalogue only",status:"ACTIVE"}});await db.supplierProduct.create({data:{organizationId:org,supplierId:supplier.id,title:"Gate valve, globe valve, check valve, butterfly valve and ball valve capability"}});});
 expect(await confirmResearch(final.promotion.reviewedDigest)).toMatchObject({status:"PROMOTED",rowCount:19,sendAllowed:false});
 expect((await confirmResearch(final.promotion.reviewedDigest)).status).toBe("ALREADY_PROMOTED");
 const promotedActions:string[]=[];
 vi.stubGlobal("fetch",vi.fn(async(url:unknown,init?:RequestInit)=>{
  expect(String(url)).toBe("https://api.openai.com/v1/responses");const q=JSON.parse(String(init?.body));expect(q.model).toBe("gpt-6.2-sol");
  const f=JSON.parse(q.input.filter((x:{role?:string;content?:string})=>x.role==="user"&&x.content?.startsWith('{"task"')).at(-1).content);
  expect(f.facts.repairResearchOnly).toBe(true);
  const name=promotedActions.length?"request_research_supplier_candidates":"request_get_inventory_coverage";
  expect(q.tools.every((t:{name:string})=>t.name===name||t.name==="wait_for_case_event")).toBe(true);
  const args={caseEventId:f.events[0].id,caseSourceVersion:f.events[0].version,lineIds:f.facts.repairPromotionLineIds};
  promotedActions.push(name);return Response.json({id:"fixture-"+randomUUID(),model:q.model,status:"completed",output:[{type:"function_call",name,arguments:JSON.stringify(args),call_id:randomUUID()}],usage:{input_tokens:1,output_tokens:1}});
 }));
 expect((await tenant(()=>runNextJob("owner-research-fixture",{organizationId:org,types:["EXTRACT_ENQUIRY"]}))).outcome).toBe("completed");
 expect(promotedActions).toEqual(["request_get_inventory_coverage","request_research_supplier_candidates"]);
 expect((await rows()).map(r=>r.id)).toEqual(seeded.ids);
 expect((await rows()).every(r=>!!r.inventoryCheckedAt&&JSON.parse(r.matchedStockJson??"{}").coverage?.status==="UNKNOWN")).toBe(true);
 expect(await tenant(()=>db.backgroundJob.count({where:{organizationId:org,idempotencyKey:{startsWith:"workbook-research-promotion:"+id+":"}}}))).toBe(1);
 const receipt=await tenant(()=>db.sourcingEvent.findMany({where:{organizationId:org,enquiryId:id,type:"PRELIMINARY_CLARIFICATION_DRAFT"}}));expect(receipt).toHaveLength(1);
 const result=JSON.parse(receipt[0].payloadJson);expect(result).toMatchObject({sendAllowed:false,commercialUse:false,qualifiedRecipients:0,kind:"UNSENT_CATALOGUE_CLARIFICATION"});
 expect(result.lineIds.sort()).toEqual([...seeded.ids].sort());expect(result.groups.length).toBeGreaterThan(0);expect(result.groups.every((g:{lines:{confirmOrderUnit:boolean}[]})=>g.lines.every(l=>l.confirmOrderUnit))).toBe(true);
 expect(await tenant(()=>db.outboundMessage.count())).toBe(0);expect(await tenant(()=>db.supplierThread.count())).toBe(0);expect(await tenant(()=>db.customerQuotation.count())).toBe(0);expect(await tenant(()=>db.approval.count())).toBe(0);
 }finally{vi.unstubAllGlobals();vi.unstubAllEnvs();await destroySession();}
},150000);
