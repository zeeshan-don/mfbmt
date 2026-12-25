import {createHash,randomUUID} from "node:crypto";
import {expect,it,vi} from "vitest";
import {db,rawDb} from "../src/lib/db";
import {runWithTenant} from "../src/lib/tenant";
import {saveMailboxConnection} from "../src/lib/email/mailboxes";
import {syncEmailIntake} from "../src/lib/email/sync";
import {runNextJob} from "../src/lib/workflow/process";
import {enqueueJob} from "../src/lib/workflow/jobs";
import {nativeReadingPreview,provisionNativeReading} from "../src/lib/procurement/existingTenantIntakePolicy";
import {caseRequestSource} from "../src/lib/procurement/responsesAgent";
import {resolveDeterministicOfficePacket,verifiedPacketAmount} from "../src/lib/procurement/deterministicOfficePacket";
import {gateDescription,ogsBody,ogsSubject,ogsWorkbook,technicalPdf} from "./fixtures/ogs-procurement";
import {extractExcel} from "../src/lib/intake/documents-core";
import {readDemandTable} from "../src/lib/intake/procurementTable";
import {procurementReadiness,procurementSummary} from "../src/lib/workflow/procurementReadiness";
import {updateEnquiryItemValues} from "../src/lib/workflow/itemEdit";

it("independently verifies same-row quantity, rejects an ungrounded cache and leaves nonliteral inputs unknown",async()=>{
 const w=(await extractExcel(await ogsWorkbook())).tables![0],r=readDemandTable(w).rows;
 const physical=(n:number)=>w.workbook!.rows.find(x=>x.rowNumber===n)!;
 expect(verifiedPacketAmount(r[0],physical(3))).toEqual({quantity:6});expect(verifiedPacketAmount(r[1],physical(4))).toEqual({quantity:6});expect(verifiedPacketAmount(r[2],physical(5)).quantity).toBeNull();
 const ungrounded=structuredClone(r[1]);ungrounded.fields.quantity.formula="OtherSheet!D4";ungrounded.fields.quantity.value=6;expect(verifiedPacketAmount(ungrounded,physical(4)).quantity).toBeNull();
 const stale=structuredClone(r[1]);stale.fields.quantity.value=600;expect(verifiedPacketAmount(stale,physical(4))).toEqual({quantity:null,issue:"quantity_formula_conflict"});
});

