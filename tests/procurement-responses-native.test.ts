import { afterEach, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import sharp from "sharp";
import ExcelJS from "exceljs";
import {approveAndSendApproval} from "../src/lib/workflow/approvals";
import {sendQuotationById} from "../src/lib/commercial/sendFlow";
import {importCompanyBuyerCatalogue} from "../src/lib/procurement/buyerCatalogue";
import {releaseAllocationPlan,computeAllocationCandidate} from "../src/lib/unattended/allocation";
import {controlledPartners,commercialSpec,textDigest} from "./fixtures/procurementPartner";
import {importInventory,guessMapping} from "../src/lib/inventory/import";
import {makeCurrentOfficeQuote} from "./fixtures/supplierOptionOffice";
import {createHash} from "node:crypto";
import {resolve} from "node:path";
import {runUnattendedForEnquiry} from "../src/lib/unattended/orchestrator";
import {enqueueJob} from "../src/lib/workflow/jobs";
import {getRecordedTransportMessages,resetRecordedTransportMessages} from "../src/lib/unattended/transport";
import { db,rawDb } from "../src/lib/db";
import { runWithTenant } from "../src/lib/tenant";
import { saveMailboxConnection } from "../src/lib/email/mailboxes";
import { syncEmailIntake } from "../src/lib/email/sync";
import { runNextJob } from "../src/lib/workflow/process";

const expected=[["SS BOLT 16X70",30],["SS SELF LOCKING NUT M16",50],["MS TAPPING BOLT FULL THREAD M20X40",50],["MS NUT&BOLT 20X70",80],["MS NUT&BOLT 16X60",50],["MS NUT&BOLT 12X50",50],["MS NUT&BOLT 18X80",12]] as const;
const seven="DEAR SIR,\n\nPLEASE QUOTE U SBETS PRICE FOR THE FOLLOWING ITEM.\n\n1.SS BOLT 16X70-30NOS\n\n2.SS SELF LOCKING NUT M16-50NOS\n\n3.MS TAPPING BOLT FULL THREAD M20X40-50NOS\n\n4.MS NUT&BOLT 20X70-80NOS\n\n5.MS NUT&BOLT 16X60-50NOS\n\n6.MS NUT&BOLT 12X50-50NOS\n\n7.MS NUT&BOLT 18X80-12NOS";
afterEach(()=>{vi.unstubAllEnvs();vi.unstubAllGlobals()});
it.each(["body","first-image","body-demand","image-demand","body-zero","body-full","body-partial","body-stale","body-bound","body-rfq","body-rfq-partial","body-rfq-reply","body-rfq-revision","body-rfq-firm","body-rfq-firm-draft","body-rfq-firm-buyer-po","body-rfq-firm-buyer-wrong-version","body-rfq-firm-buyer-stock-changed","body-rfq-firm-stale-draft","body-rfq-firm-revoked","body-rfq-cost","body-rfq-restore","body-rfq-omit","body-rfq-csv","body-rfq-xlsx","body-rfq-pdf","body-rfq-file-denied","body-full-valued","body-full-value-missing","body-full-margin","body-full-draft","body-full-send","body-full-reprice"] as const)("reaches a real scoped Responses tool from the Sales mailbox worker: %s",async(kind)=>{
 expect(process.env.ARGUS_TRANSPORT).toBe("recording");expect(new URL(process.env.DATABASE_URL!).hostname).toBe("127.0.0.1");
 const org=await rawDb.organization.create({data:{slug:"responses-"+randomUUID(),name:"Local agent fixture"}});
 const sales="sales@responses-fixture.test",proc="proc@responses-fixture.test",from="new@buyer-fixture.test";
 let buyerResponse:{body:string;subject:string;parent:string;thread:string;at:number}|null=null;const wrongBuyer=kind==="body-rfq-firm-buyer-wrong-version",changedStock=kind==="body-rfq-firm-buyer-stock-changed",orderCase=kind==="body-rfq-firm-buyer-po"||wrongBuyer||changedStock;const staleFirm=kind==="body-rfq-firm-stale-draft",firmDraft=kind==="body-rfq-firm-draft"||staleFirm||orderCase,revoked=kind==="body-rfq-firm-revoked",firm=kind==="body-rfq-firm"||revoked||firmDraft;let privateEnvelope="";const providers=firm?controlledPartners(org.id,from,"quotes@vendor-1.test"):null;if(providers)vi.stubEnv("ARGUS_COMMERCIAL_EVIDENCE_PUBLIC_KEYS",JSON.stringify(providers.keys));
 const stockSend=kind==="body-full-send",reprice=kind==="body-full-reprice";const stockDraft=kind==="body-full-draft"||stockSend||reprice;if(stockDraft)resetRecordedTransportMessages();const marginCase=kind==="body-full-margin";const stockValue=kind==="body-full-valued"||kind==="body-full-value-missing"||marginCase||stockDraft;const partialValue=kind==="body-full-value-missing";
 const detailedBody=kind.startsWith("body-");
 const sourcing=kind.startsWith("body-rfq");
 const restore=kind==="body-rfq-restore", quoteCheck=kind==="body-rfq-cost"||restore, omit=kind==="body-rfq-omit";
 const denyFile=kind==="body-rfq-file-denied";const docKind=kind==="body-rfq-csv"||denyFile?"CSV":kind==="body-rfq-xlsx"?"XLSX":kind==="body-rfq-pdf"?"PDF":null;
 const hasReply=kind==="body-rfq-reply"||kind==="body-rfq-revision"||firm||quoteCheck||omit||!!docKind;let firstRead:any, savedIds:string[]=[];
 const revise=kind==="body-rfq-revision"||firm;let serial=1;
 let nextReply:{to:string;subject:string;body:string;at:number;ref:string}|null=null;
 const prices=["2.00","1.00","1.50","2.00","1.00","0.50","2.00"];
 const columns=["Line","Offered description","Currency","Quoted quantity","Unit","Unit price","Available quantity","MOQ","Pack size","Lead time (days)","Deviations"];
 const table=[columns,...expected.map(([desc,q],i)=>[i+1,desc,"AED",q,"NOS",Number(prices[i]),q+10,1,1,3,"None"])];
 let official:Buffer=Buffer.from(table.map(r=>r.join(",")).join("\r\n"));if(docKind==="XLSX"){const wb=new ExcelJS.Workbook();wb.addWorksheet("Offer").addRows(table);official=Buffer.from(await wb.xlsx.writeBuffer());}
 if(docKind==="PDF")official=await makeCurrentOfficeQuote("PDF",expected.map(([d,q],i)=>[i+1,d,q,"NOS",Number(prices[i]),"AED"]));
 const offerFile=docKind==="XLSX"?"offer.xlsx":docKind==="PDF"?"offer.pdf":"offer.csv";const fileSha=createHash("sha256").update(official).digest("hex");
 const isImage=kind==="first-image"||kind==="image-demand";
 const request=!isImage?seven:"Please quote all items in the attached image.";
 const svg='<svg xmlns="http://www.w3.org/2000/svg" width="680" height="210"><rect width="680" height="210" fill="#fff"/><g fill="#111" font-family="Arial" font-size="20">'+[["Line","Description","Qty","Unit"],["1","Copper Pipe Clamp","34","PCS"],["2","Rubber Flat Washer","72","PCS"]].map((r,i)=>'<text y="'+(40+60*i)+'">'+r.map((cell,k)=>'<tspan x="'+[22,98,528,605][k]+'">'+cell+'</tspan>').join("")+'</text>').join("")+'</g></svg>';
 const bytes=await sharp(Buffer.from(svg)).jpeg({quality:96,chromaSubsampling:"4:4:4"}).toBuffer();
 vi.stubEnv("ARGUS_LOCAL_TABLE_OCR_DATA",resolve("eng.traineddata"));
 const calls:Array<{input:Array<Record<string,unknown>>;tools:Array<{name:string}>;store:boolean}>=[]; const unexpected:string[]=[];
 vi.stubEnv("ARGUS_RESPONSES_ENABLED","1");vi.stubEnv("ARGUS_RESPONSES_INPUT_USD_PER_M","1");vi.stubEnv("ARGUS_RESPONSES_OUTPUT_USD_PER_M","2");
 vi.stubEnv("ARGUS_RESPONSES_API_KEY","fixture-only-no-live-key");vi.stubEnv("ARGUS_RESPONSES_MODEL","gpt-6.3-astra");
 vi.stubGlobal("fetch",vi.fn(async(x:RequestInfo|URL,opts?:RequestInit)=>{
  const u=new URL(typeof x==="string"||x instanceof URL?x.toString():x.url);
  if(u.origin==="https://api.openai.com"&&u.pathname==="/v1/responses"&&opts?.method==="POST"){
   const data=JSON.parse(String(opts.body));calls.push(data);const n=calls.length;
   const fc=(name:string,args:unknown)=>[{type:"function_call",id:"fc_"+n,call_id:"call_"+n,name,arguments:JSON.stringify(args)}];
   const last=data.input.filter((i:{type:string})=>i.type==="function_call_output").at(-1);
   const raw=last?.output;const observation=last?JSON.parse(typeof raw==="string"?raw:raw.find((c:{type:string})=>c.type==="input_text").text):null;
   let output:Record<string,unknown>[]=n===1?[{type:"function_call",id:"fc_1",call_id:"call_read_1",name:"read_request",arguments:"{}"}]:[{type:"message",id:"msg_"+n,role:"assistant",status:"completed",content:[{type:"output_text",text:"done",annotations:[]}]}];
   if(detailedBody&&n===2){
    const rows=[["SS BOLT 16X70","30"],["SS SELF LOCKING NUT M16","50"],["MS TAPPING BOLT FULL THREAD M20X40","50"],["MS NUT&BOLT 20X70","80"],["MS NUT&BOLT 16X60","50"],["MS NUT&BOLT 12X50","50"],["MS NUT&BOLT 18X80","12"]].map(([description,quantityText],i)=>({sourceLine:5+2*i,description,quantityText,unitText:"NOS"}));
    output=fc("save_extracted_demand",{sourceId:observation.data.sourceId,sourceVersion:observation.data.sourceVersion,rows});
   } else if(kind==="image-demand"&&n===2&&Array.isArray(raw)&&raw.some(c=>c.type==="input_image")){
    const rows=[{sourceLine:1,description:"Copper Pipe Clamp",quantityText:"34",unitText:"PCS"},{sourceLine:2,description:"Rubber Flat Washer",quantityText:"72",unitText:"PCS"}];
    output=fc("save_extracted_demand",{sourceId:observation.data.attachments[0].id,sourceVersion:observation.data.sourceVersion,rows});
   } else if((detailedBody||kind==="image-demand")&&n===3&&observation.ok)output=fc("get_inventory_coverage",{lineIds:observation.recordIds});
   if(hasReply&&(n===8||(revise&&n===12)))output=fc("read_supplier_reply",{});
   if(hasReply&&(n===9||(revise&&n===13)||(omit&&n===10))){if(n!==10)firstRead=observation?.data;if(docKind){expect(firstRead?.document).toMatchObject({format:docKind,sha256:fileSha});expect(firstRead.document.rows).toHaveLength(7);}if(omit&&n===10)expect(observation?.data?.unprocessedSourceLines).toEqual([3,4,5,6,7,8]);if(firstRead)output=fc("record_supplier_offers",{sourceVersion:firstRead.sourceVersion,rows:expected.flatMap(([description,quantity],i)=>(omit&&n===9&&i>0)||(omit&&n===10&&i===0)?[]:[{lineId:firstRead.lines.find((x:{lineNo:number})=>x.lineNo===i+1).id,description,quantityText:String(quantity),unitText:"NOS",priceText:revise&&serial===1&&i===0?"2.20":prices[i],currency:"AED",sourceLine:i+2}])});}
   if(firm&&n===14){expect(observation?.recordIds).toHaveLength(7);output=fc("calculate_commercial_plan",{offerIds:observation.recordIds});}
   if(firm&&n===15){expect(observation).toMatchObject({ok:true,code:"COST_CANDIDATE_REQUIRES_RELEASE",data:{standardTotal:444,unresolvedLines:0}});if(firmDraft)output=fc("prepare_customer_quotation",{planId:observation.recordIds[0],inputHash:observation.data.inputHash});}
   if(firmDraft&&n===16)expect(observation).toMatchObject({ok:true,code:"CUSTOMER_DRAFT_BOUND_FOR_OWNER",data:{status:"AWAITING_APPROVAL"}});
   if(orderCase&&n===17)output=fc("read_customer_acceptance",{});
   if(orderCase&&n===18){const p=observation?.data;expect(p?.body).toContain("PO Number: BUY-PO-CONTROL");output=fc("record_customer_acceptance",{sourceVersion:p.sourceVersion,poNumber:"BUY-PO-CONTROL",quoteNumber:p.quote.number,quoteVersion:p.quote.version,currency:p.quote.currency,payment:p.quote.payment,delivery:p.quote.delivery,address:p.quote.address,taxAmount:p.quote.tax,lines:p.quote.lines.map((l:any)=>({lineRef:l.ref,description:l.description,quantity:l.quantity,unit:l.unit,unitPrice:l.unitPrice}))});}
   if(wrongBuyer&&n===19){expect(observation).toMatchObject({ok:false,code:"TOOL_SCOPE_OR_SOURCE_INVALID"});}else if(orderCase&&n===19){expect(observation?.code).toBe("EXACT_BUYER_ACCEPTANCE_RECORDED");output=fc("prepare_purchase_approval",{reviewId:observation.recordIds[0]});}
   if(orderCase&&!wrongBuyer&&n===20){expect(observation).toMatchObject({ok:true,code:"ACCEPTED_ORDER_AND_PURCHASE_APPROVALS_PREPARED"});expect(data.tools).toHaveLength(0);}
   if(quoteCheck&&n===10){savedIds=observation?.recordIds??[];if(restore)return Response.json({error:"fixture transient"},{status:503});}
   if(quoteCheck&&n===(restore?11:10)){if(restore)expect(JSON.stringify(data.input)).toContain(savedIds[0]);output=fc("calculate_commercial_plan",{offerIds:savedIds});}
   if(quoteCheck&&n===(restore?12:11))expect(observation).toMatchObject({ok:false,code:"COMMERCIAL_INPUTS_INCOMPLETE",data:{standardTotal:null,unresolvedLines:7}});
   if(revise&&n===10&&observation?.ok)output=fc("plan_and_queue_negotiation",{offerIds:observation.recordIds,request:"BEST_PRICE_AND_LEAD_TIME"});
   if(stockValue&&n===4&&observation.ok)output=fc("calculate_commercial_plan",{lineIds:observation.recordIds});
   if(stockValue&&n===5){if(stockDraft)output=fc("prepare_customer_quotation",{planDigest:observation?.data?.digest});expect(observation).toMatchObject(partialValue?{ok:false,code:"STOCK_VALUATION_INCOMPLETE",data:{costTotal:null}}:{ok:true,code:"VERIFIED_STOCK_COST_PLAN",data:{costTotal:"444.00",currency:"AED",purchaseQuantity:0}});}
   if(stockDraft&&n===6)expect(observation).toMatchObject({ok:true,code:"CUSTOMER_DRAFT_BOUND_FOR_OWNER",data:{status:"AWAITING_APPROVAL"}});
   if(sourcing&&n===4&&observation.ok)output=fc("research_supplier_candidates",{lineIds:observation.recordIds});
   if(sourcing&&n===5&&observation.ok)output=fc("rank_supplier_candidates",{lineIds:observation.data.lineIds});
   if(sourcing&&n===6&&observation.ok)output=fc("prepare_and_queue_rfq",{planDigest:observation.data.planDigest});
   return Response.json({id:"resp_fixture_"+n,status:"completed",usage:{input_tokens:30,output_tokens:12},output});
  }
  const addr=new Headers(opts?.headers).get("authorization")==="Bearer qa-sales"?sales:proc;
  const p=u.pathname.replace("/gmail/v1/users/me/","");
  if(u.origin==="https://gmail.googleapis.com"&&(!opts?.method||opts.method==="GET")){
   if(p==="profile")return Response.json({emailAddress:addr,historyId:"123"});
   if(p==="messages")return Response.json({messages:addr===sales?(buyerResponse?[{id:"buyer-po-1"}]:[{id:"m-1"}]):nextReply?[{id:"supplier-r"+serial}]:[]});
   if(p==="history")return Response.json({history:addr===sales&&buyerResponse?[{id:"125",messagesAdded:[{message:{id:"buyer-po-1",threadId:buyerResponse.thread}}]}]:addr===proc&&nextReply?[{id:"124",messagesAdded:[{message:{id:"supplier-r"+serial,threadId:"supplier-thread"}}]}]:[],historyId:nextReply?"124":"123"});
   if(docKind&&addr===proc&&p==="messages/supplier-r"+serial+"/attachments/quote-file")return Response.json({size:official.length,data:official.toString("base64url")});
   if(p==="messages/supplier-r"+serial&&addr===proc&&nextReply)return Response.json({id:"supplier-r"+serial,threadId:"supplier-thread",internalDate:String(nextReply.at),labelIds:["INBOX"],payload:{mimeType:docKind?"multipart/mixed":"text/plain",headers:[{name:"From",value:nextReply.to},{name:"To",value:proc},{name:"Subject",value:nextReply.subject},{name:"In-Reply-To",value:nextReply.ref},{name:"Message-ID",value:"<offer-r"+serial+"@vendor-1.test>"}],...(docKind?{parts:[{mimeType:"text/plain",body:{data:Buffer.from(nextReply.body).toString("base64url")}},{mimeType:docKind==="CSV"?"text/csv":docKind==="PDF"?"application/pdf":"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",filename:offerFile,body:{attachmentId:"quote-file",size:official.length}}]}:{body:{data:Buffer.from(nextReply.body).toString("base64url")}})}});
   if(p==="messages/buyer-po-1"&&addr===sales&&buyerResponse)return Response.json({id:"buyer-po-1",threadId:buyerResponse.thread,internalDate:String(buyerResponse.at),labelIds:["INBOX"],payload:{mimeType:"text/plain",headers:[{name:"From",value:from},{name:"To",value:sales},{name:"Subject",value:buyerResponse.subject},{name:"In-Reply-To",value:buyerResponse.parent},{name:"Message-ID",value:"<buyer-po-1@buyer-fixture.test>"}],body:{data:Buffer.from(buyerResponse.body).toString("base64url")}}});
   if(p==="messages/m-1/attachments/a"&&addr===sales)return Response.json({size:bytes.length,data:bytes.toString("base64url")});
   if(p==="messages/m-1"&&addr===sales)return Response.json({id:"m-1",threadId:"t-1",internalDate:String(Date.now()-5000),labelIds:["INBOX"],payload:{mimeType:"multipart/mixed",headers:[{name:"From",value:from},{name:"To",value:sales},{name:"Subject",value:"Request for quotation"},{name:"Message-ID",value:"<req@responses-fixture.test>"}],parts:[{mimeType:"text/plain",body:{size:Buffer.byteLength(request),data:Buffer.from(request).toString("base64url")}},...(isImage?[{mimeType:"image/jpeg",filename:"request.jpg",body:{attachmentId:"a",size:bytes.length}}]:[])]}});
  }
  unexpected.push(u.hostname);throw Error("Unexpected fixture boundary");
 }));
 await runWithTenant({organizationId:org.id,source:"test"},async()=>{
  await db.appSetting.create({data:{key:"procurement.agent.v1",value:JSON.stringify({enabled:true,processor:"OPENAI_RESPONSES",negotiationWindow:{startHour:0,endHour:24,minIntervalMinutes:1440,maximumAgeHours:24},allowNonbindingRfq:sourcing,customerQuoteTerms:firmDraft?{payment:"Net 30 days from invoice",delivery:"Buyer collects after stock arrives at the controlled warehouse",location:"Controlled warehouse",extraDays:1,validHours:12}:undefined,allowFirmCommercialEvidence:firm,receivingLocation:firm?"Controlled warehouse":undefined,permittedSupplierPaymentTerms:firm?["Net 30 days"]:undefined,allowCommercialData:stockValue||quoteCheck||firm,stockQuotationTerms:stockDraft?{paymentTerms:"Thirty days from invoice",deliveryTerms:"Ex warehouse, customer collection only",collectionLocation:"Controlled warehouse",readyInDays:2,validDays:1}:undefined,allowProcurementText:hasReply,allowProcurementDocuments:!!docKind&&!denyFile,procurementMailbox:proc,allowSalesText:true,allowSalesImages:kind==="image-demand",mailbox:sales})}});
  if(firm){await db.organization.update({where:{id:org.id},data:{defaultCurrency:"AED",taxEnabled:false,taxRatePct:0,minMarginPct:0}});await db.pricingRule.create({data:{type:"PERCENT_MARKUP",value:20,scope:"GLOBAL",isActive:true}});await db.user.create({data:{email:"owner@"+org.slug+".test",name:"Controlled owner",role:"OWNER",passwordHash:"non-login-test-account"}});}
  if(stockValue){await db.organization.update({where:{id:org.id},data:{defaultCurrency:"AED",taxEnabled:marginCase,taxRatePct:marginCase?5:0,minMarginPct:0}});await db.pricingRule.create({data:{type:marginCase?"TARGET_MARGIN":"PERCENT_MARKUP",value:20,scope:"GLOBAL",isActive:true}});const u=await db.user.create({data:{email:"owner@"+org.slug+".test",name:"Stock import owner",role:"OWNER",passwordHash:"non-login-test-account"}});const headers=["SKU","Product name","Unit","Quantity on hand","Reserved quantity","Landed unit cost","Valuation currency","Valuation basis","Valuation source reference","Valuation valid until"];const values=expected.map(([d,q],i)=>["CTRL-"+(i+1),d,"pcs",String(q+2),"2",partialValue&&i===2?"":prices[i],"AED","ALL_IN_LANDED_EX_RECOVERABLE_TAX","ERP-COST-"+i,new Date(Date.now()+86400000).toISOString().slice(0,10)]);const actual=await importInventory({rows:values,mapping:guessMapping(headers),userId:u.id,defaultLocationCode:"RS-TEST",defaultLocationName:"Test warehouse",sourceDigest:createHash("sha256").update([headers,...values].map(r=>r.join(",")).join("\n")).digest("hex")});expect(actual.created).toBe(7);}
  const bindings:Array<{buyerAddress:string;description:string;orderUnit:string;productId:string;sku:string;validUntil:string}>=[];
  if(detailedBody&&kind!=="body-demand"){
   await db.contact.create({data:{email:from,kind:"CUSTOMER",name:"Controlled buyer"}});
   if(!stockValue){const location=await db.inventoryLocation.create({data:{name:"Test warehouse",code:"RS-TEST"}});
   for(const [i,[description,q]] of expected.entries()){
    const product=await db.product.create({data:{name:kind==="body-bound"?"Warehouse catalogue part "+(i+1):description,sku:"CTRL-"+(i+1),category:"Fasteners",unit:"pcs"}});
    const qty=kind==="body-full"||kind==="body-stale"||kind==="body-bound"?q:(kind==="body-partial"||kind==="body-rfq-partial")?([12,50,0,0,0,0,0][i]):0;
    await db.inventoryStock.create({data:{locationId:location.id,productId:product.id,quantityOnHand:qty+2,quantityReserved:2,lastUpdatedAt:new Date(Date.now()-(kind==="body-stale"?365*86400000:2000))}});
    bindings.push({buyerAddress:from,description,orderUnit:"NOS",productId:product.id,sku:product.sku,validUntil:new Date(Date.now()+7*86400000).toISOString()});
   }
  }
  }
  if(sourcing){
   resetRecordedTransportMessages();
   for(const n of [1,2]){
    const supplier=await db.supplier.create({data:{name:"Controlled fastener supplier "+n,email:"quotes@vendor-"+n+".test",domain:"vendor-"+n+".test",website:"https://vendor-"+n+".test",status:"ACTIVE",identityStatus:"VERIFIED"}});
    const products=firm?await db.product.findMany({where:{organizationId:org.id}}):[];
    if(providers&&n===1){const cat=providers.issue("buyer",{lines:expected.map(([wording],i)=>({wording,unit:"NOS",productSku:"CTRL-"+(i+1),canonicalDescription:commercialSpec[i],suppliers:[{supplierId:supplier.id,sellerSku:"CONTROL-1-"+i}]}))});const owner=await db.user.findFirstOrThrow({where:{role:"OWNER"}});expect(await importCompanyBuyerCatalogue(org.id,owner.id,from,cat)).toBe(true);}
    await db.supplierProduct.createMany({data:expected.map(([description],i)=>({supplierId:supplier.id,productId:products.find(x=>x.sku==="CTRL-"+(i+1))?.id,title:description,sku:"CONTROL-"+n+"-"+i,sourceUrl:"https://vendor-"+n+".test/catalogue/"+i,lastSeenAt:new Date(Date.now()-60000)}))});
   }
  }
  await db.sourcingPolicy.create({data:{organizationId:org.id,commercialWorkflow:"OWNER_APPROVAL",sourcingMode:"LEGACY_ENQUIRY",outreachEnabled:sourcing,followUpEnabled:revise,negotiationEnabled:revise,maxNegotiationRounds:1,pausedAt:null,escalationJson:JSON.stringify({allowFreshSearch:false,optionInventoryBindings:bindings})}});
  for(const [role,addr,token] of [["SALES",sales,"qa-sales"],["PROCUREMENT",proc,"qa-proc"]] as const)
   await saveMailboxConnection({role,provider:"GMAIL",address:addr,status:"CONNECTED",config:{accountEmail:addr,googleSubject:role,sendingEnabled:(sourcing&&role==="PROCUREMENT")||((stockDraft||firmDraft)&&role==="SALES"),grantedScopes:["https://www.googleapis.com/auth/gmail.readonly",...((sourcing&&role==="PROCUREMENT")||((stockDraft||firmDraft)&&role==="SALES")?["https://www.googleapis.com/auth/gmail.send"]:[])]},secrets:{ACCESS_TOKEN:token,EXPIRES_AT:String(Date.now()+3600000)}});
  expect(await syncEmailIntake({trigger:"poll"})).toMatchObject({ok:true,processed:1});
  expect(await runNextJob("qa-procurement-agent",{organizationId:org.id,types:["INGEST_MESSAGE"]})).toMatchObject({ran:true,outcome:"completed"});
  await runNextJob("qa-procurement-agent",{organizationId:org.id,types:["EXTRACT_ENQUIRY"]});
  if(detailedBody){
   const persisted=await db.enquiryItem.findMany({orderBy:{lineNo:"asc"}});
   expect(persisted.map(x=>x.quantity)).toEqual([30,50,50,80,50,50,12]);
   expect(persisted.map(x=>x.description)).toEqual(["SS BOLT 16X70","SS SELF LOCKING NUT M16","MS TAPPING BOLT FULL THREAD M20X40","MS NUT&BOLT 20X70","MS NUT&BOLT 16X60","MS NUT&BOLT 12X50","MS NUT&BOLT 18X80"]);
   expect(persisted.every(x=>x.unit==="pcs"&&x.inventoryCheckedAt&&x.sourceKey&&JSON.parse(x.extractedJson!).unitText==="NOS")).toBe(true);
   expect(persisted.some(x=>x.grade)).toBe(false);
   const coverage=JSON.parse(String(calls[3]?.input.find(i=>i.type==="function_call_output"&&i.call_id==="call_3")?.output));
   expect(coverage.data.lines).toHaveLength(7);const want=stockValue||kind==="body-full"||kind==="body-bound"?[0,0,0,0,0,0,0]:(kind==="body-partial"||kind==="body-rfq-partial")?[18,0,50,80,50,50,12]:kind==="body-zero"||sourcing?[30,50,50,80,50,50,12]:[null,null,null,null,null,null,null];
   expect(coverage.data.lines.map((x:{toSource:number|null})=>x.toSource)).toEqual(want);
   if(stockValue){const out=calls[4]?.input.find(x=>x.type==="function_call_output"&&x.call_id==="call_4");expect(out, "reachable cost tool must return an actual result").toBeDefined();const v=JSON.parse(String(out?.output));expect(v.code).toBe(partialValue?"STOCK_VALUATION_INCOMPLETE":"VERIFIED_STOCK_COST_PLAN");if(!partialValue)expect(v.data).toMatchObject(marginCase?{sellingSubtotal:"555.50",tax:"27.78",sellingTotal:"583.28"}:{sellingSubtotal:"532.80",tax:"0.00",sellingTotal:"532.80"});if(!partialValue)expect(v.data.lines.map((x:{total:string})=>x.total)).toEqual(["60.00","50.00","75.00","160.00","50.00","25.00","24.00"]);expect(getRecordedTransportMessages().filter(x=>x.subject.includes(org.slug))).toHaveLength(0);}
   if(stockDraft){const q=await db.customerQuotation.findFirst({include:{items:true}});expect(q?.status).toBe("AWAITING_APPROVAL");expect(q?.customerEmail).toBe(from);expect(q?.total).toBe(532.8);expect(q?.internalCostTotal).toBe(444);expect(q?.items).toHaveLength(7);expect(q?.items.every(i=>i.stockQuantity===i.quantity&&i.procureQuantity===0&&i.stockUnitCost!=null&&!i.costIncomplete)).toBe(true);const a=await db.approval.findFirst({where:{entityId:q?.id,type:"CUSTOMER_QUOTATION",status:"PENDING",contentHash:{not:null}}});expect(a?.boundRecipient).toBe(from);expect(a?.boundSender).toBe(sales);expect((await sendQuotationById(q!.id)).ok).toBe(false);expect(await db.purchaseOrder.count()).toBe(0);expect(await db.outboundMessage.count()).toBe(0);if(stockSend||reprice){const owner=await db.user.findFirstOrThrow({where:{role:"OWNER"}});if(reprice){const base=await db.pricingRule.findFirstOrThrow();await db.pricingRule.update({where:{id:base.id},data:{value:25}});}const clicked=await approveAndSendApproval({approvalId:a!.id,userId:owner.id,actorLabel:"Controlled owner"});if(reprice){expect(clicked.ok).toBe(false);expect(getRecordedTransportMessages()).toHaveLength(0);expect((await db.approval.findUniqueOrThrow({where:{id:a!.id}})).invalidatedAt).not.toBeNull();}else{expect(clicked, JSON.stringify(clicked)).toMatchObject({ok:true,messageStatus:"SENT"});const sends=getRecordedTransportMessages();expect(sends).toHaveLength(1);expect(sends[0]).toMatchObject({to:from,from:sales,mailboxRole:"SALES"});expect(sends[0].text).toContain("532.80");expect(sends[0].text).not.toMatch(/444\.00|margin|supplier/i);await approveAndSendApproval({approvalId:a!.id,userId:owner.id,actorLabel:"Controlled owner"});expect(getRecordedTransportMessages()).toHaveLength(1);}}}
   if(kind==="body-bound")expect(coverage.data.lines.every((r:{basis:string})=>r.basis==="BUYER_CONFIGURED_SKU_INFORMATIONAL")).toBe(true);
   expect(coverage.data.lines.map((x:{status:string})=>x.status)).toEqual(want.map((q,i)=>q==null?"UNKNOWN":q===0?"CONFIRMED_COVERED":q<expected[i][1]?"CONFIRMED_PARTIAL":"CONFIRMED_SHORT"));
  }
  if(kind==="image-demand"){
   const rows=await db.enquiryItem.findMany({orderBy:{lineNo:"asc"}});
   expect(rows.map(r=>[r.description,r.quantity,r.unit])).toEqual([["Copper Pipe Clamp",34,"pcs"],["Rubber Flat Washer",72,"pcs"]]);
   expect(rows.every(r=>r.inventoryCheckedAt&&JSON.parse(r.extractedJson!).raster?.cellBounds.length===4)).toBe(true);
   const attachment=await db.attachment.findFirstOrThrow();expect(rows.every(r=>JSON.parse(r.extractedJson!).raster.sha256===attachment.sha256)).toBe(true);
  }
  if(sourcing){
   const sent=getRecordedTransportMessages();expect(sent.map(m=>m.to).sort()).toEqual(["quotes@vendor-1.test","quotes@vendor-2.test"]);
   for(const m of sent){expect(m.mailboxRole).toBe("PROCUREMENT");expect(m.from).toBe(proc);
    const lines=m.text.split("\n").filter(x=>/^Line \d+ \|/.test(x));const needed=expected.map(([d,q],i)=>[i+1,d,kind==="body-rfq-partial"?(i===0?18:i===1?0:q):q] as const).filter(r=>r[2]>0);
    expect(lines.length).toBe(needed.length);for(const [n,d,q] of needed){const line=lines.find(x=>x.startsWith("Line "+n+" |"));expect(line?.toUpperCase()).toContain(d);expect(line?.toLowerCase()).toMatch(new RegExp("\\| qty "+q+" (pcs|nos)$"))}
    expect(m.text).toMatch(/lead time|delivery/i);
   }
   const threads=await db.supplierThread.findMany({include:{lines:true}});expect(threads).toHaveLength(2);expect(threads.every(t=>t.lines.length===(kind==="body-rfq-partial"?6:7))).toBe(true);
   const enquiryId=threads[0].enquiryId;
   expect((await runUnattendedForEnquiry(enquiryId)).blockedReason).toMatch(/Responses/);
   await enqueueJob({type:"EXTRACT_ENQUIRY",payload:{enquiryId},idempotencyKey:"independent-replay-"+enquiryId});
   await runNextJob("qa-second-worker",{organizationId:org.id,types:["EXTRACT_ENQUIRY"]});
   expect(getRecordedTransportMessages()).toHaveLength(2);expect(await db.sourcingMessage.count({where:{kind:"RFQ_INITIAL"}})).toBe(2);
  }
  if(hasReply){
   const rfq=await db.sourcingMessage.findFirstOrThrow({where:{kind:"RFQ_INITIAL",recipient:"quotes@vendor-1.test"}});
   const text=["Current offer",...expected.map(([d,q],i)=>(i+1)+". "+d+" | "+q+" NOS | AED "+(revise&&i===0?"2.20":prices[i])+" each")].join("\n");
   nextReply={to:rfq.recipient,subject:"Re: "+rfq.subject,body:docKind?"Please find our quotation attached.":text,at:Date.now(),ref:rfq.providerMessageId!};
   expect(await syncEmailIntake({trigger:"poll"})).toMatchObject({ok:true});
   const replyJob=await db.backgroundJob.findFirst({where:{type:"PROCUREMENT_AGENT_REPLY"}});
   expect(replyJob?.status).toBe("QUEUED");expect(await db.sourcingOfferVersion.count()).toBe(0);
   const firstWorker=await runNextJob("qa-reply-event",{organizationId:org.id,types:["PROCUREMENT_AGENT_REPLY"]});
   if(denyFile){expect(firstWorker.outcome).toBe("failed");expect(calls.length).toBe(7);expect(await db.sourcingOfferVersion.count()).toBe(0);expect(getRecordedTransportMessages()).toHaveLength(2);expect(JSON.stringify(calls)).not.toContain(fileSha);expect(await db.attachment.count({where:{sha256:fileSha}})).toBe(1);return;}
   if(restore){expect(firstWorker.outcome).toBe("retry");const queued=await db.backgroundJob.findUniqueOrThrow({where:{id:replyJob!.id}});expect(queued.status).toBe("QUEUED");expect(queued.runAfter.valueOf()).toBeGreaterThan(Date.now());await new Promise(r=>setTimeout(r,Math.max(5,queued.runAfter.getTime()-Date.now()+200)));expect((await runNextJob("qa-restored-worker",{organizationId:org.id,types:["PROCUREMENT_AGENT_REPLY"]})).outcome).toBe("completed");}
   const offers=await db.sourcingOfferVersion.findMany({orderBy:{enquiryItemId:"asc"}});
   const items=await db.enquiryItem.findMany({orderBy:{lineNo:"asc"}});
   expect(items.map(item=>{const v=offers.find(o=>o.enquiryItemId===item.id);return [Number(v?.unitPrice),v?.currency,v?.version]})).toEqual(prices.map((p,i)=>[Number(revise&&i===0?"2.20":p),"AED",1]));
   expect(offers.every(o=>!o.eligible&&o.sourceReplyId)).toBe(true);expect(getRecordedTransportMessages()).toHaveLength(revise?3:2);
   if(docKind){const a=await db.attachment.findFirstOrThrow({where:{supplierReplyId:offers[0].sourceReplyId}});expect(a.sha256).toBe(fileSha);expect(offers.every(o=>JSON.parse(o.evidenceJson).document?.attachmentId===a.id&&JSON.parse(o.evidenceJson).document?.sha256===fileSha&&(docKind==="PDF"?o.quantityAvailable==null:o.quantityAvailable!=null)&&!o.eligible)).toBe(true);}
   if(quoteCheck){const plan=await db.sourcingAllocationPlan.findFirst({where:{enquiryId:rfq.enquiryId},include:{lines:true}});expect(plan?.status).toBe("CANDIDATE");expect(plan?.standardTotal).toBeNull();expect(plan?.lines.every(l=>l.status==="UNRESOLVED")).toBe(true);expect(plan?.lines).toHaveLength(7);expect(await db.customerQuotation.count()).toBe(0);}
   if(revise){
    const negotiation=getRecordedTransportMessages()[2];expect(negotiation.to).toBe(rfq.recipient);expect(negotiation.text).toMatch(/best.*unit price/i);
    expect(negotiation.text).not.toMatch(/competitor|we (?:accept|place|confirm an order)|margin/i);
    serial=2;nextReply={...nextReply,body:["Revised current offer",...expected.map(([d,q],i)=>(i+1)+". "+d+" | "+q+" NOS | AED "+prices[i]+" each")].join("\n"),at:Date.now(),subject:"Re: "+negotiation.subject,ref:negotiation.providerMessageId!};
    if(providers){const e=await db.enquiry.findUniqueOrThrow({where:{id:rfq.enquiryId}}),t=await db.supplierThread.findUniqueOrThrow({where:{id:rfq.threadId!}});privateEnvelope=providers.issue("seller",{sellerAddress:rfq.recipient,rfqRef:e.publicRef,threadRef:t.correlationToken,quoteNumber:"CONTROLLED-Q-111",revision:2,leadBasis:"CALENDAR_DAYS_FROM_RECEIPT_OF_PO",bodySha256:textDigest(nextReply.body),destination:e.deliveryLocation||"Controlled warehouse",paymentTerms:"Net 30 days",freight:"INCLUDED_IN_UNIT_PRICE",duty:"INCLUDED_IN_UNIT_PRICE",tax:"EXPLICITLY_ZERO",completeDeliveredBasis:true,lines:expected.map(([wording,q],i)=>({lineNo:i+1,wording,sellerSku:"CONTROL-1-"+i,canonicalDescription:commercialSpec[i],unit:"NOS",quantity:q,available:q+10,moq:1,pack:1,unitPrice:prices[i],currency:"AED",leadDays:3,deviations:"NONE"}))});nextReply.body+="\nCommercial evidence JWS: "+privateEnvelope;}
    await syncEmailIntake({trigger:"poll"});await runNextJob("qa-revision",{organizationId:org.id,types:["PROCUREMENT_AGENT_REPLY"]});
    const all=await db.sourcingOfferVersion.findMany({orderBy:{version:"asc"}});
    expect(all).toHaveLength(14);expect(all.filter(v=>v.enquiryItemId===items[0].id).map(v=>[v.version,Number(v.unitPrice)])).toEqual([[1,2.2],[2,2]]);
    if(!firm)expect(all.every(v=>!v.eligible)).toBe(true);else{expect(all.filter(v=>v.version===1).every(v=>!v.eligible)).toBe(true);expect(all.filter(v=>v.version===2&&v.eligible&&v.status==="VALID")).toHaveLength(7);expect(await db.supplierOffer.count({where:{isEligible:true,matchStatus:"EXACT"}})).toBe(7);expect(JSON.stringify(calls)).not.toContain(privateEnvelope);const plan=await db.sourcingAllocationPlan.findFirst({where:{enquiryId:rfq.enquiryId},include:{lines:true}});expect(Number(plan?.standardTotal)).toBe(444);expect(plan?.lines.filter(r=>r.status==="AWARDED")).toHaveLength(7);if(revoked){vi.stubEnv("ARGUS_COMMERCIAL_EVIDENCE_PUBLIC_KEYS",JSON.stringify(providers!.keys.filter(k=>k.purpose!=="SUPPLIER_QUOTE")));expect((await releaseAllocationPlan({enquiryId:rfq.enquiryId,actorLabel:"Controlled recheck"})).released).toBe(false);const recomputed=await computeAllocationCandidate(rfq.enquiryId);expect(recomputed.summary.standardTotal).toBeNull();expect(recomputed.summary.coverage.unresolvedLines).toBe(7);expect(await db.sourcingAllocationPlan.count({where:{status:"RELEASED"}})).toBe(0);expect(await db.customerQuotation.count()).toBe(0);}}
    expect(getRecordedTransportMessages()).toHaveLength(3);
    if(firmDraft){const q=await db.customerQuotation.findFirst({where:{enquiryId:rfq.enquiryId},include:{items:true}});expect(q).toMatchObject({status:"AWAITING_APPROVAL",currency:"AED",customerEmail:from,internalCostComplete:true,internalCostTotal:444,total:532.8});expect(q?.items).toHaveLength(7);expect(q?.items.every(x=>x.stockQuantity===0&&x.procureQuantity===x.quantity&&x.leadTimeDays===4)).toBe(true);
      const approval=await db.approval.findFirst({where:{enquiryId:rfq.enquiryId,entityId:q!.id,type:"CUSTOMER_QUOTATION",status:"PENDING",contentHash:{not:null}}});expect(approval).toMatchObject({boundMailboxRole:"SALES",boundRecipient:from,boundSender:sales});expect(await db.purchaseOrder.count()).toBe(0);expect((await sendQuotationById(q!.id)).ok).toBe(false);
      const owner=await db.user.findFirstOrThrow({where:{role:"OWNER"}});if(staleFirm){vi.stubEnv("ARGUS_COMMERCIAL_EVIDENCE_PUBLIC_KEYS","[]");const blocked=await approveAndSendApproval({approvalId:approval!.id,userId:owner.id,actorLabel:"Controlled owner"});expect(blocked.ok).toBe(false);expect((await db.approval.findUniqueOrThrow({where:{id:approval!.id}})).invalidatedAt).not.toBeNull();expect(await db.sourcingAllocationPlan.count({where:{status:"RELEASED"}})).toBe(0);expect(getRecordedTransportMessages()).toHaveLength(3);expect(await db.backgroundJob.count({where:{type:"PROCUREMENT_AGENT_REPLY",status:"QUEUED"}})).toBe(1);return;}const click=await approveAndSendApproval({approvalId:approval!.id,userId:owner.id,actorLabel:"Controlled owner"});expect(click,JSON.stringify(click)).toMatchObject({ok:true,messageStatus:"SENT"});expect(getRecordedTransportMessages()[3]).toMatchObject({to:from,from:sales,mailboxRole:"SALES"});expect(getRecordedTransportMessages()[3].text).toContain("532.80");expect(getRecordedTransportMessages()[3].text).not.toMatch(/444\.00|margin|vendor-/i);await approveAndSendApproval({approvalId:approval!.id,userId:owner.id,actorLabel:"Controlled owner"});expect(getRecordedTransportMessages()).toHaveLength(4);
      if(orderCase){const sent=await db.customerQuotation.findUniqueOrThrow({where:{id:q!.id},include:{items:{orderBy:{id:"asc"}}}});expect(sent.status).toBe("SENT");const published=sent.items.map(l=>({desc:l.description!,qty:l.quantity,unit:l.unit,price:Number(l.unitPrice)}));
       const independent=expected.map(([d,qty],i)=>[d,qty,[2.40,1.20,1.80,2.40,1.20,0.60,2.40][i]]);expect(published.map(l=>[l.desc,l.qty,l.price])).toEqual(independent);
       buyerResponse={parent:sent.providerMessageId!,thread:sent.providerThreadId!,at:Date.now(),subject:"Purchase Order BUY-PO-CONTROL for "+sent.quoteNumber+" [QTN-"+sent.correlationToken+"]",body:["PO Number: BUY-PO-CONTROL","Quotation: "+sent.quoteNumber+" v"+(wrongBuyer?sent.version+1:sent.version),"Currency: AED","Payment terms: "+sent.paymentTerms,"Delivery terms: "+sent.deliveryTerms,"Delivery address: "+sent.deliveryAddress,"Tax: AED 0.00","We accept this quotation as issued.",...published.flatMap(l=>["Item: "+l.desc,"Quantity: "+l.qty+" "+l.unit,"Unit price: AED "+l.price.toFixed(2)])].join("\n")};
       await syncEmailIntake({trigger:"poll"});const b=await db.backgroundJob.findFirst({where:{type:"PROCUREMENT_AGENT_BUYER"}});expect(b?.status).toBe("QUEUED");const result=await runNextJob("qa-buyer-event",{organizationId:org.id,types:["PROCUREMENT_AGENT_BUYER"]});if(wrongBuyer){expect(await db.customerAcceptanceReview.count({where:{status:"WAITING_FOR_COMPLETE_BUYER_ACCEPTANCE"}})).toBe(1);expect(await db.salesOrder.count()).toBe(0);expect(await db.purchaseOrder.count()).toBe(0);expect(await db.sourcingMessage.count({where:{kind:"PROCUREMENT_AGENT_BUYER",status:"RECEIVED"}})).toBe(1);expect(getRecordedTransportMessages()).toHaveLength(4);expect(calls).toHaveLength(19);return;}expect(result.outcome,JSON.stringify(result)).toBe("completed");expect(await db.salesOrder.count({where:{quotationId:q!.id}})).toBe(1);
       const pos=await db.purchaseOrder.findMany({include:{lines:true,supplier:true}});expect(pos).toHaveLength(1);expect(pos[0].status).toBe("AWAITING_APPROVAL");expect(pos[0].lines).toHaveLength(7);expect(Number(pos[0].total)).toBe(444);expect(pos[0].paymentTerms).toBe("Net 30 days");expect(pos[0].deliveryLocation).toBe("Controlled warehouse");expect(pos[0].deliveryTerms).toMatch(/freight and duty included/i);expect(pos[0].deliveryTerms).not.toMatch(/buyer collects/i);for(const [i,[word,q]] of expected.entries()){const row=pos[0].lines.find(l=>l.description===word);expect(Number(row?.quantity)).toBe(q);expect(Number(row?.unitPrice)).toBe(Number(prices[i]));expect(row?.specs).toContain("CONTROL-1-"+i);expect(row?.specs).toContain(commercialSpec[i]);}expect(pos[0].supplier.email).toBe("quotes@vendor-1.test");expect(getRecordedTransportMessages()).toHaveLength(4);
       const poApproval=await db.approval.findFirstOrThrow({where:{entityId:pos[0].id,type:"SUPPLIER_PO",status:"PENDING",contentHash:{not:null}}});expect(poApproval).toMatchObject({boundRecipient:"quotes@vendor-1.test",boundMailboxRole:"PROCUREMENT",boundSender:proc});
       expect(await db.notification.count({where:{type:"PURCHASE_ORDER_APPROVAL"}})).toBe(1);expect(await db.user.count({where:{role:"SYSTEM",isActive:false}})).toBe(1);if(changedStock){const p=await db.product.findFirstOrThrow({where:{sku:"CTRL-1"}});await db.inventoryStock.updateMany({where:{productId:p.id},data:{quantityOnHand:{increment:1},lastUpdatedAt:new Date()}});const blocked=await approveAndSendApproval({approvalId:poApproval.id,userId:owner.id,actorLabel:"Controlled owner"});expect(blocked.ok).toBe(false);expect((await db.approval.findUniqueOrThrow({where:{id:poApproval.id}})).invalidatedAt).not.toBeNull();expect((await db.purchaseOrder.findUniqueOrThrow({where:{id:pos[0].id}})).status).toBe("CANCELLED");expect(await db.sourcingEvent.count({where:{type:"purchase_order.reprice_required"}})).toBe(1);expect(getRecordedTransportMessages()).toHaveLength(4);return;}
       const commit=await approveAndSendApproval({approvalId:poApproval.id,userId:owner.id,actorLabel:"Controlled owner"});expect(commit,JSON.stringify(commit)).toMatchObject({ok:true,messageStatus:"SENT"});expect(getRecordedTransportMessages()[4]).toMatchObject({to:"quotes@vendor-1.test",from:proc,mailboxRole:"PROCUREMENT"});expect(getRecordedTransportMessages()[4].text).not.toMatch(/532\.80|margin|buyer-fixture/i);await approveAndSendApproval({approvalId:poApproval.id,userId:owner.id,actorLabel:"Controlled owner"});await syncEmailIntake({trigger:"poll"});expect(getRecordedTransportMessages()).toHaveLength(5);expect(await db.salesOrder.count()).toBe(1);expect(await db.purchaseOrder.count()).toBe(1);
      }} 
   }
  }
  expect(calls.length).toBe(stockDraft?6:stockValue?5:orderCase?20:firmDraft?16:firm?15:revise?14:restore?12:quoteCheck||omit?11:hasReply?10:sourcing?7:detailedBody||kind==="image-demand"?4:2);
  expect(calls[0].tools.map(t=>t.name)).toContain("read_request");expect(calls[0].store).toBe(false);
  const out=calls[1].input.find(i=>i.type==="function_call_output"&&i.call_id==="call_read_1");
  const rawOut=out?.output;const result=JSON.parse(String(Array.isArray(rawOut)?rawOut.find(v=>v.type==="input_text")?.text:rawOut));expect(result).toMatchObject({ok:true,code:"CURRENT_REQUEST",data:{body:request}});
  expect(result.data.attachments.length).toBe(isImage?1:0);
  const events=await db.sourcingEvent.findMany({where:{type:{startsWith:"PROC_AGENT_"}}});expect(events.some(e=>e.type==="PROC_AGENT_TOOL_RESULT")).toBe(true);
  expect(events.some(e=>e.type==="PROC_AGENT_COMPLETED")).toBe(false);expect(JSON.stringify(events)).not.toContain("data:image");
  if(kind==="first-image")expect(JSON.stringify(calls)).not.toContain("data:image");
  expect(JSON.stringify(events)).not.toContain(request);expect(JSON.stringify(calls)).not.toContain(from);
  const transportAudit=await db.outboundMessage.findMany({select:{kind:true,status:true,relatedType:true,operationKey:true},orderBy:{createdAt:"asc"}});expect(transportAudit.length,JSON.stringify(transportAudit.map(v=>[v.kind,v.status,v.relatedType,v.operationKey.split(":").slice(0,3)]))).toBe(stockSend?1:orderCase?5:firmDraft?4:revise?3:sourcing?2:0);expect(await db.purchaseOrder.count()).toBe(orderCase?1:0);
  expect(await db.backgroundJob.count({where:{type:"SOURCING_ENQUIRY"}})).toBe(0);expect(unexpected).toEqual([]);
 });
},90000);
