import { beforeEach,describe,it,expect,vi } from "vitest";
import { randomUUID } from "node:crypto";
import { extractEnquiry,finalizeItems } from "../src/lib/ai/extract";
import { correspondenceExtraction } from "../src/lib/intake/procurementPacket";
import { ingestInboundMessage,processInboundMessage,extractEnquiryById } from "../src/lib/workflow/enquiry";
import { db } from "../src/lib/db";
import { prepareCustomerPriceReply } from "../src/lib/pricing/customerPriceReply";
import { getRelevantCustomerPriceHistory } from "../src/lib/pricing/customerPriceHistory";

vi.mock("../src/lib/pricing/customerPriceHistory",async(load)=>({
  ...await load<typeof import("../src/lib/pricing/customerPriceHistory")>(),
  getRelevantCustomerPriceHistory:vi.fn(async()=>[]),
}));

vi.mock("../src/lib/ai/extract",async(load)=>({
  ...await load<typeof import("../src/lib/ai/extract")>(),extractEnquiry:vi.fn(),
}));
const fresh="M12 x 50mm hex bolt DIN 933 A2-70";
const historical="M8 x 30mm hex bolt DIN 933 A2-70";
const current="Please quote 16 pcs "+fresh+".";
const earlier="Please quote 999 pcs "+historical+".\nRequired by: 12 January 2025\nSubmit bid on or before 10 January 2025.";
const forwarded="\n\n----- Original Message -----\n"+earlier;
const q="<blockquote><p>Please quote 999 pcs "+historical+".</p><p>Required by: 12 January 2025.</p>"+
  "<table><tr><th>Description</th><th>Quantity</th><th>Unit</th></tr><tr><td>"+historical+"</td><td>999</td><td>PCS</td></tr></table></blockquote>";
