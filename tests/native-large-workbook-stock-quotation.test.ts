import {expect,it,vi} from "vitest";
import {createHash,randomUUID} from "node:crypto";
import ExcelJS from "exceljs";
import {db,rawDb} from "../src/lib/db";
import {runWithTenant} from "../src/lib/tenant";
import {saveMailboxConnection} from "../src/lib/email/mailboxes";
import {deriveIntakePolicy} from "../src/lib/procurement/defaultIntakePolicy";
import {ingestInboundMessage,processInboundMessage} from "../src/lib/workflow/enquiry";
import {runNextJob} from "../src/lib/workflow/process";
import {readProcurementProgress} from "../src/lib/procurement/ownerProgress";
import {caseRequestSource} from "../src/lib/procurement/responsesAgent";
import {approvedOfficeDemand} from "../src/lib/procurement/responsesDemandOffice";
import {sourceWorklist} from "../src/lib/procurement/responsesDemand";
import {importInventory,guessMapping} from "../src/lib/inventory/import";
import {stockQuoteBlock} from "../src/lib/procurement/stockDraftEvidence";
import {verifiedAttachmentOnlyStockSource,requiresStandaloneWorkbookStockProof} from "../src/lib/procurement/attachmentStockSource";
import {boundedBuyerWorkbook} from "../src/lib/procurement/buyerWorkbookCells";
import {approveAndSendApproval} from "../src/lib/workflow/approvals";
import {getRecordedTransportMessages,resetRecordedTransportMessages} from "../src/lib/unattended/transport";
import {saveAttachmentForOrganization} from "../src/lib/storage";
import {revokeNativeCommercialConsent,nativeCommercialConsentKey} from "../src/lib/procurement/nativeCommercialConsent";
import {calculateCoveredStockPlan} from "../src/lib/procurement/responsesStockCost";

const neutralCover="Dear sir, please quote the following items at your best price";
const xlsx="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const demand=Array.from({length:47},(_,i)=>({description:`M${i+8} flat washer DIN 125 A zinc-plated steel`,qty:i+1,unit:"PCS",sku:`CTRL-WASHER-${i+8}`}));
async function workbook(kind:"valid"|"unit-missing"|"quantity-formula"|"hidden-row"){
 const book=new ExcelJS.Workbook(),sheet=book.addWorksheet("Requested items");
 sheet.addRow(["Line","Product description","Quantity","Unit"]);
 for(const [i,r] of demand.entries())sheet.addRow([i===0?1:{formula:`A${i+1}+1`,result:i+1},r.description,r.qty,r.unit]);
 if(kind==="unit-missing")sheet.getCell("D48").value=null;
 if(kind==="quantity-formula")sheet.getCell("C48").value={formula:"C47+1",result:47};
 if(kind==="hidden-row")sheet.getRow(48).hidden=true;
 return Buffer.from(await book.xlsx.writeBuffer());
}
it("only standalone workbook covers enter the exact original gate; hidden/unsupported formula schedules are not admissible",async()=>{
 expect(requiresStandaloneWorkbookStockProof("",null,[])).toBe(true);
 expect(requiresStandaloneWorkbookStockProof(neutralCover,"RFQ for materials",[{mimeType:xlsx}])).toBe(true);
 expect(requiresStandaloneWorkbookStockProof("Please quote all items in the attached workbook",null,[{mimeType:xlsx}])).toBe(true);
 expect(requiresStandaloneWorkbookStockProof("Please quote 1 M8 flat washer 10 PCS",null,[{mimeType:xlsx}])).toBe(false);
 expect(await boundedBuyerWorkbook(await workbook("quantity-formula"))).toBeNull();
 expect(await boundedBuyerWorkbook(await workbook("hidden-row"))).toBeNull();
 const missing=await boundedBuyerWorkbook(await workbook("unit-missing"));expect(missing).toHaveLength(47);expect(missing?.at(-1)?.cells[3]).toBe("");
});

