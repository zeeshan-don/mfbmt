import {saveWorkspaceAutomationConfig} from "../src/lib/automation/workspaceControls";
import {randomUUID} from "node:crypto";
import {expect,it,vi} from "vitest";
import {db,rawDb} from "../src/lib/db";
import {runWithTenant} from "../src/lib/tenant";
import {saveMailboxConnection} from "../src/lib/email/mailboxes";
import {deriveIntakePolicy} from "../src/lib/procurement/defaultIntakePolicy";
import {ingestInboundMessage,processInboundMessage} from "../src/lib/workflow/enquiry";
import {runNextJob} from "../src/lib/workflow/process";
import {captureResponsesReply} from "../src/lib/procurement/responsesReply";
import {importCompanyBuyerCatalogue} from "../src/lib/procurement/buyerCatalogue";
import {getRecordedTransportMessages,resetRecordedTransportMessages} from "../src/lib/unattended/transport";
import {parseOrdinaryQuote,ordinaryExwFreightEvidence,verifyOrdinaryMail} from "../src/lib/procurement/ordinaryMail";
import {sellerQuote} from "../src/lib/procurement/firmEvidenceWire";
import {partnerAuthorityState} from "../src/lib/procurement/signedOfferAuthority";
import {solveDeliveredBasket} from "../src/lib/unattended/solver";
import {standardFreightFromVersion,priceStandardFreight} from "../src/lib/unattended/standardFreight";
import {controlledPartners} from "./fixtures/procurementPartner";
import {cols,terms,fixtureMime,fixtureQuotePdf} from "./fixtures/ordinaryProcurementMail";

const names=["Gate valve DN25 SS316","Gate valve DN50 SS316"],qty=[10,20];
const exw=(fee="AED 30")=>terms().replace("Freight: Included in unit price","Freight: "+fee+" per shipment")+"\nPrice basis: EXW\nShipment: All quoted items will be shipped in one combined shipment.\nFreight scope: Applies to any subset of the quoted lines at their quoted quantities\nFreight payable to: supplier";
const matrix=(vendor:number,price:string)=>[cols,...names.map((d,i)=>[String(i+1),d,"SELLER-"+vendor+"-"+i,d,String(qty[i]),"PCS","100","1","1",price,"AED","3","None"])];
const body=(vendor:number,price:string,basis:string)=>basis+"\n"+matrix(vendor,price).map(r=>r.join(" | ")).join("\n");

