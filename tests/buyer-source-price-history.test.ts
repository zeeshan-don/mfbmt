import { beforeEach, describe, expect, it, vi } from "vitest";
import { prepareCustomerPriceReply } from "../src/lib/pricing/customerPriceReply";
import { getRelevantCustomerPriceHistory } from "../src/lib/pricing/customerPriceHistory";

const f = vi.hoisted(() => ({
  db: {
    message:{findUnique:vi.fn(),findMany:vi.fn()}, customerQuotation:{findMany:vi.fn()},
    product:{findMany:vi.fn(),findFirst:vi.fn()}, customerPriceReply:{createMany:vi.fn(),findFirst:vi.fn()},
    enquiry:{update:vi.fn()}, customer:{findFirst:vi.fn(),findMany:vi.fn()},
    approvedSellingPrice:{findMany:vi.fn()}, knowledgeRecord:{findMany:vi.fn()}
  }, audit:vi.fn(), enqueue:vi.fn(), send:vi.fn(),
}));
vi.mock("../src/lib/db",()=>({db:f.db}));
vi.mock("../src/lib/settings",()=>({getSettingJson:async()=>"DRAFT"}));
vi.mock("../src/lib/audit",()=>({writeAudit:f.audit}));
vi.mock("../src/lib/workflow/jobs",()=>({enqueueJob:f.enqueue}));
vi.mock("../src/lib/workflow/enquiry",()=>({isSenderExcluded:vi.fn()}));
vi.mock("../src/lib/email/send",()=>({sendEmail:f.send}));
vi.mock("../src/lib/intake/whatsapp",()=>({sendWhatsAppText:f.send}));
vi.mock("../src/lib/outbound/messages",()=>({sendOutboundOnce:f.send}));
vi.mock("../src/lib/tenant",()=>({getTenantId:()=>"tenant"}));
const now = new Date();
const old = new Date(+now-86_400_000);
const future = new Date(+now+86_400_000);
const p = {id:"p-1",sku:"R-255840",name:"Precision spacer 255840",organizationId:"tenant",unit:"pcs"};
const price = {id:"price",organizationId:"tenant",active:true,unit:"pcs",taxTreatment:"EXCLUDED",quantityLimit:10,
  validUntil:future,amountFils:425,updatedAt:old,autoReply:false};
