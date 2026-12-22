import {expect,it,vi} from "vitest";
import * as fixture from "./fixtures/argus-unattended";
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

it.each([
  { fee:"AED", fx:"missing", regular:14, award:0, total:220, charge:10000 },
  { fee:"USD", fx:"missing", regular:14, award:1, total:280, charge:0 },
  { fee:"USD", fx:"stale", regular:14, award:1, total:280, charge:0 },
  { fee:"USD", fx:"current", regular:28, award:0, total:490, charge:37000 },
  { fee:"", fx:"missing", regular:14, award:1, total:280, charge:0 },
])("prices only evidenced $fee express freight with $fx FX through the native supplier reply",async cases=>{
  assertIsolatedTestEnvironment();
  expect(process.env.NODE_ENV).toBe("test");expect(isRecordingTransport()).toBe(true);
  const calls:string[]=[];
  const fence=vi.spyOn(globalThis,"fetch").mockImplementation(async request=>{
    calls.push(new URL(typeof request==="string"||request instanceof URL?request:request.url).origin);
    throw Error("Provider disabled in receipt test");
  });
  const org=await rawDb.organization.create({data:{slug:"commercial-basket-"+randomUUID(),name:"Synthetic delivered basket",country:"AE",defaultCurrency:"AED",taxEnabled:false}});
  try { await runWithTenant({organizationId:org.id,source:"test"},async()=>{
    resetRecordedTransportMessages();setSourcingClock(fixture.FIXTURE_NOW);
    if (cases.fx!=="missing") await db.exchangeRate.create({data:{
      base:"USD",quote:"AED",rate:3.70,source:"Synthetic explicit business conversion",
      fetchedAt:new Date(fixture.FIXTURE_NOW.getTime()-((cases.fx==="stale"?49:1)*3600000))
    }});
    const buyer="buyer@basket.test";
    await db.contact.create({data:{email:buyer,kind:"CUSTOMER"}});
    const owner=await db.user.create({data:{name:"Fixture owner",email:"owner@basket.test",passwordHash:"unused",role:"OWNER"}});
    await saveSourcingPolicy({outreachEnabled:true,followUpEnabled:false,negotiationEnabled:false,purchasingEnabled:false,
      customerQuotingEnabled:false,resaleMode:false,allowSplitFulfilment:true,allowSurplusPurchases:false,
      commercialWorkflow:"LEGACY_STANDING",maxItemsPerEnquiry:20,paused:false},{id:owner.id,label:"Fixture owner"});
    const labels=["Express exact","Regular exact","Inadequate specs or stock"];
    const suppliers: Array<{id:string;email:string|null}>=[];
    for(const [offset,label] of labels.entries()){
      const supplier=await db.supplier.create({data:{name:label,email:"offer"+offset+"@vendor.test",status:"ACTIVE",identityStatus:"VERIFIED",country:"AE"}});
      suppliers.push(supplier);
      for(const n of [1,2]){
        const spec=fixture.SPECS[n-1];
        await db.supplierProduct.create({data:{supplierId:supplier.id,title:fixture.fixtureLineDescription(n),sku:fixture.fixtureSku(n),
          specs:JSON.stringify({material:"SS316",grade:"CF8M",size:spec.size,standard:"API 600"}),currency:"AED",lastSeenAt:fixture.FIXTURE_NOW}});
      }
    }
    // Reuse the exact documented customer workbook columns; only two authored lines.
    const zip=await JSZip.loadAsync(await fixture.makeArgusWorkbook());
    const sheetPath="xl/worksheets/sheet1.xml";
    const sheet=await zip.file(sheetPath)!.async("text");
    zip.file(sheetPath,sheet.replace(/<row r="([0-9]+)">[\s\S]*?<\/row>/g,(row,num)=>Number(num)>3?"":row));
    const packet=await ingestInboundMessage({channel:"EMAIL",externalMessageId:"buyer-rfq@basket.test",from:buyer,
      subject:"RFQ - stainless steel gate valves - Jebel Ali",body:"Please quote the two lines in the attached workbook, 10 pcs each. Delivery to Jebel Ali. Required delivery 17 December 2026. Please confirm delivered prices in AED.",
      receivedAt:fixture.FIXTURE_NOW,attachments:[{filename:"Documented-Basket.xlsx",buffer:await zip.generateAsync({type:"nodebuffer"})}]});
    const received=await processInboundMessage(packet.messageId);
    expect(received.enquiryId).toBeTruthy();const enquiryId=received.enquiryId!;
    await extractEnquiryById(enquiryId);
    expect(await db.enquiryItem.count({where:{enquiryId,retiredAt:null}})).toBe(2);
    // Business configuration (known delivery destination/deadline), not a commercial result.
    await db.enquiry.update({where:{id:enquiryId},data:{deliveryLocation:fixture.FIXTURE_DELIVERY.location,deliveryDate:fixture.FIXTURE_DELIVERY.date,currency:"AED"}});
    await runUnattendedForEnquiry(enquiryId);
    const threads=await db.supplierThread.findMany({where:{enquiryId},include:{lines:true}});
    expect(threads).toHaveLength(3);expect(threads.every(r=>r.lines.length===2)).toBe(true);
    expect(getRecordedTransportMessages().filter(r=>r.kind==="RFQ_INITIAL")).toHaveLength(3);
    for(const [i,supplier] of suppliers.entries()){
      const thread=threads.find(t=>t.supplierId===supplier.id)!;
      const express=i===0?"Standard delivery: Friday (4 days). Express delivery: Tuesday, +"+(cases.fee?cases.fee+" ":"")+"100 per shipment.":"";
      const body=[
        "Currency: AED. All prices are delivered to Jebel Ali. Offer validity: 2026-12-31.",express,
        fixture.lineBlock({lineNo:1,price:[6,cases.regular,1][i],leadText:i===0?"4 days":"2 days",material:i===2?"SS304":null}),
        fixture.lineBlock({lineNo:2,price:[6,cases.regular,1][i],leadText:i===0?"4 days":"2 days",availability:i===2?9:100}),
      ].join("\n");
      const reply=await ingestSupplierReply({provider:"GMAIL",externalMessageId:"basket-reply-"+i+"@vendor.test",from:supplier.email!,
        subject:"Re: RFQ [ARGUS-RFQ:"+thread.correlationToken+"]",body,receivedAt:fixture.FIXTURE_NOW});
      expect(reply).toMatchObject({handled:true,status:"MATCHED"});
    }
    await runUnattendedForEnquiry(enquiryId);
    const versions=await db.sourcingOfferVersion.findMany({where:{enquiryId},orderBy:{createdAt:"asc"}});
    expect(versions.filter(v=>v.supplierId===suppliers[0].id).map(v=>[v.eligible,v.quantityAvailable,Number(v.expressSurchargePerShipment)])).toEqual([[true,100,100],[true,100,100]]);
    for(const version of versions.filter(v=>v.supplierId===suppliers[0].id)){
      expect(version.sourceReplyId).toBeTruthy();
      expect(JSON.parse(version.evidenceJson).expressFee).toMatchObject({currency:cases.fee||null,amount:100,lead:1,
        statement:expect.stringContaining("100 per shipment"),sourceRef:expect.stringContaining("express shipment terms")});
    }
    expect(versions.filter(v=>v.supplierId===suppliers[2].id).some(v=>v.matchStatus!=="EXACT")).toBe(true);
    expect(versions.filter(v=>v.supplierId===suppliers[2].id).some(v=>v.quantityAvailable===9)).toBe(true);
    const plan=await db.sourcingAllocationPlan.findFirstOrThrow({where:{enquiryId},orderBy:{version:"desc"},include:{lines:true}});
    expect(plan.status).toBe("RELEASED");
    expect(Number(plan.standardTotal)).toBe(cases.total);
    const awarded=suppliers[cases.award].id;
    const option=cases.award===0?"EXPRESS":"STANDARD";
    expect(plan.lines.map(r=>[r.supplierId,r.purchaseQty,r.option,r.status])).toEqual([[awarded,10,option,"AWARDED"],[awarded,10,option,"AWARDED"]]);
    const frozenRates=Object.values(JSON.parse(plan.solverJson).expressPrices) as Array<{conversion?:{id:string;rate:number}}>
    expect(frozenRates.every(row=>cases.fx==="current"?row.conversion?.rate===3.7&&!(!row.conversion.id):row.conversion==null)).toBe(true);
    const groups=JSON.parse(plan.suppliersJson);
    expect(groups).toMatchObject([{supplierId:awarded,expressSurchargeMinor:cases.charge,subtotalMinor:cases.total*100-cases.charge,totalMinor:cases.total*100}]);
    expect(await db.customerQuotation.count()).toBe(0);expect(await db.purchaseOrder.count()).toBe(0);
    expect(getRecordedTransportMessages().every(m=>m.simulated&&m.kind==="RFQ_INITIAL")).toBe(true);
    expect(calls).toEqual([]);
  }); } finally { setSourcingClock(null);resetRecordedTransportMessages();fence.mockRestore(); }
},90000);

