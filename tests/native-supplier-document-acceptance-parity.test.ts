import {saveWorkspaceAutomationConfig} from "../src/lib/automation/workspaceControls";

import PDFDocument from "pdfkit";
import ExcelJS from "exceljs";
import {randomUUID,createHash} from "node:crypto";
import {expect,it,vi} from "vitest";
import {db,rawDb} from "../src/lib/db";
import {runWithTenant} from "../src/lib/tenant";
import {saveMailboxConnection} from "../src/lib/email/mailboxes";
import {deriveIntakePolicy} from "../src/lib/procurement/defaultIntakePolicy";
import {nativeReadingPreview,provisionNativeReading} from "../src/lib/procurement/existingTenantIntakePolicy";
import {nativeCommercialPreview,provisionNativeCommercialConsent,readEffectiveNativePolicy} from "../src/lib/procurement/nativeCommercialConsent";
import {ingestInboundMessage,processInboundMessage} from "../src/lib/workflow/enquiry";
import {ingestSupplierReply} from "../src/lib/workflow/supplierReply";
import {ingestCustomerAcceptanceReply} from "../src/lib/orders/customerAcceptance";
import {runNextJob} from "../src/lib/workflow/process";
import {approveAndSendApproval} from "../src/lib/workflow/approvals";
import {importCompanyBuyerCatalogue} from "../src/lib/procurement/buyerCatalogue";
import {partnerAuthorityState} from "../src/lib/procurement/signedOfferAuthority";
import {parseOrdinaryQuote,verifyOrdinaryMail} from "../src/lib/procurement/ordinaryMail";
import {getRecordedTransportMessages,resetRecordedTransportMessages} from "../src/lib/unattended/transport";
import {controlledPartners} from "./fixtures/procurementPartner";
import {cols,terms,fixtureMime,fixtureQuotePdf} from "./fixtures/ordinaryProcurementMail";

const productName="Gate valve 1 inch SS316 Class 150";
const freightTerms=()=>terms().replace("Freight: Included in unit price","Freight: AED 25 per shipment")+"\nPrice basis: EXW\nShipment: All quoted items will be shipped in one combined shipment.\nFreight scope: Applies to any subset of the quoted lines at their quoted quantities\nFreight payable to: supplier";
async function fixtureBuyerPoWorkbook(lines:string[]){const w=new ExcelJS.Workbook(),sheet=w.addWorksheet("Purchase order");for(const line of lines){const i=line.indexOf(": ");sheet.addRow(i<0?[line]:[line.slice(0,i),line.slice(i+2)]);}return Buffer.from(await w.xlsx.writeBuffer());}
const row=["1",productName,"QA-SELLER-VALVE",productName,"10","PCS","50","10","1","12.00","AED","3","None"];
async function fixtureQuoteWorkbook(){const w=new ExcelJS.Workbook(),sheet=w.addWorksheet("Quotation");sheet.addRow(cols);sheet.addRow(row);return Buffer.from(await w.xlsx.writeBuffer());}
async function fixtureBuyerPoPdf(lines:string[]){const d=new PDFDocument({size:"A4",compress:false}),parts:Buffer[]=[];const bytes=new Promise<Buffer>(resolve=>{d.on("data",p=>parts.push(p));d.on("end",()=>resolve(Buffer.concat(parts)));});d.fontSize(10);for(const [n,line] of lines.entries())d.text(line,40,35+n*19,{lineBreak:false});d.end();return bytes;}


