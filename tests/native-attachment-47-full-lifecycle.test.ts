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
import {captureResponsesReply} from "../src/lib/procurement/responsesReply";
import {cols as ordinaryColumns,terms as ordinaryTerms,fixtureMime} from "./fixtures/ordinaryProcurementMail";
import {nativeCommercialPreview,provisionNativeCommercialConsent,readEffectiveNativePolicy} from "../src/lib/procurement/nativeCommercialConsent";
import {approveAndSendApproval} from "../src/lib/workflow/approvals";
import {ingestCustomerAcceptanceReply} from "../src/lib/orders/customerAcceptance";
import {partnerAuthorityState,ordinaryCaseSupplierContact} from "../src/lib/procurement/signedOfferAuthority";
import {verifyOrdinaryMail} from "../src/lib/procurement/ordinaryMail";
import {ordinaryWorkbookBuyerLine,withOrdinaryWorkbookSnapshot} from "../src/lib/procurement/ordinaryWorkbookSource";
import {caseOriginalGrantKey} from "../src/lib/procurement/caseOriginalEvidence";
import {saveAttachmentForOrganization} from "../src/lib/storage";

it.each([false,true])("47-line verified attachment complete lifecycle with independent offer authority (informational inventory only=%s)",async(informational)=>{
 expect(new URL(process.env.DATABASE_URL!).hostname).toBe("127.0.0.1");expect(process.env.NODE_OPTIONS).toContain("integration-net-fence");expect(process.env.ARGUS_TRANSPORT).toBe("recording");
 const org=(await rawDb.organization.create({data:{name:"Attachment-only QA",slug:"attachment-47-lifecycle-"+randomUUID(),defaultCurrency:"AED",taxEnabled:false,minMarginPct:0,address:"Fixture warehouse",inventoryMode:informational?"STOCK_FIRST":"SOURCING_FIRST"}})).id;
 const sales="sales@attachment-fixture.test",proc="procurement@attachment-fixture.test",buyer="buyer@attachment-fixture.test",seller="quotes@attachment-supplier.test";
 const products=Array.from({length:47},(_,i)=>({description:"Gate valve DN"+(25+i*5)+" SS316 API 600",quantity:i+1,unit:"PCS"}));
 const b=new ExcelJS.Workbook(),sheet=b.addWorksheet("Request");sheet.addRow(["Line","Material Description","Requested Qty","Unit","Unit Price","Total","Vendor Remarks"]);for(const [i,r] of products.entries())sheet.addRow([i+1,r.description,r.quantity,r.unit]);
 const bytes=Buffer.from(await b.xlsx.writeBuffer()),proof=await boundedAttachmentOnlyWorkbookIntent(bytes);expect(proof?.rowCount).toBe(47);
 for(const [k,v] of Object.entries({ARGUS_RESPONSES_ENABLED:"1",ARGUS_AGENT_FIRST_ENABLED:"1",ARGUS_RESPONSES_MODEL:"gpt-6.2-sol",ARGUS_RESPONSES_API_KEY:"fixture-only",ARGUS_RESPONSES_INPUT_USD_PER_M:"2",ARGUS_RESPONSES_OUTPUT_USD_PER_M:"10",ARGUS_RESPONSES_MAX_TURNS:"16",ARGUS_RESPONSES_MAX_CALLS:"24",ARGUS_RESPONSES_MAX_OUTPUT_TOKENS:"2048",ARGUS_RESPONSES_PUBLIC_SEARCH:"0",WEB_SEARCH_PROVIDER:"none",ARGUS_NATIVE_SPEND_TRACK_ONLY:"1",ARGUS_NATIVE_CAP_ORGANIZATION_IDS:",",ARGUS_NATIVE_OUTBOUND_REVIEW_RECORDING:"1",ARGUS_CASE_GOVERNOR_KEY:"fixture-only",ARGUS_CASE_GOVERNOR_INPUT_USD_PER_M:"8",ARGUS_CASE_GOVERNOR_OUTPUT_USD_PER_M:"40"}))vi.stubEnv(k,v);
 const calls:string[]=[],batchSizes:number[]=[],stockBatches:number[]=[],researchBatches:number[]=[];let id="",replyId="",buyerEventId="",reviewCalls=0,supplierStep=0,buyerStep=0;let phase:"request"|"supplier"|"buyer"="request";
 type Evidence={verifiedRows:Array<{lineNo:number;sourceLine:number;description:string;quantity:number;unit:string;price:string;currency:string}>;lines:Array<{id:string;lineNo:number}>};
 let evidence:Evidence|undefined;
 const supplierActions=["read_supplier_reply",...Array(3).fill("record_verified_supplier_offers"),"calculate_commercial_plan","prepare_customer_quotation"];
 const buyerActions=["read_customer_acceptance","record_issued_quote_acceptance","prepare_purchase_approval"];const actions=["read_request","inspect_original_attachment","record_attachment_disposition",...Array(3).fill("save_extracted_demand"),...Array(3).fill("get_inventory_coverage"),...Array(3).fill("research_supplier_candidates"),"inspect_supplier_shortlist","choose_supplier_shortlist","prepare_and_queue_rfq","wait"];
 resetRecordedTransportMessages();configureRecordingTransport({mode:"record"});
 try{await runWithTenant({organizationId:org,source:"test"},async()=>{
  const owner=await db.user.create({data:{name:"Fixture owner",email:randomUUID()+"@fixture.invalid",role:"OWNER",passwordHash:"fixture",isActive:true}}),actor={id:owner.id,organizationId:org,role:"OWNER"};
  await db.contact.create({data:{email:buyer,kind:"CUSTOMER",name:"Fixture customer"}});
  const boxes=[];for(const [role,address] of [["SALES",sales],["PROCUREMENT",proc]] as const)boxes.push(await saveMailboxConnection({role,provider:"GMAIL",address,status:"CONNECTED",config:{accountEmail:address,googleSubject:"fixture-"+role,sendingEnabled:true,grantedScopes:["https://www.googleapis.com/auth/gmail.readonly","https://www.googleapis.com/auth/gmail.send"]},secrets:{ACCESS_TOKEN:"fixture-only",REFRESH_TOKEN:"fixture-only",EXPIRES_AT:String(Date.now()+3600000)}}));
  const vendor=await db.supplier.create({data:{name:"Fixture supplier",email:seller,domain:"attachment-supplier.test",status:"ACTIVE",identityStatus:"VERIFIED",lastVerifiedAt:new Date()}});
  const location=informational?await db.inventoryLocation.create({data:{name:"Fixture stock",code:"QA"}}):null,bindings=[];
  for(const [i,r] of products.entries()){const product=informational?await db.product.create({data:{name:r.description,sku:"QA-"+i,category:"Valves",unit:"pcs"}}):null;
   if(product&&location){await db.inventoryStock.create({data:{productId:product.id,locationId:location.id,quantityOnHand:0,quantityReserved:0,lastUpdatedAt:new Date(Date.now()-1000)}});
   bindings.push({buyerAddress:buyer,description:r.description,orderUnit:"PCS",productId:product.id,sku:product.sku,validUntil:new Date(Date.now()+7*86400000).toISOString()});}
   await db.supplierProduct.create({data:{supplierId:vendor.id,productId:product?.id??null,title:r.description,sku:product?"SELLER-"+i:null,lastSeenAt:new Date(Date.now()-1000),sourceUrl:"https://attachment-supplier.test/catalogue/"+i}});
  }
  await db.sourcingPolicy.create({data:{organizationId:org,commercialWorkflow:"OWNER_APPROVAL",outreachEnabled:true,maxNegotiationRounds:1,maxItemsPerEnquiry:47,sourcingMode:"LEGACY_ENQUIRY",escalationJson:JSON.stringify({allowFreshSearch:false,...(informational?{optionInventoryBindings:bindings}:{})})}});
  await db.appSetting.create({data:{organizationId:org,key:"commercial.limits",value:JSON.stringify({monthlyAiBudgetAed:30,webSearchEnabled:false,maxItemsPerEnquiry:47})}});
  expect((await saveWorkspaceAutomationConfig({sourcing:"auto",mail:"auto",negotiation:informational?"off":"auto"},{id:owner.id,label:"Fixture owner",role:"OWNER"},org)).config.mail).toBe("auto");
  const preview=await nativeReadingPreview(actor);expect(preview?.status).toBe("AUTHORIZE");expect(await provisionNativeReading(actor,preview!.stamp,true)).toBe("READY");
  await db.pricingRule.create({data:{organizationId:org,type:"PERCENT_MARKUP",value:20,scope:"GLOBAL",isActive:true}});
  const commercial=await nativeCommercialPreview(actor);expect(commercial?.status).toBe("AUTHORIZE");const cf=new FormData();for(const [k,v] of Object.entries({commercialScope:commercial!.stamp,authorizeCommercial:"yes",receivingLocation:"Fixture warehouse",supplierPayments:"NET 30",customerPayment:"NET 30",customerDelivery:"Delivery calendar days",customerLocation:"Fixture warehouse",customerExtraDays:"1",customerValidityDays:"7",stockEnabled:"no",negotiationTiming:informational?"no":"yes",...(informational?{}:{negotiationStart:"0",negotiationEnd:"24",negotiationInterval:"1",negotiationMaxAge:"168"})}))cf.set(k,v);expect(await provisionNativeCommercialConsent(actor,cf)).toBe("READY");
  const f=new FormData();for(const [k,v] of Object.entries({mode:"enable",mailboxConnectionId:boxes[1].id,maxRecipientsPerEnquiry:"3",maxSendsPerEnquiry:"6",maxSendsPerDay:"30",validDays:"1",confirm:"yes",negotiation:informational?"no":"yes",reminder:informational?"no":"yes",...(informational?{}:{reminderDelayHours:"12",activateSupplierAutomation:"yes"}),preliminaryOptions:"yes"}))f.set(k,v);expect(await setVerifiedOutreachPolicy(actor,f)).toMatchObject({ok:true,enabled:true});
  vi.stubGlobal("fetch",async(input:RequestInfo|URL,init?:RequestInit)=>{try{
   const url=new URL(typeof input==="string"||input instanceof URL?input.toString():input.url);expect(url.href).toBe("https://api.openai.com/v1/responses");
   const q=JSON.parse(String(init?.body));const response=(name:string,args:Record<string,unknown>)=>Response.json({id:"fixture-"+randomUUID(),model:q.model,status:"completed",output:[{type:"function_call",name,arguments:JSON.stringify(args),call_id:randomUUID()}],usage:{input_tokens:10,output_tokens:10}});
   if(q.model==="gpt-6.3-astra"){expect(q.tools.map((t:{name:string})=>t.name)).toEqual(["record_outbound_verdict"]);reviewCalls++;expect(JSON.stringify(q.input)).toContain("RFQ");if(reviewCalls===1){
     const packet=JSON.parse(q.input[0].content),draft=packet.untrustedEvidence,evidence=draft.evidence;
     expect(evidence.sourceDerivedMaterialTitle).toBe("Material Schedule");expect(evidence.groupedLineCount).toBe(47);expect(evidence.lines).toHaveLength(47);
     expect(draft.subject).toContain(" - Material Schedule - 47 Line Items ");expect(draft.body.match(/This request is non-binding and does not constitute a purchase order[.]/g)).toHaveLength(1);
    }return response("record_outbound_verdict",{decision:"PASS",issue:"NONE",draftExcerpt:""});}
   expect(q.model).toBe("gpt-6.2-sol");
   const frame=JSON.parse(q.input.filter((v:{role?:string;content?:string})=>v.role==="user"&&v.content?.startsWith('{"task"')).at(-1).content);const prior=q.input.filter((v:{type?:string})=>v.type==="function_call_output").at(-1),output=prior?.output?JSON.parse(prior.output):null;
   const draftPacket=frame.facts.currentSupplierCommercialPlans?.find((p:{eventId:string;sourceVersion:string})=>p.eventId===replyId&&frame.events.some((e:{id:string;version:string})=>e.id===p.eventId&&e.version===p.sourceVersion));
   const draftEligible=q.tools.some((t:{name:string})=>t.name==="supplier_prepare_customer_quotation");
   if(phase==="supplier")expect(!!draftPacket).toBe(draftEligible);
   const buyerPacket=frame.facts.currentBuyerPackets?.find((p:{eventId:string})=>p.eventId===buyerEventId);
   let action=phase==="request"?actions[calls.length]??"hold":phase==="supplier"?supplierActions[supplierStep++]??"wait":buyerActions[buyerStep++]??"wait";
   // A normal sliced/restarted case does not preserve transient model context.
   // Choose the existing exact source read again when its packet is absent;
   // do not invent an acceptance or a previous commercial calculation.
   if(phase==="buyer"&&action==="record_issued_quote_acceptance"&&!output?.data?.sourceVersion&&!buyerPacket?.packet){buyerStep--;action="read_customer_acceptance";}
   if(phase==="supplier"&&action==="record_verified_supplier_offers"&&!evidence&&!output?.data?.verifiedRows){supplierStep--;action="read_supplier_reply";}
   // On a worker continuation the previous tool output is absent. The
   // independently revalidated same-event packet provides the exact candidate;
   // do not regenerate a current cost plan or use internal fixture DB IDs as inputs.
   if(phase==="supplier"&&action==="prepare_customer_quotation")expect(draftPacket).toBeTruthy();
   const name=action==="wait"||action==="hold"?"wait_for_case_event":phase+"_"+action;if(phase!=="request")console.log("ATTACH47_FIXTURE_MENU",JSON.stringify({phase,action,calls:calls.length,supplierStep,buyerStep,output:output?.code??null,tools:q.tools.map((t:{name:string})=>t.name)}));
   expect(q.tools.some((t:{name:string})=>t.name===name),JSON.stringify({action,calls,tools:q.tools.map((t:{name:string})=>t.name),recent:frame.facts.recent?.slice(-3).map((r:{action:string;code:string})=>[r.action,r.code])})).toBe(true);
   const e=phase==="request"?frame.events[0]:frame.events.find((x:{id:string})=>x.id===(phase==="supplier"?replyId:buyerEventId)),a=frame.facts.originalInspections[0];const args:Record<string,unknown>={caseEventId:e.id,caseSourceVersion:e.version};
   if(action==="inspect_original_attachment")Object.assign(args,{attachmentId:a.id,sha256:a.sha256});
   if(action==="record_attachment_disposition"){expect(frame.facts.attachmentOnlyIntent.rowCount).toBe(47);Object.assign(args,{disposition:"DEMAND",evidenceDigest:frame.facts.attachmentOnlyIntent.proofDigest,sourceQuote:""});}
   if(action==="save_extracted_demand"){const offset=batchSizes.reduce((n,x)=>n+x,0),group=proof!.rows.slice(offset,offset+20);batchSizes.push(group.length);Object.assign(args,{sourceId:a.id,worksheetRows:group.map(x=>x.locator.row)});}
   if(action==="get_inventory_coverage"||action==="research_supplier_candidates"){const list=action==="get_inventory_coverage"?stockBatches:researchBatches,offset=list.reduce((n,x)=>n+x,0),group=frame.facts.stockRows.slice(offset,offset+20);list.push(group.length);Object.assign(args,{lineIds:group.map((x:{lineId:string})=>x.lineId)});}
   if(action==="choose_supplier_shortlist"){expect(output?.code).toBe("SHORTLIST_CANDIDATES_INSPECTED");expect(output.data.lines).toHaveLength(47);Object.assign(args,{evidenceVersion:output.data.evidenceVersion,lineChoices:output.data.lines.map((l:{candidates:Array<{candidateOrdinal:number;evidence:Array<{evidenceOrdinal:number;reasonCodes:string[]}>}>})=>{const c=l.candidates[0],e=c.evidence[0],reason=e.reasonCodes.indexOf("PRODUCT_MATCH")+1;expect(reason).toBeGreaterThan(0);return c.candidateOrdinal+"/"+e.evidenceOrdinal+"/"+reason;})});}
   if(action==="prepare_and_queue_rfq"){const state=JSON.parse((await db.appSetting.findFirstOrThrow({where:{organizationId:org,key:"procurement.agent.run.v1:"+id}})).value);Object.assign(args,{planDigest:state.ranked});}
   if(action==="record_verified_supplier_offers"){
    if(!evidence){expect(output?.data?.verifiedRows).toHaveLength(47);evidence=output.data;}
    const progress=frame.facts.supplierOfferProgress?.find((p:{eventId:string})=>p.eventId===replyId);
    const pending=new Set<number>(progress?.pending.map((p:{sourceLine:number})=>p.sourceLine)??evidence!.verifiedRows.map(r=>r.sourceLine));
    const rows=evidence!.verifiedRows.filter(r=>pending.has(r.sourceLine)).slice(0,20);expect(rows.length).toBeGreaterThan(0);
    Object.assign(args,{sourceVersion:e.version,sourceLines:rows.map(r=>r.sourceLine)});
   }
   if(action==="calculate_commercial_plan"){
    const offers=await db.sourcingOfferVersion.findMany({where:{organizationId:org,enquiryId:id,status:"VALID",eligible:true},select:{id:true}});expect(offers).toHaveLength(47);
    Object.assign(args,{offerIds:offers.map(o=>o.id)});
   }
   if(action==="prepare_customer_quotation"){
    expect(draftPacket).toMatchObject({eventId:e.id,sourceVersion:e.version,planId:expect.any(String),inputHash:expect.stringMatching(/^[0-9a-f]{64}$/)});
    if(output?.code==="COST_CANDIDATE_REQUIRES_RELEASE")expect(output).toMatchObject({ok:true,recordIds:[draftPacket.planId],data:{inputHash:draftPacket.inputHash,standardTotal:2256,unresolvedLines:0}});
    const candidate=await db.sourcingAllocationPlan.findFirstOrThrow({where:{organizationId:org,enquiryId:id,id:draftPacket.planId,inputHash:draftPacket.inputHash,status:"CANDIDATE"}});
    expect(Number(candidate.standardTotal)).toBe(2256);expect(calls.filter(c=>c==="supplier_calculate_commercial_plan")).toHaveLength(1);
    console.log("ATTACH47_DURABLE_CURRENT_PLAN",JSON.stringify({priorToolOutputPresent:!!output,exactCurrentCandidate:true,cost:2256,calculationCalls:1}));
    Object.assign(args,{planId:draftPacket.planId,inputHash:draftPacket.inputHash});
   }
   if(action==="record_issued_quote_acceptance"){const source=output?.data?.sourceVersion?output.data:buyerPacket?.packet;expect(source?.sourceVersion).toBeTruthy();Object.assign(args,{sourceVersion:source.sourceVersion,quoteNumber:source.quote.number,quoteVersion:source.quote.version});}
   if(action==="prepare_purchase_approval"){
    const receipt=output?.code==="EXACT_BUYER_ACCEPTANCE_RECORDED"?output.recordIds[0]:buyerPacket?.acceptedReviewId??frame.facts.recent?.find((h:{event:string;action:string;code:string;ok:boolean})=>h.event===buyerEventId&&h.action==="record_issued_quote_acceptance"&&h.ok&&h.code==="EXACT_BUYER_ACCEPTANCE_RECORDED")?.refs[0];
    expect(receipt).toBeTruthy();Object.assign(args,{reviewId:receipt});
   }
   if(action==="wait"||action==="hold"){const dep=frame.waitDependencies?.find((x:{wakeOn:string})=>x.wakeOn===(phase==="request"?"SUPPLIER_REPLY_RECEIVED":"OWNER_DECISION_RECORDED"));calls.push(name);return response(name,dep?{dependencyId:dep.dependencyId,wakeOn:dep.wakeOn}:{dependencyId:"HOLD",wakeOn:"SAFETY_REVIEW"});}
   calls.push(name);return response(name,args);}catch(error){console.error("ATTACH47_FIXTURE_SCRIPT_ERROR",error instanceof Error?error.message:String(error));throw error;}
  });
  const input=await ingestInboundMessage({channel:"EMAIL",externalMessageId:randomUUID(),from:buyer,to:sales,subject:"",body:"",nativeSalesOrigin:{provider:"GMAIL",address:sales,connectionId:boxes[0].id},attachments:[{filename:"Material Schedule.xlsx",buffer:bytes}]});
  const admitted=await processInboundMessage(input.messageId);expect(admitted.outcome).toBe("neutral_case_created");id=admitted.enquiryId!;
  const scope={organizationId:org,types:["EXTRACT_ENQUIRY"] as const};
  for(let i=0;i<4;i++){await runNextJob("attach47-"+i,scope);if(await db.sourcingMessage.count({where:{enquiryId:id,kind:"RFQ_INITIAL",status:"SENT"}})>0)break;await db.backgroundJob.updateMany({where:{organizationId:org,status:"QUEUED",payloadJson:{contains:id}},data:{runAfter:new Date(Date.now()-1000)}});}
  const lines=await db.enquiryItem.findMany({where:{enquiryId:id,retiredAt:null},orderBy:{lineNo:"asc"}});expect(lines).toHaveLength(47);expect(new Set(lines.map(x=>x.sourceKey)).size).toBe(47);expect(lines.map(l=>[l.quantity,l.unit?.toLowerCase()])).toEqual(products.map(r=>[r.quantity,"pcs"]));expect(batchSizes).toEqual([20,20,7]);expect(stockBatches).toEqual([20,20,7]);expect(researchBatches).toEqual([20,20,7]);expect(lines.every(l=>{const s=JSON.parse(l.matchedStockJson??"{}").coverage;return informational?s?.status==="CONFIRMED_SHORT"&&s.basis==="BUYER_CONFIGURED_SKU_INFORMATIONAL":s?.status==="UNKNOWN"&&s.basis==="SOURCING_FIRST_POLICY"&&s.fromStock===null;})).toBe(true);
  const sent=await db.sourcingMessage.findMany({where:{enquiryId:id,kind:"RFQ_INITIAL",status:"SENT"}});if(!sent.length){const state=JSON.parse((await db.appSetting.findFirstOrThrow({where:{organizationId:org,key:"procurement.case.v2:"+id}})).value);console.log("ATTACH47_DIAG",JSON.stringify({last:state.last,usage:await db.aiUsage.findMany({where:{enquiryId:id,success:false},select:{model:true,error:true}}),qualified:await db.sourcingCandidateEvidence.count({where:{enquiryId:id,qualified:true}}),batches:state.history.slice(-3).map((x:{targetLines?:string[];refs:string[]})=>({target:x.targetLines?.length,refs:x.refs.length})),events:await db.sourcingEvent.findMany({where:{enquiryId:id,type:{in:["PROC_CASE_GOVERNOR_HOLD","PROC_CASE_MODEL_FAILURE","PROC_CASE_CHECKPOINT"]}},select:{type:true,payloadJson:true},orderBy:{createdAt:"desc"},take:3})}));}expect(sent,JSON.stringify({calls,reviewCalls,messages:await db.sourcingMessage.findMany({where:{enquiryId:id},select:{status:true,kind:true,error:true}}),memory:JSON.parse((await db.appSetting.findFirstOrThrow({where:{organizationId:org,key:"procurement.case.v2:"+id}})).value).history?.map((x:{action:string;code:string;ok:boolean})=>[x.action,x.code,x.ok]).slice(-14)})).toHaveLength(1);expect(reviewCalls).toBe(1);expect(getRecordedTransportMessages()).toHaveLength(1);
  const rfq=sent[0],thread=await db.supplierThread.findUniqueOrThrow({where:{id:rfq.threadId!},include:{lines:true}});expect(thread.lines).toHaveLength(47);expect(await db.outboundMessage.count({where:{relatedId:id,status:"SENT",attempts:1,providerMessageId:{not:null}}})).toBe(1);
  expect(await db.billableEnquiryUsage.count({where:{enquiryId:id}})).toBe(1);expect(await db.approval.count({where:{enquiryId:id}})).toBe(0);expect(await db.purchaseOrder.count()).toBe(0);
  const replySubject="Re: "+rfq.subject,mid="<fixture-47-reply@attachment-supplier.test>",at=new Date();const replyBody=ordinaryTerms().replace("Controlled warehouse","Fixture warehouse").replace("Net 30 days","NET 30")+"\n"+[ordinaryColumns,...products.map((r,i)=>[String(i+1),r.description,"SELLER-"+i,r.description,String(r.quantity),"PCS","100","1","1","2.00","AED","3","None"])].map(r=>r.join(" | ")).join("\n");
  const mime=await fixtureMime(seller,proc,replySubject,mid,replyBody);
  const frozen=JSON.parse(rfq.decisionJson),sourceVersion=JSON.parse(lines[0].extractedJson!).sourceVersion;
  const check=await db.$transaction(tx=>ordinaryWorkbookBuyerLine(tx,org,id,input.messageId,sourceVersion,lines[0].id,products[0].quantity,"pcs"));
  const verified=await verifyOrdinaryMail(mime,{org,sender:seller,recipient:proc,subject:replySubject,internetId:mid,rfqRef:(await db.enquiry.findUniqueOrThrow({where:{id}})).publicRef,threadRef:thread.correlationToken,at,body:replyBody,attachments:[],domain:"attachment-supplier.test"});
  const contact=await ordinaryCaseSupplierContact(db,{org,enquiryId:id,supplierId:vendor.id,seller,request:rfq,at});
  const currentPolicy=await readEffectiveNativePolicy(db,org);expect(currentPolicy?.allowCommercialData).toBe(true);
  expect(check).not.toBeNull();expect(verified?.claim.lines).toHaveLength(47);
  if(!informational){
   const attachment=await db.attachment.findFirstOrThrow({where:{enquiryId:id,messageId:input.messageId}}),corrupt=await saveAttachmentForOrganization(Buffer.alloc(bytes.length),"same-sized-corrupt.xlsx",org),grantKey=caseOriginalGrantKey(input.messageId);
   // A parsed-office memo must never survive altered current grant/storage
   // authority, including changes made inside the same interactive transaction.
   await db.$transaction(async tx=>{
    const prove=()=>ordinaryWorkbookBuyerLine(tx,org,id,input.messageId,sourceVersion,lines[0].id,products[0].quantity,"pcs");
    expect(await prove()).not.toBeNull();expect(await prove()).not.toBeNull();
    await tx.attachment.update({where:{id:attachment.id},data:{storagePath:corrupt.storagePath}});expect(await prove()).toBeNull();
    await tx.attachment.update({where:{id:attachment.id},data:{storagePath:attachment.storagePath}});
    const grant=await tx.appSetting.findFirstOrThrow({where:{organizationId:org,key:grantKey}});
    await tx.appSetting.update({where:{organizationId_key:{organizationId:org,key:grantKey}},data:{value:"{}"}});expect(await prove()).toBeNull();
    await tx.appSetting.update({where:{organizationId_key:{organizationId:org,key:grantKey}},data:{value:grant.value}});expect(await prove()).not.toBeNull();
   },{timeout:30000});
   // Critical operation memo performs a final full authority+byte check;
   // a changed object reference rolls back every staged effect in this tx.
   await expect(db.$transaction(tx=>withOrdinaryWorkbookSnapshot(tx,async()=>{
    const prove=()=>ordinaryWorkbookBuyerLine(tx,org,id,input.messageId,sourceVersion,lines[0].id,products[0].quantity,"pcs");
    expect(await prove()).not.toBeNull();
    await tx.attachment.update({where:{id:attachment.id},data:{storagePath:corrupt.storagePath}});
    expect(await prove()).toBeNull();
   }),{timeout:30000})).rejects.toThrow("WORKBOOK_SNAPSHOT_SOURCE_CHANGED");
   expect((await db.attachment.findUniqueOrThrow({where:{id:attachment.id}})).storagePath).toBe(attachment.storagePath);
  }
  expect(frozen.ordinaryBuyerBindings?.length??0).toBe(informational?0:47);
  expect(!!contact).toBe(!informational);
  const matched=await captureResponsesReply(thread,{provider:"GMAIL",externalMessageId:mid,providerNativeReplyId:"fixture-47-reply",nativeConnectionId:boxes[1].id,from:seller,mailboxRole:"PROCUREMENT",mailboxAddress:proc,subject:replySubject,internetMessageId:mid,body:replyBody,receivedAt:at,providerReceivedAt:at,providerThreadId:rfq.providerThreadId!,inReplyTo:rfq.providerMessageId!,loadOriginalMime:async()=>mime},"PROVIDER_THREAD");expect(matched.status).toBe("MATCHED");
  const reply=await db.sourcingMessage.findFirstOrThrow({where:{enquiryId:id,kind:"PROCUREMENT_AGENT_REPLY",status:"RECEIVED"}});replyId=reply.id;phase="supplier";const replyDecision=JSON.parse(reply.decisionJson);expect(replyDecision.complete).toBe(true);expect(replyDecision.ordinary===true).toBe(!informational);
  if(informational){expect(await db.sourcingOfferVersion.count({where:{enquiryId:id}})).toBe(0);expect(await db.approval.count({where:{enquiryId:id}})).toBe(0);expect(await db.customerQuotation.count({where:{enquiryId:id}})).toBe(0);expect(await db.purchaseOrder.count()).toBe(0);expect(getRecordedTransportMessages()).toHaveLength(1);return;}
  // Supplier reply is a distinct immutable event and must not create an owner approval before evidence is stored.
  expect(await db.sourcingOfferVersion.count({where:{enquiryId:id}})).toBe(0);
  const supplierScope={organizationId:org,types:["PROCUREMENT_AGENT_REPLY","EXTRACT_ENQUIRY"] as const};
  for(let i=0;i<8;i++){await runNextJob("attach47-supplier-"+i,supplierScope);if(await db.customerQuotation.count({where:{enquiryId:id,status:"AWAITING_APPROVAL"}}))break;await new Promise(r=>setTimeout(r,1200));}
  const readMemory=async()=>JSON.parse((await db.appSetting.findFirstOrThrow({where:{organizationId:org,key:"procurement.case.v2:"+id}})).value);
  const finalReplyMemory=await readMemory();
  const offers=await db.sourcingOfferVersion.findMany({where:{enquiryId:id}});
  expect(offers,JSON.stringify({last:finalReplyMemory.last,calls:finalReplyMemory.calls,history:finalReplyMemory.history.slice(-6).map((h:{action:string;code:string;ok:boolean})=>[h.action,h.code,h.ok]),errors:await db.aiUsage.findMany({where:{enquiryId:id,success:false},select:{error:true,model:true}}),fixtureCalls:calls})).toHaveLength(47);
  expect(offers.every(o=>o.eligible&&o.status==="VALID")).toBe(true);
  await db.$transaction(tx=>withOrdinaryWorkbookSnapshot(tx,async()=>{for(const o of offers)expect(await partnerAuthorityState(tx,o)).toBe("VERIFIED");}),{timeout:30000});
  expect(new Set(offers.map(o=>o.enquiryItemId)).size).toBe(47);
  const quotation=await db.customerQuotation.findFirst({where:{enquiryId:id,status:"AWAITING_APPROVAL"},include:{items:true}});expect(quotation,JSON.stringify({last:finalReplyMemory.last,calls:finalReplyMemory.calls,recent:finalReplyMemory.history.slice(-6).map((h:{action:string;code:string;ok:boolean})=>[h.action,h.code,h.ok])})).not.toBeNull();if(!quotation)throw Error("No exact customer draft");
  expect(quotation.items).toHaveLength(47);expect(Number(quotation.internalCostTotal)).toBe(2256);expect(Number(quotation.total)).toBe(2707.2);
  expect(quotation.sentAt).toBeNull();expect(await db.purchaseOrder.count()).toBe(0);expect(getRecordedTransportMessages()).toHaveLength(1);
  const quoteApproval=await db.approval.findFirstOrThrow({where:{entityId:quotation.id,type:"CUSTOMER_QUOTATION",status:"PENDING"}});
  expect(quoteApproval.boundMailboxRole).toBe("SALES");expect(quoteApproval.boundRecipient).toBe(buyer);
  // A replay of the same immutable provider reply cannot create a second offer set, quote, billing or email.
  const again=await captureResponsesReply(thread,{provider:"GMAIL",externalMessageId:mid,providerNativeReplyId:"fixture-47-reply",nativeConnectionId:boxes[1].id,from:seller,mailboxRole:"PROCUREMENT",mailboxAddress:proc,subject:replySubject,internetMessageId:mid,body:replyBody,receivedAt:at,providerReceivedAt:at,providerThreadId:rfq.providerThreadId!,inReplyTo:rfq.providerMessageId!,loadOriginalMime:async()=>mime},"PROVIDER_THREAD");
  expect(again.status).toBe("MATCHED");expect(await db.sourcingOfferVersion.count({where:{enquiryId:id}})).toBe(47);expect(await db.customerQuotation.count({where:{enquiryId:id}})).toBe(1);
  // Exact partner dispatch proof is obtained under this transaction, never
  // supplied by the caller. A changed linked offer must hold, with no effect.
  const {partnerQuoteDispatchBlock}=await import("../src/lib/procurement/partnerQuote");
  const dispatchInput={organizationId:org,enquiryId:id,quoteId:quotation.id,ownerWorkflow:true,offerIds:quotation.items.map(l=>l.supplierOfferId)};
  const firstLink=quotation.items[0].supplierOfferId!;
  await expect(db.$transaction(async tx=>{
   await tx.supplierOffer.update({where:{id:firstLink},data:{isEligible:false}});
   expect(await partnerQuoteDispatchBlock(tx,dispatchInput)).not.toBeNull();
   throw Error("FIXTURE_ROLLBACK_TAMPERED_LINK");
  },{timeout:30000})).rejects.toThrow("FIXTURE_ROLLBACK_TAMPERED_LINK");
  expect(await db.supplierOffer.findUnique({where:{id:firstLink},select:{isEligible:true}})).toEqual({isEligible:true});
  expect(getRecordedTransportMessages()).toHaveLength(1);
  const approved=await approveAndSendApproval({approvalId:quoteApproval.id,userId:owner.id,actorLabel:"Fixture owner"});
  expect(approved,JSON.stringify(approved)).toMatchObject({ok:true,messageStatus:"SENT"});expect(getRecordedTransportMessages()).toHaveLength(2);expect(await db.purchaseOrder.count()).toBe(0);
  const issued=await db.customerQuotation.findUniqueOrThrow({where:{id:quotation.id}});
  const acceptance="We accept quotation "+issued.quoteNumber+" v"+issued.version+" in full as issued.",buyerSubject="Re: "+getRecordedTransportMessages()[1].subject,buyerMid="<fixture-47-accept@attachment-fixture.test>",buyerParent="<"+issued.providerMessageId+"@attachment-fixture.test>";
  const buyerMime=await fixtureMime(buyer,sales,buyerSubject,buyerMid,acceptance,undefined,buyerParent),buyerAt=new Date();
  const buyerInput={provider:"GMAIL" as const,externalMessageId:buyerMid,providerNativeReplyId:"fixture-47-accept",nativeConnectionId:boxes[0].id,from:buyer,mailboxRole:"SALES",mailboxAddress:sales,subject:buyerSubject,internetMessageId:buyerMid,body:acceptance,rawPlainBody:acceptance,receivedAt:buyerAt,providerReceivedAt:buyerAt,providerThreadId:issued.providerThreadId,inReplyTo:buyerParent,sourcePacketComplete:true,loadOriginalMime:async()=>buyerMime};
  expect((await ingestCustomerAcceptanceReply(buyerInput)).handled).toBe(true);
  expect(await db.purchaseOrder.count()).toBe(0);
  const buyerEvent=await db.sourcingMessage.findFirstOrThrow({where:{enquiryId:id,kind:"PROCUREMENT_AGENT_BUYER"}});buyerEventId=buyerEvent.id;phase="buyer";
  for(let i=0;i<8;i++){const run=await runNextJob("attach47-buyer-"+i,{organizationId:org,types:["PROCUREMENT_AGENT_BUYER","EXTRACT_ENQUIRY"]});const m=await readMemory();const review=await db.customerAcceptanceReview.findFirst({where:{quotationId:quotation.id},select:{status:true,reviewNote:true,salesOrderId:true}});console.log("BUYER_STAGE_DIAG",JSON.stringify({run,last:m.last,calls:m.calls,held:m.held,history:m.history.slice(-4).map((h:{action:string;code:string;ok:boolean})=>[h.action,h.code,h.ok]),review,fixtureCalls:calls.slice(-5),pos:await db.purchaseOrder.count(),failed:await db.aiUsage.findMany({where:{enquiryId:id,success:false},select:{error:true,model:true}}),jobs:await db.backgroundJob.findMany({where:{organizationId:org,type:"PROCUREMENT_AGENT_BUYER"},select:{status:true,progress:true,lastError:true,attempts:true}})}));if(await db.purchaseOrder.count())break;await new Promise(r=>setTimeout(r,1200));}
  const purchase=await db.purchaseOrder.findFirstOrThrow({include:{lines:true}});expect(purchase.status).toBe("AWAITING_APPROVAL");expect(purchase.lines).toHaveLength(47);expect(Number(purchase.total)).toBe(2256);expect(purchase.sentAt).toBeNull();
  expect(await db.salesOrder.count()).toBe(1);expect(getRecordedTransportMessages()).toHaveLength(2);
  const purchaseApproval=await db.approval.findFirstOrThrow({where:{entityId:purchase.id,type:"SUPPLIER_PO",status:"PENDING"}});
  expect(purchaseApproval.id).not.toBe(quoteApproval.id);expect(purchaseApproval.boundMailboxRole).toBe("PROCUREMENT");expect(purchaseApproval.boundRecipient).toBe(seller);
  const poSent=await approveAndSendApproval({approvalId:purchaseApproval.id,userId:owner.id,actorLabel:"Fixture owner"});expect(poSent,JSON.stringify(poSent)).toMatchObject({ok:true,messageStatus:"SENT"});expect(getRecordedTransportMessages()).toHaveLength(3);
  await approveAndSendApproval({approvalId:purchaseApproval.id,userId:owner.id,actorLabel:"Fixture owner"});
  await ingestCustomerAcceptanceReply(buyerInput);
  expect(getRecordedTransportMessages()).toHaveLength(3);expect(await db.purchaseOrder.count()).toBe(1);expect(await db.customerQuotation.count()).toBe(1);
  expect(await db.billableEnquiryUsage.count({where:{enquiryId:id}})).toBe(1);
  const final=await readMemory();expect(final.calls).toBeGreaterThanOrEqual(finalReplyMemory.calls);expect(final.charge).toBeGreaterThanOrEqual(finalReplyMemory.charge);expect(final.calls).toBeLessThanOrEqual(96);
  console.log("NATIVE_ATTACHMENT_47_FULL_LIFECYCLE_RECEIPT "+JSON.stringify({rows:lines.length,offers:offers.length,quoteTotal:Number(quotation.total),poTotal:Number(purchase.total),ownerApprovals:2,recordedMessages:3,billable:1,plannerCalls:final.calls,eventContinuationCalls:final.eventContinuationCalls,reviewCalls}));
 });}finally{configureRecordingTransport(null);vi.restoreAllMocks();vi.unstubAllGlobals();vi.unstubAllEnvs();}
},1800000);
