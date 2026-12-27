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
import {verifyOrdinaryMail} from "../src/lib/procurement/ordinaryMail";
import {getRecordedTransportMessages,resetRecordedTransportMessages} from "../src/lib/unattended/transport";
import {controlledPartners} from "./fixtures/procurementPartner";
import {cols,terms,fixtureMime} from "./fixtures/ordinaryProcurementMail";

const productName="Gate valve 1 inch SS316 Class 150";
const freightTerms=()=>terms().replace("Freight: Included in unit price","Freight: AED 25 per shipment")+"\nPrice basis: EXW\nShipment: All quoted items will be shipped in one combined shipment.\nFreight scope: Applies to any subset of the quoted lines at their quoted quantities\nFreight payable to: supplier";
const row=["1",productName,"QA-SELLER-VALVE",productName,"10","PCS","50","10","1","12.00","AED","3","None"];
const delimited=(matrix:readonly(readonly string[])[],delimiter:string)=>Buffer.from(matrix.map(row=>row.map(v=>'"'+v.replace(/"/g,'""')+'"').join(delimiter)).join("\r\n")+"\r\n");



it.each(["CSV","TSV"] as const)("ordinary verified %s preserves exact bytes and rejects unproved or conflicting terms",async format=>{
 const delimiter=format==="CSV"?",":"\t",filename=format==="CSV"?"offer.csv":"offer.tsv",contentType=format==="CSV"?"text/csv":"text/tab-separated-values";
 const body=freightTerms(),ctx={org:"fixture",sender:"quotes@supplier-doc.test",recipient:"proc@buyer-doc.test",domain:"supplier-doc.test",subject:"Re: RFQ [ARGUS-RFQ:fixture-token]",internetId:"<fixture@supplier-doc.test>",rfqRef:"CASE-QA-01",threadRef:"fixture-token",at:new Date()};
 const raw=delimited([cols,row],delimiter);
 const verify=async(text=body,buffer=raw,name:string=filename,mimeType:string=contentType,contextAttachments=[{filename:name,buffer}])=>{
  const signed=await fixtureMime(ctx.sender,ctx.recipient,ctx.subject,ctx.internetId,text,buffer,undefined,undefined,{filename:name,contentType:mimeType});
  return verifyOrdinaryMail(signed,{...ctx,body:text,attachments:contextAttachments});
 };
 try{
  expect(await verify()).toMatchObject({attachmentDigest:createHash("sha256").update(raw).digest("hex"),claim:{version:2,freightTerms:{amount:"25",currency:"AED"},lines:[{lineNo:1,quantity:10,unit:"PCS",unitPrice:"12.00",currency:"AED"}]}});
  for(const unsafe of [body.replace("Tax: 0%","Tax: 5%"),body.replace("Freight: AED 25 per shipment","Freight: 25"),body+"\nUnit price: AED 12 for all items",body.replace("Duty: Included in unit price","Duty: Not included")])expect(await verify(unsafe)).toBeNull();
  for(const invalid of [delimited([cols,row.map((v,i)=>i===9?"":v)],delimiter),delimited([cols,row.map((v,i)=>i===9?"=6+6":v)],delimiter),delimited([cols,row.map((v,i)=>i===1?v+"\nOther item":v)],delimiter),delimited([cols,row,row],delimiter),Buffer.from([0xff,0xfe,0x00]),delimited([cols,row.slice(0,-1)],delimiter)])expect(await verify(body,invalid)).toBeNull();
  expect(await verify(body,raw,filename,"application/pdf")).toBeNull();
  expect(await verify(body,raw,"offer.pdf",contentType)).toBeNull();
  expect(await verify(body,raw,filename,contentType,[{filename,buffer:raw},{filename:"other.pdf",buffer:Buffer.from("other")}])).toBeNull();
  expect(await verify(body,raw,filename,contentType,[{filename,buffer:Buffer.from("changed")}])).toBeNull();
 }finally{vi.restoreAllMocks();}
});

const scenarios=["CSV","TSV"] as const;
it.each(scenarios)("native exact delimited supplier quote AED 145, eligible offer and held customer draft (%s)",async format=>{
 const url=new URL(process.env.DATABASE_URL!);
 expect(url.hostname).toBe("127.0.0.1");expect(url.pathname).toMatch(/^\/argus_vt_[0-9a-f]{12}_test_/);expect(process.env.ARGUS_TRANSPORT).toBe("recording");expect(process.env.NODE_OPTIONS).toContain("integration-net-fence");
 const org=(await rawDb.organization.create({data:{name:"Native supplier document test",slug:"supplier-doc-"+randomUUID(),defaultCurrency:"AED",taxEnabled:false,minMarginPct:0}})).id;
 const sales="sales@buyer-doc.test",buyer="buyer@buyer-doc.test",proc="proc@buyer-doc.test",seller="quotes@supplier-doc.test",intro="Please quote:",request=intro+"\n1. "+productName+" - 10 PCS";
 const requestActions=["request_read_request","request_record_case_disposition","request_save_extracted_demand","request_get_inventory_coverage","request_research_supplier_candidates","request_inspect_supplier_shortlist","request_choose_supplier_shortlist","request_prepare_and_queue_rfq"];
 const supplierActions=["supplier_read_supplier_reply","supplier_record_supplier_offers","supplier_calculate_commercial_plan","supplier_prepare_customer_quotation"];
 let phase:"request"|"supplier"="request",turn=0;
 const calls:string[]=[];
 for(const [k,v] of Object.entries({ARGUS_RESPONSES_ENABLED:"1",ARGUS_AGENT_FIRST_ENABLED:"1",ARGUS_RESPONSES_MODEL:"gpt-6.2-sol",ARGUS_RESPONSES_API_KEY:"fixture-only",ARGUS_RESPONSES_INPUT_USD_PER_M:"2",ARGUS_RESPONSES_OUTPUT_USD_PER_M:"10",ARGUS_RESPONSES_MAX_TURNS:"16",ARGUS_RESPONSES_MAX_CALLS:"24",ARGUS_RESPONSES_PUBLIC_SEARCH:"0",WEB_SEARCH_PROVIDER:"none"}))vi.stubEnv(k,v);
 vi.stubGlobal("fetch",async(input:RequestInfo|URL,init?:RequestInit)=>{
  const u=new URL(typeof input==="string"||input instanceof URL?input.toString():input.url);if(u.href!=="https://api.openai.com/v1/responses"||init?.method!=="POST")throw Error("No external network in recording test");
  const q=JSON.parse(String(init.body));expect(q.model).toBe("gpt-6.2-sol");
  const f=JSON.parse(q.input.filter((v:{role?:string;content?:string})=>v.role==="user"&&typeof v.content==="string"&&v.content.startsWith('{"task"')).at(-1).content);
  const e=f.events.find((x:{lane:string})=>x.lane===phase);
  const prevRaw=q.input.filter((v:{type?:string})=>v.type==="function_call_output").at(-1)?.output;
  const prev=typeof prevRaw==="string"?JSON.parse(prevRaw):Array.isArray(prevRaw)?JSON.parse(prevRaw.find((x:{type:string})=>x.type==="input_text").text):null;
  const names=phase==="request"?requestActions:supplierActions;
  const name=names[turn++]??"wait_for_case_event";
  expect(q.tools.some((t:{name:string})=>t.name===name),JSON.stringify({phase,name,tools:q.tools.map((x:{name:string})=>x.name),facts:f.facts})).toBe(true);
    const waiting=name==="wait_for_case_event"?f.waitDependencies?.find((d:{wakeOn:string})=>d.wakeOn===(phase==="request"?"SUPPLIER_REPLY_RECEIVED":"OWNER_DECISION_RECORDED")):null;
  if(name==="wait_for_case_event")expect(waiting,JSON.stringify({phase,dependencies:f.waitDependencies,facts:f.facts})).toBeTruthy();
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
  const tsv=format==="TSV",pdf=delimited([cols,row],tsv?"\t":","),filename=tsv?"offer.tsv":"offer.csv",subject="Re: "+rfq.subject,mid="<offer-"+randomUUID()+"@supplier-doc.test>",text=freightTerms(),bytes=await fixtureMime(seller,proc,subject,mid,text,pdf,rfq.providerMessageId!,undefined,{filename,contentType:tsv?"text/tab-separated-values":"text/csv"}),at=new Date();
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
  expect(await db.approval.count({where:{type:"CUSTOMER_QUOTATION",status:"PENDING"}})).toBe(1);
  expect(await db.approval.count({where:{type:"SUPPLIER_PO"}})).toBe(0);
  expect(getRecordedTransportMessages()).toHaveLength(1);
  console.log("NATIVE_DELIMITED_OFFER_RECEIPT",{format:tsv?"TSV":"CSV",verified:true,unitPrice:Number(offer.unitPrice),freight:Number(offer.freightPerShipment),cost:Number(q.internalCostTotal),draft:Number(q.total),customerApprovalPending:true,po:0});
 });}finally{vi.restoreAllMocks();vi.unstubAllGlobals();vi.unstubAllEnvs();await rawDb.$disconnect();}
},180000);