const stock = {organizationId:"tenant",quantityOnHand:8,quantityReserved:1,lastUpdatedAt:now};
const quoteItem = {description:p.sku,unit:"pcs",specs:null,technicalNotes:null,certification:null,countryOfOrigin:null};
const lastQuote = {id:"quote-1",sentAt:old,items:[quoteItem]};
const ref="same item as your last quotation";
function makeMessage(product:string,customerId:string|null="c-1"){
 return {id:"msg",organizationId:"tenant",channel:"EMAIL",direction:"INBOUND",classification:"RFQ",bodyRetained:true,
   body:"Price for 5 pieces of "+product+"?",subject:"Pricing",rawMeta:"{}",receivedAt:now,fromAddress:"buyer@example.test",
   enquiry:{id:"enq",isDemo:false,archivedAt:null,customerId,items:[]},_count:{attachments:0}};
}
function seed(name:string,customerId:string|null="c-1"){f.db.message.findUnique.mockResolvedValue(makeMessage(name,customerId));}
beforeEach(()=>{
  vi.resetAllMocks();
  f.db.product.findMany.mockImplementation(async ({where})=> where.OR?.some((r:any)=>r.sku?.equals===p.sku || r.name?.equals===p.name) ? [{id:p.id}] : []);
  f.db.product.findFirst.mockResolvedValue({...p,stocks:[stock],approvedSellingPrice:price});
  f.db.customerPriceReply.findFirst.mockResolvedValue({id:"d",status:"DRAFT"});
  f.db.customerQuotation.findMany.mockResolvedValue([lastQuote]);
  f.db.approvedSellingPrice.findMany.mockResolvedValue([{...price,product:p}]);
  f.db.knowledgeRecord.findMany.mockResolvedValue([]);
});
describe("buyer-source-first price preparation, without staff intervention",()=>{
 it("creates a real request-shaped draft from an exact SKU, fresh stock and approved price",async()=>{
   seed(p.sku);
   expect(await prepareCustomerPriceReply("enq")).toBe("d");
   expect(f.db.customerPriceReply.createMany.mock.calls[0][0].data[0].body).toContain("AED 4.25");
   expect(f.audit).toHaveBeenCalledWith(expect.objectContaining({meta:expect.objectContaining({authoredProduct:p.sku,
     sourceMessageId:"msg",sourceBodyHash:expect.stringMatching(/^[a-f0-9]{64}$/),identitySource:"EXACT_CATALOGUE"})}));
   expect(f.db.customerQuotation.findMany).not.toHaveBeenCalled();expect(f.send).not.toHaveBeenCalled();
 });
 it.each(["Precision spacer 255841","spacer","same item as your last quotation but longer","same as last time"])(
   "does not transfer an unrelated price or owner task onto %s",async(name)=>{
   seed(name);
   expect(await prepareCustomerPriceReply("enq")).toBeNull();
   expect(f.db.product.findMany.mock.calls.every(([q])=>q.where.OR?.every((r:any)=>r.sku?.equals===name||r.name?.equals===name))).toBe(true);
   expect(f.db.customerQuotation.findMany).not.toHaveBeenCalled();
   expect(f.db.approvedSellingPrice.findMany).not.toHaveBeenCalled();expect(f.db.enquiry.update).not.toHaveBeenCalled();
   expect(f.db.customerPriceReply.createMany).not.toHaveBeenCalled();expect(f.send).not.toHaveBeenCalled();
 });
 it("binds only the exact customer's last sent quote before this message and prices anew",async()=>{
   seed(ref);expect(await prepareCustomerPriceReply("enq")).toBe("d");
   expect(f.db.customerQuotation.findMany).toHaveBeenCalledWith(expect.objectContaining({where:{
     organizationId:"tenant",customerId:"c-1",isDemo:false,status:"SENT",sentAt:{lt:now}},take:2}));
   expect(f.db.customerPriceReply.createMany.mock.calls[0][0].data[0]).toMatchObject({exactTextMatch:false,quantity:5,body:expect.stringContaining("AED 4.25")});
   expect(f.audit.mock.calls[0][0].meta).toMatchObject({authoredProduct:ref,quotationRef:"quote-1",identitySource:"CUSTOMER_LAST_SENT_QUOTATION"});
   expect(f.enqueue).not.toHaveBeenCalled();expect(f.send).not.toHaveBeenCalled();
 });
 it.each([
   ["two latest at same moment",[lastQuote,{...lastQuote,id:"q2"}]],
   ["two quote lines",[{...lastQuote,items:[quoteItem,quoteItem]}]],
   ["different unit",[{...lastQuote,items:[{...quoteItem,unit:"kg"}]}]],
   ["part number differs",[{...lastQuote,items:[{...quoteItem,description:"R-255841"}]}]],
   ["extra quoted spec",[{...lastQuote,items:[{...quoteItem,specs:"12mm only"}]}]],
   ["empty prior quote",[]]
 ])("falls through silently for %s",async(_label,quotes)=>{
   seed(ref);f.db.customerQuotation.findMany.mockResolvedValue(quotes);expect(await prepareCustomerPriceReply("enq")).toBeNull();
   expect(f.db.enquiry.update).not.toHaveBeenCalled();expect(f.db.customerPriceReply.createMany).not.toHaveBeenCalled();expect(f.send).not.toHaveBeenCalled();
 });
 it("will not invoke quote history for an unknown customer",async()=>{
   seed(ref,null);expect(await prepareCustomerPriceReply("enq")).toBeNull();expect(f.db.customerQuotation.findMany).not.toHaveBeenCalled();
 });
 it.each([
   ["no current approved price",{...p,stocks:[stock],approvedSellingPrice:null}],
   ["out of stock",{...p,stocks:[],approvedSellingPrice:price}],
   ["expired approval",{...p,stocks:[stock],approvedSellingPrice:{...price,validUntil:old}}]
 ])("never recycles the last quote amount when there is %s",async(_label,product)=>{
   seed(ref);f.db.product.findFirst.mockResolvedValue(product);expect(await prepareCustomerPriceReply("enq")).toBeNull();
   expect(f.db.customerPriceReply.createMany).not.toHaveBeenCalled();expect(f.send).not.toHaveBeenCalled();
 });
 it("never treats fuzzy approved history as current; exact SKU, unit, qty and validity remain required",async()=>{
   const query={organizationId:"tenant",unit:"pcs",quantity:5};
   for (const [product,quantity,unit,expected] of [["spacer",5,"pcs",false],[p.sku,5,"pcs",true],[p.sku,11,"pcs",false],[p.sku,5,"kg",false]] as const){
     const [row]=await getRelevantCustomerPriceHistory({...query,product,unit,quantity});
     expect(row.canBeCurrentPrice).toBe(expected);expect(row.applicable).toBe(expected);
   }
 });
});