it("ordinary signed supplier document cannot infer missing charges, one unscoped price or expired offer",async()=>{
 const body=freightTerms(),context={org:"fixture",sender:"quotes@supplier-doc.test",recipient:"proc@buyer-doc.test",domain:"supplier-doc.test",subject:"Re: RFQ [ARGUS-RFQ:fixture-token]",internetId:"<fixture@supplier-doc.test>",rfqRef:"CASE-QA-01",threadRef:"fixture-token",at:new Date()};
 const pdf=await fixtureQuotePdf([cols,row]);
 const verify=async(text:string,buffer=pdf)=>{
  const mime=await fixtureMime(context.sender,context.recipient,context.subject,context.internetId,text,buffer);
  return verifyOrdinaryMail(mime,{...context,body:text,attachments:[{filename:"offer.pdf",buffer}]});
 };
 try{
  expect((await verify(body))?.claim).toMatchObject({version:2,freightTerms:{amount:"25",currency:"AED",payee:"supplier"}});
  for(const bad of [body.replace("\nTax: 0%",""),body.replace("\nDuty: Included in unit price",""),body.replace("Price basis: EXW","Price basis: delivered"),body.replace(/Valid until: \d{4}-\d{2}-\d{2}/,"Valid until: 2000-01-01"),body.replace("Freight: AED 25 per shipment","Freight: 25")]){
   expect(await verify(bad),bad).toBeNull();
  }
  // The two native text baselines alone do not prove a table. Full ruled geometry is mandatory.
  expect(await verify(body,await fixtureQuotePdf([cols,row],false))).toBeNull();
  // A truncated single-row table may not silently manufacture its missing price.
  expect(await verify(body,await fixtureQuotePdf([cols,row.map((v,i)=>i===9?'':v)]))).toBeNull();
  // No supplier price can be attributed to two products without scoped row identity.
  const unscoped=await fixtureQuotePdf([cols,["1","","","","","","","","","12.00","AED","3","None"],["2","Valve 2 inch SS316 Class 150","QA-OTHER","Valve 2 inch SS316 Class 150","2","PCS","50","1","1","","AED","3","None"]]);
  expect(await verify(body,unscoped)).toBeNull();
  expect(parseOrdinaryQuote({...context,body:body+"\nUnit price: AED 12 for all items"},undefined,"a".repeat(64))).toBeNull();
 }finally{vi.restoreAllMocks();}
});

