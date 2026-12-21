import {expect,it,vi} from "vitest";
import * as f from "./fixtures/argus-unattended";
import {rawDb,db} from "../src/lib/db";
import {runWithTenant} from "../src/lib/tenant";
import {randomUUID} from "node:crypto";
import JSZip from "jszip";
import {saveSourcingPolicy} from "../src/lib/unattended/policy";
import {setSourcingClock} from "../src/lib/unattended/clock";
import {ingestInboundMessage, processInboundMessage, extractEnquiryById} from "../src/lib/workflow/enquiry";
import {runUnattendedForEnquiry} from "../src/lib/unattended/orchestrator";
import {ingestSupplierReply} from "../src/lib/workflow/supplierReply";
import {getRecordedTransportMessages,isRecordingTransport,resetRecordedTransportMessages} from "../src/lib/unattended/transport";
import {assertIsolatedTestEnvironment} from "./acceptance/argus-flow";

it("retains current supplier transport and fiscal terms and only awards a fully priced delivered offer",async()=>{
  assertIsolatedTestEnvironment();
  expect(process.env.NODE_ENV).toBe("test");expect(isRecordingTransport()).toBe(true);
  const calls:string[]=[];
  const fence=vi.spyOn(globalThis,"fetch").mockImplementation(async request=>{
    calls.push(new URL(typeof request==="string"||request instanceof URL?request:request.url).origin);
    throw Error("External provider disabled");
  });
  const org=await rawDb.organization.create({data:{slug:"landed-fiscal-"+randomUUID(),name:"Synthetic standard landed",
    country:"AE",defaultCurrency:"AED",taxEnabled:false}});
  try { await runWithTenant({organizationId:org.id,source:"test"},async()=>{
    resetRecordedTransportMessages();setSourcingClock(f.FIXTURE_NOW);
    const buyer="buyer@landed.test";
    await db.contact.create({data:{email:buyer,kind:"CUSTOMER"}});
    const owner=await db.user.create({data:{name:"Fixture owner",email:"owner@landed.test",passwordHash:"unused",role:"OWNER"}});
    await saveSourcingPolicy({outreachEnabled:true,followUpEnabled:false,negotiationEnabled:false,purchasingEnabled:false,
      customerQuotingEnabled:false,resaleMode:false,allowSplitFulfilment:true,allowSurplusPurchases:false,
      commercialWorkflow:"LEGACY_STANDING",maxItemsPerEnquiry:20,paused:false},{id:owner.id,label:"Fixture owner"});
    const cases=[
      {value:6,terms:"Freight USD 30 per shipment.\nImport duties already included in the unit prices.\nVAT already included in the unit prices."},
      {value:7,terms:"Freight AED 30 per shipment, already included in the unit prices.\nImport duties payable by buyer.\nVAT AED 10 per shipment, excluded."},
      {value:9,terms:"Freight AED 30 per shipment, already included in the unit prices.\nImport duties already included in the unit prices.\nVAT already included in the unit prices."},
    ];
    const vendors: Array<{id:string;email:string|null}>=[];
    for(const [index] of cases.entries()){
      const vendor=await db.supplier.create({data:{name:"Fixture vendor "+index,email:"vendor-"+index+"@landed-vendor.test",
        status:"ACTIVE",identityStatus:"VERIFIED",country:"AE"}});
      vendors.push(vendor);
      await db.supplierProduct.create({data:{supplierId:vendor.id,title:f.fixtureLineDescription(1),sku:f.fixtureSku(1),
        specs:JSON.stringify({material:"SS316",grade:"CF8M",size:f.SPECS[0].size,standard:"API 600"}),currency:"AED",lastSeenAt:f.FIXTURE_NOW}});
    }
    const xlsx=await JSZip.loadAsync(await f.makeArgusWorkbook());
    const sheetName="xl/worksheets/sheet1.xml";
    const sheet=await xlsx.file(sheetName)!.async("text");
    xlsx.file(sheetName,sheet.replace(/<row r="([0-9]+)">[\s\S]*?<\/row>/g,(row,num)=>Number(num)>2?"":row));
    const intake=await ingestInboundMessage({channel:"EMAIL",externalMessageId:"buyer-rfq@landed.test",from:buyer,
      subject:"RFQ - stainless steel gate valve - Jebel Ali",body:"Please quote one line in the attached workbook, 10 pcs. Delivery to Jebel Ali. Required delivery 17 December 2026. Please confirm the complete delivered prices in AED.",
      receivedAt:f.FIXTURE_NOW,attachments:[{filename:"Standard-Landed.xlsx",buffer:await xlsx.generateAsync({type:"nodebuffer"})}]});
    const received=await processInboundMessage(intake.messageId);
    expect(received.enquiryId).toBeTruthy();const enquiryId=received.enquiryId!;
    await extractEnquiryById(enquiryId);expect(await db.enquiryItem.count({where:{enquiryId,retiredAt:null}})).toBe(1);
    await db.enquiry.update({where:{id:enquiryId},data:{deliveryLocation:f.FIXTURE_DELIVERY.location,deliveryDate:f.FIXTURE_DELIVERY.date,currency:"AED"}});
    await runUnattendedForEnquiry(enquiryId);
    const threads=await db.supplierThread.findMany({where:{enquiryId},include:{lines:true}});
    expect(threads).toHaveLength(3);expect(threads.every(row=>row.lines.length===1)).toBe(true);
    for(const [i,variant] of cases.entries()){
      const thread=threads.find(row=>row.supplierId===vendors[i].id)!;
      const body=["Currency: AED. All prices are delivered to Jebel Ali. Offer validity: 2026-12-31.",variant.terms,
        f.lineBlock({lineNo:1,price:variant.value,leadText:"2 days"})].join("\n");
      const reply=await ingestSupplierReply({provider:"GMAIL",externalMessageId:"landed-reply-"+i+"@landed-vendor.test",from:vendors[i].email!,
        subject:"Re: RFQ [ARGUS-RFQ:"+thread.correlationToken+"]",body,receivedAt:f.FIXTURE_NOW});
      expect(reply).toMatchObject({handled:true,status:"MATCHED"});
    }
    await runUnattendedForEnquiry(enquiryId);
    const versions=await db.sourcingOfferVersion.findMany({where:{enquiryId}});
    const [fx,fiscal,complete]=vendors.map(vendor=>versions.find(version=>version.supplierId===vendor.id)!);
    expect([fx.eligible,fiscal.eligible,complete.eligible]).toEqual([false,false,true]);
    expect(fx.exclusionReason).toMatch(/standard freight.*not established/);
    expect(fiscal.exclusionReason).toMatch(/customs or import duties.*not established/);
    expect(versions.every(version=>version.matchStatus==="EXACT"&&version.sourceReplyId)).toBe(true);
    const evidence=(version:typeof fx)=>JSON.parse(version.evidenceJson).standardCharges;
    expect(evidence(fx)).toEqual(expect.arrayContaining([expect.objectContaining({kind:"STANDARD_FREIGHT",coverage:"NOT_PROVEN_INCLUDED",statement:"Freight USD 30 per shipment."})]));
    expect(evidence(fiscal)).toEqual(expect.arrayContaining([
      expect.objectContaining({kind:"IMPORT_DUTY_OR_CUSTOMS",coverage:"NOT_PROVEN_INCLUDED",statement:expect.stringContaining("payable by buyer")}),
      expect.objectContaining({kind:"SUPPLIER_TAX",coverage:"NOT_PROVEN_INCLUDED",statement:expect.stringContaining("VAT AED 10")}),
    ]));
    expect(evidence(complete)).toHaveLength(3);
    expect(evidence(complete).every((term:{coverage:string})=>term.coverage==="ALREADY_INCLUDED")).toBe(true);
    const plan=await db.sourcingAllocationPlan.findFirstOrThrow({where:{enquiryId},orderBy:{version:"desc"},include:{lines:true}});
    expect(plan.status).toBe("RELEASED");expect(Number(plan.standardTotal)).toBe(90);
    expect(plan.lines).toMatchObject([{supplierId:vendors[2].id,status:"AWARDED",purchaseQty:10,option:"STANDARD"}]);
    expect(await db.customerQuotation.count()).toBe(0);expect(await db.purchaseOrder.count()).toBe(0);
    expect(getRecordedTransportMessages()).toHaveLength(3);
    expect(getRecordedTransportMessages().every(m=>m.simulated&&m.kind==="RFQ_INITIAL")).toBe(true);
    expect(calls).toEqual([]);
  }); } finally { setSourcingClock(null);resetRecordedTransportMessages();fence.mockRestore(); }
},90000);