it.each(["empty body","neutral cover","interleaved restart"] as const)("47 native source rows bind full stock plan and one owner-approved quote: %s",async(mode)=>{
 expect(new URL(process.env.DATABASE_URL!).hostname).toBe("127.0.0.1");expect(process.env.ARGUS_TRANSPORT).toBe("recording");expect(process.env.NODE_OPTIONS).toContain("integration-net-fence");
 const org=(await rawDb.organization.create({data:{name:"Large stock recording fixture",slug:"attached-large-stock-"+randomUUID(),defaultCurrency:"AED",taxEnabled:false,taxRatePct:0,minMarginPct:0}})).id;
 const sales="sales@large-stock-fixture.invalid",buyer="buyer@large-stock-fixture.invalid",subject=mode==="empty body"?"Please quote attached workbook":"RFQ for materials",body=mode==="empty body"?"":neutralCover;
 const bytes=await workbook("valid"),proof=await boundedBuyerWorkbook(bytes);expect(proof).toHaveLength(47);
 const interleaved=mode==="interleaved restart";
 const operations=interleaved?["save_extracted_demand",...Array(3).fill("get_inventory_coverage"),"save_extracted_demand",...Array(2).fill("get_inventory_coverage"),"save_extracted_demand","get_inventory_coverage"]:[...Array(3).fill("save_extracted_demand"),...Array(3).fill("get_inventory_coverage")];
 const steps=["read_request","inspect_original_attachment","record_case_disposition",...operations,"calculate_commercial_plan","prepare_customer_quotation","wait"],calls:string[]=[];
 const coverageCounts:number[]=[];
 let sourceVersion="",sourceId="",caseId="",offset=0,freshDigestUsed=false;
 for(const [k,v] of Object.entries({ARGUS_RESPONSES_ENABLED:"1",ARGUS_AGENT_FIRST_ENABLED:"1",ARGUS_RESPONSES_MODEL:"gpt-6.2-sol",ARGUS_RESPONSES_API_KEY:"fixture-only",ARGUS_RESPONSES_INPUT_USD_PER_M:"2",ARGUS_RESPONSES_OUTPUT_USD_PER_M:"10",ARGUS_RESPONSES_MAX_TURNS:"16",ARGUS_RESPONSES_MAX_CALLS:"24",ARGUS_RESPONSES_PUBLIC_SEARCH:"0",WEB_SEARCH_PROVIDER:"none"}))vi.stubEnv(k,v);
 vi.stubGlobal("fetch",async(input:RequestInfo|URL,init?:RequestInit)=>{
  try{
  const url=new URL(typeof input==="string"||input instanceof URL?input.toString():input.url);if(url.href!=="https://api.openai.com/v1/responses"||init?.method!=="POST")throw Error("Only the recorded model adapter is permitted.");
  const q=JSON.parse(String(init.body));expect(q.model).toBe("gpt-6.2-sol");
  const frame=JSON.parse(q.input.filter((v:{role?:string;content?:string})=>v.role==="user"&&v.content?.startsWith('{"task"')).at(-1).content),e=frame.events[0],next=steps[calls.length],name=next==="wait"?"wait_for_case_event":"request_"+next;
  sourceVersion=e.version;sourceId=e.id;
  if(interleaved&&offset>0){expect(frame.facts.remainingSourceRows).toBe(47-offset);expect((await readProcurementProgress(org,caseId))?.pendingSourceLines).toBe(47-offset);if(offset<47){expect(q.tools.some((t:{name:string})=>["request_calculate_commercial_plan","request_prepare_customer_quotation","request_research_supplier_candidates","request_prepare_and_queue_rfq"].includes(t.name))).toBe(false);}}
  expect(q.tools.some((t:{name:string})=>t.name===name),JSON.stringify({next,tools:q.tools.map((x:{name:string})=>x.name)})).toBe(true);
  const args:Record<string,unknown>=next==="wait"?(()=>{const dependency=frame.waitDependencies.find((d:{wakeOn:string})=>d.wakeOn==="OWNER_DECISION_RECORDED");expect(dependency).toBeTruthy();return {dependencyId:dependency.dependencyId,wakeOn:dependency.wakeOn};})():{caseEventId:e.id,caseSourceVersion:e.version},att=frame.facts.originalInspections[0];
  if(next==="inspect_original_attachment")Object.assign(args,{attachmentId:att.id,sha256:att.sha256});
  if(next==="record_case_disposition")Object.assign(args,{disposition:"DEMAND",sourceQuote:body||subject});
  if(next==="save_extracted_demand"){const batch=proof!.slice(offset,offset+20);offset+=batch.length;Object.assign(args,{sourceId:att.id,worksheetRows:batch.map(r=>r.locator.row)});}
  if(next==="get_inventory_coverage"){const pending=frame.facts.stockRows.filter((r:{status:string})=>r.status==="UNCHECKED");expect(pending.length).toBeGreaterThan(0);const limit=interleaved?offset===20?7:offset===40?10:7:20;const batch=pending.slice(0,limit);coverageCounts.push(batch.length);Object.assign(args,{lineIds:batch.map((r:{lineId:string})=>r.lineId)});}
  if(next==="calculate_commercial_plan"){expect(frame.facts.stockRows).toHaveLength(47);expect(frame.facts.stockRows.every((r:{status:string})=>r.status==="CONFIRMED_COVERED")).toBe(true);Object.assign(args,{lineIds:frame.facts.stockRows.map((r:{lineId:string})=>r.lineId)});}
  if(next==="prepare_customer_quotation"){
   const offered=q.tools.find((x:{name:string})=>x.name===name).parameters.properties.planDigest.enum;expect(offered).toHaveLength(1);expect(offered[0]).toMatch(/^[a-f0-9]{64}$/);
   const output=q.input.filter((v:{type?:string})=>v.type==="function_call_output").at(-1)?.output;
   if(output){const prev=JSON.parse(output);expect(prev.code).toBe("VERIFIED_STOCK_COST_PLAN");expect(prev.data).toMatchObject({costTotal:"2256.00",sellingTotal:"2707.20",purchaseQuantity:0,digest:offered[0]});expect(prev.data.lines).toHaveLength(47);}else freshDigestUsed=true;
   Object.assign(args,{planDigest:offered[0]});
  }
  calls.push(name);return Response.json({id:"fixture-"+calls.length,model:q.model,status:"completed",output:[{type:"function_call",name,arguments:JSON.stringify(args),call_id:"call-"+calls.length}],usage:{input_tokens:1,output_tokens:1}});
  }catch(err){console.error("Fixture turn failed",calls.length,err instanceof Error?err.message:String(err));throw err;}
 });
 resetRecordedTransportMessages();
 try{await runWithTenant({organizationId:org,source:"test"},async()=>{
  const owner=await db.user.create({data:{name:"Fixture owner",email:randomUUID()+"@fixture.invalid",role:"OWNER",isActive:true,passwordHash:"fixture"}});
  await db.contact.create({data:{email:buyer,kind:"CUSTOMER",name:"Fixture buyer",companyName:"Fixture buyer"}});
  const mailbox=await saveMailboxConnection({role:"SALES",provider:"GMAIL",address:sales,status:"CONNECTED",config:{accountEmail:sales,googleSubject:"fixture-sales",grantedScopes:["https://www.googleapis.com/auth/gmail.readonly","https://www.googleapis.com/auth/gmail.send"],sendingEnabled:true},secrets:{ACCESS_TOKEN:"fixture-only",REFRESH_TOKEN:"fixture-only",EXPIRES_AT:String(Date.now()+3600000)}});
  await db.sourcingPolicy.create({data:{organizationId:org,commercialWorkflow:"OWNER_APPROVAL",outreachEnabled:false}});
  const policy={...deriveIntakePolicy({sales,procurement:null,whatsapp:null,caseCalls:24,monthlyAed:30,research:false,outreach:false})!,allowCommercialData:true,stockQuotationTerms:{paymentTerms:"Thirty days from invoice",deliveryTerms:"Ex warehouse, customer collection only",collectionLocation:"Controlled warehouse",readyInDays:2,validDays:1}};
  await db.appSetting.create({data:{organizationId:org,key:"procurement.agent.v1",value:JSON.stringify(policy)}});
  await db.pricingRule.create({data:{type:"PERCENT_MARKUP",value:20,scope:"GLOBAL",isActive:true}});
  const headers=["SKU","Product name","Unit","Quantity on hand","Reserved quantity","Landed unit cost","Valuation currency","Valuation basis","Valuation source reference","Valuation valid until"];
  const values=demand.map(r=>[r.sku,r.description,"pcs",String(r.qty+2),"2","2","AED","ALL_IN_LANDED_EX_RECOVERABLE_TAX","ERP-STOCK-COST-"+r.sku,new Date(Date.now()+86400000).toISOString().slice(0,10)]);
  const actual=await importInventory({rows:values,mapping:guessMapping(headers),userId:owner.id,defaultLocationCode:"QA",defaultLocationName:"Controlled warehouse",sourceDigest:createHash("sha256").update([headers,...values].map(r=>r.join(",")).join("\n")).digest("hex")});expect(actual.created).toBe(47);
  const intake=await ingestInboundMessage({channel:"EMAIL",externalMessageId:randomUUID(),from:buyer,to:sales,subject,body,nativeSalesOrigin:{provider:"GMAIL",address:sales,connectionId:mailbox.id},attachments:[{filename:"current-request.xlsx",buffer:bytes}]});
  const admitted=await processInboundMessage(intake.messageId);expect(admitted.outcome).toBe("neutral_case_created");const id=admitted.enquiryId!;caseId=id;
  // Bounded native turns may require a fresh worker lease. Never re-ingest
  // or fabricate continuation state, even at this larger source size.
  for(let lease=0;lease<4&&calls.length<steps.length;lease++){
   if(lease){const job=await db.backgroundJob.findFirst({where:{organizationId:org,idempotencyKey:{startsWith:"case-continuation:"+id+":"},status:"QUEUED"}});const state=JSON.parse((await db.appSetting.findFirstOrThrow({where:{organizationId:org,key:"procurement.case.v2:"+id}})).value);expect(job,JSON.stringify({calls,last:state.last,history:state.history?.map((h:{action:string;code:string;ok:boolean})=>[h.action,h.code,h.ok])})).toBeTruthy();await db.backgroundJob.update({where:{id:job!.id},data:{runAfter:new Date(Date.now()-1000)}});}
   expect((await runNextJob("large-stock-worker-"+lease,{organizationId:org,types:["EXTRACT_ENQUIRY"]})).outcome).toBe("completed");
  }
  if(interleaved)expect(coverageCounts).toEqual([7,7,6,10,10,7]);
  const state=await db.appSetting.findFirstOrThrow({where:{organizationId:org,key:"procurement.case.v2:"+id}});expect(calls,JSON.stringify(JSON.parse(state.value))).toHaveLength(steps.length);
  expect(JSON.parse(state.value)).toMatchObject({last:"WAITING"});expect(JSON.parse(state.value).held).not.toBe(true);
  const rows=await db.enquiryItem.findMany({where:{organizationId:org,enquiryId:id},orderBy:{lineNo:"asc"}});expect(rows).toHaveLength(47);
  expect(rows.map(r=>[r.description,r.quantity,r.unit])).toEqual(demand.map(r=>[r.description,r.qty,"pcs"]));
  expect(new Set(rows.map(r=>r.sourceKey)).size).toBe(47);
  expect(rows.map(r=>JSON.parse(r.extractedJson!).office.rowDigest)).toEqual(proof!.map(r=>r.digest));
  const currentWorklist=()=>db.$transaction(async tx=>{const src=(await caseRequestSource(tx,org,{enquiryId:id,jobId:"",workerId:"",attempt:0})).data!;const doc=await approvedOfficeDemand(org,id,src,true,tx);expect(doc?.rows).toHaveLength(47);return sourceWorklist(tx,org,id,src,null,doc);},{timeout:30000});
  expect((await currentWorklist()).remainingSourceLineCount).toBe(0);
  const originalProof=()=>db.$transaction(tx=>verifiedAttachmentOnlyStockSource(tx,org,id,sourceId,sourceVersion),{timeout:30000});expect(await originalProof()).toBe(true);
  const quote=await db.customerQuotation.findFirstOrThrow({where:{organizationId:org,enquiryId:id},include:{items:true}});expect(quote).toMatchObject({status:"AWAITING_APPROVAL",subtotal:2707.2,total:2707.2,internalCostTotal:2256,internalCostComplete:true,sentAt:null});expect(quote.items).toHaveLength(47);
  const approval=await db.approval.findFirstOrThrow({where:{organizationId:org,entityId:quote.id,type:"CUSTOMER_QUOTATION",status:"PENDING"}});expect(approval.contentHash).toMatch(/^[a-f0-9]{64}$/);
  const verify=()=>db.$transaction(tx=>stockQuoteBlock(tx,org,id,quote.id),{timeout:30000});expect(await verify()).toBeNull();
  const file=await db.attachment.findFirstOrThrow({where:{organizationId:org,enquiryId:id}}),last=rows.at(-1)!;
  const wrong=await saveAttachmentForOrganization(Buffer.alloc(bytes.length),"same-length-corrupt.xlsx",org);
  await db.attachment.update({where:{id:file.id},data:{storagePath:wrong.storagePath}});expect(await originalProof()).toBe(false);expect(await verify()).not.toBeNull();
  await db.attachment.update({where:{id:file.id},data:{storagePath:file.storagePath}});expect(await verify()).toBeNull();
  await db.enquiryItem.update({where:{id:last.id},data:{quantity:last.quantity!+1}});expect(await originalProof()).toBe(false);expect(await verify()).not.toBeNull();
  await db.enquiryItem.update({where:{id:last.id},data:{quantity:last.quantity}});expect(await verify()).toBeNull();
  await db.enquiryItem.update({where:{id:last.id},data:{unit:null}});expect(await originalProof()).toBe(false);expect(await verify()).not.toBeNull();
  await db.enquiryItem.update({where:{id:last.id},data:{unit:last.unit}});expect(await verify()).toBeNull();
  // A stock valuation must not make a firm amount from an inconsistent or
  // unsupported source quantity even before the independent workbook PDF gate.
  const exactCost=()=>db.$transaction(tx=>calculateCoveredStockPlan(tx,org,id,{sourceId,sourceVersion,allowCommercialData:true},{lineIds:rows.map(r=>r.id)},false));
  await db.enquiryItem.update({where:{id:last.id},data:{extractedJson:JSON.stringify({...JSON.parse(last.extractedJson!),quantityText:String(last.quantity!)+".00001"})}});expect(await exactCost()).toMatchObject({ok:false,code:"STOCK_VALUATION_INCOMPLETE",data:{missing:[last.id]}});expect(await verify()).not.toBeNull();
  await db.enquiryItem.update({where:{id:last.id},data:{extractedJson:last.extractedJson}});expect(await exactCost()).toMatchObject({ok:true});
  // Every row and its evidence are mandatory, including rows beyond the first 20.
  await db.enquiryItem.update({where:{id:last.id},data:{extractedJson:JSON.stringify({...JSON.parse(last.extractedJson!),office:{...JSON.parse(last.extractedJson!).office,sourceQuantityText:"999"}})}});expect(await originalProof()).toBe(false);expect(await verify()).not.toBeNull();
  // Older bound receipts did not persist the separate original quantity text.
  // Equivalent raw text plus exact row digest and DB bits remains valid; a
  // changed literal or digest cannot borrow that compatibility path.
  const historic=JSON.parse(last.extractedJson!);delete historic.office.sourceQuantityText;
  await db.enquiryItem.update({where:{id:last.id},data:{extractedJson:JSON.stringify(historic)}});expect(await originalProof()).toBe(true);expect(await verify()).toBeNull();
  await db.enquiryItem.update({where:{id:last.id},data:{extractedJson:JSON.stringify({...historic,office:{...historic.office,rowDigest:"0".repeat(64)}})}});expect(await originalProof()).toBe(false);expect(await verify()).not.toBeNull();expect((await currentWorklist()).remainingSourceLineCount).toBe(1);
  await db.enquiryItem.update({where:{id:last.id},data:{extractedJson:last.extractedJson}});expect(await verify()).toBeNull();
  expect(getRecordedTransportMessages()).toHaveLength(0);
  const result=await approveAndSendApproval({approvalId:approval.id,userId:owner.id,actorLabel:"Fixture owner"});expect(result,JSON.stringify(result)).toMatchObject({ok:true,messageStatus:"SENT"});
  expect(getRecordedTransportMessages()).toHaveLength(1);expect(getRecordedTransportMessages()[0]).toMatchObject({to:buyer,from:sales,mailboxRole:"SALES"});
  await approveAndSendApproval({approvalId:approval.id,userId:owner.id,actorLabel:"Fixture owner"});expect(getRecordedTransportMessages()).toHaveLength(1);
  expect(await db.purchaseOrder.count({where:{organizationId:org}})).toBe(0);
  expect(await db.enquiryItem.count({where:{organizationId:org,enquiryId:id}})).toBe(47);
  // A subsequent authenticated commercial revocation cannot fall back to the
  // older broad base policy, even if the revoked overlay row is absent.
  expect(await revokeNativeCommercialConsent({id:owner.id,organizationId:org,role:"OWNER"})).toBe(true);
  const reprice=()=>db.$transaction(tx=>calculateCoveredStockPlan(tx,org,id,{sourceId,sourceVersion,allowCommercialData:true},{lineIds:rows.map(r=>r.id)},false));
  expect(await reprice()).toMatchObject({ok:false,code:"COST_SCOPE_REQUIRED"});expect(await verify()).not.toBeNull();
  await db.appSetting.deleteMany({where:{organizationId:org,key:nativeCommercialConsentKey}});
  expect(await reprice()).toMatchObject({ok:false,code:"COST_SCOPE_REQUIRED"});expect(await verify()).not.toBeNull();
  console.log("NATIVE_LARGE_WORKBOOK_STOCK_RECEIPT "+JSON.stringify({mode,originalRows:47,stockTotal:2256,quotedTotal:2707.2,freshDigestUsed,allSourceRowsRechecked:true,changedBytesHeld:true,changedQuantityHeld:true,unknownUnitHeld:true,sourceLiteralHeld:true,ownerAuthorizedRecordedSends:1,purchaseOrders:0}));
 });}finally{vi.unstubAllGlobals();vi.unstubAllEnvs();await rawDb.$disconnect();}
},240000);