it.each(["correct","wrong-version","excel-natural","natural-wrong-subject","attached-po","attached-xlsx","changed-quantity"] as const)("native grouped RFQ, exact supplier PDF AED 145, both commercial approval gates (%s)",async scenario=>{
 const url=new URL(process.env.DATABASE_URL!);
 expect(url.hostname).toBe("127.0.0.1");expect(url.pathname).toMatch(/^\/argus_vt_[0-9a-f]{12}_test_/);expect(process.env.ARGUS_TRANSPORT).toBe("recording");expect(process.env.NODE_OPTIONS).toContain("integration-net-fence");
 const org=(await rawDb.organization.create({data:{name:"Native supplier document test",slug:"supplier-doc-"+randomUUID(),defaultCurrency:"AED",taxEnabled:false,minMarginPct:0}})).id;
 const sales="sales@buyer-doc.test",buyer="buyer@buyer-doc.test",proc="proc@buyer-doc.test",seller="quotes@supplier-doc.test",intro="Please quote:",request=intro+"\n1. "+productName+" - 10 PCS";
 const requestActions=["request_read_request","request_record_case_disposition","request_save_extracted_demand","request_get_inventory_coverage","request_research_supplier_candidates","request_inspect_supplier_shortlist","request_choose_supplier_shortlist","request_prepare_and_queue_rfq"];
 const supplierActions=["supplier_read_supplier_reply","supplier_record_supplier_offers","supplier_calculate_commercial_plan","supplier_prepare_customer_quotation"];
 const buyerOrder=["attached-po","attached-xlsx","changed-quantity"].includes(scenario),negative=["wrong-version","natural-wrong-subject","changed-quantity"].includes(scenario);
 const buyerActions=["buyer_read_customer_acceptance",buyerOrder?"buyer_record_customer_acceptance":"buyer_record_issued_quote_acceptance",...(!negative?["buyer_prepare_purchase_approval"]:[])];
 let phase:"request"|"supplier"|"buyer"="request",turn=0;
 const calls:string[]=[];
 for(const [k,v] of Object.entries({ARGUS_RESPONSES_ENABLED:"1",ARGUS_AGENT_FIRST_ENABLED:"1",ARGUS_RESPONSES_MODEL:"gpt-6.2-sol",ARGUS_RESPONSES_API_KEY:"fixture-only",ARGUS_RESPONSES_INPUT_USD_PER_M:"2",ARGUS_RESPONSES_OUTPUT_USD_PER_M:"10",ARGUS_RESPONSES_MAX_TURNS:"16",ARGUS_RESPONSES_MAX_CALLS:"24",ARGUS_RESPONSES_PUBLIC_SEARCH:"0",WEB_SEARCH_PROVIDER:"none"}))vi.stubEnv(k,v);
 vi.stubGlobal("fetch",async(input:RequestInfo|URL,init?:RequestInit)=>{
  const u=new URL(typeof input==="string"||input instanceof URL?input.toString():input.url);if(u.href!=="https://api.openai.com/v1/responses"||init?.method!=="POST")throw Error("No external network in recording test");
  const q=JSON.parse(String(init.body));expect(q.model).toBe("gpt-6.2-sol");
  const f=JSON.parse(q.input.filter((v:{role?:string;content?:string})=>v.role==="user"&&typeof v.content==="string"&&v.content.startsWith('{"task"')).at(-1).content);
  const e=f.events.find((x:{lane:string})=>x.lane===phase);
  const prevRaw=q.input.filter((v:{type?:string})=>v.type==="function_call_output").at(-1)?.output;
  const prev=typeof prevRaw==="string"?JSON.parse(prevRaw):Array.isArray(prevRaw)?JSON.parse(prevRaw.find((x:{type:string})=>x.type==="input_text").text):null;
  const names=phase==="request"?requestActions:phase==="supplier"?supplierActions:buyerActions;
  const name=names[turn++]??"wait_for_case_event";
  expect(q.tools.some((t:{name:string})=>t.name===name),JSON.stringify({phase,name,tools:q.tools.map((x:{name:string})=>x.name),facts:f.facts})).toBe(true);
    const waiting=name==="wait_for_case_event"&&!(phase==="buyer"&&negative)?f.waitDependencies?.find((d:{wakeOn:string})=>d.wakeOn===(phase==="request"?"SUPPLIER_REPLY_RECEIVED":"OWNER_DECISION_RECORDED")):null;
  if(name==="wait_for_case_event"&&!(phase==="buyer"&&negative))expect(waiting,JSON.stringify({phase,dependencies:f.waitDependencies,facts:f.facts})).toBeTruthy();
  const args:Record<string,unknown>=name==="wait_for_case_event"?(waiting?{dependencyId:waiting.dependencyId,wakeOn:waiting.wakeOn}:{dependencyId:"HOLD",wakeOn:"SAFETY_REVIEW"}):{caseEventId:e.id,caseSourceVersion:e.version};
  if(name==="request_record_case_disposition")Object.assign(args,{disposition:"DEMAND",sourceQuote:intro});
  if(name==="request_save_extracted_demand")Object.assign(args,{sourceId:e.id,sourceVersion:e.version,rows:[{sourceLine:2,description:productName,quantityText:"10",unitText:"PCS"}]});
  if(name==="request_get_inventory_coverage"||name==="request_research_supplier_candidates")Object.assign(args,{lineIds:f.facts.stockRows.map((r:{lineId:string})=>r.lineId)});
  if(name==="request_choose_supplier_shortlist"){expect(prev.code).toBe("SHORTLIST_CANDIDATES_INSPECTED");Object.assign(args,{evidenceVersion:prev.data.evidenceVersion,lines:prev.data.lines.map((l:{lineId:string;candidates:Array<{candidateId:string;evidence:Array<{evidenceId:string}>}>})=>({lineId:l.lineId,choices:l.candidates.map(c=>({candidateId:c.candidateId,evidenceId:c.evidence[0].evidenceId,reasonCodes:["PRODUCT_MATCH"]}))}))});}
  if(name==="request_prepare_and_queue_rfq")Object.assign(args,{planDigest:prev.data.planDigest});
  if(name==="supplier_record_supplier_offers"){
   expect(prev.data.verifiedRows).toHaveLength(1);const r=prev.data.verifiedRows[0];
   Object.assign(args,{sourceVersion:e.version,rows:[{lineId:prev.data.lines.find((l:{lineNo:number})=>l.lineNo===r.lineNo).id,description:r.description,quantityText:String(r.quantity),unitText:r.unit,priceText:r.price,currency:r.currency,sourceLine:r.sourceLine}]});
  }
  if(name==="supplier_calculate_commercial_plan")Object.assign(args,{offerIds:prev.recordIds});
  if(name==="supplier_prepare_customer_quotation"){expect(prev).toMatchObject({ok:true,code:"COST_CANDIDATE_REQUIRES_RELEASE",data:{standardTotal:145,unresolvedLines:0}});Object.assign(args,{planId:prev.recordIds[0],inputHash:prev.data.inputHash});}
  if(name==="buyer_record_issued_quote_acceptance"){if(scenario==="excel-natural")expect(prev.data).toMatchObject({directQuoteParent:false,exactIssuedQuoteContext:true});if(scenario==="natural-wrong-subject")expect(prev.data).toMatchObject({directQuoteParent:false,exactIssuedQuoteContext:false});Object.assign(args,{sourceVersion:prev.data.sourceVersion,quoteNumber:prev.data.quote.number,quoteVersion:prev.data.quote.version});}
  if(name==="buyer_record_customer_acceptance"){expect(prev.data.purchaseDocument).toBeTruthy();const q=prev.data.quote;Object.assign(args,{sourceVersion:prev.data.sourceVersion,poNumber:"FIXTURE-PO-123",quoteNumber:q.number,quoteVersion:q.version,currency:q.currency,payment:q.payment,delivery:q.delivery,address:q.address,taxAmount:q.tax,lines:q.lines.map((l:{ref:string;description:string;quantity:number;unit:string;unitPrice:number})=>({lineRef:l.ref,description:l.description,quantity:scenario==="changed-quantity"?l.quantity-1:l.quantity,unit:l.unit,unitPrice:l.unitPrice}))});}
  if(name==="buyer_prepare_purchase_approval"){expect(prev.code).toBe("EXACT_BUYER_ACCEPTANCE_RECORDED");Object.assign(args,{reviewId:prev.recordIds[0]});}
  if(name==="wait_for_case_event"&&phase==="buyer"&&negative)expect(prev).toMatchObject({ok:false,code:"TOOL_SCOPE_OR_SOURCE_INVALID"});
  calls.push(name);
  return Response.json({id:"fixture-"+calls.length,model:q.model,status:"completed",output:[{type:"function_call",name,arguments:JSON.stringify(args),call_id:"call-"+calls.length}],usage:{input_tokens:1,output_tokens:1}});
 });
 resetRecordedTransportMessages();
 try{await runWithTenant({organizationId:org,source:"test"},async()=>{
  const owner=await db.user.create({data:{name:"Fixture owner",email:randomUUID()+"@fixture.test",role:"OWNER",isActive:true,passwordHash:"fixture"}});
  await db.contact.create({data:{email:buyer,kind:"CUSTOMER",name:"Fixture buyer"}});
  let salesId="",procId="";
  for(const [role,address] of [["SALES",sales],["PROCUREMENT",proc]] as const){const box=await saveMailboxConnection({role,provider:"GMAIL",address,status:"CONNECTED",config:{accountEmail:address,googleSubject:"fixture-"+role,sendingEnabled:true,grantedScopes:["https://www.googleapis.com/auth/gmail.readonly","https://www.googleapis.com/auth/gmail.send"]},secrets:{ACCESS_TOKEN:"fixture-only",REFRESH_TOKEN:"fixture-only",EXPIRES_AT:String(Date.now()+3600000)}});if(role==="SALES")salesId=box.id;else procId=box.id;}
  const supplier=await db.supplier.create({data:{name:"Fixture supplier",email:seller,domain:"supplier-doc.test",status:"ACTIVE",identityStatus:"VERIFIED",lastVerifiedAt:new Date(Date.now()-1000)}});
  const location=await db.inventoryLocation.create({data:{name:"Fixture warehouse",code:"QA"}});
  const product=await db.product.create({data:{name:productName,sku:"QA-VALVE",category:"Valves",unit:"pcs"}});
  await db.inventoryStock.create({data:{productId:product.id,locationId:location.id,quantityOnHand:0,quantityReserved:0,lastUpdatedAt:new Date(Date.now()-1000)}});
  await db.supplierProduct.create({data:{supplierId:supplier.id,productId:product.id,title:productName,sku:"QA-SELLER-VALVE",lastSeenAt:new Date(Date.now()-1000),sourceUrl:"https://supplier-doc.test/catalogue/valve"}});
  const binding={buyerAddress:buyer,description:productName,orderUnit:"PCS",productId:product.id,sku:product.sku,validUntil:new Date(Date.now()+7*86400000).toISOString()};
  const partner=controlledPartners(org,buyer,seller);vi.stubEnv("ARGUS_COMMERCIAL_EVIDENCE_PUBLIC_KEYS",JSON.stringify(partner.keys));
  expect(await importCompanyBuyerCatalogue(org,owner.id,buyer,partner.issue("buyer",{lines:[{wording:productName,unit:"PCS",productSku:product.sku,canonicalDescription:productName,suppliers:[{supplierId:supplier.id,sellerSku:"QA-SELLER-VALVE"}]}]}))).toBe(true);
  const policy={...deriveIntakePolicy({sales,procurement:proc,whatsapp:null,caseCalls:24,monthlyAed:30,research:false,outreach:true})!,ordinaryOfferContacts:[{supplierId:supplier.id,address:seller,domain:supplier.domain,from:new Date(Date.now()-3600000).toISOString(),until:new Date(Date.now()+86400000).toISOString()}]};
  await db.appSetting.create({data:{key:"procurement.agent.v1",value:JSON.stringify(policy)}});
  await db.pricingRule.create({data:{type:"PERCENT_MARKUP",value:20,scope:"GLOBAL",isActive:true}});
  await db.sourcingPolicy.create({data:{organizationId:org,commercialWorkflow:"OWNER_APPROVAL",outreachEnabled:true,sourcingMode:"LEGACY_ENQUIRY",escalationJson:JSON.stringify({allowFreshSearch:false,optionInventoryBindings:[binding]})}});
  expect((await saveWorkspaceAutomationConfig({sourcing:"auto",mail:"auto",negotiation:"off"},{id:owner.id,label:"Fixture owner",role:"OWNER"},org)).config.mail).toBe("auto");
  // Exact already-pinned synthetic supplier and signed buyer catalogue exist before
  // owner reauthorizes native reading. Document and commercial permission itself
  // must come through the ordinary owner consent endpoint, not a policy fixture flag.
  await db.appSetting.create({data:{organizationId:org,key:"commercial.limits",value:JSON.stringify({monthlyAiBudgetAed:30,webSearchEnabled:false})}});
  const actor={id:owner.id,organizationId:org,role:"OWNER"};
  const reading=await nativeReadingPreview(actor);expect(reading?.status).toBe("UPGRADE");
  expect(await provisionNativeReading(actor,reading!.stamp,true)).toBe("READY");
  const commercial=await nativeCommercialPreview(actor);expect(commercial?.status).toBe("AUTHORIZE");
  const consent=new FormData();for(const [key,value] of Object.entries({commercialScope:commercial!.stamp,authorizeCommercial:"yes",receivingLocation:"Controlled warehouse",supplierPayments:"Net 30 days",customerPayment:"Net 30 days",customerDelivery:"Delivered to agreed address",customerLocation:"Controlled warehouse",customerExtraDays:"1",customerValidityDays:"1",stockEnabled:"no",negotiationTiming:"no"}))consent.set(key,value);
  expect(await provisionNativeCommercialConsent(actor,consent)).toBe("READY");
  expect(await readEffectiveNativePolicy(db,org)).toMatchObject({allowCommercialData:true,allowFirmCommercialEvidence:true,allowProcurementDocuments:true,ordinaryOfferContacts:policy.ordinaryOfferContacts});
  const intake=await ingestInboundMessage({channel:"EMAIL",externalMessageId:randomUUID(),from:buyer,to:sales,subject:"Request for quotation",body:request,nativeSalesOrigin:{provider:"GMAIL",address:sales,connectionId:salesId}});
  const admitted=await processInboundMessage(intake.messageId);expect(admitted.outcome).toBe("neutral_case_created");const id=admitted.enquiryId!;
  await runNextJob("native-doc-intake",{organizationId:org,types:["EXTRACT_ENQUIRY"]});
  expect(calls.slice(0,8)).toEqual(requestActions);
  const rfq=await db.sourcingMessage.findFirstOrThrow({where:{enquiryId:id,kind:"RFQ_INITIAL"}});
  expect(rfq.status).toBe("SENT");expect(getRecordedTransportMessages()).toHaveLength(1);
  expect(await db.approval.count()).toBe(0);
  // Actual original PDF is signed and provider/thread/recipient bound. No
  // bearer form, caller-supplied proof flag or direct offer insertion.
  phase="supplier";turn=0;
  const excel=scenario==="excel-natural",pdf=excel?await fixtureQuoteWorkbook():await fixtureQuotePdf([cols,row]),filename=excel?"offer.xlsx":"offer.pdf",subject="Re: "+rfq.subject,mid="<offer-"+randomUUID()+"@supplier-doc.test>",text=freightTerms(),bytes=await fixtureMime(seller,proc,subject,mid,text,pdf,rfq.providerMessageId!,undefined,excel?{filename,contentType:"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"}:undefined),at=new Date();
  const mail={provider:"GMAIL" as const,externalMessageId:mid,providerNativeReplyId:"native-"+randomUUID(),nativeConnectionId:procId,from:seller,mailboxRole:"PROCUREMENT",mailboxAddress:proc,subject,internetMessageId:mid,body:text,receivedAt:at,providerReceivedAt:at,providerThreadId:rfq.providerThreadId!,inReplyTo:rfq.providerMessageId!,sourcePacketComplete:true,attachments:[{filename,buffer:pdf}],loadOriginalMime:async()=>bytes};
  const captured=await ingestSupplierReply(mail);expect(captured.status,JSON.stringify(captured)).toBe("MATCHED");
  const reply=await db.sourcingMessage.findFirstOrThrow({where:{enquiryId:id,threadId:rfq.threadId,kind:"PROCUREMENT_AGENT_REPLY"}});
  expect(JSON.parse(reply.decisionJson)).toMatchObject({ordinary:true,complete:true});
  expect(await db.sourcingOfferVersion.count()).toBe(0);
  await runNextJob("native-doc-reply",{organizationId:org,types:["PROCUREMENT_AGENT_REPLY"]});
  expect(calls.slice(8).filter(n=>n.startsWith("supplier_")||n==="wait_for_case_event").slice(-supplierActions.length)).toEqual(supplierActions);
  const parked=JSON.parse((await db.appSetting.findFirstOrThrow({where:{organizationId:org,key:"procurement.case.v2:"+id}})).value);expect(parked.last).toBe("WAITING");
  const offers=await db.sourcingOfferVersion.findMany({where:{enquiryId:id}});expect(offers).toHaveLength(1);
  const offer=offers[0];expect(offer).toMatchObject({eligible:true,status:"VALID",matchStatus:"EXACT",priceBasis:"EX_WORKS",currency:"AED",quantityAvailable:50,moq:10,leadTimeDays:3,paymentTerms:"Net 30 days"});
  expect(Number(offer.unitPrice)).toBe(12);expect(Number(offer.freightPerShipment)).toBe(25);expect(await partnerAuthorityState(db,offer)).toBe("VERIFIED");
  const stored=await db.attachment.findFirstOrThrow({where:{supplierReplyId:offer.sourceReplyId}});expect(stored.sha256).toBe(createHash("sha256").update(pdf).digest("hex"));
  const q=await db.customerQuotation.findFirstOrThrow({where:{enquiryId:id,status:"AWAITING_APPROVAL"}});
  expect(Number(q.internalCostTotal)).toBe(145);expect(Number(q.total)).toBe(174);
  expect(await db.purchaseOrder.count()).toBe(0);expect(getRecordedTransportMessages()).toHaveLength(1);
  const approved=await db.approval.findFirstOrThrow({where:{entityId:q.id,type:"CUSTOMER_QUOTATION",status:"PENDING"}});
  expect(approved.boundMailboxRole).toBe("SALES");
  const duplicate=await ingestSupplierReply(mail);expect(duplicate.duplicate).toBe(true);expect(await db.sourcingOfferVersion.count()).toBe(1);expect(await db.customerQuotation.count()).toBe(1);
  const firstApproval=await approveAndSendApproval({approvalId:approved.id,userId:owner.id,actorLabel:"Fixture owner"});expect(firstApproval,JSON.stringify(firstApproval)).toMatchObject({ok:true,messageStatus:"SENT"});
  const sent=await db.customerQuotation.findUniqueOrThrow({where:{id:q.id}});
  expect(getRecordedTransportMessages()).toHaveLength(2);expect(await db.purchaseOrder.count()).toBe(0);
  phase="buyer";turn=0;
  const acceptance=["excel-natural","natural-wrong-subject"].includes(scenario)?"Confirmed, please proceed.":buyerOrder?"Please find our purchase order attached.":"We accept quotation "+sent.quoteNumber+" v"+(scenario==="wrong-version"?sent.version+1:sent.version)+" in full as issued.";
  const qlines=await db.customerQuotationItem.findMany({where:{quotationId:sent.id},orderBy:{id:"asc"}});
  const declarations=["Purchase order","PO Number: FIXTURE-PO-123","Quotation: "+sent.quoteNumber+" v"+sent.version,"Currency: "+sent.currency,"Payment terms: "+sent.paymentTerms,"Delivery terms: "+sent.deliveryTerms,"Delivery address: "+sent.deliveryAddress,"Tax: "+sent.currency+" "+sent.taxAmount.toFixed(2),...qlines.flatMap(l=>["Item: "+l.description,"Quantity: "+(scenario==="changed-quantity"?l.quantity-1:l.quantity)+" "+l.unit,"Unit price: "+sent.currency+" "+l.unitPrice!.toFixed(2)])];
  const buyerPdf=buyerOrder?(scenario==="attached-xlsx"?await fixtureBuyerPoWorkbook(declarations):await fixtureBuyerPoPdf(declarations)):undefined;
  const buyerFilename=scenario==="attached-xlsx"?"customer-po.xlsx":"customer-po.pdf",buyerMimeType=scenario==="attached-xlsx"?"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet":"application/pdf";
  const sentMail=getRecordedTransportMessages()[1],buyerSubject=scenario==="natural-wrong-subject"?"Re: unrelated follow up":"Re: "+sentMail.subject,buyerMid="<accept-"+randomUUID()+"@buyer-doc.test>",buyerParent="<"+sent.providerMessageId+"@buyer-doc.test>",buyerMime=await fixtureMime(buyer,sales,buyerSubject,buyerMid,acceptance,buyerPdf,buyerParent,undefined,buyerPdf?{filename:buyerFilename,contentType:buyerMimeType}:undefined),buyerAt=new Date();
  const replyInput={provider:"GMAIL" as const,externalMessageId:buyerMid,providerNativeReplyId:"native-"+randomUUID(),nativeConnectionId:salesId,from:buyer,mailboxRole:"SALES",mailboxAddress:sales,subject:buyerSubject,internetMessageId:buyerMid,body:acceptance,rawPlainBody:acceptance,receivedAt:buyerAt,providerReceivedAt:buyerAt,providerThreadId:sent.providerThreadId,inReplyTo:buyerParent,sourcePacketComplete:true,...(buyerPdf?{attachments:[{filename:buyerFilename,buffer:buyerPdf}]}:{}),loadOriginalMime:async()=>buyerMime};
  expect((await ingestCustomerAcceptanceReply(replyInput)).handled).toBe(true);
  await runNextJob("native-doc-buyer",{organizationId:org,types:["PROCUREMENT_AGENT_BUYER"]});
  if(negative){if(scenario==="changed-quantity"){const review=await db.customerAcceptanceReview.findFirstOrThrow({where:{quotationId:sent.id,status:"WAITING_FOR_COMPLETE_BUYER_ACCEPTANCE"}});expect(JSON.parse(review.comparisonJson??"{}")).toMatchObject({buyerScopeDisposition:"INCOMPLETE_QUOTATION_ACCEPTANCE",blocking:[expect.objectContaining({code:"QUANTITY"})]});expect(review.reviewNote).toContain("A revised agreement is required");}expect(await db.salesOrder.count()).toBe(0);expect(await db.purchaseOrder.count()).toBe(0);expect(await db.approval.count({where:{type:"SUPPLIER_PO"}})).toBe(0);expect(getRecordedTransportMessages()).toHaveLength(2);return;}
  expect(await db.salesOrder.count()).toBe(1);
  const po=await db.purchaseOrder.findFirstOrThrow({where:{status:"AWAITING_APPROVAL"}});
  const poApproval=await db.approval.findFirstOrThrow({where:{entityId:po.id,type:"SUPPLIER_PO",status:"PENDING"}});
  expect(poApproval.id).not.toBe(approved.id);expect(poApproval.boundMailboxRole).toBe("PROCUREMENT");expect(Number(po.total)).toBe(145);expect(po.sentAt).toBeNull();expect(getRecordedTransportMessages()).toHaveLength(2);
  const finalApproval=await approveAndSendApproval({approvalId:poApproval.id,userId:owner.id,actorLabel:"Fixture owner"});expect(finalApproval,JSON.stringify(finalApproval)).toMatchObject({ok:true,messageStatus:"SENT"});
  expect(getRecordedTransportMessages()).toHaveLength(3);
  await approveAndSendApproval({approvalId:poApproval.id,userId:owner.id,actorLabel:"Fixture owner"});
  expect(getRecordedTransportMessages()).toHaveLength(3);
  expect(await db.purchaseOrder.count()).toBe(1);expect(await db.customerQuotation.count()).toBe(1);
 });}finally{vi.restoreAllMocks();vi.unstubAllGlobals();vi.unstubAllEnvs();await rawDb.$disconnect();}
},180000);

