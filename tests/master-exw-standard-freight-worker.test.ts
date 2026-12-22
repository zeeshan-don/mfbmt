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

it.each([
  {label:"explicit AED",currency:"AED",rateAgo:null,split:false,total:150,fee:3000},
  {label:"current scoped USD",currency:"USD",rateAgo:1,split:false,total:231,fee:11100},
  {label:"missing USD",currency:"USD",rateAgo:null,split:false,total:280,fee:null},
  {label:"stale USD",currency:"USD",rateAgo:49,split:false,total:280,fee:null},
  {label:"two receipts with no shared shipment",currency:"USD",rateAgo:2,split:true,total:280,fee:11100},
  {label:"unwritten currency",currency:"",rateAgo:null,split:false,total:280,fee:null},
  {label:"no stated single shipment",currency:"AED",rateAgo:null,split:false,total:280,fee:null},
  {label:"supplier contradicts combined shipment in a footer",currency:"AED",rateAgo:null,split:false,total:280,fee:null},
])("uses only current, explicitly scoped standard freight in the recorded EXW trade: $label",async sample=>{
  assertIsolatedTestEnvironment();
  expect(process.env.NODE_ENV).toBe("test");expect(isRecordingTransport()).toBe(true);
  const calls:string[]=[];
  const fence=vi.spyOn(globalThis,"fetch").mockImplementation(async request=>{
    calls.push(new URL(typeof request==="string"||request instanceof URL?request:request.url).origin);
    throw Error("No external provider in this receipt");
  });
  const org=await rawDb.organization.create({data:{slug:"std-freight-"+randomUUID(),name:"Synthetic EXW standard freight",country:"AE",defaultCurrency:"AED",taxEnabled:false}});
  try { await runWithTenant({organizationId:org.id,source:"test"},async()=>{
    resetRecordedTransportMessages();setSourcingClock(f.FIXTURE_NOW);
    if(sample.rateAgo!=null)await db.exchangeRate.create({data:{base:"USD",quote:"AED",rate:3.70,source:"Synthetic documented tenant conversion",
      fetchedAt:new Date(f.FIXTURE_NOW.getTime()-sample.rateAgo*3600000)}});
    const buyer="buyer@exw-freight.test";
    await db.contact.create({data:{email:buyer,kind:"CUSTOMER"}});
    const owner=await db.user.create({data:{name:"Fixture owner",email:"owner@exw-freight.test",passwordHash:"unused",role:"OWNER"}});
    await saveSourcingPolicy({outreachEnabled:true,followUpEnabled:false,negotiationEnabled:false,purchasingEnabled:false,
      customerQuotingEnabled:false,resaleMode:false,allowSplitFulfilment:true,allowSurplusPurchases:false,
      commercialWorkflow:"LEGACY_STANDING",maxItemsPerEnquiry:20,paused:false},{id:owner.id,label:"Fixture owner"});
    const vendors: Array<{id:string;email:string|null}>=[];
    for(const label of ["Ex-works supplier","Delivered supplier"]){
      const vendor=await db.supplier.create({data:{name:label,email:"vendor-"+vendors.length+"@exw-vendor.test",status:"ACTIVE",identityStatus:"VERIFIED",country:"AE"}});
      vendors.push(vendor);
      for(const n of [1,2]){
        await db.supplierProduct.create({data:{supplierId:vendor.id,title:f.fixtureLineDescription(n),sku:f.fixtureSku(n),
          specs:JSON.stringify({material:"SS316",grade:"CF8M",size:f.SPECS[n-1].size,standard:"API 600"}),currency:"AED",lastSeenAt:f.FIXTURE_NOW}});
      }
    }
    const book=await JSZip.loadAsync(await f.makeArgusWorkbook());
    const p="xl/worksheets/sheet1.xml";
    book.file(p,(await book.file(p)!.async("text")).replace(/<row r="([0-9]+)">[\s\S]*?<\/row>/g,(row,num)=>Number(num)>3?"":row));
    const input=await ingestInboundMessage({channel:"EMAIL",externalMessageId:"buyer-rfq@exw-freight.test",from:buyer,
      subject:"RFQ - stainless steel gate valves - Jebel Ali",
      body:"Please quote both lines in the attached workbook, 10 pcs each. Deliver to Jebel Ali by 17 December 2026. Quote complete AED costs.",
      receivedAt:f.FIXTURE_NOW,attachments:[{filename:"Standard-Freight.xlsx",buffer:await book.generateAsync({type:"nodebuffer"})}]});
    const received=await processInboundMessage(input.messageId);
    expect(received.enquiryId).toBeTruthy();const enquiryId=received.enquiryId!;
    await extractEnquiryById(enquiryId);
    expect(await db.enquiryItem.count({where:{enquiryId,retiredAt:null}})).toBe(2);
    await db.enquiry.update({where:{id:enquiryId},data:{deliveryLocation:f.FIXTURE_DELIVERY.location,deliveryDate:f.FIXTURE_DELIVERY.date,currency:"AED"}});
    await runUnattendedForEnquiry(enquiryId);
    const threads=await db.supplierThread.findMany({where:{enquiryId},include:{lines:true}});
    expect(threads).toHaveLength(2);expect(threads.every(row=>row.lines.length===2)).toBe(true);
    let seq=0;
    async function reply(index:number,lineNos:number[]){
      const thread=threads.find(item=>item.supplierId===vendors[index].id)!;
      const basis=index===0?["Price basis: EXW.", "Standard freight "+(sample.currency?sample.currency+" ":"")+"30 per shipment.",
          ...(sample.label==="no stated single shipment"?[]:["All quoted lines will ship together in one combined shipment."])]:
        ["All prices are delivered to Jebel Ali."];
      const body=["Currency: AED. Offer validity: 2026-12-31.",...basis,
        "Import duties already included in the unit prices.","VAT already included in the unit prices.",
        ...lineNos.map(lineNo=>{
          const row=f.lineBlock({lineNo,price:index===0?6:14,leadText:"2 days"});
          return index===0?row.replace(" per pc delivered |"," per pc |"):row;
        }),...(index===0&&sample.label==="supplier contradicts combined shipment in a footer"?["The second batch ships separately."]:[])].join("\n");
      const result=await ingestSupplierReply({provider:"GMAIL",externalMessageId:"standard-"+seq+"@exw-vendor.test",from:vendors[index].email!,
        subject:"Re: RFQ [ARGUS-RFQ:"+thread.correlationToken+"]",body,receivedAt:new Date(f.FIXTURE_NOW.getTime()+seq++)});
      expect(result).toMatchObject({handled:true,status:"MATCHED"});
    }
    await reply(1,[1,2]);
    if(sample.split){await reply(0,[1]);await reply(0,[2]);}else await reply(0,[1,2]);
    await runUnattendedForEnquiry(enquiryId);
    const versions=await db.sourcingOfferVersion.findMany({where:{enquiryId,supplierId:vendors[0].id,status:"VALID",responseStatus:"QUOTED"}});
    expect(versions).toHaveLength(2);
    expect(versions.every(v=>v.currency==="AED"&&v.sourceReplyId&&v.matchStatus==="EXACT")).toBe(true);
    expect(new Set(versions.map(v=>v.sourceReplyId)).size).toBe(sample.split?2:1);
    const plan=await db.sourcingAllocationPlan.findFirstOrThrow({where:{enquiryId},orderBy:{version:"desc"},include:{lines:true}});
    expect(plan.status).toBe("RELEASED"); expect(Number(plan.standardTotal)).toBe(sample.total);
    const winner=sample.total===280?vendors[1].id:vendors[0].id;
    expect(plan.lines.map(row=>[row.supplierId,row.purchaseQty,row.option])).toEqual([[winner,10,"STANDARD"],[winner,10,"STANDARD"]]);
    const solver=JSON.parse(plan.solverJson);
    for(const version of versions){
      const evidence=solver.standardFreightPrices[version.id];
      expect(evidence.minor).toBe(sample.fee);
      if(sample.currency&&!["no stated single shipment","supplier contradicts combined shipment in a footer"].includes(sample.label))expect(evidence.fee).toMatchObject({amount:30,currency:sample.currency,
        statement:"Standard freight "+sample.currency+" 30 per shipment.",shipmentDeclaration:"All quoted lines will ship together in one combined shipment."});
      if(sample.currency==="USD"&&sample.fee!=null)expect(evidence.conversion).toMatchObject({rate:3.7,base:"USD",source:"Synthetic documented tenant conversion"});
    }
    if(winner===vendors[0].id)expect(JSON.parse(plan.suppliersJson)).toMatchObject([{freightMinor:sample.fee,subtotalMinor:12000,totalMinor:sample.total*100}]);
    expect(await db.customerQuotation.count()).toBe(0);expect(await db.purchaseOrder.count()).toBe(0);
    expect(getRecordedTransportMessages()).toHaveLength(2);
    expect(getRecordedTransportMessages().every(m=>m.simulated&&m.kind==="RFQ_INITIAL")).toBe(true);
    expect(calls).toEqual([]);
  }); } finally { setSourcingClock(null);resetRecordedTransportMessages();fence.mockRestore(); }
},90000);
