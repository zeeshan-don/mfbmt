import { createHash, randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { db, rawDb } from "../src/lib/db";
import { saveMailboxConnection } from "../src/lib/email/mailboxes";
import { syncEmailIntake } from "../src/lib/email/sync";
import { runWithTenant } from "../src/lib/tenant";
import { runNextJob } from "../src/lib/workflow/process";
import { getOwnerWorkQueue } from "../src/lib/workflow/ownerWorkQueue";
import { sourceBackedOptions } from "../src/lib/workflow/sourceBackedOptions";
import { procurementReadiness } from "../src/lib/workflow/procurementReadiness";
import { buildPlanPayload } from "../src/lib/unattended/planning";
import { getRecordedTransportMessages, resetRecordedTransportMessages } from "../src/lib/unattended/transport";
import { webSearchAdapter } from "../src/lib/sourcing/adapters/web";
import { assertIsolatedTestEnvironment } from "./acceptance/isolated-environment";
import { readAttachment } from "../src/lib/storage";
import {deriveIntakePolicy} from "../src/lib/procurement/defaultIntakePolicy";
import {seedPreCutoverClassifiedEnquiryForRegression} from "./fixtures/preCutoverClassifiedEnquiry";
import { makeCurrentOfficeQuote } from "./fixtures/supplierOptionOffice";

const body = "DEAR SIR,\n\nPLEASE QUOTE U SBETS PRICE FOR THE FOLLOWING ITEM.\n\n1.SS BOLT 16X70-30NOS\n2.SS SELF LOCKING NUT M16-50NOS\n3.MS TAPPING BOLT FULL THREAD M20X40-50NOS\n4.MS NUT&BOLT 20X70-80NOS\n5.MS NUT&BOLT 16X60-50NOS\n6.MS NUT&BOLT 12X50-50NOS\n7.MS NUT&BOLT 18X80-12NOS";
// Transcribed separately from the source. Do not derive these expectations from the parser.
const expected = [
 ["SS BOLT 16X70",30],["SS SELF LOCKING NUT M16",50],["MS TAPPING BOLT FULL THREAD M20X40",50],
 ["MS NUT&BOLT 20X70",80],["MS NUT&BOLT 16X60",50],["MS NUT&BOLT 12X50",50],["MS NUT&BOLT 18X80",12],
] as const;
const buyer = "buyer@seven-qa.test", sales = "sales@seven-qa.test", proc = "procurement@seven-qa.test";
const vendor = "sales@precision-fasteners.test", site="https://precision-fasteners.test", page=site+"/catalogue/fasteners";
type Scenario="unavailable"|"zero"|"partial"|"full";
type MailAttachment={filename:string;text:string}|{filename:string;mime:string;bytes:Buffer};
const fileBytes=(f:MailAttachment)=>"bytes" in f?f.bytes:Buffer.from(f.text);
const scenarios:Scenario[]=process.env.ARGUS_QA_SCENARIO==="unavailable"?["unavailable"]:["unavailable","zero","partial","full"];
type SellerEvidence="attributable-catalogue"|"generic-original"|"reference-only";
const cases:Array<{scenario:Scenario;sellerEvidence:SellerEvidence}>=[
 ...scenarios.map(scenario=>({scenario,sellerEvidence:"attributable-catalogue" as const})),
 {scenario:"unavailable",sellerEvidence:"generic-original"},
 {scenario:"unavailable",sellerEvidence:"reference-only"},
];
// Separately authored seller-side fixture, not computed from the buyer or the
// buyer oracle. These are discussable ranges; no exact grade/SKU, current stock,
// price, or technical-approval claim is made.
const tradeCatalogue=[
 "Precision Fasteners Trade Counter | Our current products include the trade ranges below.",
 "PF-B39 | MS NUT&BOLT 18X80 | matching nut bundles by request",
 "PF-L16 | SS SELF LOCKING NUT M16 | ask for available locking styles",
 "PF-P29 | MS NUT&BOLT 16X60 | companion nut supplied as a bundle option",
 "PF-T20 | MS TAPPING BOLT FULL THREAD M20X40 | confirm coating and grade options",
 "PF-B17 | SS BOLT 16X70 | available head patterns vary by range",
 "PF-W11 | M10 flat washers | ask for material options",
 "PF-P22 | MS NUT&BOLT 20X70 | matching nut bundles by request",
 "PF-P15 | MS NUT&BOLT 12X50 | companion nut supplied as a bundle option",
 "Request a quote from the trade desk to confirm variant, present availability and delivery.",
].join("\n");
// The original options workflow is intentionally a recording-only feature in this fixture.
// Scope its prerequisite to this file, not every synthetic test or production configuration.
beforeEach(()=>{if(process.env.ARGUS_QA_SEVEN==="1"){assertIsolatedTestEnvironment();expect(process.env.ARGUS_TRANSPORT).toBe("recording");vi.stubEnv("ARGUS_RECORD_SOURCE_OPTIONS","1");}});
afterEach(()=>vi.unstubAllEnvs());
it.runIf(process.env.ARGUS_QA_SEVEN==="1").each(cases)("retains pre-cutover seven-line sourcing and approval invariants with $scenario inventory and $sellerEvidence", async ({scenario,sellerEvidence})=>{
 assertIsolatedTestEnvironment();expect(process.env.ARGUS_TRANSPORT).toBe("recording");
 const receipt=process.env.ARGUS_INTEGRATION_RECEIPT_DIR;if(!receipt)throw Error("Separate local receipt directory required");
 const start=Date.now(), id="seven-"+scenario+(sellerEvidence==="attributable-catalogue"?"":"-"+sellerEvidence), mid="<"+id+"@seven-qa.test>";
 const tenant=await rawDb.organization.create({data:{slug:id+"-"+randomUUID(),name:"Fixture Industrial Buyer",country:"AE",inventoryMode:"STOCK_FIRST"}});
 const nativeCsv=process.env.ARGUS_QA_SUPPLIER_MIME==="1"&&scenario==="unavailable"&&sellerEvidence==="attributable-catalogue";
 const nativeOffice=process.env.ARGUS_QA_SUPPLIER_OFFICE==="1"&&scenario==="unavailable"&&sellerEvidence==="attributable-catalogue";
 const inbound:Array<{id:string;from:string;subject:string;parent:string;body:string;thread?:string;file?:MailAttachment;companions?:MailAttachment[]}>=[], fetchedFiles:string[]=[];
 const unexpected:string[]=[],obsTime=new Date(start-2000).toISOString();
 const fetchMock=vi.spyOn(globalThis,"fetch").mockImplementation(async(input,init)=>{
  const u=new URL(typeof input==="string"||input instanceof URL?input.toString():input.url);
  const token = new Headers(init?.headers).get("Authorization");
  const box=token==="Bearer fixture-sales"?sales:token==="Bearer fixture-proc"?proc:null;
  const p=u.pathname.replace(/^\/gmail\/v1\/users\/me\//,"");
  if(u.origin==="https://gmail.googleapis.com"&&(init?.method??"GET")==="GET"&&box){
   if(p==="profile")return Response.json({emailAddress:box,historyId:String(661+(box===proc?inbound.length:0))});
   if(p==="messages")return Response.json({messages:box===sales?[{id}]:inbound.map(r=>({id:r.id}))});
   if(p==="history")return Response.json({historyId:String(661+inbound.length),history:box===proc?inbound.map((r,i)=>({id:String(662+i),messagesAdded:[{message:{id:r.id,labelIds:["INBOX"]}}]})):[]});
   const incoming=box===proc&&inbound.find(r=>p==="messages/"+r.id);
   const route=p.match(/^messages\/([^/]+)\/attachments\/(quote(?:-\d+)?)$/);
   const fileMessage=box===proc&&route&&inbound.find(r=>r.file&&r.id===route[1]);
   if(fileMessage&&fileMessage.file&&route){
    const f=[fileMessage.file,...(fileMessage.companions??[])][route[2]==="quote"?0:Number(route[2].slice(6))];
    if(f){const bytes=fileBytes(f);fetchedFiles.push(fileMessage.id);return Response.json({data:bytes.toString("base64url"),size:bytes.length});}
   }
   if(incoming){const headers=[{name:"From",value:incoming.from},{name:"To",value:proc},{name:"Subject",value:incoming.subject},{name:"In-Reply-To",value:incoming.parent},{name:"Message-ID",value:"<"+incoming.id+"@precision-fasteners.test>"}];const text={mimeType:"text/plain",body:{data:Buffer.from(incoming.body).toString("base64url")}};
    const payload=incoming.file?{mimeType:"multipart/mixed",headers,parts:[text,...[incoming.file,...(incoming.companions??[])].map((f,j)=>({
      mimeType:"mime" in f?f.mime:"text/csv",filename:f.filename,headers:[{name:"Content-Disposition",value:"attachment; filename="+f.filename}],
      body:{attachmentId:j>0?"quote-"+j:"quote",size:fileBytes(f).length},
    }))]}:{...text,headers};
    return Response.json({id:incoming.id,threadId:incoming.thread??"proc-"+id,internalDate:String(Date.now()),labelIds:["INBOX"],payload});}
   if(p==="messages/"+id&&box===sales)return Response.json({id,threadId:id,internalDate:String(start),labelIds:["INBOX"],
    payload:{mimeType:"text/plain",headers:[{name:"From",value:buyer},{name:"To",value:sales},{name:"Subject",value:"Fastener quote request"},{name:"Message-ID",value:mid}],body:{data:Buffer.from(body).toString("base64url")}}});
  }
  unexpected.push(u.origin+":"+p);throw Error("Unconfigured fixture boundary");
 });
 // This is a simulated search-provider response, not a live supplier; no actual sourcing records, offers,
 // shortages, approvals, enquiry lines or other successful intermediates are inserted.
 const availability=vi.spyOn(webSearchAdapter,"available").mockReturnValue(true);
 const search=vi.spyOn(webSearchAdapter,"search").mockResolvedValue({adapter:"PUBLIC_WEB",label:"Fixture catalogue",status:"OK",queries:[],candidates:[{
  adapter:"PUBLIC_WEB",sourceUrl:page,supplierName:"Precision Fasteners",title:"Fastener catalogue",retrievedAt:new Date(start),evidence:{
  listingType:"SUPPLIER_SITE",firstPartyListing:{sourceUrl:page,observedAt:obsTime,text:
    sellerEvidence==="attributable-catalogue"?tradeCatalogue:sellerEvidence==="generic-original"
     ?"Industrial fasteners supplied, variants on request:\n"+expected.map(x=>x[0]).join("\n")
     :"Technical comparison index, for reference only. This dealer does not sell the examples below.\n"+expected.map(x=>x[0]).join("\n")},
  publicContacts:{contactCheckStatus:"CHECKED",emailSourceUrls:{[vendor]:site+"/contact"}},contactProvenance:[{status:"PUBLIC_PAGE",sourceUrl:site+"/contact",emails:[vendor],retrievedAt:obsTime}]}
 }]});
 try{await runWithTenant({organizationId:tenant.id,source:"test"},async()=>{
  resetRecordedTransportMessages();const customer=await db.contact.create({data:{email:buyer,kind:"CUSTOMER"}});
  const vendorRow=await db.supplier.create({data:{name:"Precision Fasteners",email:vendor,domain:"precision-fasteners.test",website:site,status:"ACTIVE",identityStatus:"VERIFIED"}});
  const bindings:Array<{buyerAddress:string;description:string;orderUnit:string;sku:string;productId:string;validUntil:string}>=[];
  if(scenario!=="unavailable"){
   const warehouse=await db.inventoryLocation.create({data:{name:"Test warehouse",code:"QA-WH"}});
   for(const [i,[name,qty]] of expected.entries()){
    const product=await db.product.create({data:{name,sku:"QA-SKU-"+(i+1),category:"Fasteners",unit:"pcs"}});
    await db.inventoryStock.create({data:{productId:product.id,locationId:warehouse.id,quantityOnHand:scenario==="zero"?0:scenario==="partial"?qty/2+2:qty,quantityReserved:scenario==="partial"?2:0,lastUpdatedAt:new Date(start)}});
    bindings.push({buyerAddress:buyer,description:name,orderUnit:"NOS",productId:product.id,sku:product.sku,validUntil:new Date(start+30*86400000).toISOString()});
   }
  }
  // Separate preexisting business policy/ledger facts from system decisions after receiving the message.
  if(scenario==="partial")await db.supplierProduct.createMany({data:expected.map(([name])=>({supplierId:vendorRow.id,title:name,lastSeenAt:new Date(start-86400000)}))});
  await db.sourcingPolicy.create({data:{organizationId:tenant.id,outreachEnabled:true,pausedAt:null,followUpEnabled:true,negotiationEnabled:true,maxNegotiationRounds:1,commercialWorkflow:"OWNER_APPROVAL",sourcingMode:"LEGACY_ENQUIRY",
    escalationJson:JSON.stringify({allowSourceOptionsDiscovery:true,allowRecordedSourceOptions:true,maxContactsPerLine:3,optionInventoryBindings:bindings})}});
  for(const [role,address,token] of [["SALES",sales,"fixture-sales"],["PROCUREMENT",proc,"fixture-proc"]] as const)
   await saveMailboxConnection({role,provider:"GMAIL",address,status:"CONNECTED",config:{accountEmail:address,googleSubject:role+"-seven",sendingEnabled:role==="PROCUREMENT",
    grantedScopes:["https://www.googleapis.com/auth/gmail.readonly",...(role==="PROCUREMENT"?["https://www.googleapis.com/auth/gmail.send"]:[])]},secrets:{ACCESS_TOKEN:token,EXPIRES_AT:String(start+3600000)}});
  const poll=await syncEmailIntake({trigger:"poll"});expect(poll).toMatchObject({ok:true,processed:1,failed:0});
  const jobs=[];
  const intake=await runNextJob("seven-local-observer",{organizationId:tenant.id,types:["INGEST_MESSAGE"]});expect(intake.outcome).toBe("completed");jobs.push({type:"INGEST_MESSAGE",...intake});
  const source=await db.message.findFirstOrThrow({where:{externalMessageId:mid},include:{_count:{select:{attachments:true}}}});
  expect(source.body).toBe(body);expect(source.processingStatus).toBe("NEEDS_REVIEW");expect(source.enquiryId).toBeNull();expect(source._count.attachments).toBe(0);
  expect(await db.enquiry.count()).toBe(0);
  // A separate test-only pre-release checkpoint with its original archived
  // envelope exercises legacy downstream invariants. The live-shaped held new
  // provider receipt remains unchanged; neither this copy nor a mock legacy
  // extraction is represented as native agent-first ingestion.
  // The archived owner exists immediately BEFORE the fixture's simulated
  // cutover. Retain its relative freshness for the original time-sensitive
  // buyer/SKU authority checks; do not invent year-old stale evidence.
  const meta=JSON.parse(source.rawMeta??"{}");delete meta.nativePendingCutoverV1;
  const archived=await db.message.create({data:{organizationId:tenant.id,conversationId:source.conversationId,channel:"EMAIL",externalMessageId:"historical-"+randomUUID(),direction:"INBOUND",fromAddress:source.fromAddress,toAddress:source.toAddress,subject:source.subject,body:source.body,bodyRetained:source.bodyRetained,bodyHash:source.bodyHash,bodyTablesJson:source.bodyTablesJson,rawMeta:JSON.stringify(meta),processingStatus:"QUEUED",receivedAt:new Date(start-2000),createdAt:new Date(start-1500)}});
  const enquiryId=await seedPreCutoverClassifiedEnquiryForRegression(tenant.id,archived.id,"previously-classified");
  for(const type of ["EXTRACT_ENQUIRY","CHECK_INVENTORY_BATCH","SOURCING_ENQUIRY"] as const){
   jobs.push({type,...await runNextJob("seven-local-observer",{organizationId:tenant.id,types:[type]})});
  }
  const m=await db.message.findFirstOrThrow({where:{id:archived.id},include:{_count:{select:{attachments:true}}}});
  const e=await db.enquiry.findUniqueOrThrow({where:{id:enquiryId}});
  expect(await db.message.findUniqueOrThrow({where:{id:source.id}})).toMatchObject({enquiryId:null,processingStatus:"NEEDS_REVIEW",bodyHash:source.bodyHash});
  const rows=await db.enquiryItem.findMany({where:{enquiryId:e.id,retiredAt:null},orderBy:{lineNo:"asc"}});
  const options=sourceBackedOptions({enquiry:e,message:m,buyer:customer,lines:rows,excluded:false,now:new Date()});
  const plan=await buildPlanPayload(e.id),disc=await db.sourcingDiscoveryLine.findMany({where:{enquiryId:e.id}}),sent=getRecordedTransportMessages();
  const msgs=await db.sourcingMessage.findMany({where:{enquiryId:e.id}}),q=await getOwnerWorkQueue({limit:100});
  const offers=await db.sourcingOfferVersion.count(),po=await db.purchaseOrder.count(),quote=await db.customerQuotation.count();
  const getCounts=()=>Promise.all([db.enquiry.count(),db.enquiryItem.count(),db.sourcingMessage.count(),db.outboundMessage.count()]);
  const before=await getCounts();await syncEmailIntake({trigger:"poll"});const after=await getCounts();
  const provisionalInventory=rows.map(r=>{const d=disc.find(x=>x.enquiryItemId===r.id),v=d?JSON.parse(d.resultJson):{};return {line:r.lineNo,status:v.inventoryStatus??null,stock:v.stockQty??null,toSource:v.toSource??null,action:v.action??null,signals:v.shortlist??null};});
  const optionOutboxes=await db.outboundMessage.findMany({where:{relatedType:"Enquiry",relatedId:e.id,kind:"SUPPLIER_OPTIONS_REHEARSAL"}});
  const measured={pin:process.env.ARGUS_INTEGRATION_SHA??null,scenario,sellerEvidence,bodyHash:createHash("sha256").update(body).digest("hex"),
   path:"EXPLICIT_PRE_CUTOVER_LEGACY_CHECKPOINT",heldNewReceiptId:source.id,classification:e.classification,rows:rows.map(r=>({description:r.description,line:r.lineNo,qty:r.quantity,unit:r.unit,material:r.material,grade:r.grade,
    stock:r.inventoryStatus,toSource:r.quantityToSource,fromStock:r.quantityFromStock,matchedSku:!!r.matchedProductId,readiness:procurementReadiness(r).reasons,canRequest:procurementReadiness(r).canRequest})),
   provisionalInventory,outboxes:optionOutboxes.map(o=>({kind:o.kind,status:o.status,recipient:o.recipient,body:o.body,subject:o.subject,meta:JSON.parse(o.metadataJson)})),
   options:[...options.values()].map(x=>x.lineNo),searchCalls:search.mock.calls.length,discovery:disc.map(d=>({action:JSON.parse(d.resultJson).action,status:d.status})),
   groupedDrafts:plan.suppliers.length,planLines:plan.lines.length,uncovered:plan.uncovered.map(u=>({line:u.lineNo,reason:u.reason})),
   recorded:sent.map(x=>({kind:x.kind,role:x.mailboxRole,to:x.to,text:x.text})),ledger:msgs.map(x=>({kind:x.kind,status:x.status,body:x.body})),
   jobOutcomes:jobs,owner:q.items.filter(x=>x.dealKey.includes(e.id)).map(x=>x.kind),offers,customerQuotes:quote,purchaseOrders:po,externalAttempts:unexpected,before,after,elapsedMs:Date.now()-start};
  writeFileSync(join(receipt,id+".json"),JSON.stringify(measured,null,2));
  expect(m.body).toBe(body);expect(e.classification).toBe("RFQ");expect(rows.map(r=>[r.description,r.quantity])).toEqual(expected.map(([d,n])=>[d,n]));
  expect(rows.every(r=>/^(pcs|nos)$/i.test(r.unit??""))).toBe(true);
  expect(rows.filter(r=>r.grade!=null&&r.grade!=="")).toEqual([]);expect([offers,quote,po]).toEqual([0,0,0]);
  expect(before).toEqual(after);expect(unexpected).toEqual([]);expect(measured.owner).toEqual([]);
  expect(sent.every(s=>s.simulated&&s.mailboxRole==="PROCUREMENT"&&s.to===vendor)).toBe(true);
  if(sellerEvidence!=="attributable-catalogue"){
   expect(measured.options).toEqual([1,2,3,4,5,6,7]);
   expect(search.mock.calls).toHaveLength(7);
   expect(provisionalInventory.map(r=>[r.status,r.stock,r.toSource])).toEqual(expected.map(()=>["CLARIFY",null,null]));
   expect(sent).toEqual([]);expect(optionOutboxes).toEqual([]);
   expect(msgs.filter(s=>/RFQ|OPTIONS/i.test(s.kind))).toEqual([]);
   expect(await db.supplierEmailReply.count()).toBe(0);
  }else if(scenario==="full"){
   expect(sent).toHaveLength(0);expect(optionOutboxes).toHaveLength(0);expect(provisionalInventory.map(r=>[r.status,r.stock,r.toSource])).toEqual(expected.map(v=>["AVAILABLE",v[1],0])); 
  }else{
   const rfqTexts=[...optionOutboxes.map(o=>o.body),...msgs.filter(x=>/RFQ|OPTIONS/i.test(x.kind)).map(x=>x.body),...sent.filter(x=>/RFQ|OPTIONS/i.test(x.kind)).map(x=>x.text)];
   expect(expected.filter(([description])=>!rfqTexts.some(t=>t.includes(description))).map(x=>x[0]),"each eligible line must reach a grounded, nonbinding supplier request").toEqual([]);
   expect(optionOutboxes).toHaveLength(1);const delivery=optionOutboxes[0];expect(delivery).toMatchObject({status:"SENT",recipient:vendor});expect(delivery.providerMessageId).toBeTruthy();
   const expectedQuantities=expected.map(v=>scenario==="partial"?v[1]/2:v[1]);
   expect(provisionalInventory.map(r=>[r.stock,r.toSource])).toEqual(expected.map((v,j)=>scenario==="unavailable"?[null,null]:[scenario==="partial"?v[1]/2:0,expectedQuantities[j]]));
   expect(sent.filter(s=>s.kind==="SUPPLIER_OPTIONS_REHEARSAL")).toHaveLength(1);
   // The synthetic vendor explicitly cannot meet the requested thread specification on item 3. Prices are invented *only* by the external service simulator.
   const prices=["1.80","0.85","1.55","2.20","1.25","0.93","2.60"];
   const offer=["Line | Description | Quoted qty | Unit | Unit price | Currency | Available qty | MOQ | Lead time | Valid until | Deviations",...expected.map(([d],i)=>[i+1,d,expectedQuantities[i],"NOS",prices[i],"AED",scenario==="partial"&&i===5?0:200,1,"5 days",new Date(Date.now()+31*86400000).toISOString().slice(0,10),i===2?"Partial thread offered instead of full thread":"None"].join(" | "))].join("\n");
   inbound.push({id:"native-options-"+scenario,from:vendor,parent:delivery.providerMessageId!,subject:"Re: "+delivery.subject,body:offer});
   const receiptAt=new Date().toISOString();const supplierPoll=await syncEmailIntake({trigger:"poll"});
   const afterJobs=[];for(const type of ["INGEST_MESSAGE","EXTRACT_SUPPLIER_REPLY"] as const)afterJobs.push({type,...await runNextJob("qa-seven-reply",{organizationId:tenant.id,types:[type]})});
   const proposals=await db.supplierEmailReply.findMany({where:{supplierId:vendorRow.id,mailboxRole:"PROCUREMENT"}});
   const proposalRows=proposals.flatMap(s=>JSON.parse(s.extractedJson??"{}").rows??[]);
   const rebind=JSON.parse(proposals[0]?.extractedJson??"{}").exactRebind;
   expect(rebind).toMatchObject({purpose:"OPTION_REBIND_DIAGNOSTIC_ONLY",nativeMailboxReceipt:true,provider:"GMAIL",providerInboundId:"native-options-"+scenario,providerOutboundId:delivery.providerMessageId,
     supplierAuthentication:"NOT_VERIFIED",supplierAuthenticationBlocker:"GMAIL_MESSAGE_API_NO_TRUSTED_SENDER_ATTESTATION",
     independentlyVerifiedSku:false,commerciallyUsable:false});
   expect(rebind.lines).toHaveLength(7);
   for(const proof of rebind.lines)expect(proof).toMatchObject({skuAuthorityState:"CHECKED",skuAuthority:{
     version:1,buyerBasis:scenario==="unavailable"?"NONE":"EDITABLE_STOCK_CONVENTION_ONLY",
     supplierBasis:"CURRENT_FIRST_PARTY_RESEARCH_ONLY",independentlyVerifiedSku:false,commerciallyUsable:false}});
   expect(rebind.lines.map((r:{lineId:string})=>r.lineId)).toEqual(rows.map(r=>r.id));
   expect(rebind.lines.every((r:{reason:string;rowDigests:string[];requiredTrust:string[]})=>
     r.reason===(scenario==="unavailable"?"UNVERIFIED_NET_QUANTITY":"CURRENT_PROCUREMENT_RECEIPT_UNVERIFIED")&&
     /^[a-f0-9]{64}$/.test(r.rowDigests[0])&&r.requiredTrust.includes("INDEPENDENT_BUYER_AND_SUPPLIER_SKU_PROOF_NEEDED")&&
     r.requiredTrust.includes("PROVIDER_ATTESTED_SUPPLIER_MAILBOX_REQUIRED"))).toBe(true);
   const genuineOffers=await db.sourcingOfferVersion.count(),ledgerAfterReply=await db.outboundMessage.findMany({select:{kind:true,status:true}});
   const final={rows:proposalRows,dbSentAt:delivery.sentAt?.toISOString(),providerMessageId:delivery.providerMessageId,receiptAt,supplierPoll,afterJobs,allSupplierReplies:await db.supplierEmailReply.findMany({select:{matchingStatus:true,extractionStatus:true,fromAddress:true,mailboxRole:true,subject:true,correlationJson:true}}),sourceRows:7,role:"PROCUREMENT",priceableOffers:genuineOffers,ledgerAfterReply,customerQuotes:await db.customerQuotation.count(),purchaseOrders:await db.purchaseOrder.count()};
   writeFileSync(join(receipt,"seven-reply-"+scenario+".json"),JSON.stringify(final,null,2));
   expect(proposalRows).toHaveLength(7);expect(proposalRows.map(r=>[r.lineNo,r.description,r.quotedQty,r.quotedUnit,r.unitPrice,r.currency,r.commerciallyUsable])).toEqual(expected.map(([desc],i)=>[i+1,desc,expectedQuantities[i],"NOS",Number(prices[i]),"AED",false]));
   expect(proposalRows[2].deviations).toBe("Partial thread offered instead of full thread");expect(proposalRows[2].specification).toBe("ALTERNATIVE_OR_UNSPECIFIED");expect(genuineOffers).toBe(0);
   expect(final.customerQuotes).toBe(0);expect(final.purchaseOrders).toBe(0);
   if(scenario==="partial"){expect(proposalRows[5].availableQty).toBe(0);expect(proposalRows[5].quantityStatus).not.toBe("QUOTED_AS_REQUESTED");}
   const followups=await db.outboundMessage.findMany({where:{kind:"SUPPLIER_OPTIONS_NEGOTIATION_REHEARSAL",relatedId:e.id}});
   expect(followups).toHaveLength(1);const follow=followups[0];expect(follow.status).toBe("SENT");expect(follow.providerMessageId).toBeTruthy();expect(follow.body).toMatch(/Line 3/i);
   const revised=offer.replace("1.55 | AED","1.48 | AED").replace("Partial thread offered instead of full thread","None");
   const doc={filename:"Revised-offer.csv",text:revised.split("\n").map(row=>row.split(" | ").join(",")).join("\r\n")+"\r\n"};
   inbound.push({id:"revised-options-"+scenario,from:vendor,parent:follow.providerMessageId!,subject:"Re: "+follow.subject,body:nativeCsv?"Please find attached our quotation.":revised,...(nativeCsv?{file:doc}:{})});
   await syncEmailIntake({trigger:"poll"});const all=await db.supplierEmailReply.findMany({where:{supplierId:vendorRow.id,mailboxRole:"PROCUREMENT"}});
   const current=all.find(r=>r.inReplyTo===follow.providerMessageId);const revisedRows=JSON.parse(current?.extractedJson??"{}").rows??[];
   const newRebind=JSON.parse(current?.extractedJson??"{}").exactRebind;
   if(nativeCsv){
    expect(newRebind).toBeUndefined();
    expect(JSON.parse(current?.correlationJson??"{}")).toMatchObject({sourceFormat:"options-tabular-attachment-v1",
      commerciallyUsable:false,providerNativeReplyId:"revised-options-"+scenario});
   }else{
    expect(newRebind).toMatchObject({providerOutboundId:follow.providerMessageId,providerInboundId:"revised-options-"+scenario,supplierAuthentication:"NOT_VERIFIED",commerciallyUsable:false});
    expect(newRebind.rawBodyDigest).not.toBe(rebind.rawBodyDigest);
    expect(newRebind.lines[2].rowDigests).not.toEqual(rebind.lines[2].rowDigests);
   }
   const round={initialRebind:rebind,revisedRebind:newRebind,revisionRows:revisedRows,initialReplyId:proposals[0]?.id,revisedReplyId:current?.id,originalPrice:proposalRows[2].unitPrice,priceableOffers:await db.sourcingOfferVersion.count(),customerQuotes:await db.customerQuotation.count(),purchases:await db.purchaseOrder.count(),negotiations:await db.outboundMessage.count({where:{kind:"SUPPLIER_OPTIONS_NEGOTIATION_REHEARSAL"}})};
   writeFileSync(join(receipt,"seven-revised-"+scenario+".json"),JSON.stringify(round,null,2));
   expect(revisedRows).toHaveLength(7);expect(revisedRows[2]).toMatchObject({lineNo:3,unitPrice:1.48,deviations:"None",commerciallyUsable:false});
   expect(current!.id).not.toBe(proposals[0].id);expect(round.originalPrice).toBe(1.55);expect([round.priceableOffers,round.customerQuotes,round.purchases,round.negotiations]).toEqual([0,0,0,1]);
   if(nativeCsv){
    const hash=createHash("sha256").update(doc.text).digest("hex"),read=JSON.parse(current?.extractedJson??"{}");
    expect(fetchedFiles).toContain("revised-options-"+scenario);expect(read.attachmentState).toBe("COMPLETE");
    expect(read.documents).toEqual([expect.objectContaining({filename:doc.filename,sha256:hash,size:Buffer.byteLength(doc.text),status:"COMPLETE"})]);
    expect(revisedRows.map((r:any)=>[r.lineNo,r.description,r.quotedQty,r.unitPrice,r.currency,r.locator?.attachmentSha256])).toEqual(expected.map(([d,n],i)=>[i+1,d,n,i===2?1.48:Number(prices[i]),"AED",hash]));
    // A reply which explicitly disowns the identical attached prices is not a new offer on the same RFQ thread.
    const wrong="scope-mismatch-"+scenario;inbound.push({id:wrong,from:vendor,parent:follow.providerMessageId!,subject:"Re: "+follow.subject,body:"For filing only. The attached table is historical pricing from a different enquiry, not a quotation for this request.",file:doc});
    await syncEmailIntake({trigger:"poll"});const other=await db.supplierEmailReply.findFirstOrThrow({where:{externalMessageId:"<"+wrong+"@precision-fasteners.test>"}}),neg=JSON.parse(other.extractedJson??"{}");
    const attention=(await getOwnerWorkQueue({limit:100})).items.filter(x=>x.dealKey.includes(e.id));
    const negatives={state:neg.attachmentState,rows:neg.rows?.length??0,confirmedOffers:await db.sourcingOfferVersion.count(),customerQuotes:await db.customerQuotation.count(),purchaseOrders:await db.purchaseOrder.count(),ownerTasks:attention.length,negotiations:await db.outboundMessage.count({where:{kind:"SUPPLIER_OPTIONS_NEGOTIATION_REHEARSAL"}}),unconfiguredFetch:unexpected};
    writeFileSync(join(receipt,"native-supplier-attachment.json"),JSON.stringify({pin:process.env.ARGUS_INTEGRATION_SHA,source:"Exact 7 anonymous products from section 12; synthetic supplier covers and CSV, genuine Gmail attachment fetch and application DB",sha256:hash,bytes:Buffer.byteLength(doc.text),providerFetched:fetchedFiles,saved:read.documents,rows:revisedRows.map((r:any)=>[r.lineNo,r.unitPrice,r.currency,r.locator?.attachmentSha256]),negatives},null,2));
    expect(fetchedFiles).toContain(wrong);expect(negatives).toEqual({state:"UNRESOLVED",rows:0,confirmedOffers:0,customerQuotes:0,purchaseOrders:0,ownerTasks:0,negotiations:1,unconfiguredFetch:[]});
   }
   if(nativeOffice){
    const sample=(price:number):[number,string,number,string,number,string][]=>expected.map(([d,n],i)=>[i+1,d,n,"NOS",i===2?price:Number(prices[i]),"AED"]);
    const pdfDoc:MailAttachment={filename:"current-quote.pdf",mime:"application/pdf",bytes:await makeCurrentOfficeQuote("PDF",sample(1.46))};
    const xlsxDoc:MailAttachment={filename:"current-quote.xlsx",mime:"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",bytes:await makeCurrentOfficeQuote("XLSX",sample(1.44))};
    const formulas:MailAttachment={...xlsxDoc,filename:"formula-quote.xlsx",bytes:await makeCurrentOfficeQuote("XLSX",sample(1.44),true)};
    const malformed:MailAttachment={filename:"broken-quote.pdf",mime:"application/pdf",bytes:Buffer.from("%PDF-1.7\n"+"Not a valid PDF document. ".repeat(24))};
    const cover="Please find attached our quotation.";
    const submit=(id:string,files:MailAttachment[],body=cover,thread=follow.providerThreadId!)=>{
     inbound.push({id,from:vendor,parent:follow.providerMessageId!,subject:"Re: "+follow.subject,body,thread,file:files[0],companions:files.slice(1)});
    };
    const find=(id:string)=>db.supplierEmailReply.findFirst({where:{externalMessageId:"<"+id+"@precision-fasteners.test>"},
      include:{attachments:true}});
    const rowsOut=[];
    for(const [doc,format,price] of [[pdfDoc,"PDF",1.46],[xlsxDoc,"XLSX",1.44]] as const){
     const id="office-"+format.toLowerCase(),hash=createHash("sha256").update(fileBytes(doc)).digest("hex");
     submit(id,[doc]);
     expect(await syncEmailIntake({trigger:"poll"})).toMatchObject({ok:true});
     const reply=await find(id);
     expect(reply,JSON.parse(reply?.extractedJson??"{}").attachmentNote).toMatchObject({matchingStatus:"MATCHED",extractionStatus:"EXTRACTED",mailboxRole:"PROCUREMENT",providerThreadId:follow.providerThreadId});
     expect(reply?.attachments).toHaveLength(1);
     expect(reply?.attachments[0]).toMatchObject({sha256:hash,sizeBytes:fileBytes(doc).length,filename:doc.filename});
     expect(await readAttachment(reply!.attachments[0].storagePath)).toEqual(fileBytes(doc));
     const data=JSON.parse(reply?.extractedJson??"{}");
     expect(data).toMatchObject({attachmentState:"COMPLETE",commerciallyUsable:false});
     expect(data.exactRebind).toBeUndefined();
     expect(data.rows.map((r:any)=>[r.lineNo,r.description,r.quotedQty,r.quotedUnit,r.unitPrice,r.currency])).toEqual(sample(price));
     expect(data.rows[2].locator).toMatchObject(format==="PDF"?
        {filename:doc.filename,attachmentSha256:hash,page:1,row:4,sheet:null,tableId:"pdf:1:1",cells:[{address:"column 1, row 4",value:"3"},{address:"column 2, row 4",value:expected[2][0]},{address:"column 3, row 4",value:"50"},{address:"column 4, row 4",value:"NOS"},{address:"column 5, row 4",value:"1.46"},{address:"column 6, row 4",value:"AED"}]}:
        {filename:doc.filename,attachmentSha256:hash,page:null,row:5,sheet:"Supplier offers",cells:[{address:"A5",value:3},{address:"B5",value:expected[2][0]},{address:"C5",value:50},{address:"D5",value:"NOS"},{address:"E5",value:1.44},{address:"F5",value:"AED"}]});
     rowsOut.push({format,hash,sha256:reply?.attachments[0].sha256,values:data.rows});
    }
    submit("office-body-price",[pdfDoc],cover+"\nUnit price for line 3 is 99.00 AED, not the document price.");
    submit("office-mixed",[pdfDoc,xlsxDoc]);
    submit("office-broken",[malformed]);
    submit("office-formula",[formulas]);
    submit("office-wrong-thread",[xlsxDoc],cover,"different-procurement-conversation");
    expect(await syncEmailIntake({trigger:"poll"})).toMatchObject({ok:true});
    const held=[];
    for(const reason of ["body-price","mixed","broken","formula"]){
     const saved=await find("office-"+reason);
     expect(saved).toMatchObject({matchingStatus:"UNMATCHED",mailboxRole:"PROCUREMENT"});
     const json=JSON.parse(saved?.extractedJson??"{}");
     expect(json).toMatchObject({attachmentState:"UNRESOLVED",commerciallyUsable:false,rows:[]});
     expect(json.attachmentNote).toBeTruthy();
     if(reason!=="mixed")expect(saved?.attachments).toHaveLength(1);
     held.push({reason,state:json.attachmentState,note:json.attachmentNote});
    }
    expect(await find("office-wrong-thread")).toBeNull();
    const totals={offers:await db.sourcingOfferVersion.count(),quotes:await db.customerQuotation.count(),orders:await db.purchaseOrder.count(),
      extraSend:await db.outboundMessage.count({where:{kind:"SUPPLIER_OPTIONS_NEGOTIATION_REHEARSAL"}})-1,
      ownerWork:(await getOwnerWorkQueue({limit:100})).items.filter(x=>x.dealKey.includes(e.id)).length};
    expect(totals).toEqual({offers:0,quotes:0,orders:0,extraSend:0,ownerWork:0});
    expect(unexpected).toEqual([]);
    writeFileSync(join(receipt,"native-supplier-office-attachments.json"),JSON.stringify({
     pin:process.env.ARGUS_INTEGRATION_SHA,rows:rowsOut,held,totals,wrongConversation:false,network:unexpected,
    },null,2));
   }
   const countBefore=await db.supplierEmailReply.count();await syncEmailIntake({trigger:"poll"});expect(await db.supplierEmailReply.count()).toBe(countBefore);expect(await db.outboundMessage.count({where:{kind:"SUPPLIER_OPTIONS_NEGOTIATION_REHEARSAL"}})).toBe(1);

   // Retiring one source row while a response is in flight invalidates only its line-level match.
   if(scenario==="zero"){
    await db.enquiryItem.update({where:{id:rows[1].id},data:{retiredAt:new Date()}});
    inbound.push({id:"source-changed-"+scenario,from:vendor,parent:follow.providerMessageId!,subject:"Re: "+follow.subject,body:revised});
    await syncEmailIntake({trigger:"poll"});
    const changed=await db.supplierEmailReply.findFirstOrThrow({where:{externalMessageId:"<source-changed-"+scenario+"@precision-fasteners.test>"}});
    const local=JSON.parse(changed.extractedJson??"{}").exactRebind;
    expect(local.lines[1]).toMatchObject({lineId:rows[1].id,reason:"CURRENT_DEMAND_UNVERIFIED"});
    expect(local.lines[3]).toMatchObject({lineId:rows[3].id,reason:"CURRENT_PROCUREMENT_RECEIPT_UNVERIFIED"});
    expect(await db.sourcingOfferVersion.count()).toBe(0);
   }
  }
 });}finally{fetchMock.mockRestore();availability.mockRestore();search.mockRestore();resetRecordedTransportMessages();}
},120000);

it.runIf(process.env.ARGUS_QA_SEVEN==="1")("normal authorized Gmail native case binds the exact seven-line written request without inventing grades or inventory",async()=>{
 assertIsolatedTestEnvironment();expect(process.env.ARGUS_TRANSPORT).toBe("recording");
 const receipt=process.env.ARGUS_INTEGRATION_RECEIPT_DIR;if(!receipt)throw Error("Separate local receipt directory required");
 const id="native-seven-"+randomUUID(),mid="<"+id+"@seven-qa.test>",start=Date.now();
 const tenant=await rawDb.organization.create({data:{slug:id,name:"Authorized native fixture",country:"AE",inventoryMode:"STOCK_FIRST"}});
 const calls:string[]=[],unexpected:string[]=[],journey=["read_request","record_case_disposition","save_extracted_demand","get_inventory_coverage","wait"];
 try{
  for(const [k,v] of Object.entries({ARGUS_RESPONSES_ENABLED:"1",ARGUS_RESPONSES_MODEL:"gpt-6.2-sol",ARGUS_RESPONSES_API_KEY:"fixture-only-sol",ARGUS_RESPONSES_INPUT_USD_PER_M:"2",ARGUS_RESPONSES_OUTPUT_USD_PER_M:"10",ARGUS_RESPONSES_MAX_TURNS:"8",ARGUS_RESPONSES_MAX_CALLS:"16",ARGUS_CASE_GOVERNOR_KEY:"fixture-only-governor",ARGUS_CASE_GOVERNOR_INPUT_USD_PER_M:"8",ARGUS_CASE_GOVERNOR_OUTPUT_USD_PER_M:"40"}))vi.stubEnv(k,v);
  const fetch=vi.spyOn(globalThis,"fetch").mockImplementation(async(input,init)=>{
   const u=new URL(typeof input==="string"||input instanceof URL?input.toString():input.url);
   if(u.origin==="https://gmail.googleapis.com"&&new Headers(init?.headers).get("Authorization")==="Bearer fixture-sales"){
    const p=u.pathname.replace(/^\/gmail\/v1\/users\/me\//,"");
    if(p==="profile")return Response.json({emailAddress:sales,historyId:"661"});
    if(p==="messages")return Response.json({messages:[{id}]});
    if(p==="history")return Response.json({historyId:"661",history:[]});
    if(p==="messages/"+id)return Response.json({id,threadId:id,internalDate:String(start),labelIds:["INBOX"],payload:{mimeType:"text/plain",headers:[{name:"From",value:buyer},{name:"To",value:sales},{name:"Subject",value:"Fastener quote request"},{name:"Message-ID",value:mid}],body:{data:Buffer.from(body).toString("base64url")}}});
   }
   if(u.origin==="https://api.openai.com"&&u.pathname==="/v1/responses"){
    // A local scripted wire response only: the actual model is not invoked.
    const q=JSON.parse(String(init?.body));expect(q.model).toBe("gpt-6.2-sol");
    const frame=JSON.parse(q.input.filter((v:{role?:string;content?:string})=>v.role==="user"&&v.content?.startsWith('{"task"')).at(-1).content);
    const next=journey[calls.length],name=next==="wait"?"wait_for_case_event":"request_"+next;
    expect(q.tools.map((x:{name:string})=>x.name)).toContain(name);
    const args:Record<string,unknown>=next==="wait"?{dependencyId:"HOLD",wakeOn:"SAFETY_REVIEW"}:{caseEventId:frame.events[0].id,caseSourceVersion:frame.events[0].version};
    if(next==="record_case_disposition")Object.assign(args,{disposition:"DEMAND",sourceQuote:"PLEASE QUOTE U SBETS PRICE FOR THE FOLLOWING ITEM."});
    if(next==="save_extracted_demand")Object.assign(args,{sourceId:frame.events[0].id,sourceVersion:frame.events[0].version,rows:expected.map(([description,quantity],i)=>({sourceLine:i+5,description,quantityText:String(quantity),unitText:"NOS"}))});
    if(next==="get_inventory_coverage")Object.assign(args,{lineIds:frame.facts.stockRows.map((l:{lineId:string})=>l.lineId)});
    calls.push(name);
    return Response.json({id:"fixture_"+calls.length,model:q.model,status:"completed",output:[{type:"function_call",name,arguments:JSON.stringify(args),call_id:"call_"+calls.length}],usage:{input_tokens:1,output_tokens:1}});
   }
   unexpected.push(u.origin+":"+u.pathname);throw Error("Unconfigured recording fixture");
  });
  try{await runWithTenant({organizationId:tenant.id,source:"test"},async()=>{
   await db.sourcingPolicy.create({data:{organizationId:tenant.id,outreachEnabled:false,commercialWorkflow:"OWNER_APPROVAL",sourcingMode:"LEGACY_ENQUIRY"}});
   await saveMailboxConnection({role:"SALES",provider:"GMAIL",address:sales,status:"CONNECTED",config:{accountEmail:sales,googleSubject:"native-seven-sales",sendingEnabled:false,grantedScopes:["https://www.googleapis.com/auth/gmail.readonly"]},secrets:{ACCESS_TOKEN:"fixture-sales",EXPIRES_AT:String(start+3600000)}});
   const policy=deriveIntakePolicy({sales,procurement:null,whatsapp:null,caseCalls:16,monthlyAed:50,research:false,outreach:false})!;
   await db.appSetting.create({data:{organizationId:tenant.id,key:"procurement.agent.v1",value:JSON.stringify(policy)}});
   expect(await syncEmailIntake({trigger:"poll"})).toMatchObject({ok:true,processed:1,failed:0});
   expect(await runNextJob("native-seven-intake",{organizationId:tenant.id,types:["INGEST_MESSAGE"]})).toMatchObject({outcome:"completed"});
   const m=await db.message.findFirstOrThrow({where:{externalMessageId:mid}});expect(m.enquiryId).toBeTruthy();
   const e=await db.enquiry.findFirstOrThrow({where:{id:m.enquiryId!}});expect(e.publicRef).toMatch(/^CASE-/);
   const worker=await runNextJob("native-seven-extraction",{organizationId:tenant.id,types:["EXTRACT_ENQUIRY"]});expect(worker.outcome).toBe("completed");
   const raw=await db.appSetting.findFirstOrThrow({where:{key:"procurement.case.v2:"+e.id}}),mem=JSON.parse(raw.value);
   expect(calls,JSON.stringify({last:mem.last,history:mem.history})).toHaveLength(5);
   const rows=await db.enquiryItem.findMany({where:{enquiryId:e.id,retiredAt:null},orderBy:{lineNo:"asc"}});expect(rows.map(r=>[r.description,r.quantity])).toEqual(expected.map(([d,n])=>[d,n]));
   expect(rows.every(r=>/^(pcs|nos)$/i.test(r.unit??"")&&!r.grade&&JSON.parse(r.matchedStockJson??"{}").coverage?.status==="UNKNOWN")).toBe(true);
   expect(await db.outboundMessage.count()).toBe(0);expect(await db.approval.count()).toBe(0);expect(await db.purchaseOrder.count()).toBe(0);expect(await db.customerQuotation.count()).toBe(0);expect(unexpected).toEqual([]);
   const before=await db.enquiryItem.count();await syncEmailIntake({trigger:"poll"});expect(await db.enquiryItem.count()).toBe(before);
   writeFileSync(join(receipt,"seven-new-native-recording.json"),JSON.stringify({path:"AUTHORIZED_NATIVE_GMAIL",rows:rows.map(r=>({lineNo:r.lineNo,description:r.description,qty:r.quantity,unit:r.unit,coverage:JSON.parse(r.matchedStockJson??"{}").coverage})),calls,trace:mem.history.map((r:{action:string;code:string;ok:boolean})=>({action:r.action,code:r.code,ok:r.ok})),paidCalls:0,sent:0,approvals:0},null,2));
  });}finally{fetch.mockRestore();}
 }finally{vi.unstubAllEnvs();resetRecordedTransportMessages();}
},120000);
