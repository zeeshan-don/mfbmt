import {expect,it,vi} from "vitest";
import {createHash,randomUUID} from "node:crypto";
import ExcelJS from "exceljs";
import {db,rawDb} from "../src/lib/db";
import {runWithTenant} from "../src/lib/tenant";
import {saveMailboxConnection} from "../src/lib/email/mailboxes";
import {deriveIntakePolicy} from "../src/lib/procurement/defaultIntakePolicy";

import {ingestInboundMessage,processInboundMessage} from "../src/lib/workflow/enquiry";
import {runNextJob} from "../src/lib/workflow/process";
import {importInventory,guessMapping} from "../src/lib/inventory/import";
import {stockQuoteBlock} from "../src/lib/procurement/stockDraftEvidence";
import {decideApproval} from "../src/lib/workflow/approvals";
import {getRecordedTransportMessages,resetRecordedTransportMessages} from "../src/lib/unattended/transport";
import {saveAttachmentForOrganization,readBuffer} from "../src/lib/storage";
import {enqueueReviewedCommercialMessage} from "../src/lib/commercial/approvedQueue";
import {dispatchPendingForEnquiry} from "../src/lib/unattended/planning";
import {correlationReference,correlationTokenFor} from "../src/lib/orders/tokens";

it("native Sales quote queue blocks changed or removed recipients, document, row and costs; canonical approved PDF survives reversed physical rows",async()=>{
 expect(new URL(process.env.DATABASE_URL!).hostname).toBe("127.0.0.1");expect(process.env.ARGUS_TRANSPORT).toBe("recording");expect(process.env.NODE_OPTIONS).toContain("integration-net-fence");
 const org=(await rawDb.organization.create({data:{name:"Attached stocked recording fixture",slug:"attached-stock-"+randomUUID(),defaultCurrency:"AED",taxEnabled:false,taxRatePct:0,minMarginPct:0}})).id;
 const wording="M8 flat washer DIN 125 A zinc-plated steel",second="M6 hex nut DIN 934 zinc-plated steel",sales="sales@attached-fixture.invalid",buyer="buyer@attached-fixture.invalid",subject="Please quote attached workbook";
 const book=new ExcelJS.Workbook(),sheet=book.addWorksheet("Requested items");sheet.addRows([["Line","Product description","Quantity","Unit"],[1,wording,12,"PCS"],[2,second,7,"PCS"]]);
 const bytes=Buffer.from(await book.xlsx.writeBuffer());
 const steps=["read_request","inspect_original_attachment","record_case_disposition","save_extracted_demand","get_inventory_coverage","calculate_commercial_plan","prepare_customer_quotation","wait"],calls:string[]=[];
 for(const [k,v] of Object.entries({ARGUS_RESPONSES_ENABLED:"1",ARGUS_AGENT_FIRST_ENABLED:"1",ARGUS_RESPONSES_MODEL:"gpt-6.2-sol",ARGUS_RESPONSES_API_KEY:"fixture-only",ARGUS_RESPONSES_INPUT_USD_PER_M:"2",ARGUS_RESPONSES_OUTPUT_USD_PER_M:"10",ARGUS_RESPONSES_MAX_TURNS:"16",ARGUS_RESPONSES_MAX_CALLS:"24",ARGUS_RESPONSES_PUBLIC_SEARCH:"0",WEB_SEARCH_PROVIDER:"none"}))vi.stubEnv(k,v);
 vi.stubGlobal("fetch",async(input:RequestInfo|URL,init?:RequestInit)=>{
  const url=new URL(typeof input==="string"||input instanceof URL?input.toString():input.url);if(url.href!=="https://api.openai.com/v1/responses"||init?.method!=="POST")throw Error("Only the recorded model adapter is permitted.");
  const q=JSON.parse(String(init.body));expect(q.model).toBe("gpt-6.2-sol");
  const frame=JSON.parse(q.input.filter((v:{role?:string;content?:string})=>v.role==="user"&&v.content?.startsWith('{"task"')).at(-1).content),e=frame.events[0],next=steps[calls.length%steps.length],name=next==="wait"?"wait_for_case_event":"request_"+next;
  expect(q.tools.some((t:{name:string})=>t.name===name),JSON.stringify({next,tools:q.tools.map((x:{name:string})=>x.name),facts:frame.facts})).toBe(true);
  const args:Record<string,unknown>=next==="wait"?(()=>{const dependency=frame.waitDependencies.find((d:{wakeOn:string})=>d.wakeOn==="OWNER_DECISION_RECORDED");expect(dependency).toBeTruthy();return {dependencyId:dependency.dependencyId,wakeOn:dependency.wakeOn};})():{caseEventId:e.id,caseSourceVersion:e.version},att=frame.facts.originalInspections[0];
  if(next==="inspect_original_attachment")Object.assign(args,{attachmentId:att.id,sha256:att.sha256});
  if(next==="record_case_disposition")Object.assign(args,{disposition:"DEMAND",sourceQuote:subject});
  if(next==="save_extracted_demand")Object.assign(args,{sourceId:att.id,worksheetRows:[2,3]});
  if(next==="get_inventory_coverage"||next==="calculate_commercial_plan")Object.assign(args,{lineIds:frame.facts.stockRows.map((r:{lineId:string})=>r.lineId)});
  if(next==="prepare_customer_quotation"){const prev=JSON.parse(q.input.filter((v:{type?:string})=>v.type==="function_call_output").at(-1).output);expect(prev.code).toBe("VERIFIED_STOCK_COST_PLAN");expect(prev.data).toMatchObject({costTotal:"45.00",sellingTotal:"54.00",purchaseQuantity:0});Object.assign(args,{planDigest:prev.data.digest});}
  calls.push(name);return Response.json({id:"fixture-"+calls.length,model:q.model,status:"completed",output:[{type:"function_call",name,arguments:JSON.stringify(args),call_id:"call-"+calls.length}],usage:{input_tokens:1,output_tokens:1}});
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
  const values=[["CTRL-WASHER-M8",wording,"pcs","1000","2","2","AED","ALL_IN_LANDED_EX_RECOVERABLE_TAX","ERP-STOCK-COST-1",new Date(Date.now()+86400000).toISOString().slice(0,10)],["CTRL-NUT-M6",second,"pcs","1000","2","3","AED","ALL_IN_LANDED_EX_RECOVERABLE_TAX","ERP-STOCK-COST-2",new Date(Date.now()+86400000).toISOString().slice(0,10)]];
  const actual=await importInventory({rows:values,mapping:guessMapping(headers),userId:owner.id,defaultLocationCode:"QA",defaultLocationName:"Controlled warehouse",sourceDigest:createHash("sha256").update([headers,...values].map(r=>r.join(",")).join("\n")).digest("hex")});expect(actual.created).toBe(2);
  const cases=["recipient-changed","recipient-removed","recipient-blank","cost-changed","line-changed","pdf-changed","valid"] as const;
  const results=[];
  for(const [i,mode] of cases.entries()){
   const intake=await ingestInboundMessage({channel:"EMAIL",externalMessageId:randomUUID(),from:buyer,to:sales,subject,body:"",nativeSalesOrigin:{provider:"GMAIL",address:sales,connectionId:mailbox.id},attachments:[{filename:"current-request.xlsx",buffer:bytes}]});
   const admitted=await processInboundMessage(intake.messageId);expect(admitted.outcome).toBe("neutral_case_created");const id=admitted.enquiryId!;
   const job=await runNextJob("native-quote-claim",{organizationId:org,types:["EXTRACT_ENQUIRY"]});expect(job.outcome).toBe("completed");
   expect(calls).toHaveLength(steps.length*(i+1));
   const q=await db.customerQuotation.findFirstOrThrow({where:{organizationId:org,enquiryId:id},include:{items:{orderBy:{id:"asc"}}}});expect(q).toMatchObject({status:"AWAITING_APPROVAL",subtotal:54,total:54,internalCostTotal:45,internalCostComplete:true,sentAt:null});
   const a=await db.approval.findFirstOrThrow({where:{organizationId:org,entityId:q.id,type:"CUSTOMER_QUOTATION",status:"PENDING"}});expect(a.contentHash).toMatch(/^[a-f0-9]{64}$/);
   expect(q.items).toHaveLength(2);const payload=JSON.parse(a.payloadJson!);expect(payload.items.map((r:{description:string})=>r.description)).toEqual(q.items.map(r=>r.description));
   expect(await stockQuoteBlock(db,org,id,q.id)).toBeNull();
   if(mode==="valid"){
    // Change only physical insert order, preserving exact native row identity and all values.
    await db.$transaction(async tx=>{await tx.customerQuotationItem.deleteMany({where:{quotationId:q.id}});for(const row of [...q.items].reverse())await tx.customerQuotationItem.create({data:row});});
    const physical=await db.$queryRaw<Array<{id:string}>>`SELECT "id" FROM "CustomerQuotationItem" WHERE "organizationId"=${org} AND "quotationId"=${q.id} ORDER BY ctid`;
    expect(physical.map(r=>r.id)).toEqual([...q.items].reverse().map(r=>r.id));expect(await stockQuoteBlock(db,org,id,q.id)).toBeNull();
   }
   const approved=await decideApproval({approvalId:a.id,decision:"APPROVED",userId:owner.id,actorLabel:"Fixture owner"});expect(approved,JSON.stringify(approved)).toMatchObject({ok:true});
   const exact=await db.customerQuotation.findUniqueOrThrow({where:{id:q.id}});expect(exact.status).toBe("APPROVED");expect(exact.pdfPath).toBeTruthy();
   const pdf=await readBuffer(exact.pdfPath!),sha=createHash("sha256").update(pdf).digest("hex");expect(sha).toBe(payload.attachmentSha256);
   const token=exact.correlationToken??correlationTokenFor("QTN",q.id),reference=correlationReference("QTN",token),operationKey=`customer-quote:${q.id}:v${q.version}`;
   const body=[`Dear ${exact.customerName},`,`Please find our quotation ${exact.quoteNumber} attached.`,`Total: ${exact.currency} ${Number(exact.total).toFixed(2)}`,`Reference: ${reference}`,exact.notes?`\n${exact.notes}`:"","Thank you,"].filter(Boolean).join("\n");
   await db.customerQuotation.update({where:{id:q.id},data:{correlationToken:token}});
   await enqueueReviewedCommercialMessage({enquiryId:id,threadId:null,kind:"CUSTOMER_QUOTE",round:q.version,operationKey,recipient:buyer,subject:`Quotation ${exact.quoteNumber} [${reference}]`,body,policyVersion:null,attachmentStorage:[{filename:`${exact.quoteNumber}.pdf`,contentType:"application/pdf",storagePath:exact.pdfPath!,sha256:sha,sizeBytes:pdf.length}],decision:{relatedId:q.id,correlationToken:token,version:q.version,attachmentSha256:sha,expectedHashPreview:a.contentHash,pdfPath:exact.pdfPath!},metadata:{quotationId:q.id,quoteNumber:q.quoteNumber,pdfPath:exact.pdfPath!,correlationToken:token}},{organizationId:org,entityId:q.id,approvalId:a.id,hash:a.contentHash!,approvedSender:sales});
   const queued=await db.sourcingMessage.findFirstOrThrow({where:{operationKey,status:"QUEUED"}});expect(queued.outboundMessageId).toBeTruthy();
   const initial=await db.outboundMessage.findUniqueOrThrow({where:{id:queued.outboundMessageId!}});expect(initial).toMatchObject({status:"PENDING",attempts:0,recipient:buyer,providerMessageId:null,sentAt:null});
   expect(getRecordedTransportMessages()).toHaveLength(0);
   if(mode==="recipient-changed"||mode==="recipient-removed"||mode==="recipient-blank")await db.customerQuotation.update({where:{id:q.id},data:{customerEmail:mode==="recipient-changed"?"changed@attached-fixture.invalid":mode==="recipient-removed"?null:""}});
   if(mode==="cost-changed")await db.customerQuotationItem.update({where:{id:q.items[0].id},data:{stockUnitCost:99}});
   if(mode==="line-changed")await db.customerQuotationItem.update({where:{id:q.items[0].id},data:{description:"Changed product description"}});
   if(mode==="pdf-changed"){const wrong=await saveAttachmentForOrganization(Buffer.from("%PDF-1.4\nFixture tampered PDF"),"tampered.pdf",org);await db.customerQuotation.update({where:{id:q.id},data:{pdfPath:wrong.storagePath}});}
   const result=await dispatchPendingForEnquiry(id,{exactCommercialOperationKey:operationKey});
   const ledger=await db.outboundMessage.findUniqueOrThrow({where:{id:queued.outboundMessageId!}}),current=await db.customerQuotation.findUniqueOrThrow({where:{id:q.id}});results.push({mode,result,status:ledger.status,attempts:ledger.attempts});
   if(mode==="valid"){
    expect(result,JSON.stringify(results)).toMatchObject({attempted:1,sent:1});expect(ledger).toMatchObject({status:"SENT",attempts:1,recipient:buyer});expect(current.status).toBe("SENT");
    const record=getRecordedTransportMessages();expect(record).toHaveLength(1);expect(record[0]).toMatchObject({to:buyer,from:sales,mailboxRole:"SALES"});expect(record[0].attachments).toMatchObject([{filename:`${exact.quoteNumber}.pdf`,sha256:sha}]);
    expect((await db.approval.findUniqueOrThrow({where:{id:a.id}})).contentHash).toBe(a.contentHash);await dispatchPendingForEnquiry(id,{exactCommercialOperationKey:operationKey});expect(getRecordedTransportMessages()).toHaveLength(1);
   }else{
    expect(result,JSON.stringify(results)).toMatchObject({attempted:0,sent:0});expect(ledger.attempts).toBe(0);expect(ledger.sentAt).toBeNull();expect(ledger.providerMessageId).toBeNull();expect(current.sentAt).toBeNull();expect(getRecordedTransportMessages()).toHaveLength(0);
   }
  }
  expect(await db.purchaseOrder.count({where:{organizationId:org}})).toBe(0);console.log("NATIVE_SALES_QUOTE_CLAIM_RECEIPT "+JSON.stringify(results));
 });}finally{vi.unstubAllGlobals();vi.unstubAllEnvs();await rawDb.$disconnect();}
},300000);
