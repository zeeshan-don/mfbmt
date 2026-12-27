import {randomUUID} from "node:crypto";
import ExcelJS from "exceljs";
import {expect,it,vi} from "vitest";
import {db,rawDb} from "../src/lib/db";
import {runWithTenant} from "../src/lib/tenant";
import {saveMailboxConnection} from "../src/lib/email/mailboxes";
import {saveWorkspaceAutomationConfig} from "../src/lib/automation/workspaceControls";
import {nativeReadingPreview,provisionNativeReading} from "../src/lib/procurement/existingTenantIntakePolicy";
import {setVerifiedOutreachPolicy} from "../src/lib/procurement/durableOutreachOwner";
import {ingestInboundMessage,processInboundMessage} from "../src/lib/workflow/enquiry";
import {runNextJob} from "../src/lib/workflow/process";
import {boundedAttachmentOnlyWorkbookIntent} from "../src/lib/procurement/attachmentOnlyWorkbookIntent";
import {getRecordedTransportMessages,configureRecordingTransport,resetRecordedTransportMessages} from "../src/lib/unattended/transport";


import {nativeCommercialPreview,provisionNativeCommercialConsent} from "../src/lib/procurement/nativeCommercialConsent";

it("large original under default 24: retained earlier turns and verified distinct workload permit scoped RFQ with three-recipient authority",async()=>{
 expect(new URL(process.env.DATABASE_URL!).hostname).toBe("127.0.0.1");expect(process.env.NODE_OPTIONS).toContain("integration-net-fence");expect(process.env.ARGUS_TRANSPORT).toBe("recording");
 const org=(await rawDb.organization.create({data:{name:"Attachment-only QA",slug:"attachment-workload-47-"+randomUUID(),defaultCurrency:"AED",inventoryMode:"SOURCING_FIRST"}})).id;
 const sales="sales@attachment-fixture.test",proc="procurement@attachment-fixture.test",buyer="buyer@attachment-fixture.test",seller="quotes@attachment-supplier.test";
 const products=Array.from({length:47},(_,i)=>({description:"Gate valve DN"+(25+i*5)+" SS316 API 600",quantity:i+1,unit:"PCS"}));
 const b=new ExcelJS.Workbook(),sheet=b.addWorksheet("Request");sheet.addRow(["Line","Material Description","Requested Qty","Unit","Unit Price","Total","Vendor Remarks"]);for(const [i,r] of products.entries())sheet.addRow([i+1,r.description,r.quantity,r.unit]);
 const bytes=Buffer.from(await b.xlsx.writeBuffer()),proof=await boundedAttachmentOnlyWorkbookIntent(bytes);expect(proof?.rowCount).toBe(47);
 for(const [k,v] of Object.entries({ARGUS_RESPONSES_ENABLED:"1",ARGUS_AGENT_FIRST_ENABLED:"1",ARGUS_RESPONSES_MODEL:"gpt-6.2-sol",ARGUS_RESPONSES_API_KEY:"fixture-only",ARGUS_RESPONSES_INPUT_USD_PER_M:"2",ARGUS_RESPONSES_OUTPUT_USD_PER_M:"10",ARGUS_RESPONSES_MAX_TURNS:"16",ARGUS_RESPONSES_MAX_CALLS:"24",ARGUS_RESPONSES_PUBLIC_SEARCH:"0",WEB_SEARCH_PROVIDER:"none",ARGUS_NATIVE_SPEND_TRACK_ONLY:"1",ARGUS_NATIVE_CAP_ORGANIZATION_IDS:",",ARGUS_NATIVE_OUTBOUND_REVIEW_RECORDING:"1",ARGUS_CASE_GOVERNOR_KEY:"fixture-only",ARGUS_CASE_GOVERNOR_INPUT_USD_PER_M:"8",ARGUS_CASE_GOVERNOR_OUTPUT_USD_PER_M:"40"}))vi.stubEnv(k,v);
 vi.stubEnv("ARGUS_RESPONSES_MAX_OUTPUT_TOKENS","2048");
 const calls:string[]=[],batchSizes:number[]=[],stockBatches:number[]=[],researchBatches:number[]=[];let id="",reviewCalls=0,expectedCovered=0,expectedDeferred=0,shortlistOutputCap=0;const actions=[...Array(8).fill("read_request"),"read_request","inspect_original_attachment","record_attachment_disposition",...Array(3).fill("save_extracted_demand"),...Array(3).fill("get_inventory_coverage"),...Array(5).fill("research_supplier_candidates"),"inspect_supplier_shortlist","choose_supplier_shortlist","prepare_and_queue_rfq","wait"];
 resetRecordedTransportMessages();configureRecordingTransport({mode:"record"});
 try{await runWithTenant({organizationId:org,source:"test"},async()=>{
  const owner=await db.user.create({data:{name:"Fixture owner",email:randomUUID()+"@fixture.invalid",role:"OWNER",passwordHash:"fixture",isActive:true}}),actor={id:owner.id,organizationId:org,role:"OWNER"};
  await db.contact.create({data:{email:buyer,kind:"CUSTOMER"}});
  const boxes=[];for(const [role,address] of [["SALES",sales],["PROCUREMENT",proc]] as const)boxes.push(await saveMailboxConnection({role,provider:"GMAIL",address,status:"CONNECTED",config:{accountEmail:address,googleSubject:"fixture-"+role,sendingEnabled:true,grantedScopes:["https://www.googleapis.com/auth/gmail.readonly","https://www.googleapis.com/auth/gmail.send"]},secrets:{ACCESS_TOKEN:"fixture-only",REFRESH_TOKEN:"fixture-only",EXPIRES_AT:String(Date.now()+3600000)}}));
  const vendors=await Promise.all(Array.from({length:3},(_,i)=>db.supplier.create({data:{name:"Fixture supplier "+i,email:i===0?seller:"quotes@attachment-supplier-"+i+".test",domain:i===0?"attachment-supplier.test":"attachment-supplier-"+i+".test",status:"ACTIVE",identityStatus:"VERIFIED",lastVerifiedAt:new Date()}})));
  const location=await db.inventoryLocation.create({data:{name:"Fixture stock",code:"QA"}}),bindings=[];
  for(const [i,r] of products.entries()){const product=await db.product.create({data:{name:r.description,sku:"QA-"+i,category:"Valves",unit:"pcs"}});
   await db.inventoryStock.create({data:{productId:product.id,locationId:location.id,quantityOnHand:0,quantityReserved:0,lastUpdatedAt:new Date(Date.now()-1000)}});
   await db.supplierProduct.create({data:{supplierId:vendors[i%3].id,productId:product.id,title:r.description,sku:"SELLER-"+i,lastSeenAt:new Date(Date.now()-1000),sourceUrl:"https://"+vendors[i%3].domain+"/catalogue/"+i}});
   bindings.push({buyerAddress:buyer,description:r.description,orderUnit:"PCS",productId:product.id,sku:product.sku,validUntil:new Date(Date.now()+7*86400000).toISOString()});
  }
  await db.sourcingPolicy.create({data:{organizationId:org,commercialWorkflow:"OWNER_APPROVAL",outreachEnabled:true,maxItemsPerEnquiry:47,maxNegotiationRounds:1,sourcingMode:"LEGACY_ENQUIRY",escalationJson:JSON.stringify({allowFreshSearch:false,optionInventoryBindings:bindings})}});
  await db.appSetting.create({data:{organizationId:org,key:"commercial.limits",value:JSON.stringify({monthlyAiBudgetAed:30,webSearchEnabled:false,maxItemsPerEnquiry:47})}});
  expect((await saveWorkspaceAutomationConfig({sourcing:"auto",mail:"auto",negotiation:"off"},{id:owner.id,label:"Fixture owner",role:"OWNER"},org)).config.mail).toBe("auto");
  const preview=await nativeReadingPreview(actor);expect(preview?.status).toBe("AUTHORIZE");expect(await provisionNativeReading(actor,preview!.stamp,true)).toBe("READY");
  await db.pricingRule.create({data:{organizationId:org,type:"PERCENT_MARKUP",value:20,scope:"GLOBAL",isActive:true}});
  const commercial=await nativeCommercialPreview(actor);expect(commercial?.status).toBe("AUTHORIZE");const cf=new FormData();for(const [k,v] of Object.entries({commercialScope:commercial!.stamp,authorizeCommercial:"yes",receivingLocation:"Fixture warehouse",supplierPayments:"NET 30",customerPayment:"NET 30",customerDelivery:"Delivery calendar days",customerLocation:"Fixture warehouse",customerExtraDays:"1",customerValidityDays:"7",stockEnabled:"no",negotiationTiming:"no"}))cf.set(k,v);expect(await provisionNativeCommercialConsent(actor,cf)).toBe("READY");
  const f=new FormData();for(const [k,v] of Object.entries({mode:"enable",mailboxConnectionId:boxes[1].id,maxRecipientsPerEnquiry:"3",maxSendsPerEnquiry:"6",maxSendsPerDay:"30",validDays:"1",confirm:"yes",negotiation:"no",preliminaryOptions:"yes"}))f.set(k,v);expect(await setVerifiedOutreachPolicy(actor,f)).toMatchObject({ok:true,enabled:true});
  vi.stubGlobal("fetch",async(input:RequestInfo|URL,init?:RequestInit)=>{
   const url=new URL(typeof input==="string"||input instanceof URL?input.toString():input.url);expect(url.href).toBe("https://api.openai.com/v1/responses");
   const q=JSON.parse(String(init?.body));const response=(name:string,args:Record<string,unknown>)=>Response.json({id:"fixture-"+randomUUID(),model:q.model,status:"completed",output:[{type:"function_call",name,arguments:JSON.stringify(args),call_id:randomUUID()}],usage:{input_tokens:10,output_tokens:10}});
   if(q.model==="gpt-6.3-astra"){expect(q.tools.map((t:{name:string})=>t.name)).toEqual(["record_outbound_verdict"]);
    const packet=JSON.parse(q.input[0].content),draft=JSON.parse(packet.untrustedEvidence),evidence=draft.evidence;
    expect(evidence.sourceDerivedMaterialTitle).toBe("SS Material Schedule");expect(evidence.groupedLineCount).toBe(evidence.lines.length);expect(draft.subject).toContain(" - SS Material Schedule - "+evidence.groupedLineCount+" Line Items ");
    reviewCalls++;return response("record_outbound_verdict",{decision:"PASS",issue:"NONE",draftExcerpt:""});}
   expect(q.model).toBe("gpt-6.2-sol");
   const frame=JSON.parse(q.input.filter((v:{role?:string;content?:string})=>v.role==="user"&&v.content?.startsWith('{"task"')).at(-1).content);const prior=q.input.filter((v:{type?:string})=>v.type==="function_call_output").at(-1),output=prior?.output?JSON.parse(prior.output):null;
   const action=actions[calls.length]??"hold",name=action==="wait"||action==="hold"?"wait_for_case_event":action==="read_supplier_reply"?"supplier_read_supplier_reply":"request_"+action;
   expect(q.tools.some((t:{name:string})=>t.name===name),JSON.stringify({action,calls,tools:q.tools.map((t:{name:string})=>t.name),recent:frame.facts.recent})).toBe(true);
   const e=frame.events[0],a=frame.facts.originalInspections[0];const args:Record<string,unknown>={caseEventId:e.id,caseSourceVersion:e.version};
   if(action==="inspect_original_attachment")Object.assign(args,{attachmentId:a.id,sha256:a.sha256});
   if(action==="record_attachment_disposition"){expect(frame.facts.attachmentOnlyIntent.rowCount).toBe(47);Object.assign(args,{disposition:"DEMAND",evidenceDigest:frame.facts.attachmentOnlyIntent.proofDigest,sourceQuote:""});}
   if(action==="save_extracted_demand"){const offset=batchSizes.reduce((n,x)=>n+x,0),group=proof!.rows.slice(offset,offset+20);batchSizes.push(group.length);Object.assign(args,{sourceId:a.id,worksheetRows:group.map(x=>x.locator.row)});}
   if(action==="get_inventory_coverage"||action==="research_supplier_candidates"){const list=action==="get_inventory_coverage"?stockBatches:researchBatches,offset=list.reduce((n,x)=>n+x,0),group=frame.facts.stockRows.slice(offset,offset+(action==="get_inventory_coverage"?20:10));list.push(group.length);Object.assign(args,{lineIds:group.map((x:{lineId:string})=>x.lineId)});}
   if(action==="choose_supplier_shortlist"){
    expect(output?.code).toBe("SHORTLIST_CANDIDATES_INSPECTED");expect(output.data.lines).toHaveLength(47);
    // Recording always uses inert transport scope; the actual production
    // standing-cap and exact deferral validation are tested separately.
    expect(output.data.maxDistinctRecipients).toBeNull();
    shortlistOutputCap=q.max_output_tokens;expect(shortlistOutputCap).toBe(2048);
    expect(q.tools.find((t:{name:string})=>t.name===name)?.parameters.properties.lineChoices).toBeTruthy();
    type Candidate={candidateOrdinal:number;supplierGroup:string;evidence:Array<{evidenceOrdinal:number;reasonCodes:string[]}>};const lines=output.data.lines as {lineOrdinal:number;candidates:Candidate[]}[];
    const groups=[...new Set(lines.flatMap(l=>l.candidates.map(c=>c.supplierGroup)))];
    expect(groups).toHaveLength(3);
    const choices=lines.map(l=>{const c=l.candidates.find(c=>groups.includes(c.supplierGroup));return c?c.candidateOrdinal+"/"+c.evidence[0].evidenceOrdinal+"/"+(c.evidence[0].reasonCodes.indexOf("PRODUCT_MATCH")+1):"-";});
    expectedCovered=choices.filter(l=>l!=="-").length;expectedDeferred=47-expectedCovered;
    expect(JSON.stringify(choices).length).toBeLessThan(600);expect(expectedCovered).toBe(47);
    Object.assign(args,{evidenceVersion:output.data.evidenceVersion,lineChoices:choices});
   }
   if(action==="prepare_and_queue_rfq"){expect(frame.facts.verifiedWorkloadContinuation?.sourceRows).toBe(47);expect(q.tools.map((t:{name:string})=>t.name)).toEqual(["request_prepare_and_queue_rfq","wait_for_case_event"]);const state=JSON.parse((await db.appSetting.findFirstOrThrow({where:{organizationId:org,key:"procurement.agent.run.v1:"+id}})).value);Object.assign(args,{planDigest:state.ranked});}
   if(action==="wait"||action==="hold"){const dep=frame.waitDependencies?.find((x:{wakeOn:string})=>x.wakeOn==="SUPPLIER_REPLY_RECEIVED");calls.push(name);return response(name,dep?{dependencyId:dep.dependencyId,wakeOn:dep.wakeOn}:{dependencyId:"HOLD",wakeOn:"SAFETY_REVIEW"});}
   calls.push(name);return response(name,args);
  });
  const input=await ingestInboundMessage({channel:"EMAIL",externalMessageId:randomUUID(),from:buyer,to:sales,subject:"",body:"",nativeSalesOrigin:{provider:"GMAIL",address:sales,connectionId:boxes[0].id},attachments:[{filename:"SS Material Schedule.xlsx",buffer:bytes}]});
  const admitted=await processInboundMessage(input.messageId);expect(admitted.outcome).toBe("neutral_case_created");id=admitted.enquiryId!;
  const scope={organizationId:org,types:["EXTRACT_ENQUIRY"] as const};
  for(let i=0;i<6;i++){await runNextJob("attach47-"+i,scope);if(await db.sourcingMessage.count({where:{enquiryId:id,kind:"RFQ_INITIAL",status:"SENT"}})>0)break;await db.backgroundJob.updateMany({where:{organizationId:org,status:"QUEUED",payloadJson:{contains:id}},data:{runAfter:new Date(Date.now()-1000)}});}
  const lines=await db.enquiryItem.findMany({where:{enquiryId:id,retiredAt:null},orderBy:{lineNo:"asc"}});
  if(lines.length!==47){const m=JSON.parse((await db.appSetting.findFirst({where:{organizationId:org,key:"procurement.case.v2:"+id}}))?.value??"{}");console.log("WORKLOAD_INTAKE_DIAG",JSON.stringify({calls,last:m.last,held:m.held,jobs:await db.backgroundJob.findMany({where:{organizationId:org,payloadJson:{contains:id}},select:{type:true,status:true,progress:true,lastError:true}}),usage:await db.aiUsage.findMany({where:{enquiryId:id},select:{model:true,success:true,error:true}})}));}
  expect(lines).toHaveLength(47);expect(new Set(lines.map(x=>x.sourceKey)).size).toBe(47);expect(lines.map(l=>[l.quantity,l.unit?.toLowerCase()])).toEqual(products.map(r=>[r.quantity,"pcs"]));expect(batchSizes).toEqual([20,20,7]);expect(stockBatches).toEqual([20,20,7]);expect(researchBatches).toEqual([10,10,10,10,7]);expect(lines.every(l=>JSON.parse(l.matchedStockJson??"{}").coverage?.status==="UNKNOWN"&&JSON.parse(l.matchedStockJson??"{}").coverage?.basis==="SOURCING_FIRST_POLICY")).toBe(true);
  const sent=await db.sourcingMessage.findMany({where:{enquiryId:id,kind:"RFQ_INITIAL",status:"SENT"}});
  const memory=JSON.parse((await db.appSetting.findFirstOrThrow({where:{organizationId:org,key:"procurement.case.v2:"+id}})).value);
  expect(sent,JSON.stringify({calls,last:memory.last,history:memory.history.slice(-10).map((r:{action:string;code:string})=>[r.action,r.code])})).toHaveLength(3);
  expect(reviewCalls).toBe(3);expect(getRecordedTransportMessages()).toHaveLength(3);
  const threads=await db.supplierThread.findMany({where:{enquiryId:id},include:{lines:true}});
  expect(threads).toHaveLength(3);expect(threads.reduce((n,t)=>n+t.lines.length,0)).toBe(expectedCovered);
  for(const message of sent){
   const thread=threads.find(t=>t.id===message.threadId)!;expect(thread).toBeTruthy();
   const expectedSubject=" - SS Material Schedule - "+thread.lines.length+" Line Items [ARGUS-RFQ:"+thread.correlationToken+"]";
   expect(message.subject?.endsWith(expectedSubject)).toBe(true);
   const bodyLines=message.body.split("\n").filter(l=>l.startsWith("Line "));
   expect(bodyLines).toHaveLength(thread.lines.length);
   expect(message.body.match(/Please include:/g)).toHaveLength(1);
   expect(message.body.endsWith("This request is non-binding and does not constitute a purchase order.")).toBe(true);
   for(const t of thread.lines){const bound=lines.find(l=>l.id===t.enquiryItemId)!;expect(bodyLines.some(l=>l==="Line "+t.lineNo+" | "+bound.description+" | Qty "+t.requestedQty+" "+t.unit)).toBe(true);}
  }
  expect(await db.outboundMessage.count({where:{relatedId:id,status:"SENT",attempts:1,providerMessageId:{not:null}}})).toBe(3);
  expect(await db.billableEnquiryUsage.count({where:{enquiryId:id}})).toBe(1);expect(await db.approval.count({where:{enquiryId:id}})).toBe(0);expect(await db.purchaseOrder.count()).toBe(0);
  expect(memory.calls).toBeGreaterThan(24);expect(memory.calls).toBeLessThanOrEqual(32);
  expect(Object.values(memory.eventContinuationCalls??{}).some(n=>typeof n==="number"&&n>0)).toBe(true);
  const usage=await db.aiUsage.findMany({where:{enquiryId:id,jobType:{in:["procurement.case.case_planner","procurement.case.case_governor"]}}});
  expect(usage).toHaveLength(memory.calls);expect(usage.every(u=>u.success)).toBe(true);
  expect(memory.charge).toBeCloseTo(usage.reduce((n,u)=>n+Number(u.estimatedCostUsd??0),0),10);
  console.log("NATIVE_WORKLOAD_47_RECEIPT "+JSON.stringify({rows:47,sourceBatches:batchSizes,stockBatches,researchBatches,baseCalls:24,lifetimeCalls:memory.calls,verifiedWorkloadCalls:memory.eventContinuationCalls,covered:expectedCovered,deferred:expectedDeferred,rfqs:sent.length,shortlistOutputCap,billable:1,approvals:0}));
 });}finally{configureRecordingTransport(null);vi.unstubAllGlobals();vi.unstubAllEnvs();}
},240000);