beforeEach(()=>{
  vi.mocked(extractEnquiry).mockReset();
  vi.mocked(getRelevantCustomerPriceHistory).mockClear();
  vi.mocked(extractEnquiry).mockImplementation(async(input)=>{
    const items=finalizeItems([
      ...(input.text.includes(fresh)?[{description:fresh,quantity:16,unit:"pcs",sourceRef:"Email body",missingFields:[],confidence:{}}]:[]),
      ...(input.text.includes(historical)?[{description:historical,quantity:999,unit:"pcs",sourceRef:"Email body",missingFields:[],confidence:{}}]:[]),
    ],{strictUnits:true});
    return {...correspondenceExtraction({id:"local-test",body:input.text},items),source:"ai"};
  });
});
async function ingest(body:string,options:{html?:string;csv?:boolean;subject?:string}={}){
  const key=randomUUID(),from=key+"@example.invalid";
  await db.contact.create({data:{email:from,kind:"CUSTOMER"}});
  const {messageId}=await ingestInboundMessage({channel:"EMAIL",externalMessageId:key,from,subject:options.subject??"Re: quote",
    body,bodyHtml: options.html,attachments:options.csv?[{filename:"new-demand.csv",buffer:Buffer.from("Description,Quantity,Unit\n"+fresh+",16,PCS\n")}]:undefined});
  return {messageId,intake:await processInboundMessage(messageId)};
}
async function assertNewOnly(id:string,messageId:string){
  const status=await extractEnquiryById(id,{skipAutoSourcing:true});
  const rows=await db.enquiryItem.findMany({where:{enquiryId:id,retiredAt:null}});
  expect(rows.map(({quantity,description})=>[quantity,description])).toEqual([[16,fresh]]);
  const enquiry=await db.enquiry.findUniqueOrThrow({where:{id}});
  expect(enquiry.deliveryDate).toBeNull();
  expect(enquiry.responseDeadline).toBeNull();
  expect(enquiry.rawText).toContain(historical);
  expect((await db.message.findUniqueOrThrow({where:{id:messageId}})).body).toContain("999");
  expect(status.items).toBe(1);
  expect(await db.outboundMessage.count()).toBe(0);
}
describe("current customer demand is separate from archived thread history",()=>{
  it("reads current authored body while preserving the archived quote and its metadata",async()=>{
    const {messageId,intake}=await ingest(current+forwarded);
    expect(intake.enquiryId).toBeTruthy();
    await assertNewOnly(intake.enquiryId!,messageId);
    const extractionCalls=vi.mocked(extractEnquiry).mock.calls;
    expect(extractionCalls[0][0].text).toContain(fresh);
    expect(extractionCalls[0][0].text).not.toContain(historical);
  });
  it("reads an explicitly requested new attachment on a forward without copying previous dates or rows",async()=>{
    const {messageId,intake}=await ingest("Please quote only the attached new schedule."+forwarded,{csv:true,subject:"Fwd: purchase request"});
    expect(intake.enquiryId).toBeTruthy();
    await assertNewOnly(intake.enquiryId!,messageId);
    expect((await db.attachment.findMany({where:{messageId}})).map(r=>r.filename)).toEqual(["new-demand.csv"]);
  });
  it("ignores a marked historical HTML table while reading the known new text",async()=>{
    const {messageId,intake}=await ingest("",{html:"<p>"+current+"</p>"+q});
    expect(intake.enquiryId).toBeTruthy();
    await assertNewOnly(intake.enquiryId!,messageId);
    expect(vi.mocked(extractEnquiry).mock.calls[0][0].documents).toEqual([]);
  });
  it("holds a message before extraction when plain and formatted authored scopes disagree",async()=>{
    const plain="Please quote 30 pcs of a different product.\n"+earlier;
    const {messageId,intake}=await ingest(plain,{html:"<p>"+current+"</p>"+q});
    expect(intake.outcome).toBe("needs_review");
    const enq=await db.enquiry.findUniqueOrThrow({where:{id:intake.enquiryId!}});
    expect(enq.requiresReview).toBe(true);
    expect(enq.reviewReason).toMatch(/formatted versions disagree/i);
    expect(enq.rawText).toBe(plain);
    expect(await db.backgroundJob.count({where:{type:{in:["EXTRACT_ENQUIRY","SOURCING_ENQUIRY"]},payloadJson:{contains:intake.enquiryId!}}})).toBe(0);
    const result=await extractEnquiryById(enq.id,{forceDocumentProcessing:true});
    expect(result).toEqual({items:0,requiresReview:true});
    expect(vi.mocked(extractEnquiry)).not.toHaveBeenCalled();
    expect((await db.message.findUniqueOrThrow({where:{id:messageId}})).body).toBe(plain);
    expect(await db.outboundMessage.count()).toBe(0);
  });
  it("does not convert an old schedule into a new enquiry when the sender only acknowledges it",async()=>{
    const {intake}=await ingest("Thanks, noted."+forwarded);
    expect(intake.outcome).toBe("not_rfq");
    expect(vi.mocked(extractEnquiry)).not.toHaveBeenCalled();
  });
  it("does not feed a quoted thread to the legacy pricing and stock shortcut",async()=>{
    const {intake}=await ingest(current+forwarded);
    const id=intake.enquiryId!;
    expect(id).toBeTruthy();
    // Controlled extraction supplies one eligible current item. The legacy
    // fallback would pass that item's material into pricing history anyway,
    // and may schedule an unintended alternative supplier job on stock miss.
    await extractEnquiryById(id,{skipAutoSourcing:true});
    const previous=await db.enquiryItem.findFirstOrThrow({where:{enquiryId:id}});
    expect(previous.quantity).toBe(16);
    expect(await prepareCustomerPriceReply(id,true)).toBeNull();
    expect(getRelevantCustomerPriceHistory).not.toHaveBeenCalled();
    expect(await db.backgroundJob.count({where:{type:"RUN_SOURCING",payloadJson:{contains:previous.id}}})).toBe(0);
  });
});
