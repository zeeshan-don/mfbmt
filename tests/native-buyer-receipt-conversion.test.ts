import {beforeEach,describe,it,expect,vi} from "vitest";
import {createSalesOrderFromAcceptance,previewCustomerAcceptance} from "../src/lib/orders/salesOrder";
const m=vi.hoisted(()=>{
 const q={id:"quote",organizationId:"org",enquiryId:"enquiry",quoteNumber:"QT-1",version:1,currency:"AED",status:"SENT",subtotal:20,taxAmount:0,total:20,terms:null,paymentTerms:"NET 30",deliveryTerms:"DAP",deliveryAddress:"Dubai",validityDate:new Date("2026-01-02T00:00:00Z"),customerName:"Customer",customerEmail:"buyer@test.invalid",items:[{id:"line",description:"Bolt",specs:null,quantity:10,unit:"PCS",unitPrice:2,lineTotal:20,stockQuantity:0,procureQuantity:10,supplierOfferId:null,enquiryItemId:null}]};
 let saved:null|{id:string;status:string;orderNumber:string;enquiryId:string}=null;
 const create=vi.fn(async()=>saved={id:"order",status:"ACCEPTED",orderNumber:"SO-1",enquiryId:"enquiry"});
 const tx={customerQuotation:{findUnique:vi.fn(async()=>q),update:vi.fn()},salesOrder:{create,findUnique:vi.fn(async()=>saved)},enquiry:{update:vi.fn()},stockReservation:{updateMany:vi.fn()},orderDiscrepancy:{create:vi.fn()}};
 const db={...tx,$transaction:vi.fn(async(fn:(t:typeof tx)=>Promise<unknown>)=>{const before=saved;try{return await fn(tx);}catch(e){saved=before;throw e;}})};
 return {q,db,tx,create,reset:()=>{saved=null;vi.clearAllMocks();}};
});
vi.mock("../src/lib/db",()=>({db:m.db}));
vi.mock("../src/lib/audit",()=>({writeAudit:vi.fn()}));
vi.mock("../src/lib/workflow/sequences",()=>({nextNumber:vi.fn(async()=>"SO-1")}));
vi.mock("../src/lib/orders/events",()=>({recordOrderEvent:vi.fn()}));
const base={quotationId:"quote",source:"EMAIL_ACCEPTANCE" as const,userId:"worker",actorLabel:"worker",currency:"AED",paymentTerms:"NET 30",deliveryTerms:"DAP",deliveryAddress:"Dubai",taxAmount:0,lines:[{quotationItemId:"line",quantity:10,unit:"PCS",unitPrice:2}],evidence:{sourceEventId:"verified-event"}};
describe("native exact buyer receipt validity at conversion",()=>{
 beforeEach(()=>m.reset());
 it.each(["2026-01-01T23:59:59Z","2026-01-02T00:00:00Z"])("compares timely authenticated receipt %s after expiry and preserves the exact receipt",async date=>{
  const verify=vi.fn(async()=>new Date(date)),finalize=vi.fn(async()=>true);
  const result=await createSalesOrderFromAcceptance({...base,verifyNativeEmailBeforeInsert:verify,finalizeNativeEmailAfterInsert:finalize});
  expect(result.ok).toBe(true);expect(verify).toHaveBeenCalledTimes(2);expect(finalize).toHaveBeenCalledTimes(1);
  const data=(m.create.mock.calls[0] as unknown as [{data:{acceptedAt:Date;acceptanceEvidenceJson:string}}])[0].data;
  expect(JSON.parse(data.acceptanceEvidenceJson).verifiedProviderReceiptAt).toBe(new Date(date).toISOString());expect(data.acceptedAt.getTime()).toBeGreaterThan(m.q.validityDate.getTime());
  const duplicate=await createSalesOrderFromAcceptance({...base,verifyNativeEmailBeforeInsert:verify,finalizeNativeEmailAfterInsert:finalize});expect(duplicate).toMatchObject({ok:true,duplicate:true,salesOrderId:"order"});expect(m.create).toHaveBeenCalledTimes(1);
 });
 it("blocks missing or post-expiry receipt before order mutation",async()=>{
  for(const at of [null,new Date("2026-01-02T00:00:01Z"),new Date("2099-01-01T00:00:00Z")]){
   const verify=vi.fn(async()=>at);expect((await createSalesOrderFromAcceptance({...base,verifyNativeEmailBeforeInsert:verify,finalizeNativeEmailAfterInsert:vi.fn(async()=>true)})).ok).toBe(false);
  }
  expect(m.create).not.toHaveBeenCalled();
 });
 it("rechecks after preflight and blocks changed timestamp or revoked scope across worker restart",async()=>{
  for(const second of [null,new Date("2026-01-01T23:58:00Z")]){
   const verify=vi.fn<()=>Promise<Date|null>>().mockResolvedValueOnce(new Date("2026-01-01T23:59:00Z")).mockResolvedValueOnce(second);
   await expect(createSalesOrderFromAcceptance({...base,verifyNativeEmailBeforeInsert:verify,finalizeNativeEmailAfterInsert:vi.fn(async()=>true)})).rejects.toThrow(/changed before the order/);
  }
  expect(m.create).not.toHaveBeenCalled();
 });
 it("does not relax owner/manual/PO expiry or commercial discrepancies",async()=>{
  const generic=await previewCustomerAcceptance({...base,evidence:{providerReceivedAt:"2026-01-01T23:59:00Z"}});expect(generic.ok&&generic.blocking.some(x=>x.code==="VALIDITY")).toBe(true);
  expect((await createSalesOrderFromAcceptance({...base,source:"CUSTOMER_PO",verifyNativeEmailBeforeInsert:vi.fn(async()=>new Date("2026-01-01T23:59:00Z")),finalizeNativeEmailAfterInsert:vi.fn(async()=>true)})).ok).toBe(false);
  expect((await createSalesOrderFromAcceptance({...base,lines:[{quotationItemId:"line",quantity:9,unit:"PCS",unitPrice:2}],verifyNativeEmailBeforeInsert:vi.fn(async()=>new Date("2026-01-01T23:59:00Z")),finalizeNativeEmailAfterInsert:vi.fn(async()=>true)})).ok).toBe(false);
  expect(m.create).not.toHaveBeenCalled();
 });
});
