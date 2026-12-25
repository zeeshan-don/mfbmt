import {beforeEach,describe,expect,it,vi} from "vitest";
import { useExactMockOutboundRecipients } from "./exact-mocked-outbound-fixture";
import {prepareCustomerPriceReply, priceReplyReviewKey, renderPriceReply, sendCustomerPriceReply, sendCustomerPriceReplyEmail} from "../src/lib/pricing/customerPriceReply";
const f=vi.hoisted(()=>({
 db:{outboundMessage:{updateMany:vi.fn()},sourcingPolicy:{findUnique:vi.fn()},customerPriceReply:{findFirst:vi.fn(),createMany:vi.fn(),updateMany:vi.fn()},message:{findUnique:vi.fn(),findFirst:vi.fn()},whatsAppPriceMessage:{findFirst:vi.fn()},product:{findFirst:vi.fn(),findMany:vi.fn()}},
 enqueue:vi.fn(),sendEmail:vi.fn(),sendWA:vi.fn(),outbox:vi.fn(),audit:vi.fn(),getMode:vi.fn(),governor:vi.fn(),conn:vi.fn()
}));
vi.mock("../src/lib/db",()=>({db:f.db}));
vi.mock("../src/lib/settings",()=>({getSettingJson:f.getMode}));
vi.mock("../src/lib/audit",()=>({writeAudit:f.audit}));
vi.mock("../src/lib/workflow/jobs",()=>({enqueueJob:f.enqueue}));
vi.mock("../src/lib/workflow/enquiry",()=>({isSenderExcluded:async()=>({excluded:false})}));
vi.mock("../src/lib/integrations/whatsapp",()=>({getWhatsAppConnection:f.conn}));
vi.mock("../src/lib/intake/whatsapp",()=>({sendWhatsAppText:f.sendWA}));
vi.mock("../src/lib/email/send",()=>({sendEmail:f.sendEmail}));
vi.mock("../src/lib/outbound/messages",()=>({sendOutboundOnce:f.outbox}));
vi.mock("../src/lib/ai/governor",()=>({governorEnabled:()=>false}));
vi.mock("../src/lib/unattended/outboundGovernor",()=>({verifyOutboundDraft:f.governor}));
const now=new Date(),version=new Date(+now-600_000);
const product={id:"p",sku:"B-1",organizationId:"org-A",name:"Bolt B-1",unit:"pcs"};
const approved={organizationId:"org-A",active:true,unit:"pcs",validUntil:new Date(+now+86400000),quantityLimit:100,taxTreatment:"INCLUDED",amountFils:100,updatedAt:version,autoReply:true};
const stock={organizationId:"org-A",quantityOnHand:100,quantityReserved:0,lastUpdatedAt:now};
const fixturePhone = "12025550117";
const fixtureEmail = "buyer@example.test";
const message={id:"m",organizationId:"org-A",channel:"WHATSAPP",fromAddress:fixturePhone,toPhoneNumberId:"wa",body:"Price for 25 x B-1",direction:"INBOUND",classification:"RFQ",bodyRetained:true,rawMeta:'{"whatsappPriceEligible":true}',receivedAt:new Date(+now-120000),createdAt:new Date(+now-120000),conversationId:"c",conversation:{contact:{kind:"CUSTOMER"}},externalMessageId:"ext",enquiry:{id:"e",organizationId:"org-A",items:[],archivedAt:null,isDemo:false},_count:{attachments:0}};
const draft={id:"d",messageId:"m",productId:"p",unit:"pcs",quantity:25,exactTextMatch:true,status:"DRAFT",priceVersion:version,body:renderPriceReply({product:product.name,quantity:25,unit:"pcs",amountFils:100,taxTreatment:"INCLUDED"}),message};
function setPolicy(mode:string|null){f.db.sourcingPolicy.findUnique.mockResolvedValue(mode===null?null:{commercialWorkflow:mode});}
function emailDraft(){return {...draft,message:{...message,channel:"EMAIL",fromAddress:fixtureEmail}};}
function noDelivery(){expect(f.sendEmail).not.toHaveBeenCalled();expect(f.sendWA).not.toHaveBeenCalled();}
beforeEach(()=>{vi.resetAllMocks();f.getMode.mockResolvedValue("AUTO");setPolicy("OWNER_APPROVAL");
 f.db.message.findUnique.mockResolvedValue(message);f.db.product.findMany.mockResolvedValue([{id:"p"}]);
 f.db.product.findFirst.mockResolvedValue({...product,approvedSellingPrice:approved,stocks:[stock]});
 f.db.customerPriceReply.findFirst.mockResolvedValue(draft);f.db.message.findFirst.mockResolvedValue(null);f.db.whatsAppPriceMessage.findFirst.mockResolvedValue(null);
 f.conn.mockResolvedValue({phoneNumberId:"wa",connected:true,coexistence:false});
 f.sendWA.mockResolvedValue({ok:true,simulated:true,messageId:"synthetic"});f.sendEmail.mockResolvedValue({ok:true});
 f.outbox.mockImplementation(async(_input,callback)=>{const op=await callback();return {messageId:"ledger",status:op.outcome==="FAILED_SAFE"?"EXHAUSTED":op.outcome,detail:op.error??"mock"};});
});
describe("final purchase / customer pricing boundary: price shortcut",()=>{
 useExactMockOutboundRecipients(fixturePhone, fixtureEmail);
 it("prepares exact approved in-stock WhatsApp price without queuing a send for OWNER_APPROVAL",async()=>{
  expect(await prepareCustomerPriceReply("e")).toBe("d");expect(f.db.customerPriceReply.createMany).toHaveBeenCalledOnce();
  expect(f.db.sourcingPolicy.findUnique).toHaveBeenCalledWith({where:{organizationId:"org-A"},select:{commercialWorkflow:true}});
  expect(f.enqueue).not.toHaveBeenCalled();noDelivery();});
 it("stale queued legacy job cannot send after owner mode is enabled; draft remains available",async()=>{
  expect(await sendCustomerPriceReply("d",null)).toMatchObject({ok:false,detail:expect.stringContaining("owner approval")});
  expect(f.outbox).not.toHaveBeenCalled();expect(f.governor).not.toHaveBeenCalled();expect(f.conn).not.toHaveBeenCalled();
  expect(f.db.customerPriceReply.updateMany.mock.calls[0][0].data).not.toHaveProperty("status");noDelivery();});
 it("worker rechecks the mode at dispatch, using the message tenant again",async()=>{
  f.db.sourcingPolicy.findUnique.mockResolvedValueOnce({commercialWorkflow:"LEGACY_STANDING"}).mockResolvedValueOnce({commercialWorkflow:"OWNER_APPROVAL"});
  expect((await sendCustomerPriceReply("d",null)).ok).toBe(false);
  expect(f.db.sourcingPolicy.findUnique).toHaveBeenCalledTimes(2);noDelivery();
  expect(f.db.outboundMessage.updateMany).toHaveBeenCalledWith({where:{id:"ledger",organizationId:"org-A",operationKey:"whatsapp-price:m",
   relatedId:"d",kind:"CUSTOMER_PRICE_REPLY",status:"FAILED_SAFE",lastError:expect.stringContaining("owner approval"),
   providerMessageId:null,sentAt:null,claimToken:null},data:{status:"PENDING",attempts:0,nextAttemptAt:null}});
  expect(f.db.customerPriceReply.updateMany.mock.calls[0][0].data).not.toHaveProperty("status");
  expect((await sendCustomerPriceReply("d",priceReplyReviewKey(draft))).ok).toBe(true);expect(f.sendWA).toHaveBeenCalledOnce();});
 it("an uncertain provider outcome never reopens the outbox or retains a fresh draft",async()=>{
  f.outbox.mockResolvedValue({status:"UNCERTAIN",detail:"unknown delivery",messageId:"ledger"});
  expect((await sendCustomerPriceReply("d",priceReplyReviewKey(draft))).ok).toBe(false);
  expect(f.db.outboundMessage.updateMany).not.toHaveBeenCalled();
  expect(f.db.customerPriceReply.updateMany.mock.calls[0][0].data.status).toBe("NEEDS_RECONCILIATION");});
 it.each(["CORRUPT","UNKNOWN"])("unrecognized configured workflow %s cannot queue or send",async(mode)=>{
  setPolicy(mode);expect(await prepareCustomerPriceReply("e")).toBe("d");expect(f.enqueue).not.toHaveBeenCalled();
  expect((await sendCustomerPriceReply("d",null)).ok).toBe(false);noDelivery();});
 it.each(["LEGACY_STANDING",null])("retains previously explicitly enabled WhatsApp AUTO when policy=%s",async(mode)=>{
  setPolicy(mode);expect(await prepareCustomerPriceReply("e")).toBe("d");expect(f.enqueue).toHaveBeenCalledOnce();
  expect((await sendCustomerPriceReply("d",null)).ok).toBe(true);expect(f.sendWA).toHaveBeenCalledOnce();expect(f.sendEmail).not.toHaveBeenCalled();});
 it("explicit current owner-reviewed WhatsApp draft works; stale review is rejected",async()=>{
  expect((await sendCustomerPriceReply("d","old")).ok).toBe(false);noDelivery();
  expect((await sendCustomerPriceReply("d",priceReplyReviewKey(draft))).ok).toBe(true);expect(f.sendWA).toHaveBeenCalledOnce();});
 it.each(["OWNER_APPROVAL","LEGACY_STANDING"])("email price reply needs exact review in both workflows: %s",async(mode)=>{
  setPolicy(mode);const email=emailDraft();f.db.customerPriceReply.findFirst.mockResolvedValue(email);
  for(const review of [null,"","outdated"]) expect((await sendCustomerPriceReplyEmail("d",review)).ok).toBe(false);
  noDelivery();expect((await sendCustomerPriceReplyEmail("d",priceReplyReviewKey(email))).ok).toBe(true);
  expect(f.sendEmail).toHaveBeenCalledWith(expect.objectContaining({to:fixtureEmail,mailboxRole:"SALES",text:email.body}));expect(f.sendWA).not.toHaveBeenCalled();});
});
const fullName = "M12 × 50 mm A4-70 stainless-steel hex bolt";
const asciiName = fullName.replace("×", "x");
function catalogue(variants: Array<{id:string;name:string;sku:string}>) {
  f.db.product.findMany.mockImplementation(async ({where}) => variants.filter(row =>
    where.OR.some((clause:{name?:{equals:string};sku?:{equals:string}}) =>
      clause.name?.equals.toLowerCase() === row.name.toLowerCase() ||
      clause.sku?.equals.toLowerCase() === row.sku.toLowerCase())));
}
function requestFor(value: string) {
  f.db.message.findUnique.mockResolvedValue({...message,body:"Price for 20 pieces of "+value+"?"});
}
describe("authored exact catalogue dimension names", () => {
  beforeEach(() => {
    catalogue([{id:"p",name:fullName,sku:"BOLT-M12"}]);
    f.db.product.findFirst.mockResolvedValue({...product,name:fullName,approvedSellingPrice:approved,stocks:[stock]});
  });
  it.each([asciiName,fullName,asciiName.replace(" x "," X ")])("only equates dimension typography for %s and keeps owner approval",async(name)=>{
    requestFor(name);
    expect(await prepareCustomerPriceReply("e")).toBe("d");
    expect(f.db.customerPriceReply.createMany.mock.calls[0][0].data[0]).toMatchObject({
      exactTextMatch:true, quantity:20, body:expect.stringContaining(fullName),
    });
    expect(f.db.product.findMany.mock.calls[0][0].where.OR).toEqual([
      {sku:{equals:name,mode:"insensitive"}},
      {name:{equals:asciiName,mode:"insensitive"}},
      {name:{equals:fullName,mode:"insensitive"}},
    ]);
    expect(f.enqueue).not.toHaveBeenCalled(); noDelivery();
  });
  it.each([
    "SKU "+asciiName,
    "M12 x 55 mm A4-70 stainless-steel hex bolt",
    "M12 x 50 mm A4-80 stainless-steel hex bolt",
    "M12 x 50 mm A4-70 zinc-coated hex bolt",
    "M12x50 mm A4-70 stainless-steel hex bolt",
    "M12 x 50 mm A4-70",
  ])("does not infer equivalence for %s",async(name)=>{
    requestFor(name);
    expect(await prepareCustomerPriceReply("e")).toBeNull();
    expect(f.db.customerPriceReply.createMany).not.toHaveBeenCalled();
    expect(f.enqueue).not.toHaveBeenCalled(); noDelivery();
  });
  it("does not treat ordinary x inside a model code as a separator or look up an alias as SKU",async()=>{
    catalogue([{id:"p",name:"Washer",sku:fullName},{id:"other",name:"F6×20",sku:"MODEL"}]);
    for(const value of [asciiName,"F6x20"]) {
      requestFor(value);expect(await prepareCustomerPriceReply("e")).toBeNull();
    }
    expect(f.db.customerPriceReply.createMany).not.toHaveBeenCalled();
    expect(f.enqueue).not.toHaveBeenCalled(); noDelivery();
  });
  it("rejects two catalogue rows that collide after typography equivalence",async()=>{
    catalogue([{id:"p",name:fullName,sku:"ONE"},{id:"other",name:asciiName,sku:"TWO"}]);
    requestFor(asciiName); expect(await prepareCustomerPriceReply("e")).toBeNull();
    expect(f.db.customerPriceReply.createMany).not.toHaveBeenCalled();
    expect(f.enqueue).not.toHaveBeenCalled(); noDelivery();
  });
});