it("requires authored exact separate supplier-payable freight, scoped one shipment and duty/tax terms; signed V1 cannot accept ordinary EXW",async()=>{
 const context={org:"fixture",sender:"quotes@seller.test",recipient:"proc@buyer.test",domain:"seller.test",subject:"Re: RFQ [ARGUS-RFQ:fixture-token]",internetId:"<test@sender.test>",rfqRef:"CASE-QA-01",threadRef:"fixture-token",at:new Date()};
 const text=body(2,"2.00",exw("USD 10")),q=parseOrdinaryQuote({...context,body:text},undefined,"a".repeat(64));
 expect(q).toMatchObject({version:2,freight:"SEPARATE_PER_SHIPMENT",completeDeliveredBasis:false,freightTerms:{currency:"USD",amount:"10",payee:"supplier"}});expect(sellerQuote.safeParse(q).success).toBe(false);
 expect(ordinaryExwFreightEvidence(q!)).toBeTruthy();
 const fee=standardFreightFromVersion({priceBasis:"EX_WORKS",freightPerShipment:10,sourceReplyId:"fixture-source",evidenceJson:JSON.stringify(ordinaryExwFreightEvidence(q!))});expect(fee?.currency).toBe("USD");expect(priceStandardFreight(fee,{}).minor).toBeNull();
 const valid={id:"current-rate",base:"USD",rate:3.7,source:"fixture rate",fetchedAt:new Date().toISOString()};expect(priceStandardFreight(fee,{USD:valid})).toMatchObject({minor:3700,conversion:valid});
 for(const changed of [text.replace("USD 10","10"),text.replace("Duty: Included in unit price","Duty: buyer pays"),text.replace("Tax: 0%","Tax: 5%"),text.replace("one combined shipment","two shipments"),text.replace("Freight payable to: supplier","Freight payable to: carrier"),text.replace("\nFreight scope: Applies to any subset of the quoted lines at their quoted quantities",""),text.replace("Price basis: EXW","Price basis: delivered"),text+"\nFreight: AED 20 per shipment",text+"\nThe second batch ships separately.",text.replace("one combined shipment.","one combined shipment if possible.")])expect(parseOrdinaryQuote({...context,body:changed},undefined,"a".repeat(64)),changed).toBeNull();
 // A verified fee belongs to its exact supplier reply. Two individually valid
 // replies from one supplier must not be treated as a single combined shipment.
 const second=standardFreightFromVersion({priceBasis:"EX_WORKS",freightPerShipment:10,sourceReplyId:"distinct-reply",evidenceJson:JSON.stringify(ordinaryExwFreightEvidence(q!))});
 expect(second?.shipmentKey).not.toBe(fee?.shipmentKey);
 const now=new Date(),lines=[0,1].map(i=>({enquiryItemId:"L"+i,lineNo:i+1,quantity:10,currency:"AED"}));
 for(const sameReply of [true,false]){
  const offers=lines.map((l,i)=>({id:"offer-"+i,enquiryItemId:l.enquiryItemId,supplierId:"single-supplier",supplierName:"Synthetic Supplier",currency:"AED",priceBasis:"EX_WORKS" as const,unitPriceMinor:200,freightPerShipmentMinor:3700,leadTimeDays:1,validityDate:new Date(now.valueOf()+86400000*10),eligible:true,standardFreightShipmentKey:i&&!sameReply?second!.shipmentKey:fee!.shipmentKey}));
  const plan=solveDeliveredBasket({lines,offers,policy:{currency:"AED",requiredDate:null,allowSplitFulfilment:true,allowSurplusPurchases:false},now});
  expect(plan.feasible).toBe(sameReply);if(plan.feasible)expect(plan.totalMinor).toBe(7700);
 }
 const pdf=await fixtureQuotePdf(matrix(2,"2.00"));const attachedTerms=exw("AED 30"),mime=await fixtureMime(context.sender,context.recipient,context.subject,context.internetId,attachedTerms,pdf);
 try{expect((await verifyOrdinaryMail(mime,{...context,body:attachedTerms,attachments:[{filename:"offer.pdf",buffer:pdf}]}))?.claim).toMatchObject({version:2,freightTerms:{currency:"AED",amount:"30"}});
 expect(await verifyOrdinaryMail(mime,{...context,body:attachedTerms.replace("AED 30","AED 20"),attachments:[{filename:"offer.pdf",buffer:pdf}]})).toBeNull();
 expect(await verifyOrdinaryMail(mime,{...context,body:attachedTerms,recipient:"other@buyer.test",attachments:[{filename:"offer.pdf",buffer:pdf}]})).toBeNull();}finally{vi.restoreAllMocks();}
});

