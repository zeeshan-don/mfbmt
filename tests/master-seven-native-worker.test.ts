import { createHash, randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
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
import { assertIsolatedTestEnvironment } from "./acceptance/argus-flow";

const body = "DEAR SIR,\n\nPLEASE QUOTE U SBETS PRICE FOR THE FOLLOWING ITEM.\n\n1.SS BOLT 16X70-30NOS\n2.SS SELF LOCKING NUT M16-50NOS\n3.MS TAPPING BOLT FULL THREAD M20X40-50NOS\n4.MS NUT&BOLT 20X70-80NOS\n5.MS NUT&BOLT 16X60-50NOS\n6.MS NUT&BOLT 12X50-50NOS\n7.MS NUT&BOLT 18X80-12NOS";
// Transcribed separately from the source. Do not derive these expectations from the parser.
const expected = [
 ["SS BOLT 16X70",30],["SS SELF LOCKING NUT M16",50],["MS TAPPING BOLT FULL THREAD M20X40",50],
 ["MS NUT&BOLT 20X70",80],["MS NUT&BOLT 16X60",50],["MS NUT&BOLT 12X50",50],["MS NUT&BOLT 18X80",12],
] as const;
const buyer = "buyer@seven-qa.test", sales = "sales@seven-qa.test", proc = "procurement@seven-qa.test";
const vendor = "sales@precision-fasteners.test", site="https://precision-fasteners.test", page=site+"/catalogue/fasteners";
type Scenario="unavailable"|"zero"|"partial"|"full";
const scenarios:Scenario[]=["unavailable","zero","partial","full"];
it.runIf(process.env.ARGUS_QA_SEVEN==="1").each(scenarios)("follows the current seven-line enquiry from Gmail with %s starting inventory", async scenario=>{
 assertIsolatedTestEnvironment();expect(process.env.ARGUS_TRANSPORT).toBe("recording");
 const receipt=process.env.ARGUS_INTEGRATION_RECEIPT_DIR;if(!receipt)throw Error("Separate local receipt directory required");
 const start=Date.now(), id="seven-"+scenario, mid="<"+id+"@seven-qa.test>";
 const tenant=await rawDb.organization.create({data:{slug:id+"-"+randomUUID(),name:"Fixture Industrial Buyer",country:"AE",inventoryMode:"STOCK_FIRST"}});
 const unexpected:string[]=[],obsTime=new Date(start-2000).toISOString();
 const fetchMock=vi.spyOn(globalThis,"fetch").mockImplementation(async(input,init)=>{
  const u=new URL(typeof input==="string"||input instanceof URL?input.toString():input.url);
  const token = new Headers(init?.headers).get("Authorization");
  const box=token==="Bearer fixture-sales"?sales:token==="Bearer fixture-proc"?proc:null;
  const p=u.pathname.replace(/^\/gmail\/v1\/users\/me\//,"");
  if(u.origin==="https://gmail.googleapis.com"&&(init?.method??"GET")==="GET"&&box){
   if(p==="profile")return Response.json({emailAddress:box,historyId:"661"});
   if(p==="messages")return Response.json({messages:box===sales?[{id}]:[]});
   if(p==="history")return Response.json({historyId:"661",history:[]});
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
  listingType:"SUPPLIER_SITE",firstPartyListing:{sourceUrl:page,observedAt:obsTime,text:"Industrial fasteners supplied, variants on request:\n"+expected.map(x=>x[0]).join("\n")},
  publicContacts:{contactCheckStatus:"CHECKED",emailSourceUrls:{[vendor]:site+"/contact"}},contactProvenance:[{status:"PUBLIC_PAGE",sourceUrl:site+"/contact",emails:[vendor],retrievedAt:obsTime}]}
 }]});
 try{await runWithTenant({organizationId:tenant.id,source:"test"},async()=>{
  resetRecordedTransportMessages();const customer=await db.contact.create({data:{email:buyer,kind:"CUSTOMER"}});
  await db.supplier.create({data:{name:"Precision Fasteners",email:vendor,domain:"precision-fasteners.test",website:site,status:"ACTIVE",identityStatus:"VERIFIED"}});
  await db.sourcingPolicy.create({data:{organizationId:tenant.id,outreachEnabled:true,pausedAt:null,commercialWorkflow:"OWNER_APPROVAL",sourcingMode:"LEGACY_ENQUIRY",
    escalationJson:JSON.stringify({allowSourceOptionsDiscovery:true,allowRecordedSourceOptions:true,maxContactsPerLine:3})}});
  if(scenario!=="unavailable"){
   const warehouse=await db.inventoryLocation.create({data:{name:"Test warehouse",code:"QA-WH"}});
   for(const [i,[name,qty]] of expected.entries()){
    const product=await db.product.create({data:{name,sku:"QA-SKU-"+(i+1),category:"Fasteners",unit:"pcs"}});
    await db.inventoryStock.create({data:{productId:product.id,locationId:warehouse.id,quantityOnHand:scenario==="zero"?0:scenario==="partial"?qty/2:qty,lastUpdatedAt:new Date(start)}});
   }
  }
  for(const [role,address,token] of [["SALES",sales,"fixture-sales"],["PROCUREMENT",proc,"fixture-proc"]] as const)
   await saveMailboxConnection({role,provider:"GMAIL",address,status:"CONNECTED",config:{accountEmail:address,googleSubject:role+"-seven",sendingEnabled:role==="PROCUREMENT",
    grantedScopes:["https://www.googleapis.com/auth/gmail.readonly",...(role==="PROCUREMENT"?["https://www.googleapis.com/auth/gmail.send"]:[])]},secrets:{ACCESS_TOKEN:token,EXPIRES_AT:String(start+3600000)}});
  const poll=await syncEmailIntake({trigger:"poll"});expect(poll).toMatchObject({ok:true,processed:1,failed:0});
  const jobs=[];
  for(const type of ["INGEST_MESSAGE","EXTRACT_ENQUIRY","CHECK_INVENTORY_BATCH","SOURCING_ENQUIRY"] as const){
   jobs.push({type,...await runNextJob("seven-local-observer",{organizationId:tenant.id,types:[type]})});
  }
  const m=await db.message.findFirstOrThrow({where:{externalMessageId:mid},include:{_count:{select:{attachments:true}}}});
  const e=await db.enquiry.findUniqueOrThrow({where:{id:m.enquiryId!}});
  const rows=await db.enquiryItem.findMany({where:{enquiryId:e.id,retiredAt:null},orderBy:{lineNo:"asc"}});
  const options=sourceBackedOptions({enquiry:e,message:m,buyer:customer,lines:rows,excluded:false,now:new Date()});
  const plan=await buildPlanPayload(e.id),disc=await db.sourcingDiscoveryLine.findMany({where:{enquiryId:e.id}}),sent=getRecordedTransportMessages();
  const msgs=await db.sourcingMessage.findMany({where:{enquiryId:e.id}}),q=await getOwnerWorkQueue({limit:100});
  const offers=await db.sourcingOfferVersion.count(),po=await db.purchaseOrder.count(),quote=await db.customerQuotation.count();
  const getCounts=()=>Promise.all([db.enquiry.count(),db.enquiryItem.count(),db.sourcingMessage.count(),db.outboundMessage.count()]);
  const before=await getCounts();await syncEmailIntake({trigger:"poll"});const after=await getCounts();
  const measured={pin:process.env.ARGUS_INTEGRATION_SHA??null,scenario,bodyHash:createHash("sha256").update(body).digest("hex"),
   classification:e.classification,rows:rows.map(r=>({description:r.description,line:r.lineNo,qty:r.quantity,unit:r.unit,material:r.material,grade:r.grade,
    stock:r.inventoryStatus,toSource:r.quantityToSource,fromStock:r.quantityFromStock,matchedSku:!!r.matchedProductId,readiness:procurementReadiness(r).reasons,canRequest:procurementReadiness(r).canRequest})),
   options:[...options.values()].map(x=>x.lineNo),searchCalls:search.mock.calls.length,discovery:disc.map(d=>({action:JSON.parse(d.resultJson).action,status:d.status})),
   groupedDrafts:plan.suppliers.length,planLines:plan.lines.length,uncovered:plan.uncovered.map(u=>({line:u.lineNo,reason:u.reason})),
   recorded:sent.map(x=>({kind:x.kind,role:x.mailboxRole,to:x.to,text:x.text})),ledger:msgs.map(x=>({kind:x.kind,status:x.status,body:x.body})),
   jobOutcomes:jobs,owner:q.items.filter(x=>x.dealKey.includes(e.id)).map(x=>x.kind),offers,customerQuotes:quote,purchaseOrders:po,externalAttempts:unexpected,before,after,elapsedMs:Date.now()-start};
  writeFileSync(join(receipt,"seven-"+scenario+".json"),JSON.stringify(measured,null,2));
  expect(m.body).toBe(body);expect(e.classification).toBe("RFQ");expect(rows.map(r=>[r.description,r.quantity])).toEqual(expected.map(([d,n])=>[d,n]));
  expect(rows.every(r=>/^(pcs|nos)$/i.test(r.unit??""))).toBe(true);
  expect(rows.filter(r=>r.grade!=null&&r.grade!=="")).toEqual([]);expect([offers,quote,po]).toEqual([0,0,0]);
  expect(before).toEqual(after);expect(unexpected).toEqual([]);expect(measured.owner).toEqual([]);
  expect(sent.every(s=>s.simulated&&s.mailboxRole==="PROCUREMENT"&&s.to===vendor)).toBe(true);
  if(scenario==="full"){
   expect(sent).toHaveLength(0);expect(rows.map(r=>r.quantityFromStock)).toEqual(expected.map(v=>v[1])); 
  }else{
   const rfqTexts=[...msgs.filter(x=>/RFQ|OPTIONS/i.test(x.kind)).map(x=>x.body),...sent.filter(x=>/RFQ|OPTIONS/i.test(x.kind)).map(x=>x.text)];
   expect(expected.filter(([description])=>!rfqTexts.some(t=>t.includes(description))).map(x=>x[0]),"each eligible line must reach a grounded, nonbinding supplier request").toEqual([]);
   if(scenario==="partial")expect(rows.map(r=>r.quantityToSource)).toEqual(expected.map(v=>v[1]/2));
  }
 });}finally{fetchMock.mockRestore();availability.mockRestore();search.mockRestore();resetRecordedTransportMessages();}
},120000);
