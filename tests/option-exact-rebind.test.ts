import { describe, expect, it } from "vitest";
import { assessOptionsRebind } from "../src/lib/unattended/optionExactRebind";

const now=new Date("2026-12-22T08:10:00.000Z"), sent=new Date("2026-12-22T08:00:00.000Z"), received=new Date("2026-12-22T08:07:00.000Z");
const location="Fixture warehouse, JAFZA";
function example():Parameters<typeof assessOptionsRebind>[0]{
 const sourceDescription="SS BOLT 16X70", exactCatalogueWording="SS316 Hex Bolt M16x70 ISO 4014 A4-80", sourceBodyHash="a".repeat(64);
 return {now,tenant:"t1",enquiryId:"enq1",pricingCurrency:"AED",confirmedDeliveryLocation:location,verifiedNetQuantity:30,
  envelope:{organizationId:"t1",enquiryId:"enq1",supplierId:"vendor1",mailboxRole:"PROCUREMENT",
   mailboxAddress:"procurement@buyer.test",supplierAddress:"orders@supplier.test",provider:"GMAIL",providerMessageId:"rfq1",
   externalReplyId:"offer1",inReplyTo:"<rfq1>",replyFrom:"orders@supplier.test",receiptAt:received,providerReceivedAt:received,
   sentAt:sent,latestReplyAt:received,latestReplyId:"offer1",senderVerification:"VERIFIED_BY_PROVIDER"},
  source:{organizationId:"t1",enquiryId:"enq1",lineId:"row1",sourceLineKey:"sr1",sourceBodyHash,current:true,buyerAddress:"customer@buyer.test",sourceDescription},
  member:{operationKey:"op1",sourceLineKey:"sr1",lineId:"row1",lineNo:1,description:sourceDescription,requestedQuantity:30,requestUnit:"NOS",inventoryBasis:"ZERO_VERIFIED_COVERAGE"},
  rows:[{lineId:"row1",lineNo:1,sourceLineKey:"sr1",locator:{table:1,row:2},
   rawHeader:["Supplier SKU","Description","Quoted Qty","Unit","Unit Price","Currency","Available Qty","MOQ","Pack Size",
    "Deviations","Lead Time (Days)","Valid Until","Freight","Delivery Location"],
   rawCells:["A4-1670",exactCatalogueWording,"30","PCS","3.15","AED","85","10","5","None","7","2026-12-29T12:00:00.000Z","0",location]}],
  skuProof:{organizationId:"t1",enquiryId:"enq1",lineId:"row1",sourceLineKey:"sr1",sourceBodyHash,
   buyerAddress:"customer@buyer.test",productId:"product1",buyerRecordId:"policy-record1",buyerWording:sourceDescription,buyerUnit:"NOS",
   buyerVerifiedAt:new Date("2026-12-20T08:00:00Z"),buyerValidUntil:new Date("2026-12-29T12:00:00Z"),
   supplierId:"vendor1",supplierProductId:"verified-supplier-item",supplierPart:"A4-1670",supplierProductIdForBuyerSku:"product1",
   independentlyVerifiedAt:new Date("2026-12-21T08:00:00Z"),verificationExpiresAt:new Date("2026-12-30T00:00:00Z"),exactCatalogueWording}};
}
describe("independent exact scope proof for options, not permission to commercialize",()=>{
 it("keeps a provable exact supplier SKU tied to the same authorized buyer SKU, raw table row and current Procurement receipt",()=>{
  expect(assessOptionsRebind(example())).toMatchObject({kind:"EXACT_SCOPE_EVIDENCE",commerciallyUsable:false,evidence:{
   supplierSku:"A4-1670",currency:"AED",unitPriceMinor:315,freightMinor:0,quantity:30,unit:"pcs",leadTimeDays:7,locator:{table:1,row:2},
   buyerRecordId:"policy-record1",supplierProductId:"verified-supplier-item",providerInboundId:"offer1",rowDigest:expect.stringMatching(/^[a-f0-9]{64}$/)
  }});
 });
 it.each(["scope","variant","echo","quantity","availability","minimum","pack","pack-unit","currency","different-minor-unit","freight","lead","validity","deviation","duplicate","no-sku","history","unverified","wrong-mailbox","wrong-sender","mismatch-receipt","newer","same-time","stale-stock","unknown-stock","wrong-delivery"] as const)("does not infer exact authority for %s",why=>{
  const x=example(), p=x.skuProof!, row=x.rows[0], cells=[...row.rawCells];
  if(why==="scope")p.organizationId="t2";
  if(why==="variant")p.supplierProductIdForBuyerSku="other";
  if(why==="echo")cells[1]=x.source.sourceDescription;
  if(why==="quantity")cells[2]="29";
  if(why==="availability")cells[6]="29";
  if(why==="minimum")cells[7]="60";
  if(why==="pack")cells[8]="14";
  if(why==="pack-unit")cells[3]="PACK";
  if(why==="currency")cells[5]="";
  if(why==="different-minor-unit"){cells[5]="JPY";x.pricingCurrency="JPY";}
  if(why==="freight")cells[12]="";
  if(why==="lead")cells[10]="unknown";
  if(why==="validity")cells[11]="2026-02-31T12:00:00.000Z";
  if(why==="deviation")cells[9]="Length is 80 mm, not 70 mm";
  if(why==="no-sku")cells[0]="";
  if(why==="history")p.buyerValidUntil=sent;
  if(why==="unverified")x.envelope.senderVerification="NOT_VERIFIED";
  if(why==="wrong-mailbox")x.envelope.mailboxRole="SALES";
  if(why==="wrong-sender")x.envelope.replyFrom="someone-else@supplier.test";
  if(why==="mismatch-receipt")x.envelope.providerReceivedAt=sent;
  if(why==="newer"){x.envelope.latestReplyAt=now;x.envelope.latestReplyId="revision";}
  if(why==="same-time")x.envelope.latestReplyId="revision";
  if(why==="stale-stock")x.verifiedNetQuantity=15;
  if(why==="unknown-stock")x.member.inventoryBasis="MARKET_RESEARCH_NO_STOCK_CLAIM";
  if(why==="wrong-delivery")cells[13]="Collection from seller";
  x.rows=why==="duplicate"?[row,row]:[{...row,rawCells:cells}];
  expect(assessOptionsRebind(x)).toMatchObject({kind:"OPTIONS_ONLY",commerciallyUsable:false});
 });
});
