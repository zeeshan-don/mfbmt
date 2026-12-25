import {readFileSync} from "node:fs";
import {createHash,randomUUID} from "node:crypto";
import ExcelJS from "exceljs";
import {expect,it,vi} from "vitest";
import {db,rawDb} from "../src/lib/db";
import {runWithTenant} from "../src/lib/tenant";
import {encryptSecret} from "../src/lib/crypto";
import {procurementUnit} from "../src/lib/catalog/procurementUnits";
import {boundedBuyerWorkbook} from "../src/lib/procurement/buyerWorkbookCells";
import {exactStoredWorkbookQuantities} from "../src/lib/procurement/workbookQuantityProof";
import {caseRequestSource} from "../src/lib/procurement/responsesAgent";
import {approvedOfficeDemand} from "../src/lib/procurement/responsesDemandOffice";
import {saveBodyDemand} from "../src/lib/procurement/responsesDemand";
import {nativeReadingPreview,provisionNativeReading,pausedSalesReadingPreview,provisionPausedSalesReading} from "../src/lib/procurement/existingTenantIntakePolicy";
import {ingestInboundMessage,processInboundMessage} from "../src/lib/workflow/enquiry";
import {runNextJob} from "../src/lib/workflow/process";

async function runFortySeven(bytes:Buffer){
 expect(new URL(process.env.DATABASE_URL!).hostname).toBe("127.0.0.1");
 expect(process.env.ARGUS_TRANSPORT).toBe("recording");expect(process.env.NODE_OPTIONS).toContain("integration-net-fence");
 const proof=await boundedBuyerWorkbook(bytes);expect(proof).toHaveLength(47);expect(proof!.every(r=>!!procurementUnit(r.cells[3]))).toBe(true);
 const org=(await rawDb.organization.create({data:{slug:"physical-47-"+randomUUID(),name:"Local workbook rehearsal"}})).id;
 const tenant=<T>(fn:()=>Promise<T>)=>runWithTenant({organizationId:org,source:"test"},fn);
 const owner=await tenant(()=>db.user.create({data:{organizationId:org,role:"OWNER",name:"Fixture",email:randomUUID()+"@fixture.invalid",passwordHash:"fixture",isActive:true}}));
 const actor={id:owner.id,organizationId:org,role:"OWNER"},sales="sales@fixture.invalid",pause=new Date("2025-01-01T00:00:00Z");
 const con=await tenant(()=>db.mailboxConnection.create({data:{organizationId:org,provider:"GMAIL",role:"SALES",status:"CONNECTED",address:sales,configJson:JSON.stringify({accountEmail:sales,googleSubject:"forty-seven-fixture",grantedScopes:["https://www.googleapis.com/auth/gmail.readonly"],sendingEnabled:false}),secretsJson:JSON.stringify({REFRESH_TOKEN:encryptSecret("fixture-only")})}}));
 await tenant(()=>db.sourcingPolicy.create({data:{organizationId:org,pausedAt:pause,commercialWorkflow:"OWNER_APPROVAL",sourcingMode:"LEGACY_ENQUIRY",outreachEnabled:false}}));
 const consent=await nativeReadingPreview(actor);expect(consent?.status).toBe("AUTHORIZE");expect(await provisionNativeReading(actor,consent!.stamp,true)).toBe("READY");
 const paused=await pausedSalesReadingPreview(actor);expect(paused).not.toBeNull();expect(await provisionPausedSalesReading(actor,paused!.stamp,true)).toBe("READY");
 const cover="Dear sir, please quote the following items at your best price";
 const input=await tenant(()=>ingestInboundMessage({channel:"EMAIL",externalMessageId:randomUUID(),from:"first-buyer@fixture.invalid",to:sales,subject:"RFQ for materials",body:cover,nativeSalesOrigin:{provider:"GMAIL",address:sales,connectionId:con.id},attachments:[{filename:"request-material.xlsx",buffer:bytes}]}));
 const outcome=await tenant(()=>processInboundMessage(input.messageId));expect(outcome.outcome).toBe("neutral_case_created");const id=outcome.enquiryId!;
 const items=()=>tenant(()=>db.enquiryItem.findMany({where:{organizationId:org,enquiryId:id},orderBy:{lineNo:"asc"}}));
 const allowed=["request_read_request","request_inspect_original_attachment","request_record_case_disposition","request_save_extracted_demand","wait_for_case_event"];
 let firstTurns=0;const firstLog:string[]=[],secondLog:string[]=[];
 const provider=(fresh:boolean)=>vi.fn(async(url:unknown,init?:RequestInit)=>{
  expect(String(url)).toBe("https://api.openai.com/v1/responses");const q=JSON.parse(String(init?.body));expect(q.model).toBe("gpt-6.2-sol");
  expect(q.tools.every((t:{name:string})=>allowed.includes(t.name))).toBe(true);
  const f=JSON.parse(q.input.filter((v:{role?:string;content?:string})=>v.role==="user"&&v.content?.startsWith('{"task"')).at(-1).content);
  expect(f.facts.pausedIntake).toBe(true);
  const args:Record<string,unknown>={caseEventId:f.events[0].id,caseSourceVersion:f.events[0].version},a=f.facts.originalInspections[0];
  const action=fresh?"request_save_extracted_demand":allowed[Math.min(firstTurns++,3)];
  expect(q.tools.some((t:{name:string})=>t.name===action)).toBe(true);
  if(action==="request_inspect_original_attachment")Object.assign(args,{attachmentId:a.id,sha256:a.sha256});
  if(action==="request_record_case_disposition")Object.assign(args,{disposition:"DEMAND",sourceQuote:cover});
  if(action==="request_save_extracted_demand"){
   const props=q.tools.find((x:{name:string})=>x.name===action).parameters.properties;
   expect(props.worksheetRows).toBeTruthy();expect(props.sourceId.enum).toEqual([a.id]);
   const prior=await items();const group=proof!.slice(prior.length,prior.length+6);
   expect(group.length).toBeGreaterThan(0);
   Object.assign(args,{sourceId:a.id,worksheetRows:group.map(r=>r.locator.row)});
  }
  (fresh?secondLog:firstLog).push(action);return Response.json({id:"fixture-"+randomUUID(),model:q.model,status:"completed",output:[{type:"function_call",name:action,arguments:JSON.stringify(args),call_id:randomUUID()}],usage:{input_tokens:1,output_tokens:1}});
 });
 try{
  for(const [k,v] of Object.entries({ARGUS_AGENT_FIRST_ENABLED:"1",ARGUS_RESPONSES_ENABLED:"1",ARGUS_RESPONSES_MODEL:"gpt-6.2-sol",ARGUS_RESPONSES_API_KEY:"fixture-only",ARGUS_RESPONSES_INPUT_USD_PER_M:"2",ARGUS_RESPONSES_OUTPUT_USD_PER_M:"10",ARGUS_RESPONSES_MAX_CALLS:"24",ARGUS_CASE_GOVERNOR_KEY:"fixture-only",ARGUS_CASE_GOVERNOR_INPUT_USD_PER_M:"8",ARGUS_CASE_GOVERNOR_OUTPUT_USD_PER_M:"40"}))vi.stubEnv(k,v);
  vi.stubGlobal("fetch",provider(false));
  const first=await tenant(()=>runNextJob("fixture-first-worker",{organizationId:org,types:["EXTRACT_ENQUIRY"]}));
  expect(first.outcome).toBe("completed");expect(firstLog).toHaveLength(10);
  const partial=await items();expect(partial).toHaveLength(42);
  const prior=partial.map(r=>r.id);
  const continuation=await tenant(()=>db.backgroundJob.findFirstOrThrow({where:{organizationId:org,idempotencyKey:{startsWith:"case-continuation:"+id+":"},status:"QUEUED"}}));
  // Advance ONLY the local fixture clock/queue delay; discard the old worker's
  // provider session and use a fresh lease, rebuilding exact demand from storage.
  await tenant(()=>db.backgroundJob.update({where:{id:continuation.id},data:{runAfter:new Date(Date.now()-1000)}}));
  vi.stubGlobal("fetch",provider(true));
  const second=await tenant(()=>runNextJob("fixture-restarted-worker",{organizationId:org,types:["EXTRACT_ENQUIRY"]}));
  expect(second).toMatchObject({outcome:"completed",jobId:continuation.id});
  expect(secondLog).toEqual(["request_save_extracted_demand"]);
  const final=await items();expect(final).toHaveLength(47);expect(final.slice(0,42).map(r=>r.id)).toEqual(prior);
  const exact=await tenant(()=>db.$transaction(tx=>exactStoredWorkbookQuantities(tx,org,id,final.map(r=>r.id))));
  for(const [i,r] of final.entries()){
   const p=proof![i],ex=JSON.parse(r.extractedJson!);
   expect([r.description,r.unit]).toEqual([p.cells[1],procurementUnit(p.cells[3])]);expect(exact.get(r.id),"Physical row "+p.locator.row+" exact stored quantity").toBe(Number(p.cells[2]));
   expect(ex.office).toMatchObject({locator:p.locator,rowDigest:p.digest,sourceQuantityText:p.sourceQuantityText});expect(ex.quantityText).toBe(p.cells[2]);expect(r.inventoryCheckedAt).toBeNull();
  }
  expect(new Set(final.map(r=>r.sourceKey)).size).toBe(47);
  // Re-select the exact three affected physical positions using the same
  // verified source and scope. Existing ids must be returned, never recreated.
  const again=await tenant(async()=>{
   const j={enquiryId:id,jobId:"",workerId:"",attempt:0};
   const src=(await db.$transaction(tx=>caseRequestSource(tx,org,j))).data!;
   const office=await approvedOfficeDemand(org,id,src,true);
   expect(office?.rows.length).toBe(47);
   return db.$transaction(tx=>saveBodyDemand(tx,org,id,src,{sourceId:office!.id,worksheetRows:proof!.slice(11,14).map(r=>r.locator.row)},null,office));
  });
  expect(again.ok).toBe(true);expect(again.recordIds).toEqual(final.slice(11,14).map(r=>r.id));
  const state=await tenant(()=>db.appSetting.findFirstOrThrow({where:{organizationId:org,key:"procurement.case.v2:"+id}}));expect(JSON.parse(state.value).last).toBe("INTAKE_READ_ONLY_COMPLETE");
  expect(await tenant(()=>db.sourcingPolicy.findUniqueOrThrow({where:{organizationId:org}}))).toMatchObject({pausedAt:pause,outreachEnabled:false});
  expect(await tenant(()=>Promise.all([db.outboundMessage.count(),db.supplierThread.count(),db.customerQuotation.count(),db.approval.count(),db.stockReservation.count()]))).toEqual([0,0,0,0,0]);
  expect((await tenant(()=>processInboundMessage(input.messageId))).enquiryId??id).toBe(id);
  expect((await items()).map(r=>r.id)).toEqual(final.map(r=>r.id));
 }finally{vi.unstubAllGlobals();vi.unstubAllEnvs();}
}
it("native worker restores all 47 physical rows after fresh continuation lease from a generic verified sole workbook",async()=>{
 const b=new ExcelJS.Workbook(),s=b.addWorksheet("Items");
 s.addRow(["Line","Description","End1Size","End2Size","Required Qty","Unit",null,"Unit Price","Total","Vendor Remarks"]);
 for(let i=1;i<=47;i++)s.addRow([i===1?1:{formula:"A"+i+"+1",result:i},"Fixture reducing fitting "+i,i+2,i+1,i*5,"PCS"]);
 await runFortySeven(Buffer.from(await b.xlsx.writeBuffer()));
},150000);
it.skipIf(!process.env.ARGUS_SS_WORKBOOK_PATH)("byte-identical authorized 47-line original persists exactly across a fresh native worker lease",async()=>{
 const b=readFileSync(process.env.ARGUS_SS_WORKBOOK_PATH!);
 expect(createHash("sha256").update(b).digest("hex")).toBe(process.env.ARGUS_SS_WORKBOOK_SHA);
 await runFortySeven(b);
},150000);
