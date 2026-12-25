import {expect,it,vi} from "vitest";
import {readFileSync,writeFileSync} from "node:fs";
import {join} from "node:path";
import {createHash,randomUUID} from "node:crypto";
import ExcelJS from "exceljs";
import {db} from "../src/lib/db";
import {ingestInboundMessage,processInboundMessage} from "../src/lib/workflow/enquiry";
import {runNextJob} from "../src/lib/workflow/process";
import {deriveIntakePolicy} from "../src/lib/procurement/defaultIntakePolicy";
import {boundedBuyerWorkbook} from "../src/lib/procurement/buyerWorkbookCells";
import {reviewCaseWithGovernor} from "../src/lib/procurement/caseGovernor";
import {responsesTurn} from "../src/lib/procurement/responsesWire";
it.skipIf(process.env.ARGUS_INCIDENT_PAID_REPLAY!=="AUTHORIZED_075")("controlled one-time technical replay only via the budgeted local relay",async()=>{
 const dir=process.env.VALVE_RELAY_DIR!,nonce=process.env.ARGUS_RUN_NONCE!,port=process.env.ARGUS_RELAY_PORT!;
 expect(new URL(process.env.DATABASE_URL!).hostname).toBe("127.0.0.1");expect(process.env.ARGUS_TRANSPORT).toBe("recording");expect(process.env.NODE_OPTIONS).toContain("integration-net-fence");expect(nonce).toMatch(/^[a-f0-9]{32}$/);expect(port).toBe("58614");
 for(const [k,v] of Object.entries({ARGUS_RESPONSES_ENABLED:"1",ARGUS_RESPONSES_MODEL:"gpt-6.2-sol",ARGUS_RESPONSES_API_KEY:"fixture-only-sol",ARGUS_RESPONSES_REASONING:"low",ARGUS_RESPONSES_MAX_OUTPUT_TOKENS:process.env.ARGUS_WORKSHEET_POINTER_RETEST==="1"?"768":"2400",ARGUS_RESPONSES_TIMEOUT_MS:"60000",ARGUS_RESPONSES_INPUT_USD_PER_M:"2",ARGUS_RESPONSES_OUTPUT_USD_PER_M:"10",ARGUS_CASE_GOVERNOR_KEY:"fixture-only-astra",ARGUS_CASE_GOVERNOR_INPUT_USD_PER_M:"8",ARGUS_CASE_GOVERNOR_OUTPUT_USD_PER_M:"40",ARGUS_RESPONSES_MAX_TURNS:"8",ARGUS_RESPONSES_MAX_CALLS:"16",ARGUS_RESPONSES_PUBLIC_SEARCH:"0",WEB_SEARCH_PROVIDER:"none",EMAIL_INTAKE_PROVIDER:"none",TAVILY_API_KEY:"",AI_GOVERNOR_ENABLED:"false"}))vi.stubEnv(k,v);
 const postStock=process.env.ARGUS_POST_STOCK_CHECKPOINT==="1";let restore=postStock,restored=0,physical:number[]=[];
 const origFetch=globalThis.fetch;
 vi.stubGlobal("fetch",async(input:RequestInfo|URL,init?:RequestInit)=>{
  if(String(input)!=="https://api.openai.com/v1/responses"||init?.method!=="POST"||typeof init.body!=="string")throw Error("External traffic is denied in this recording replay");
  if(restore){
   const path=["read_request","inspect_original_attachment","record_case_disposition","save_extracted_demand","get_inventory_coverage","schedule_warehouse_recheck"],action=path[restored];if(!action)throw Error("UNEXPECTED_CHECKPOINT_SEED_CALL");
   const req=JSON.parse(init.body);const frame=JSON.parse(req.input.filter((v:{role?:string;content?:string})=>v.role==="user"&&v.content?.startsWith('{"task"')).at(-1).content),a=frame.facts.originalInspections[0];
   const name="request_"+action;expect(req.tools.some((t:{name:string})=>t.name===name)).toBe(true);
   const args:Record<string,unknown>={caseEventId:frame.events[0].id,caseSourceVersion:frame.events[0].version};
   if(action==="inspect_original_attachment")Object.assign(args,{attachmentId:a.id,sha256:a.sha256});
   if(action==="record_case_disposition")Object.assign(args,{disposition:"DEMAND",sourceQuote:"Please quote the following"});
   if(action==="save_extracted_demand")Object.assign(args,{sourceId:a.id,worksheetRows:physical});
   if(action==="get_inventory_coverage")Object.assign(args,{lineIds:frame.facts.stockRows.map((l:{lineId:string})=>l.lineId)});
   restored++;return Response.json({id:"local_restore_"+restored,model:req.model,status:"completed",output:[{type:"function_call",name,arguments:JSON.stringify(args),call_id:"restore_"+restored}],usage:{input_tokens:1,output_tokens:1}});
  }
  return origFetch("http://127.0.0.1:"+port+"/v1/responses",{method:"POST",headers:{authorization:"Bearer "+nonce,"content-type":"application/json"},body:init.body,redirect:"error",signal:AbortSignal.timeout(65000)});
 });
 const raw=readFileSync(process.env.ARGUS_VERIFIED_SAMPLE_XLSX!),approved=await boundedBuyerWorkbook(raw);
 expect(createHash("sha256").update(raw).digest("hex")).toBe(process.env.ARGUS_VERIFIED_SAMPLE_SHA);expect(approved).toHaveLength(19);
 // Reconstruct a fresh neutral, contacts-free table. Never upload the original ZIP, filenames,
 // message headers, identities, hidden quantity columns, case ID, row IDs or buyer references.
 const b=new ExcelJS.Workbook(),s=b.addWorksheet("Items");s.addRow(["Sr. No.","Description","Final Qty"]);
 // A fresh, separately reviewed digest of the de-identified technical projection is required;
 // an original-file receipt or a generic denylist is not permission to disclose arbitrary cells.
 const projectionDigest=createHash("sha256").update(JSON.stringify(approved!.map(r=>[r.cells[0],r.cells[1],r.cells[2]]))).digest("hex");
 expect(process.env.ARGUS_APPROVED_TECHNICAL_PROJECTION_SHA).toMatch(/^[a-f0-9]{64}$/);
 expect(projectionDigest).toBe(process.env.ARGUS_APPROVED_TECHNICAL_PROJECTION_SHA);
 for(const r of approved!){expect(r.cells[1]).not.toMatch(/@|https?:|\b(?:ENQ-|TEL(?:EPHONE)?|EMAIL|BUYER CONTACT|SHIP TO)\b/i);s.addRow([Number(r.cells[0]),r.cells[1],Number(r.cells[2])]);}
 const projected=Buffer.from(await b.xlsx.writeBuffer()),projectedProof=await boundedBuyerWorkbook(projected);expect(projectedProof).toHaveLength(19);expect(projectedProof!.every((r,i)=>r.cells[1]===approved![i].cells[1]&&r.cells[2]===approved![i].cells[2]&&r.cells[3]==="")).toBe(true);
 physical=projectedProof!.map(r=>r.locator.row);
 const srcHash=createHash("sha256").update(projected).digest("hex");const stageNotes:Record<string,unknown>={technicalRows:19,unitsStated:0,sanitizedWorkbookBytes:projected.length};
 const sourceOp=approved!.filter(r=>/\bLEVER OP\./i.test(r.originalDescription)).length;expect(sourceOp).toBe(3);
 const org="org_mfbmt",sales="sales@controlled.invalid",proc="proc@controlled.invalid";
 let outcome="",enquiryId="";try{
 // Re-evaluate the observed legacy source/normalized-operation discrepancy independently. No raw document or new commercial authority reaches Astra.
 const entity="l"+srcHash.slice(0,16),ids=["o"+srcHash.slice(0,16),"o"+srcHash.slice(16,32)], action="a"+srcHash.slice(0,16);
 const observations=[{id:ids[0],entity,sourceVersion:srcHash,kind:"REQUEST" as const,field:"STATUS" as const,value:"VERIFIED",revision:1},{id:ids[1],entity,sourceVersion:srcHash,kind:"EXTRACTION" as const,field:"STATUS" as const,value:"INCOMPLETE",revision:1}];
 if(process.env.ARGUS_WORKSHEET_POINTER_RETEST!=="1")stageNotes.governor=await reviewCaseWithGovernor({trigger:"SOURCE_CONTRADICTION",evidenceCodes:["SOURCE_CONTRADICTION"],snapshotVersion:srcHash,observations,candidates:[{id:action,code:"RECHECK_SOURCE",snapshotVersion:srcHash,observationIds:ids}],turn:(inputs,tools)=>responsesTurn({purpose:"case_governor",key:"fixture-only-astra",model:"gpt-6.3-astra",effort:"low",maxOutput:384,timeoutMs:60000,inputRate:8,outputRate:40},inputs,tools)});
 await db.sourcingPolicy.upsert({where:{organizationId:org},create:{organizationId:org,outreachEnabled:true,commercialWorkflow:"OWNER_APPROVAL",sourcingMode:"LEGACY_ENQUIRY"},update:{outreachEnabled:true,commercialWorkflow:"OWNER_APPROVAL",sourcingMode:"LEGACY_ENQUIRY"}});
 const policy=deriveIntakePolicy({sales,procurement:proc,whatsapp:null,caseCalls:postStock?6:16,monthlyAed:50,research:false,outreach:true})!;await db.appSetting.create({data:{organizationId:org,key:"procurement.agent.v1",value:JSON.stringify(policy)}});
 const conn=await db.mailboxConnection.create({data:{provider:"GMAIL",role:"SALES",status:"CONNECTED",address:sales}});const supplier=await db.supplier.create({data:{organizationId:org,name:"Controlled catalogue",status:"ACTIVE"}});await db.supplierProduct.create({data:{organizationId:org,supplierId:supplier.id,title:"Gate valve, globe valve, check valve, butterfly valve and ball valve capability"}});
 const msg=await ingestInboundMessage({channel:"EMAIL",externalMessageId:randomUUID(),from:"buyer@controlled.invalid",to:sales,subject:"Please quote the following",body:"",nativeSalesOrigin:{provider:"GMAIL",address:sales,connectionId:conn.id},attachments:[{filename:"items.xlsx",buffer:projected}]});
 const joined=await processInboundMessage(msg.messageId);expect(joined.outcome).toBe("neutral_case_created");enquiryId=joined.enquiryId!;
 if(postStock){
  const seed=await runNextJob("local-checkpoint-restore",{organizationId:org,types:["EXTRACT_ENQUIRY"]});
  expect(seed.outcome).toBe("completed");expect(restored).toBe(6);
  const key="procurement.case.v2:"+enquiryId;const mem=JSON.parse((await db.appSetting.findFirstOrThrow({where:{organizationId:org,key}})).value);
  expect(mem.held).not.toBe(true);expect(mem.claim).toBeFalsy();expect(mem.history.at(-1).code).toBe("WAREHOUSE_RECHECK_SCHEDULED");
  const rows=await db.enquiryItem.findMany({where:{organizationId:org,enquiryId},orderBy:{lineNo:"asc"}});
  expect(rows).toHaveLength(19);expect(rows.every((r,i)=>r.description===projectedProof![i].cells[1]&&r.quantity===Number(projectedProof![i].cells[2])&&r.unit===null&&JSON.parse(r.matchedStockJson!).coverage.status==="UNKNOWN")).toBe(true);
  stageNotes.checkpoint="RECONSTRUCTED_EQUIVALENT_NOT_ORIGINAL_DB";stageNotes.fixtureCalls=restored;restore=false;
  await db.appSetting.update({where:{organizationId_key:{organizationId:org,key:"procurement.agent.v1"}},data:{value:JSON.stringify({...policy,agentFirst:{...policy.agentFirst,maxCalls:7}})}});
  const {enqueueJob}=await import("../src/lib/workflow/jobs");await enqueueJob({type:"EXTRACT_ENQUIRY",payload:{enquiryId},idempotencyKey:"local-diagnostic-post-stock:"+enquiryId});
 }
 for(let i=0;i<(postStock?1:3);i++){const run=await runNextJob("controlled-incident",{organizationId:org,types:["EXTRACT_ENQUIRY"]});outcome=run.outcome;const state=await db.appSetting.findFirst({where:{organizationId:org,key:"procurement.case.v2:"+enquiryId}});if(!state)break;const mem=JSON.parse(state.value);if(outcome!=="completed"||!["TURN_LIMIT","CASE_SNAPSHOT_SUPERSEDED"].includes(mem.last))break;await new Promise(ok=>setTimeout(ok,1200));}
 }catch(e){stageNotes.error=e instanceof Error?e.message.slice(0,100):"held";}
 finally{
  if(enquiryId){const state=await db.appSetting.findFirst({where:{organizationId:org,key:"procurement.case.v2:"+enquiryId}}),mem=state?JSON.parse(state.value):{};const persisted=await db.enquiryItem.findMany({where:{organizationId:org,enquiryId},select:{lineNo:true,description:true,quantity:true,unit:true,matchedStockJson:true}});Object.assign(stageNotes,{nativeOutcome:outcome,caseState:mem.last,rowsSaved:persisted.length,rowsExact:persisted.filter(l=>{const ref=approved![l.lineNo-1];return ref&&ref.cells[1]===l.description&&Number(ref.cells[2])===l.quantity&&l.unit===null}).length,unknownStock:persisted.filter(l=>l.matchedStockJson&&JSON.parse(l.matchedStockJson).coverage?.status==="UNKNOWN").length,toolHistory:(mem.history??[]).map((h:{action:string;code:string;ok:boolean})=>({action:h.action,code:h.code,ok:h.ok})),outbound:await db.outboundMessage.count({where:{organizationId:org}}),approvals:await db.approval.count({where:{organizationId:org}})});}
  if(postStock&&enquiryId){
   const mem=JSON.parse((await db.appSetting.findFirstOrThrow({where:{organizationId:org,key:"procurement.case.v2:"+enquiryId}})).value);
   const rr=mem.history.slice(restored).find((h:{code:string})=>h.code==="PRELIMINARY_RESEARCH_ONLY");
   if(rr?.targetLines?.length){const inventory=await db.enquiryItem.findMany({where:{organizationId:org,enquiryId,id:{in:rr.targetLines}},select:{id:true,description:true,quantity:true,unit:true}});const {preliminarySupplierResearch}=await import("../src/lib/procurement/preliminarySupplierResearch");const observed=await db.$transaction(tx=>preliminarySupplierResearch(tx,org,inventory));stageNotes.recomputedLocalGroups={lineCount:inventory.length,groups:observed.groupedClarificationDrafts.length,unmatched:observed.unmatchedLineIds.length,sendAllowed:observed.sendAllowed};}
  }
  writeFileSync(join(dir,"case-receipt.json"),JSON.stringify(stageNotes,null,2),{flag:"wx"});vi.unstubAllGlobals();vi.unstubAllEnvs();
 }
 expect(stageNotes.outbound??0).toBe(0);if(process.env.ARGUS_WORKSHEET_POINTER_RETEST==="1"){expect(stageNotes.rowsExact,"verify success separately from spend").toBe(19);expect(stageNotes.unknownStock).toBe(19);}
},420000);