it.each(["AED","USD","missing-FX","stale-FX"] as const)("native V2 compares two scoped ordinary supplier replies with one EXW charge (%s)",async scenario=>{
 const url=new URL(process.env.DATABASE_URL!);expect(url.hostname).toBe("127.0.0.1");expect(url.pathname).toMatch(/^\/argus_vt_[0-9a-f]{12}_test_/);expect(process.env.ARGUS_TRANSPORT).toBe("recording");expect(process.env.NODE_OPTIONS).toContain("integration-net-fence");
 const org=(await rawDb.organization.create({data:{name:"EXW recording fixture",slug:"exw-"+randomUUID(),defaultCurrency:"AED",taxEnabled:false,minMarginPct:0}})).id;
 const sales="sales@exw-fixture.test",buyer="buyer@exw-fixture.test",proc="proc@exw-fixture.test",recipients=["quotes@vendor-a.test","quotes@vendor-b.test"],intro="Please quote:",request=intro+"\n"+names.map((n,i)=>(i+1)+". "+n+" - "+qty[i]+" PCS").join("\n");
 const actions=["request_read_request","request_record_case_disposition","request_save_extracted_demand","request_get_inventory_coverage","request_research_supplier_candidates","request_inspect_supplier_shortlist","request_choose_supplier_shortlist","request_prepare_and_queue_rfq"],calls:string[]=[];let phase="request",replyEvent="",replyActions=0,planId="",planHash="",comparison:number|null=null;
 for(const [k,v] of Object.entries({ARGUS_RESPONSES_ENABLED:"1",ARGUS_AGENT_FIRST_ENABLED:"1",ARGUS_RESPONSES_MODEL:"gpt-6.2-sol",ARGUS_RESPONSES_API_KEY:"fixture-only",ARGUS_RESPONSES_INPUT_USD_PER_M:"2",ARGUS_RESPONSES_OUTPUT_USD_PER_M:"10",ARGUS_RESPONSES_MAX_TURNS:"16",ARGUS_RESPONSES_MAX_CALLS:"24",ARGUS_RESPONSES_PUBLIC_SEARCH:"0",WEB_SEARCH_PROVIDER:"none"}))vi.stubEnv(k,v);
 vi.stubGlobal("fetch",async(input:RequestInfo|URL,init?:RequestInit)=>{
  const u=new URL(typeof input==="string"||input instanceof URL?input.toString():input.url);if(u.href!=="https://api.openai.com/v1/responses"||init?.method!=="POST")throw Error("No external network in fixture");
  const q=JSON.parse(String(init.body));expect(q.model).toBe("gpt-6.2-sol");
  const f=JSON.parse(q.input.filter((v:{role?:string;content?:string})=>v.role==="user"&&v.content?.startsWith('{"task"')).at(-1).content),e=phase==="request"?f.events[0]:f.events.find((x:{id:string})=>x.id===replyEvent);
  const prevRaw=q.input.filter((v:{type?:string})=>v.type==="function_call_output").at(-1)?.output,prev=typeof prevRaw==="string"?JSON.parse(prevRaw):Array.isArray(prevRaw)?JSON.parse(prevRaw.find((x:{type:string})=>x.type==="input_text").text):null;
  const name=phase==="request"?actions[calls.length]??"wait_for_case_event":(["supplier_read_supplier_reply","supplier_record_supplier_offers",...(phase==="second"?["supplier_calculate_commercial_plan",...(scenario==="USD"?["supplier_prepare_customer_quotation"]:[])] : [])][replyActions]??"wait_for_case_event");
  expect(q.tools.some((t:{name:string})=>t.name===name),JSON.stringify({phase,name,tools:q.tools.map((x:{name:string})=>x.name),facts:f.facts})).toBe(true);
  const args:Record<string,unknown>=name==="wait_for_case_event"?{dependencyId:"HOLD",wakeOn:"SAFETY_REVIEW"}:{caseEventId:e.id,caseSourceVersion:e.version};
  if(name==="request_record_case_disposition")Object.assign(args,{disposition:"DEMAND",sourceQuote:intro});
  if(name==="request_save_extracted_demand")Object.assign(args,{sourceId:e.id,sourceVersion:e.version,rows:names.map((description,i)=>({sourceLine:i+2,description,quantityText:String(qty[i]),unitText:"PCS"}))});
  if(name==="request_get_inventory_coverage"||name==="request_research_supplier_candidates")Object.assign(args,{lineIds:f.facts.stockRows.map((r:{lineId:string})=>r.lineId)});
  if(name==="request_choose_supplier_shortlist"){expect(prev.code).toBe("SHORTLIST_CANDIDATES_INSPECTED");Object.assign(args,{evidenceVersion:prev.data.evidenceVersion,lines:prev.data.lines.map((l:{lineId:string;candidates:Array<{candidateId:string;evidence:Array<{evidenceId:string}>}>})=>({lineId:l.lineId,choices:l.candidates.map(c=>({candidateId:c.candidateId,evidenceId:c.evidence[0].evidenceId,reasonCodes:["PRODUCT_MATCH"]}))}))});}
  if(name==="request_prepare_and_queue_rfq")Object.assign(args,{planDigest:prev.data.planDigest});
  if(name==="supplier_record_supplier_offers"){console.log("NATIVE_EXW_FIXTURE_READ "+JSON.stringify({code:prev?.code,verifiedRows:prev?.data?.verifiedRows?.length,availableLines:prev?.data?.lines?.length,sourceLineNos:prev?.data?.lines?.map((l:{lineNo:number})=>l.lineNo),quoteLineNos:prev?.data?.verifiedRows?.map((l:{lineNo:number})=>l.lineNo)}));expect(prev?.data?.verifiedRows).toHaveLength(2);Object.assign(args,{sourceVersion:e.version,rows:prev.data.verifiedRows.map((r:{lineNo:number;description:string;quantity:number;unit:string;price:string;currency:string;sourceLine:number})=>({lineId:prev.data.lines.find((l:{lineNo:number})=>l.lineNo===r.lineNo).id,description:r.description,quantityText:String(r.quantity),unitText:r.unit,priceText:r.price,currency:r.currency,sourceLine:r.sourceLine}))});}
  if(name==="supplier_calculate_commercial_plan")Object.assign(args,{offerIds:prev.recordIds});
  if(phase==="second"&&(name==="supplier_prepare_customer_quotation"||name==="wait_for_case_event"&&scenario!=="USD")){expect(prev.code).toBe("COST_CANDIDATE_REQUIRES_RELEASE");comparison=prev.data.standardTotal;planId=prev.recordIds[0];planHash=prev.data.inputHash;if(name==="supplier_prepare_customer_quotation")Object.assign(args,{planId,inputHash:planHash});} if(name==="wait_for_case_event"&&phase==="second"&&scenario==="USD")expect(prev.code).toBe("EXW_PURCHASE_CHARGES_REQUIRE_BOUND_DOCUMENT");
  if(phase!=="request")replyActions++;calls.push(name);return Response.json({id:"fixture-"+calls.length,model:q.model,status:"completed",output:[{type:"function_call",name,arguments:JSON.stringify(args),call_id:"call-"+calls.length}],usage:{input_tokens:1,output_tokens:1}});
 });
 resetRecordedTransportMessages();
 try{await runWithTenant({organizationId:org,source:"test"},async()=>{
  const owner=await db.user.create({data:{name:"Fixture owner",email:randomUUID()+"@fixture.test",role:"OWNER",isActive:true,passwordHash:"fixture"}});
  await db.contact.create({data:{email:buyer,kind:"CUSTOMER",name:"Fixture buyer"}});
  let salesId="",procId="";
  for(const [role,address] of [["SALES",sales],["PROCUREMENT",proc]] as const){const box=await saveMailboxConnection({role,provider:"GMAIL",address,status:"CONNECTED",config:{accountEmail:address,googleSubject:"fixture-"+role,sendingEnabled:true,grantedScopes:["https://www.googleapis.com/auth/gmail.readonly","https://www.googleapis.com/auth/gmail.send"]},secrets:{ACCESS_TOKEN:"fixture-only",REFRESH_TOKEN:"fixture-only",EXPIRES_AT:String(Date.now()+3600000)}});if(role==="SALES")salesId=box.id;else procId=box.id;}
  const suppliers:Array<{id:string;email:string|null;domain:string|null}>=[];for(const [i,email] of recipients.entries())suppliers.push(await db.supplier.create({data:{name:"Fixture valve supplier "+i,email,domain:email.split("@")[1],status:"ACTIVE",identityStatus:"VERIFIED",lastVerifiedAt:new Date(Date.now()-1000)}}));
  const location=await db.inventoryLocation.create({data:{name:"Fixture warehouse",code:"QA"}});
  const bindings=[],catalogue=[];
  for(const [i,description] of names.entries()){const product=await db.product.create({data:{name:description,sku:"QA-"+i,category:"Valves",unit:"pcs"}});
   await db.inventoryStock.create({data:{productId:product.id,locationId:location.id,quantityOnHand:0,quantityReserved:0,lastUpdatedAt:new Date(Date.now()-1000)}});
   for(const [j,supplier] of suppliers.entries())await db.supplierProduct.create({data:{supplierId:supplier.id,productId:product.id,title:description,sku:"SELLER-"+(j+1)+"-"+i,lastSeenAt:new Date(Date.now()-1000),sourceUrl:"https://"+supplier.domain+"/catalogue/"+i}});
   bindings.push({buyerAddress:buyer,description,orderUnit:"PCS",productId:product.id,sku:product.sku,validUntil:new Date(Date.now()+7*86400000).toISOString()});catalogue.push({wording:description,unit:"PCS",productSku:product.sku,canonicalDescription:description,suppliers:suppliers.map((s,j)=>({supplierId:s.id,sellerSku:"SELLER-"+(j+1)+"-"+i}))});}
  const partner=controlledPartners(org,buyer,recipients[0]);vi.stubEnv("ARGUS_COMMERCIAL_EVIDENCE_PUBLIC_KEYS",JSON.stringify(partner.keys));expect(await importCompanyBuyerCatalogue(org,owner.id,buyer,partner.issue("buyer",{lines:catalogue}))).toBe(true);
  const policy={...deriveIntakePolicy({sales,procurement:proc,whatsapp:null,caseCalls:24,monthlyAed:30,research:false,outreach:true})!,agentFirst:{enabled:true,maxCalls:24,maxUsd:.75},allowCommercialData:true,allowFirmCommercialEvidence:true,receivingLocation:"Controlled warehouse",permittedSupplierPaymentTerms:["Net 30 days"],customerQuoteTerms:{payment:"Net 30 days",delivery:"Delivered to agreed address",location:"Controlled warehouse",extraDays:1,validHours:12},ordinaryOfferContacts:suppliers.map(s=>({supplierId:s.id,address:s.email,domain:s.domain,from:new Date(Date.now()-3600000).toISOString(),until:new Date(Date.now()+86400000).toISOString()}))};
  await db.appSetting.create({data:{key:"procurement.agent.v1",value:JSON.stringify(policy)}});
  await db.pricingRule.create({data:{type:"PERCENT_MARKUP",value:20,scope:"GLOBAL",isActive:true}});
  await db.sourcingPolicy.create({data:{organizationId:org,commercialWorkflow:"OWNER_APPROVAL",outreachEnabled:true,sourcingMode:"LEGACY_ENQUIRY",escalationJson:JSON.stringify({allowFreshSearch:false,optionInventoryBindings:bindings})}});
  expect((await saveWorkspaceAutomationConfig({sourcing:"auto",mail:"auto",negotiation:"off"},{id:owner.id,label:"Fixture owner",role:"OWNER"},org)).config.mail).toBe("auto");
  if(scenario==="USD")await db.exchangeRate.create({data:{organizationId:org,base:"USD",quote:"AED",rate:3.7,source:"fixture rate",fetchedAt:new Date(Date.now()-1000)}});
  if(scenario==="stale-FX")await db.exchangeRate.create({data:{organizationId:org,base:"USD",quote:"AED",rate:3.7,source:"stale fixture rate",fetchedAt:new Date(Date.now()-25*3600000)}});
  const intake=await ingestInboundMessage({channel:"EMAIL",externalMessageId:randomUUID(),from:buyer,to:sales,subject:"Request for quotation",body:request,nativeSalesOrigin:{provider:"GMAIL",address:sales,connectionId:salesId}});
  const admitted=await processInboundMessage(intake.messageId);expect(admitted.outcome).toBe("neutral_case_created");const id=admitted.enquiryId!;
  await runNextJob("native-exw-intake",{organizationId:org,types:["EXTRACT_ENQUIRY"]});
  const state=async()=>JSON.parse((await db.appSetting.findFirstOrThrow({where:{key:"procurement.case.v2:"+id}})).value);
  expect(calls.slice(0,8),JSON.stringify(await state())).toEqual(actions);
  const rfqs=await db.sourcingMessage.findMany({where:{enquiryId:id,kind:"RFQ_INITIAL"},orderBy:{recipient:"asc"}});expect(rfqs).toHaveLength(2);expect(getRecordedTransportMessages()).toHaveLength(2);
  for(const [i,rfq] of rfqs.entries()){
   phase=i?"second":"first";replyActions=0;const thread=await db.supplierThread.findUniqueOrThrow({where:{id:rfq.threadId!}});
   const subject="Re: "+rfq.subject,mid="<offer-"+i+"@"+rfq.recipient.split("@")[1]+">",text=body(i+1,i?"2.00":"4.00",i?exw(scenario==="AED"?"AED 30":"USD 10"):terms());
   const bytes=await fixtureMime(rfq.recipient,proc,subject,mid,text);const now=new Date();expect(now>rfq.sentAt!).toBe(true);
   const captured=await captureResponsesReply(thread,{provider:"GMAIL",externalMessageId:mid,providerNativeReplyId:"native-"+i,nativeConnectionId:procId,from:rfq.recipient,mailboxRole:"PROCUREMENT",mailboxAddress:proc,subject,internetMessageId:mid,body:text,receivedAt:now,providerReceivedAt:now,providerThreadId:rfq.providerThreadId!,inReplyTo:rfq.providerMessageId!,loadOriginalMime:async()=>bytes},"PROVIDER_THREAD");
   expect(captured.status,JSON.stringify(captured)).toBe("MATCHED");if(captured.status!=="MATCHED")throw Error("Provider reply not matched");
   const event=await db.sourcingMessage.findFirstOrThrow({where:{enquiryId:id,threadId:thread.id,kind:"PROCUREMENT_AGENT_REPLY"}});expect(JSON.parse(event.decisionJson)).toMatchObject({ordinary:true,complete:true});replyEvent=event.id;
   await runNextJob("native-exw-reply-"+i,{organizationId:org,types:["PROCUREMENT_AGENT_REPLY"]});
   const offers=await db.sourcingOfferVersion.findMany({where:{enquiryId:id,threadId:thread.id}});expect(offers,JSON.stringify({calls,state:await state()})).toHaveLength(2);expect(offers.every(o=>o.eligible&&o.status==="VALID"&&o.priceBasis===(i?"EX_WORKS":"DELIVERED"))).toBe(true);
   for(const o of offers)expect(await partnerAuthorityState(db,o)).toBe("VERIFIED");
  }
  const expected=scenario==="AED"?90:scenario==="USD"?97:120;
  expect(comparison,JSON.stringify({calls,state:await state()})).toBe(expected);expect(planHash).toMatch(/^[a-f0-9]{64}$/);
  const plan=await db.sourcingAllocationPlan.findUniqueOrThrow({where:{id:planId},include:{lines:true}});expect(Number(plan.standardTotal)).toBe(expected);expect(plan.lines.every(l=>l.supplierId===suppliers[scenario==="missing-FX"||scenario==="stale-FX"?0:1].id)).toBe(true);expect(plan.status).toBe("CANDIDATE");
  const distinct=await db.sourcingOfferVersion.findMany({where:{enquiryId:id,priceBasis:"EX_WORKS"}}),charge=JSON.parse(distinct[0].evidenceJson).shipmentCharge;expect(distinct.map(v=>JSON.parse(v.evidenceJson).shipmentCharge)).toEqual([charge,charge]);
  const changed={...distinct[0],evidenceJson:JSON.stringify({...JSON.parse(distinct[0].evidenceJson),shipmentCharge:{...charge,amount:"999"}})};expect(await partnerAuthorityState(db,changed)).toBe("BLOCKED");
  expect(await db.customerQuotation.count()).toBe(0);expect(await db.approval.count()).toBe(0);expect(await db.purchaseOrder.count()).toBe(0);expect(getRecordedTransportMessages()).toHaveLength(2);
  console.log("NATIVE_EXW_COMPARISON "+JSON.stringify({scenario,rows:2,groups:2,verifiedOffers:4,landed:comparison,charge:charge.amount+" "+charge.currency,modelCalls:calls.length,noCommercialCommitments:true}));
 });}finally{vi.restoreAllMocks();vi.unstubAllGlobals();vi.unstubAllEnvs();await rawDb.$disconnect();}
},180000);
