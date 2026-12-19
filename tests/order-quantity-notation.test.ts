import { randomUUID } from "node:crypto";
import { describe,it,expect,vi } from "vitest";
import { ambiguousInlineOrderQuantities } from "../src/lib/intake/orderQuantityNotation";
import { extractEnquiry,finalizeItems } from "../src/lib/ai/extract";
import { correspondenceExtraction } from "../src/lib/intake/procurementPacket";
import { ingestInboundMessage,processInboundMessage,extractEnquiryById } from "../src/lib/workflow/enquiry";
import { db } from "../src/lib/db";

vi.mock("../src/lib/ai/extract",async(load)=>({
  ...await load<typeof import("../src/lib/ai/extract")>(),extractEnquiry:vi.fn(),
}));

const goods="M12 x 50mm hex bolt DIN 933 A2-70";
async function readEmail(body:string,readQuantity:number) {
  const ref=randomUUID(),from=ref+"@example.invalid";
  await db.contact.create({data:{email:from,kind:"CUSTOMER"}});
  vi.mocked(extractEnquiry).mockImplementation(async(input)=>{
    const rows=finalizeItems([{description:goods,quantity:readQuantity,unit:"pcs",sourceRef:"Email body",missingFields:[],confidence:{},
      evidence:[{field:"description",value:goods,sourceRef:"Email body",quote:goods}]}],{strictUnits:true});
    return {...correspondenceExtraction({id:ref,body:input.text},rows),source:"ai"};
  });
  const {messageId}=await ingestInboundMessage({channel:"EMAIL",externalMessageId:ref,from,subject:"Request for quotation",body});
  const intake=await processInboundMessage(messageId);
  expect(intake.enquiryId).toBeTruthy();
  const id=intake.enquiryId!;
  const finished=await extractEnquiryById(id);
  const line=await db.enquiryItem.findFirstOrThrow({where:{enquiryId:id}});
  return {id,finished,line,stored:await db.enquiry.findUniqueOrThrow({where:{id}})};
}

describe("scoped inline quantity notation",()=>{
  it.each(["Please quote 1,250 PCS of anchors.","Please quote anchors - 1,250 sets.","Please quote 25,000 kg."] )("requires clarification of an ambiguous quantity: %s",line=>{
    expect(ambiguousInlineOrderQuantities(line)).toHaveLength(1);
  });
  it.each(["Please quote 1,250.00 PCS.","Please quote 1,250,000 PCS.","Please quote 1250 pcs.", "Please quote five anchors for AED 1,250."])("does not flag an already unambiguous amount or non-order price",line=>{
    expect(ambiguousInlineOrderQuantities(line)).toHaveLength(0);
  });
  it("uses consistent grouping only from another explicit non-size order quantity",()=>{
    expect(ambiguousInlineOrderQuantities("Parts – 1,250 pcs.\nWashers – 2,500.00 pcs.")).toHaveLength(0);
    expect(ambiguousInlineOrderQuantities("Parts – 1,250 pcs.\nLength – 2,500.00 mm.")).toHaveLength(1);
    expect(ambiguousInlineOrderQuantities("Parts – 1,250 pcs.\nWashers – 2,500.00 pcs.\nSealant – 12,50 kg.")).toHaveLength(1);
  });
  it("holds an AI numeric guess even if its product and unit were complete",async()=>{
    if(!await db.sourcingPolicy.findFirst()) await db.sourcingPolicy.create({data:{organizationId:"org_mfbmt",outreachEnabled:true}});
    const got=await readEmail("Please quote 1,250 pcs "+goods+".",1250);
    expect(got.finished).toEqual({items:1,requiresReview:true});
    expect(got.line.reviewStatus).toBe("NEEDS_REVIEW");
    expect(JSON.parse(got.line.extractedJson??"{}").rowReview.flags).toContain("governor_ambiguous_order_quantity");
    expect(got.stored.reviewReason).toMatch(/thousands separator/i);
    expect(await db.backgroundJob.count({where:{type:"SOURCING_ENQUIRY",payloadJson:{contains:got.id}}})).toBe(0);
    expect(await db.outboundMessage.count()).toBe(0);
  });
  it("does not carry a quoted quantity's ambiguity into a current quote",async()=>{
    const got=await readEmail("Please quote 25 pcs "+goods+".\n\nOn Monday Buyer wrote:\n> Please quote 1,250 pcs of the previous item.",25);
    expect(got.line.reviewStatus).toBe("PENDING");
    expect(got.line.extractedJson).not.toContain("governor_ambiguous_order_quantity");
  });
});
