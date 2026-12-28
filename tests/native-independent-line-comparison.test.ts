import {randomUUID,createHash} from "node:crypto";
import {expect,it,vi} from "vitest";
import {db,rawDb} from "../src/lib/db";
import {runWithTenant} from "../src/lib/tenant";
import {saveMailboxConnection} from "../src/lib/email/mailboxes";
import {saveWorkspaceAutomationConfig} from "../src/lib/automation/workspaceControls";
import {syncEmailIntake} from "../src/lib/email/sync";
import {deriveIntakePolicy} from "../src/lib/procurement/defaultIntakePolicy";
import {ingestInboundMessage,processInboundMessage} from "../src/lib/workflow/enquiry";
import {runNextJob} from "../src/lib/workflow/process";
import {getRecordedTransportMessages,resetRecordedTransportMessages} from "../src/lib/unattended/transport";
import {computeAllocationCandidate,readNativeIndependentComparisons,releaseAllocationPlan} from "../src/lib/unattended/allocation";
import {importCompanyBuyerCatalogue} from "../src/lib/procurement/buyerCatalogue";
import {controlledPartners} from "./fixtures/procurementPartner";
import {fixtureMime,cols,terms} from "./fixtures/ordinaryProcurementMail";

it("compares one independently delivered native supplier line at AED376 while a conflicting sibling stays unresolved and no purchase/quote can proceed",async()=>{
 expect(new URL(process.env.DATABASE_URL!).hostname).toBe("127.0.0.1");expect(process.env.ARGUS_TRANSPORT).toBe("recording");expect(process.env.NODE_OPTIONS).toContain("integration-net-fence");
 const org=(await rawDb.organization.create({data:{name:"Independent native comparison fixture",slug:"independent-native-"+randomUUID(),defaultCurrency:"AED",taxEnabled:false,minMarginPct:0}})).id;
 const sales="sales@independent.test",proc="proc@independent.test",buyer="buyer@independent.test",supplier="quotes@independent-vendor.test",description="SS316 Ball Valve 1 inch PN16 Flanged",unresolvedDescription="M39 bolts 200 mm or 240 mm overall",intro="Please quote:",request=[intro,"1. "+description+" - 4 PCS","2. "+unresolvedDescription+" - 1,250 PCS"].join("\n");
 const actions=["request_read_request","request_record_case_disposition","request_save_extracted_demand","request_get_inventory_coverage","request_research_supplier_candidates","request_inspect_supplier_shortlist","request_choose_supplier_shortlist","request_prepare_and_queue_rfq"],replyActions=["supplier_read_supplier_reply","supplier_record_supplier_offers"],calls:string[]=[];
 let phase:"request"|"supplier"="request",turn=0,thread="",subject="",parent="",body="",received=0,raw:Buffer|null=null,eventId="",incompleteMenuObserved=false;
 for(const [k,v] of Object.entries({ARGUS_RESPONSES_ENABLED:"1",ARGUS_AGENT_FIRST_ENABLED:"1",ARGUS_RESPONSES_MODEL:"gpt-6.2-sol",ARGUS_RESPONSES_API_KEY:"fixture-only",ARGUS_RESPONSES_INPUT_USD_PER_M:"2",ARGUS_RESPONSES_OUTPUT_USD_PER_M:"10",ARGUS_RESPONSES_MAX_TURNS:"16",ARGUS_RESPONSES_MAX_CALLS:"24",ARGUS_RESPONSES_PUBLIC_SEARCH:"0",WEB_SEARCH_PROVIDER:"none"}))vi.stubEnv(k,v);
 const net=vi.spyOn(globalThis,"fetch").mockImplementation(async(input,init)=>{
  const u=new URL(typeof input==="string"?input:input instanceof URL?input.href:input.url),auth=new Headers(init?.headers).get("Authorization");
  if(u.href==="https://api.openai.com/v1/responses"&&init?.method==="POST"){
   const q=JSON.parse(String(init.body));expect(q.model).toBe("gpt-6.2-sol");
   const f=JSON.parse(q.input.filter((v:{role?:string;content?:string})=>v.role==="user"&&v.content?.startsWith('{"task"')).at(-1).content),e=phase==="request"?f.events.find((v:{lane:string})=>v.lane==="request"):f.events.find((x:{id:string})=>x.id===eventId);
   const v=q.input.filter((v:{type?:string})=>v.type==="function_call_output").at(-1)?.output,prev=typeof v==="string"?JSON.parse(v):Array.isArray(v)?JSON.parse(v.find((x:{type:string})=>x.type==="input_text").text):null;
   const name=(phase==="request"?actions[calls.length]:replyActions[turn])??"wait_for_case_event";
   expect(q.tools.some((t:{name:string})=>t.name===name),JSON.stringify({name,tools:q.tools.map((t:{name:string})=>t.name),facts:f.facts})).toBe(true);
   const wait=phase==="request"&&name==="wait_for_case_event"?f.waitDependencies?.find((d:{wakeOn:string})=>d.wakeOn==="SUPPLIER_REPLY_RECEIVED"):null;
   if(phase==="request"&&name==="wait_for_case_event")expect(wait,JSON.stringify(f.waitDependencies)).toBeTruthy();
   const args:Record<string,unknown>=name==="wait_for_case_event"?(wait?{dependencyId:wait.dependencyId,wakeOn:wait.wakeOn}:{dependencyId:"HOLD",wakeOn:"SAFETY_REVIEW"}):{caseEventId:e.id,caseSourceVersion:e.version};
   if(name==="request_record_case_disposition")Object.assign(args,{disposition:"DEMAND",sourceQuote:intro});
   if(name==="request_save_extracted_demand")Object.assign(args,{sourceId:e.id,sourceVersion:e.version,rows:[{sourceLine:2,description,quantityText:"4",unitText:"PCS"},{sourceLine:3,description:unresolvedDescription,quantityText:"1,250",unitText:"PCS"}]});
   if(name==="request_get_inventory_coverage")Object.assign(args,{lineIds:f.facts.stockRows.map((r:{lineId:string})=>r.lineId)});
   if(name==="request_research_supplier_candidates")Object.assign(args,{lineIds:f.facts.stockRows.filter((r:{lineNo:number})=>r.lineNo===1).map((r:{lineId:string})=>r.lineId)});
   if(name==="request_choose_supplier_shortlist"){expect(prev.data.lines).toHaveLength(1);Object.assign(args,{evidenceVersion:prev.data.evidenceVersion,lines:prev.data.lines.map((l:{lineId:string;candidates:Array<{candidateId:string;evidence:Array<{evidenceId:string}>}>})=>({lineId:l.lineId,choices:l.candidates.map(c=>({candidateId:c.candidateId,evidenceId:c.evidence[0].evidenceId,reasonCodes:["PRODUCT_MATCH"]}))}))});}
   if(name==="request_prepare_and_queue_rfq")Object.assign(args,{planDigest:prev.data.planDigest});
   if(name==="supplier_record_supplier_offers"){expect(prev.data.verifiedRows).toHaveLength(1);expect(prev.data.lines).toHaveLength(1);const r=prev.data.verifiedRows[0],l=prev.data.lines[0];Object.assign(args,{sourceVersion:e.version,rows:[{lineId:l.id,description:r.description,quantityText:String(r.quantity),unitText:r.unit,priceText:r.price,currency:r.currency,sourceLine:r.sourceLine}]});}
   if(phase==="supplier"&&name==="wait_for_case_event"){
    // Independently feasible lines remain comparable, but an incomplete basket
    // is never offered as a cost/draft operation or sent to AI for redundant costing.
    expect(q.tools.some((t:{name:string})=>t.name==="supplier_calculate_commercial_plan"||t.name==="supplier_prepare_customer_quotation")).toBe(false);incompleteMenuObserved=true;
   }
   if(phase==="supplier")turn++;calls.push(name);return Response.json({id:"fixture-"+calls.length,model:q.model,status:"completed",output:[{type:"function_call",name,arguments:JSON.stringify(args),call_id:"call-"+calls.length}],usage:{input_tokens:1,output_tokens:1}});
  }
  const isProc=auth==="Bearer independent-proc",isSales=auth==="Bearer independent-sales";
  if(u.hostname==="gmail.googleapis.com"&&(isProc||isSales)){
   if(u.pathname.endsWith("/profile"))return Response.json({emailAddress:isProc?proc:sales,historyId:"100"});
   if(u.pathname.endsWith("/history"))return Response.json({historyId:"101",history:isProc&&raw?[{id:"101",messagesAdded:[{message:{id:"exact-offer",threadId:thread}}]}]:[]});
   if(u.pathname.endsWith("/messages"))return Response.json({messages:isProc&&raw?[{id:"exact-offer"}]:[]});
   if(isProc&&raw&&u.pathname.endsWith("/exact-offer"))return u.searchParams.get("format")==="raw"?Response.json({id:"exact-offer",raw:raw.toString("base64url")}):Response.json({id:"exact-offer",threadId:thread,labelIds:["INBOX"],internalDate:String(received),payload:{mimeType:"text/plain",headers:[{name:"From",value:supplier},{name:"To",value:proc},{name:"Subject",value:subject},{name:"Message-ID",value:"<exact-offer@independent-vendor.test>"},{name:"In-Reply-To",value:parent}],body:{data:Buffer.from(body).toString("base64url")}}});
  }throw Error("No external network permitted in recording fixture");
 });
 resetRecordedTransportMessages();
 try{await runWithTenant({organizationId:org,source:"test"},async()=>{
  const owner=await db.user.create({data:{name:"Owner",email:randomUUID()+"@independent.test",role:"OWNER",isActive:true,passwordHash:"fixture"}});
  await db.contact.create({data:{name:"Buyer",email:buyer,kind:"CUSTOMER"}});
  let salesId="";
  for(const [role,address,token] of [["SALES",sales,"independent-sales"],["PROCUREMENT",proc,"independent-proc"]] as const){const box=await saveMailboxConnection({role,provider:"GMAIL",address,status:"CONNECTED",config:{accountEmail:address,googleSubject:"fixture-"+role,sendingEnabled:true,grantedScopes:["https://www.googleapis.com/auth/gmail.readonly","https://www.googleapis.com/auth/gmail.send"]},secrets:{ACCESS_TOKEN:token,REFRESH_TOKEN:token,EXPIRES_AT:String(Date.now()+3600000)}});if(role==="SALES")salesId=box.id;}
  const vendor=await db.supplier.create({data:{name:"Verified fixture supplier",email:supplier,domain:"independent-vendor.test",status:"ACTIVE",identityStatus:"VERIFIED",lastVerifiedAt:new Date(Date.now()-1000)}});
  const location=await db.inventoryLocation.create({data:{name:"Fixture warehouse",code:"QA"}}),product=await db.product.create({data:{name:description,sku:"QA-VALVE-4",category:"Valves",unit:"pcs"}});
  const stock=await db.inventoryStock.create({data:{productId:product.id,locationId:location.id,quantityOnHand:0,quantityReserved:0,lastUpdatedAt:new Date(Date.now()-1000)}});
  await db.supplierProduct.create({data:{supplierId:vendor.id,productId:product.id,title:description,sku:"SELLER-VALVE-4",lastSeenAt:new Date(Date.now()-1000),sourceUrl:"https://independent-vendor.test/catalogue/valve"}});
  const partner=controlledPartners(org,buyer,supplier);vi.stubEnv("ARGUS_COMMERCIAL_EVIDENCE_PUBLIC_KEYS",JSON.stringify(partner.keys));expect(await importCompanyBuyerCatalogue(org,owner.id,buyer,partner.issue("buyer",{lines:[{wording:description,unit:"PCS",productSku:product.sku,canonicalDescription:description,suppliers:[{supplierId:vendor.id,sellerSku:"SELLER-VALVE-4"}]}]}))).toBe(true);
  const policy={...deriveIntakePolicy({sales,procurement:proc,whatsapp:null,caseCalls:24,monthlyAed:30,research:false,outreach:true})!,agentFirst:{enabled:true,maxCalls:24,maxUsd:.75},allowCommercialData:true,allowFirmCommercialEvidence:true,receivingLocation:"Controlled warehouse",permittedSupplierPaymentTerms:["Net 30 days"],ordinaryOfferContacts:[{supplierId:vendor.id,address:supplier,domain:"independent-vendor.test",from:new Date(Date.now()-3600000).toISOString(),until:new Date(Date.now()+86400000).toISOString()}]};
  await db.appSetting.create({data:{key:"procurement.agent.v1",value:JSON.stringify(policy)}});
  const sourcing=await db.sourcingPolicy.create({data:{organizationId:org,commercialWorkflow:"OWNER_APPROVAL",outreachEnabled:true,sourcingMode:"LEGACY_ENQUIRY",escalationJson:JSON.stringify({allowFreshSearch:false,optionInventoryBindings:[{buyerAddress:buyer,description,orderUnit:"PCS",productId:product.id,sku:product.sku,validUntil:new Date(Date.now()+86400000).toISOString()}]})}});
  expect((await saveWorkspaceAutomationConfig({sourcing:"auto",mail:"auto",negotiation:"off"},{id:owner.id,label:"Owner",role:"OWNER"},org)).config).toMatchObject({mail:"auto",negotiation:"off"});
  const msg=await ingestInboundMessage({channel:"EMAIL",externalMessageId:randomUUID(),from:buyer,to:sales,subject:"Request for quotation",body:request,nativeSalesOrigin:{provider:"GMAIL",address:sales,connectionId:salesId}});
  const t=await processInboundMessage(msg.messageId);expect(t.outcome).toBe("neutral_case_created");const enquiryId=t.enquiryId!;
  await runNextJob("independent-native-request",{organizationId:org,types:["EXTRACT_ENQUIRY"]});expect(calls.slice(0,8)).toEqual(actions);
  const items=await db.enquiryItem.findMany({where:{enquiryId},orderBy:{lineNo:"asc"}});expect(items).toHaveLength(2);expect(items[0].quantity).toBe(4);expect(items[1]).toMatchObject({description:unresolvedDescription,quantity:null,reviewStatus:"NEEDS_REVIEW"});expect(items[1].rawText).toContain("200 mm or 240 mm");expect(JSON.parse(items[1].matchedStockJson!).coverage.status).toBe("UNKNOWN");
  const rfq=await db.sourcingMessage.findFirstOrThrow({where:{enquiryId,kind:"RFQ_INITIAL",status:"SENT"}});expect(getRecordedTransportMessages()).toHaveLength(1);expect(rfq.body).toContain(description);expect(rfq.body).not.toContain(unresolvedDescription);
  thread=rfq.providerThreadId!;subject="Re: "+rfq.subject;parent=rfq.providerMessageId!;received=Date.now();
  body=terms()+"\n"+[cols,["1",description,"SELLER-VALVE-4",description,"4","PCS","8","1","1","94.00","AED","2","None"]].map(r=>r.join(" | ")).join("\n");
  raw=await fixtureMime(supplier,proc,subject,"<exact-offer@independent-vendor.test>",body);phase="supplier";
  expect((await syncEmailIntake({trigger:"poll"})).ok).toBe(true);const ev=await db.sourcingMessage.findFirstOrThrow({where:{enquiryId,kind:"PROCUREMENT_AGENT_REPLY"}});eventId=ev.id;expect(JSON.parse(ev.decisionJson)).toMatchObject({ordinary:true,complete:true});
  await runNextJob("independent-native-reply",{organizationId:org,types:["PROCUREMENT_AGENT_REPLY"]});
  const offer=await db.sourcingOfferVersion.findFirstOrThrow({where:{enquiryId,enquiryItemId:items[0].id,eligible:true,status:"VALID",matchStatus:"EXACT"}});expect(Number(offer.unitPrice)).toBe(94);expect(await db.sourcingOfferVersion.count({where:{enquiryItemId:items[1].id}})).toBe(0);
  const exact=await readNativeIndependentComparisons(enquiryId);const freshItem=await db.enquiryItem.findUniqueOrThrow({where:{id:items[0].id}});const readiness=(await import("../src/lib/workflow/procurementReadiness")).procurementReadiness(freshItem),authority=await(await import("../src/lib/procurement/signedOfferAuthority")).partnerAuthorityState(db,offer);expect(exact,JSON.stringify({ready:readiness,authority,item:{qty:freshItem.quantity,fromStock:freshItem.quantityFromStock,toSource:freshItem.quantityToSource,stale:freshItem.stockIsStale,status:freshItem.reviewStatus,unit:freshItem.unit,sourceRef:freshItem.sourceRef},offer:{basis:offer.priceBasis,freight:String(offer.freightPerShipment),price:String(offer.unitPrice),currency:offer.currency,valid:offer.validityDate,source:!!offer.sourceReplyId}})).toHaveLength(1);expect(exact[0]).toMatchObject({enquiryItemId:items[0].id,lineNo:1,offerVersionId:offer.id,sourceReplyId:offer.sourceReplyId,requestedQuantity:4,unit:"pcs",deliveredTotalAed:376,internalOnly:true});expect(incompleteMenuObserved).toBe(true);expect(calls).not.toContain("supplier_calculate_commercial_plan");
  expect(await readNativeIndependentComparisons(enquiryId)).toEqual(exact);
  // The autonomous path did not create an infeasible candidate. Separately
  // exercise the actual deterministic allocator and its negative release gate.
  expect(await db.sourcingAllocationPlan.count({where:{enquiryId}})).toBe(0);
  const preview=await db.$transaction(tx=>computeAllocationCandidate(enquiryId,{client:tx,preview:true}));expect(preview.preview?.feasible).toBe(false);expect(preview.summary.standardTotal).toBeNull();expect(preview.summary.coverage.complete).toBe(false);expect(await db.sourcingAllocationPlan.count({where:{enquiryId}})).toBe(0);
  await computeAllocationCandidate(enquiryId);
  const heldBasket=await db.sourcingAllocationPlan.findFirstOrThrow({where:{enquiryId},orderBy:{version:"desc"},include:{lines:true}});expect(heldBasket.standardTotal).toBeNull();expect(JSON.parse(heldBasket.coverageJson).complete).toBe(false);expect(heldBasket.lines.every(line=>line.status!=="AWARDED")).toBe(true);
  const deny=async()=>{expect(await readNativeIndependentComparisons(enquiryId)).toEqual([]);expect(await db.customerQuotation.count()+await db.purchaseOrder.count()+await db.approval.count()+await db.salesOrder.count()).toBe(0);expect(getRecordedTransportMessages()).toHaveLength(1);};
  const config=await db.appSetting.findFirstOrThrow({where:{key:"procurement.agent.v1"}}),key={organizationId_key:{organizationId:org,key:config.key}};
  await db.sourcingPolicy.update({where:{id:sourcing.id},data:{maxOrderValueAed:300}});await deny();await db.sourcingPolicy.update({where:{id:sourcing.id},data:{maxOrderValueAed:null}});
  await db.sourcingPolicy.update({where:{id:sourcing.id},data:{maxEnquiryExposureAed:300}});await deny();await db.sourcingPolicy.update({where:{id:sourcing.id},data:{maxEnquiryExposureAed:null}});
  await db.sourcingPolicy.update({where:{id:sourcing.id},data:{pausedAt:new Date()}});await deny();await db.sourcingPolicy.update({where:{id:sourcing.id},data:{pausedAt:null}});
  await db.sourcingMessage.update({where:{id:ev.id},data:{body:ev.body+"\nSubject to confirmation"}});await deny();await db.sourcingMessage.update({where:{id:ev.id},data:{body:ev.body}});
  await db.appSetting.update({where:key,data:{value:JSON.stringify({...policy,allowFirmCommercialEvidence:false})}});await deny();await db.appSetting.update({where:key,data:{value:config.value}});
  await db.inventoryStock.update({where:{id:stock.id},data:{lastUpdatedAt:new Date(Date.now()-31*86400000)}});await deny();await db.inventoryStock.update({where:{id:stock.id},data:{lastUpdatedAt:stock.lastUpdatedAt}});
  await db.sourcingOfferVersion.update({where:{id:offer.id},data:{matchStatus:"POSSIBLE"}});await deny();await db.sourcingOfferVersion.update({where:{id:offer.id},data:{matchStatus:offer.matchStatus}});
  await db.sourcingOfferVersion.update({where:{id:offer.id},data:{unitPrice:95}});await deny();await db.sourcingOfferVersion.update({where:{id:offer.id},data:{unitPrice:offer.unitPrice}});
  expect(await readNativeIndependentComparisons(enquiryId)).toEqual(exact);
  expect((await releaseAllocationPlan({enquiryId,actorLabel:"Controlled owner"})).released).toBe(false);expect(await db.sourcingAllocationPlan.count({where:{enquiryId,status:"RELEASED"}})).toBe(0);
  expect(await db.customerQuotation.count()+await db.purchaseOrder.count()+await db.approval.count()+await db.salesOrder.count()).toBe(0);expect(getRecordedTransportMessages()).toHaveLength(1);
  console.log("NATIVE_INDEPENDENT_COMPARISON_RECEIPT "+JSON.stringify({currentLineCount:2,unresolvedSibling:true,deliveredTotalAed:376,independentOnly:true,basketReleased:false,commercialDocs:0,offersOnSibling:0,capHold:true,pausedHold:true,sourceTamperHold:true,revokedHold:true,staleStockHold:true,priceTamperHold:true,providerSends:1}));
 });}finally{net.mockRestore();vi.restoreAllMocks();vi.unstubAllEnvs();resetRecordedTransportMessages();}
},120000);