async function fixture(check:(x:{id:string;org:string;sourceId:string;wake:()=>Promise<void>;files:Awaited<ReturnType<typeof db.attachment.findMany>>;actions:string[]})=>Promise<void>,preexisting=false){
 expect(new URL(process.env.DATABASE_URL!).hostname).toBe("127.0.0.1");expect(process.env.ARGUS_TRANSPORT).toBe("recording");expect(process.env.NODE_OPTIONS).toContain("integration-net-fence");
 const nonce=randomUUID(),org=(await rawDb.organization.create({data:{slug:"ogs-native-"+nonce,name:"Native OGS fixture",procurementProfile:"INDUSTRIAL"}})).id,sales="sales@"+nonce+".test",proc="proc@"+nonce+".test",buyer="buyer@"+nonce+".test",mid="<"+nonce+"@ogs.test>",now=Date.now();
 const files=[{name:"Fixture buyer valve requests.xlsx",mime:"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",bytes:await ogsWorkbook()},{name:"Piping and Pipeline Valves.pdf",mime:"application/pdf",bytes:await technicalPdf()}],digests=files.map(x=>createHash("sha256").update(x.bytes).digest("hex"));
 const unexpected:string[]=[],actions:string[]=[];
 for(const [k,v] of Object.entries({ARGUS_AGENT_FIRST_ENABLED:"1",ARGUS_RESPONSES_ENABLED:"1",ARGUS_RESPONSES_MODEL:"gpt-6.2-sol",ARGUS_RESPONSES_API_KEY:"fixture-only",ARGUS_RESPONSES_INPUT_USD_PER_M:"1",ARGUS_RESPONSES_OUTPUT_USD_PER_M:"2",ARGUS_RESPONSES_MAX_CALLS:"40",ARGUS_CASE_GOVERNOR_KEY:"fixture-governor",ARGUS_CASE_GOVERNOR_INPUT_USD_PER_M:"8",ARGUS_CASE_GOVERNOR_OUTPUT_USD_PER_M:"40"}))vi.stubEnv(k,v);
 const fetch=vi.spyOn(globalThis,"fetch").mockImplementation(async(input,init)=>{
  const u=new URL(String(input)),t=new Headers(init?.headers).get("authorization"),address=t==="Bearer ogs-sales"?sales:t==="Bearer ogs-proc"?proc:null;
  if(u.origin==="https://gmail.googleapis.com"&&address&&(init?.method??"GET")==="GET"){
   const p=u.pathname.replace(/^\/gmail\/v1\/users\/me\//,"");if(p==="profile")return Response.json({emailAddress:address,historyId:"107"});if(p==="messages")return Response.json({messages:address===sales?[{id:nonce}]:[]});if(p==="history")return Response.json({historyId:"107",history:[]});
   for(const [i,f] of files.entries())if(p===`messages/${nonce}/attachments/${i}`&&address===sales)return Response.json({size:f.bytes.length,data:f.bytes.toString("base64url")});
   if(p===`messages/${nonce}`&&address===sales)return Response.json({id:nonce,threadId:nonce,internalDate:String(now),labelIds:["INBOX"],payload:{mimeType:"multipart/mixed",headers:[{name:"From",value:buyer},{name:"To",value:sales},{name:"Subject",value:ogsSubject},{name:"Message-ID",value:mid},{name:"Authentication-Results",value:"fixture; dmarc=pass"}],parts:[{mimeType:"text/plain",body:{size:Buffer.byteLength(ogsBody),data:Buffer.from(ogsBody).toString("base64url")}},...files.map((f,i)=>({mimeType:f.mime,filename:f.name,body:{attachmentId:String(i),size:f.bytes.length}}))]}});
  }
  if(u.origin==="https://api.openai.com"&&u.pathname==="/v1/responses"){
   const q=JSON.parse(String(init?.body)),menu=q.tools.map((t:{name:string})=>t.name);
   const send=(name:string,args:unknown)=>{actions.push(name);return Response.json({id:"ogs-"+randomUUID(),model:q.model,status:"completed",output:[{type:"function_call",name,arguments:JSON.stringify(args),call_id:randomUUID()}],usage:{input_tokens:4,output_tokens:2}})};
   if(menu.includes("escalate_exception"))return send("escalate_exception",{code:"INSUFFICIENT_EVIDENCE"});
   expect(q.model).toBe("gpt-6.2-sol");const f=JSON.parse(q.input.filter((v:{role?:string;content?:string})=>v.role==="user"&&v.content?.startsWith('{"task"')).at(-1).content),e=f.events[0];
   const choose=(name:string,args:Record<string,unknown>={})=>{expect(menu).toContain("request_"+name);return send("request_"+name,{caseEventId:e.id,caseSourceVersion:e.version,...args});};
   const prior=q.input.filter((v:{type?:string})=>v.type==="function_call_output").map((v:{output:string})=>JSON.parse(v.output)),read=prior.find((v:{code:string})=>v.code==="CURRENT_REQUEST");
   if(!read&&menu.includes("request_read_request"))return choose("read_request");
   if(menu.includes("request_inspect_original_attachment")){const next=f.facts.originalInspections.find((a:{code:string;sha256:string})=>a.code==="UNINSPECTED"&&digests.includes(a.sha256));if(next)return choose("inspect_original_attachment",{attachmentId:next.id,sha256:next.sha256});}
   if(menu.includes("request_record_case_disposition"))return choose("record_case_disposition",{disposition:"DEMAND",sourceQuote:ogsBody.split("\n")[0]});
   const inspected=prior.find((v:{code:string})=>v.code==="ORIGINAL_CELL_EVIDENCE");
   if(menu.includes("request_save_extracted_demand")&&inspected?.rows?.length&&!prior.some((v:{code:string})=>v.code==="DEMAND_ROWS_STORED"))return choose("save_extracted_demand",{sourceId:inspected.attachmentId,sourceVersion:e.version,rows:inspected.rows.map((r:{sourceLine:number;cells:{text:string}[]})=>({sourceLine:r.sourceLine,description:r.cells[1].text,quantityText:r.cells[2].text,unitText:r.cells[3].text}))});
   const stored=read?.data?.demandDocument;
   if(menu.includes("request_save_extracted_demand")&&stored&&read.data.pendingSources?.some((p:{lines:number[]})=>p.lines.length)&&!prior.some((v:{code:string})=>v.code==="SOURCE_ROWS_PARTIALLY_BOUND")){
    const pending=read.data.pendingSources.flatMap((p:{lines:number[]})=>p.lines),rows=stored.rows.filter((r:{sourceLine:number})=>pending.includes(r.sourceLine));
    if(rows.length)return choose("save_extracted_demand",{sourceId:stored.id,sourceVersion:e.version,rows:rows.map((r:{sourceLine:number;description:string;quantityText:string;unitText:string})=>({sourceLine:r.sourceLine,description:r.description,quantityText:r.quantityText,unitText:r.unitText}))});
   }
   const unchecked=(f.facts.stockRows??[]).filter((l:{status:string})=>l.status==="UNCHECKED").map((l:{lineId:string})=>l.lineId);
   if(menu.includes("request_get_inventory_coverage")&&unchecked.length&&!prior.some((v:{ok:boolean})=>v.ok===false))return choose("get_inventory_coverage",{lineIds:unchecked.slice(0,20)});
   return send("wait_for_case_event",{dependencyId:"HOLD",wakeOn:"SAFETY_REVIEW"});
  }
  unexpected.push(u.origin+u.pathname);throw Error("Only authorized local original and planner fixture");
 });
 try{await runWithTenant({organizationId:org,source:"test"},async()=>{
  const owner=await db.user.create({data:{email:"owner@"+nonce+".test",name:"Fixture owner",passwordHash:"unused",role:"OWNER",isActive:true}});
  await db.contact.create({data:{email:buyer,kind:"CUSTOMER"}});await db.sourcingPolicy.create({data:{organizationId:org,commercialWorkflow:"OWNER_APPROVAL",outreachEnabled:false}});await db.appSetting.create({data:{key:"commercial.limits",value:JSON.stringify({monthlyAiBudgetAed:500,webSearchEnabled:false})}});
  for(const [role,address,token] of [["SALES",sales,"ogs-sales"],["PROCUREMENT",proc,"ogs-proc"]] as const)await saveMailboxConnection({role,provider:"GMAIL",address,status:"CONNECTED",config:{accountEmail:address,googleSubject:role+nonce,grantedScopes:["https://www.googleapis.com/auth/gmail.readonly"]},secrets:{ACCESS_TOKEN:token,EXPIRES_AT:String(now+3600000)}});
  const actor={id:owner.id,organizationId:org,role:"OWNER"},preview=await nativeReadingPreview(actor);expect(preview?.status).toBe("AUTHORIZE");expect(await provisionNativeReading(actor,preview!.stamp,true)).toBe("READY");
  expect(await syncEmailIntake({trigger:"poll"})).toMatchObject({processed:1,failed:0});expect((await runNextJob("ogs-ingress",{organizationId:org,types:["INGEST_MESSAGE"]})).outcome).toBe("completed");
  const m=await db.message.findFirstOrThrow({where:{externalMessageId:mid},include:{attachments:true}});expect(m.enquiryId).toBeTruthy();const id=m.enquiryId!;expect(m.attachments.map(a=>a.sha256).sort()).toEqual([...digests].sort());expect((await db.enquiry.findUniqueOrThrow({where:{id}})).publicRef).toMatch(/^CASE-/);
  const current=await caseRequestSource(db,org,{enquiryId:id,jobId:"",workerId:"",attempt:0});expect(current.data).toBeTruthy();
  if(!preexisting){const proof=await resolveDeterministicOfficePacket(org,id,current.data!);expect(proof?.office.rows.length,"exact native source proof before worker").toBe(19);}
  else await db.enquiryItem.create({data:{enquiryId:id,description:"Types of Valves",sourceRef:"Piping and Pipeline Valves.pdf page 1",quantity:316,unit:"l",extractedJson:JSON.stringify({description:"Types of Valves"})}});
  const result=await runNextJob("ogs-native",{organizationId:org,types:["EXTRACT_ENQUIRY"]});expect(["completed","parked"]).toContain(result.outcome);
  const wake=async()=>{await enqueueJob({type:"EXTRACT_ENQUIRY",payload:{enquiryId:id},idempotencyKey:"ogs-native-retry:"+randomUUID()});};
  await check({id,org,sourceId:m.id,wake,files:m.attachments,actions});expect(await db.supplierThread.count()).toBe(0);expect(await db.outboundMessage.count()).toBe(0);expect(await db.approval.count()).toBe(0);expect(unexpected).toEqual([]);
 });}finally{fetch.mockRestore();vi.unstubAllEnvs();}
}

it("binds original 19 OGS rows via new native Gmail, preserves evidence and genuine correction across retry and missing source",async()=>{
 await fixture(async({id,org,sourceId,wake,files,actions})=>{
  const mem=JSON.parse((await db.appSetting.findUniqueOrThrow({where:{organizationId_key:{organizationId:org,key:"procurement.case.v2:"+id}}})).value);
  let active=await db.enquiryItem.findMany({where:{enquiryId:id,retiredAt:null},orderBy:{lineNo:"asc"}});expect(active,JSON.stringify({actions,last:mem.last,history:mem.history})).toHaveLength(19);
  expect(mem.history).toEqual(expect.arrayContaining([expect.objectContaining({code:"ORIGINAL_VERIFIED_REFERENCE",ok:true}),expect.objectContaining({code:"TRIAGE_DEMAND",ok:true}),expect.objectContaining({code:"DEMAND_ROWS_STORED",ok:true})]));
  const first=active[0];expect(first).toMatchObject({description:gateDescription,quantity:6,unit:null,size:"4in",standard:"API 600"});
  expect(JSON.parse(first.extractedJson!).procurementEvidence).toMatchObject({quantity:6,rowNumber:3,quantityMethod:"calculated",fields:{quantity:{address:"H3",formula:"SUM(D3:F3)"}}});
  const evidence=JSON.parse(first.extractedJson!);
  expect(evidence.procurementEvidence.components.map((c:{address:string;cell?:{value:number}})=>[c.address,c.cell?.value])).toEqual([["D3",1],["E3",2],["F3",3]]);
  expect(evidence.procurementEvidence.fields.certification).toMatchObject({address:"G3",value:"MTC 3.2"});
  expect(evidence.technicalEvidence).toEqual(expect.arrayContaining([expect.objectContaining({field:"standard",page:2,decision:"stated"}),expect.objectContaining({field:"material",page:2,decision:"validated"})]));
  expect(evidence.technicalEvidence.every((x:{page:number})=>x.page===2)).toBe(true);
  expect(JSON.parse(active[1].extractedJson!).procurementEvidence.quantityMethod).toBe("formula_cache");
  expect(JSON.parse(active[2].extractedJson!).procurementIssues).toContain("quantity_formula_unresolved");
  expect(JSON.parse(active[18].extractedJson!).office.locator).toMatchObject({sheet:"Small bore",row:3});
  expect(mem.history).toEqual(expect.arrayContaining([expect.objectContaining({code:"INVENTORY_OBSERVED",ok:true})]));
  expect(active.every(r=>r.inventoryCheckedAt!==null)).toBe(true);
  expect(JSON.parse(active[1].extractedJson!).procurementIssues).toContain("technical_conflict:material");expect(active[2].quantity).toBeNull();expect(active[3].quantity).toBeNull();
  expect(procurementReadiness(first)).toMatchObject({canRequest:false,reasons:expect.arrayContaining(["missing:unit"])});expect(procurementReadiness(active[2]).reasons).toContain("missing:quantity");
  expect(procurementSummary(active)).toMatchObject({total:19,needsClarification:18,missingCritical:18,readyForRfq:1});expect(active[18]).toMatchObject({unit:"pcs",quantity:1.5});expect(procurementReadiness(active[18]).canRequest).toBe(true);
  expect(new Set(active.map(r=>r.sourceRef)).size).toBe(19);
  const enquiry=await db.enquiry.findUniqueOrThrow({where:{id}});expect(JSON.parse(enquiry.extractedJson!).customerContext).toMatchObject({projectName:"Air Cooler Upgrade",messageId:sourceId});expect(enquiry.responseDeadline?.toISOString().slice(0,10)).toBe("2027-01-20");expect(enquiry.deliveryDate?.toISOString().slice(0,10)).toBe("2027-02-15");
  const ids=active.map(r=>r.id);await updateEnquiryItemValues({itemId:first.id,values:{quantity:7,unit:"PCS"},confirm:true});await wake();await wake();await Promise.all([runNextJob("ogs-retry-a",{organizationId:org,types:["EXTRACT_ENQUIRY"]}),runNextJob("ogs-retry-b",{organizationId:org,types:["EXTRACT_ENQUIRY"]})]);
  active=await db.enquiryItem.findMany({where:{enquiryId:id,retiredAt:null},orderBy:{lineNo:"asc"}});expect(active.map(r=>r.id)).toEqual(ids);expect(active[0]).toMatchObject({quantity:7,unit:"pcs"});expect(JSON.parse(active[0].extractedJson!).procurementEvidence.quantity).toBe(6);expect(procurementReadiness(active[0]).canRequest).toBe(true);
  const sheet=files.find(a=>a.filename.endsWith(".xlsx"))!;await db.attachment.update({where:{id:sheet.id},data:{storagePath:"missing/"+randomUUID()+".xlsx"}});
  const invalid=await caseRequestSource(db,org,{enquiryId:id,jobId:"",workerId:"",attempt:0});expect(invalid.data&&await resolveDeterministicOfficePacket(org,id,invalid.data)).toBeNull();expect((await db.enquiryItem.findUniqueOrThrow({where:{id:first.id}})).quantity).toBe(7);
  await db.attachment.update({where:{id:sheet.id},data:{storagePath:sheet.storagePath}});const recovered=await caseRequestSource(db,org,{enquiryId:id,jobId:"",workerId:"",attempt:0});expect(recovered.data&&await resolveDeterministicOfficePacket(org,id,recovered.data)).toBeTruthy();expect(await db.enquiryItem.count({where:{enquiryId:id,retiredAt:null}})).toBe(19);
 });
},150000);
it("native refuses rather than adopts a preexisting active stale extraction candidate",async()=>{
 await fixture(async({id,actions})=>{expect(actions).toEqual([]);expect(await db.enquiryItem.findMany({where:{enquiryId:id}})).toEqual([expect.objectContaining({description:"Types of Valves",quantity:316,unit:"l",retiredAt:null})]);},true);
},120000);
