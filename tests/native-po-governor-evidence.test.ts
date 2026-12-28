import {describe,it,expect,vi} from "vitest";
import {Prisma} from "@prisma/client";
import {currentPurchaseGovernorEvidence,lineSpec,supplierDelivery,type PurchaseFact} from "../src/lib/procurement/partnerPurchase";
import {purchaseOrderContentHash} from "../src/lib/commercial/approvalBinding";
import {verifyOutboundDraft} from "../src/lib/unattended/outboundGovernor";
const mocks=vi.hoisted(()=>({source:vi.fn(),approvalBlock:vi.fn()}));
vi.mock("../src/lib/procurement/signedOfferAuthority",()=>({verifiedPartnerOfferVersion:mocks.source}));
vi.mock("../src/lib/procurement/nativeApprovalGate",()=>({nativeApprovalBlock:mocks.approvalBlock}));
vi.mock("../src/lib/procurement/ordinaryWorkbookSource",()=>({withOrdinaryWorkbookRead:async(tx:unknown,fn:(t:unknown)=>Promise<unknown>)=>fn(tx)}));
const d=(v:number|string)=>new Prisma.Decimal(v),digest="a".repeat(64),recipient="supplier@test.invalid",sender="procurement@test.invalid";
function fixture(tax:"EXPLICITLY_ZERO"|"INCLUDED_IN_UNIT_PRICE"="EXPLICITLY_ZERO"){
 const fact:PurchaseFact={offerId:"offer",versionId:"version",itemId:"item",proof:"b".repeat(64),catalogue:"c".repeat(64),sku:"SKU-M6",description:"M6 DIN 934 galvanized steel hex nut",qty:10,unit:"PCS",price:"1.90",currency:"AED",destination:"Dubai",payment:"NET 30",tax,lead:3,expires:new Date(Date.now()+86400000).toISOString(),quote:"SQ-1"};
 const v={offer:{canonicalDescription:fact.description,sellerSku:fact.sku,quantity:fact.qty,unit:fact.unit,unitPrice:fact.price,leadDays:fact.lead},supplierAddress:recipient,supplierId:"supplier",proofDigest:fact.proof,catalogueDigest:fact.catalogue,quoteNumber:fact.quote,revision:2,sourceId:"signed-source",validUntil:new Date(fact.expires),tax:fact.tax,leadBasis:"CALENDAR_DAYS_FROM_RECEIPT_OF_PO",paymentTerms:fact.payment,destination:fact.destination,deliveryBasis:"DELIVERED"};
 const orderLine={id:"so-line",organizationId:"org",supplierOfferId:fact.offerId,enquiryItemId:fact.itemId,procureQuantity:d(10),description:"M6 hex nut",unit:"PCS",unitPrice:d(999)};
 const po={id:"po",organizationId:"org",status:"APPROVED",sentAt:null,poNumber:"PO-1",version:1,supplierId:"supplier",supplier:{organizationId:"org",email:recipient,name:"Supplier"},salesOrderId:"so",salesOrder:{organizationId:"org",id:"so",enquiryId:"enquiry",quotationId:"quote",quotationVersion:1,orderNumber:"SO-1",status:"OPEN",customerName:"PRIVATE_BUYER",lines:[orderLine]},currency:"AED",subtotal:d(19),taxAmount:d(0),total:d(19),paymentTerms:fact.payment,deliveryTerms:supplierDelivery,deliveryLocation:fact.destination,expectedDeliveryDate:new Date("2026-12-31"),supplierNotes:null,correlationToken:"QAPO123",lines:[{lineNo:1,description:orderLine.description,specs:lineSpec(fact),supplierOfferId:fact.offerId,salesOrderLineId:orderLine.id,quantity:d(10),unit:"PCS",unitPrice:d(1.90),taxRatePct:d(0),taxAmount:d(0),lineTotal:d(19),leadTimeDays:3}]};
 const a={org:"org",enquiryId:"enquiry",purchaseId:"po",salesOrderId:"so",facts:[fact]};
 const approval=vi.fn().mockImplementation(async({where}:any)=>where.id==="approval"&&where.organizationId==="org"&&where.boundRecipient.equals===recipient&&where.boundSender.equals===sender?{id:"approval",contentHash:where.contentHash}:null);
 const tx={purchaseOrder:{findFirst:vi.fn().mockImplementation(async({where}:any)=>where.organizationId==="org"&&where.id==="po"?po:null)},approval:{findFirst:approval},customerAcceptanceReview:{findFirst:vi.fn().mockResolvedValue({id:"review",quotationId:"quote",quotationVersion:1})},appSetting:{findFirst:vi.fn().mockImplementation(async()=>({value:JSON.stringify(a)}))},purchaseOrderVersion:{findFirst:vi.fn().mockResolvedValue(null)},sourcingAllocationPlan:{findFirst:vi.fn().mockResolvedValue({lines:[{enquiryItemId:"item",status:"AWARDED",offerVersionId:"version",supplierId:"supplier",purchaseQty:10}]})},supplierOffer:{findFirst:vi.fn().mockResolvedValue({sourcingOfferVersionId:"version",enquiryItemId:"item"})},sourcingOfferVersion:{findFirst:vi.fn().mockResolvedValue({id:"version",enquiryItemId:"item",sourceReplyId:"reply",unitPrice:d(1.90),currency:"AED"})},enquiryItem:{findFirst:vi.fn().mockResolvedValue({fastenerSpecJson:null})}} as unknown as Prisma.TransactionClient;
 mocks.source.mockReset().mockResolvedValue(v);mocks.approvalBlock.mockReset().mockResolvedValue(null);
 const args={org:"org",enquiryId:"enquiry",purchaseId:"po",recipient,sender,approvalId:"approval",contentHash:purchaseOrderContentHash({po,recipient,sender,mailboxRole:"PROCUREMENT",attachmentHash:digest}),attachmentHash:digest};
 return {fact,v,po,a,args,approval,tx,run:(changes:Partial<typeof args>={})=>currentPurchaseGovernorEvidence(tx,{...args,...changes})};
}
describe("native PO Governor source evidence",()=>{
 it.each(["EXPLICITLY_ZERO","INCLUDED_IN_UNIT_PRICE"] as const)("serializes exact scoped approved specification and %s tax without buyer or competitor disclosure",async tax=>{
  const f=fixture(tax),ev=await f.run();expect(ev).not.toBeNull();
  expect(ev).toMatchObject({documentNumber:"PO-1",salesOrderReference:"SO-1",recipient,goodsSubtotal:"19",taxAmount:"0",total:"19",buyerAcceptance:{id:"review",quotationId:"quote",quotationVersion:1},approval:{id:"approval",contentHash:f.args.contentHash},supplierQuotes:[{id:1,quotationNumber:"SQ-1",revision:2,sourceReplyId:"reply",sourceId:"signed-source",proofDigest:f.fact.proof,validUntil:f.fact.expires,leadBasis:"CALENDAR_DAYS_FROM_RECEIPT_OF_PO",taxTreatment:tax,freight:"INCLUDED_IN_UNIT_PRICE",duty:"INCLUDED_IN_UNIT_PRICE",separateDiscount:null}],lines:[{lineNo:1,specs:lineSpec(f.fact),quantity:"10",unit:"PCS",unitPrice:"1.9",lineTotal:"19",sellerSku:"SKU-M6",leadTimeDays:3,sourceQuoteId:1,offerVersionId:"version",canonicalSpecification:f.fact.description,catalogueDigest:f.fact.catalogue}]});
  const reviewer=vi.fn(async(options:any)=>{const wire=JSON.parse(options.user);expect(wire.evidence).toEqual(ev);expect(options.user).not.toContain("PRIVATE_BUYER");expect(options.user).not.toContain("999");return {ok:true as const,data:{decision:"PASS" as const,issue:"NONE" as const,draftExcerpt:""}};});
  expect(await verifyOutboundDraft({enquiryId:"enquiry",kind:"CUSTOMER_PO",subject:"PO-1",body:"Exact approved PO: "+lineSpec(f.fact),html:null,attachmentHashes:[{filename:"PO-1.pdf",sha256:digest,size:100}],evidence:ev},reviewer)).toEqual({ok:true});expect(reviewer).toHaveBeenCalledTimes(1);
 });
 it("rejects wrong recipient/supplier/tenant and missing or revoked approval",async()=>{
  const f=fixture();expect(await f.run({recipient:"other@test.invalid"})).toBeNull();expect(await f.run({org:"foreign"})).toBeNull();expect(await f.run({approvalId:"other"})).toBeNull();
  f.v.supplierAddress="other@test.invalid";expect(await f.run()).toBeNull();f.v.supplierAddress=recipient;f.v.supplierId="foreign";expect(await f.run()).toBeNull();f.v.supplierId="supplier";mocks.approvalBlock.mockResolvedValue("revoked");expect(await f.run()).toBeNull();
 });
 it("rejects expired, missing or altered source, changes in quantities/prices/lead/spec and unverified tax",async()=>{
  const f=fixture();const line=f.po.lines[0];
  mocks.source.mockResolvedValue(null);expect(await f.run()).toBeNull();mocks.source.mockResolvedValue(f.v);
  f.v.validUntil=new Date(0);expect(await f.run()).toBeNull();f.v.validUntil=new Date(f.fact.expires);
  line.quantity=d(9);expect(await f.run()).toBeNull();line.quantity=d(10);line.unitPrice=d(2);expect(await f.run()).toBeNull();line.unitPrice=d(1.90);
  line.leadTimeDays=4;expect(await f.run()).toBeNull();line.leadTimeDays=3;line.specs="unverified specs";expect(await f.run()).toBeNull();line.specs=lineSpec(f.fact);
  line.taxRatePct=d(5);line.taxAmount=d(.95);f.po.taxAmount=d(.95);f.po.total=d(19.95);expect(await f.run()).toBeNull();
  line.taxRatePct=d(0);line.taxAmount=d(0);f.po.taxAmount=d(0);f.po.total=d(19);
  f.v.tax="unverified";expect(await f.run()).toBeNull();f.v.tax=f.fact.tax;expect(await f.run()).not.toBeNull();
 });
 it("blocks tampered approval hash, changed buyer allocation and missing accepted order evidence",async()=>{
  const f=fixture();expect(await f.run({contentHash:"d".repeat(64)})).toBeNull();f.po.salesOrder.lines[0].procureQuantity=d(9);expect(await f.run()).toBeNull();f.po.salesOrder.lines[0].procureQuantity=d(10);
  vi.mocked(f.tx.customerAcceptanceReview.findFirst).mockResolvedValue(null);expect(await f.run()).toBeNull();
 });
});
