import { randomUUID } from "node:crypto";
import { describe,it,expect,vi } from "vitest";
import { ambiguousInlineAmountInterpretations, ambiguousInlineOrderQuantities } from "../src/lib/intake/orderQuantityNotation";
import { extractEnquiry,finalizeItems } from "../src/lib/ai/extract";
import { correspondenceExtraction } from "../src/lib/intake/procurementPacket";
import { ingestInboundMessage,processInboundMessage,extractEnquiryById } from "../src/lib/workflow/enquiry";
import { db } from "../src/lib/db";

vi.mock("../src/lib/ai/extract",async(load)=>({
  ...await load<typeof import("../src/lib/ai/extract")>(),extractEnquiry:vi.fn(),
}));

const goods="M12 x 50mm hex bolt DIN 933 A2-70";
async function readEmail(body:string,readQuantity:number, siblings: {description: string; quantity: number}[] = []) {
  const ref=randomUUID(),from=ref+"@example.invalid";
  await db.contact.create({data:{email:from,kind:"CUSTOMER"}});
  let parsedQuantity = readQuantity;
  vi.mocked(extractEnquiry).mockImplementation(async(input)=>{
    const rows=finalizeItems([{ description: goods, quantity: parsedQuantity }, ...siblings].map(item => ({
      ...item, unit:"pcs", sourceRef:"Email body", missingFields:[], confidence:{},
      evidence:[{field:"description",value:item.description,sourceRef:"Email body",quote:item.description}],
    })),{strictUnits:true});
    return {...correspondenceExtraction({id:ref,body:input.text},rows),source:"ai"};
  });
  const {messageId}=await ingestInboundMessage({channel:"EMAIL",externalMessageId:ref,from,subject:"Request for quotation",body});
  const intake=await processInboundMessage(messageId);
  expect(intake.enquiryId).toBeTruthy();
  const id=intake.enquiryId!;
  const finished=await extractEnquiryById(id);
  const line=await db.enquiryItem.findFirstOrThrow({where:{enquiryId:id}});
  return {id,messageId,finished,line,setParsedQuantity:(value:number)=>{parsedQuantity=value;},stored:await db.enquiry.findUniqueOrThrow({where:{id}})};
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
  it("binds both competing interpretations to the original unit without endorsing them", () => {
    const text = "Please quote hex bolts 1,250 pcs.";
    expect(ambiguousInlineAmountInterpretations(text, "pcs")).toEqual([1250, 1.25]);
    expect(ambiguousInlineAmountInterpretations(text, "kg")).toEqual([]);
    expect(ambiguousInlineAmountInterpretations("Please quote hex bolts 1250 pcs.", "pcs")).toEqual([]);
  });
  it("holds and suppresses an AI numeric guess even if its product and unit were complete",async()=>{
    if(!await db.sourcingPolicy.findFirst()) await db.sourcingPolicy.create({data:{organizationId:"org_mfbmt",outreachEnabled:true}});
    const got=await readEmail("Please quote 1,250 pcs "+goods+".",1250);
    expect(got.finished).toEqual({items:1,requiresReview:true});
    expect(got.line).toMatchObject({ reviewStatus:"NEEDS_REVIEW", quantity:null, quantityToSource:0, unit:"pcs" });
    expect(JSON.parse(got.line.missingFields)).toContain("Quantity");
    expect(JSON.parse(got.line.extractedJson??"{}")).toMatchObject({ quantity:null, unit:"pcs" });
    expect((await db.message.findUniqueOrThrow({ where:{id:got.messageId} })).body).toContain("1,250 pcs");
    expect(JSON.parse(got.line.extractedJson??"{}").rowReview.flags).toContain("governor_ambiguous_order_quantity");
    expect(got.stored.reviewReason).toMatch(/thousands separator/i);
    expect(await db.backgroundJob.count({where:{type:"SOURCING_ENQUIRY",payloadJson:{contains:got.id}}})).toBe(0);
    expect(await db.outboundMessage.count()).toBe(0);
  });
  it("preserves a real sibling's amount and keeps one row when a machine repeats the guess", async () => {
    const sibling="M16 DIN 125 stainless steel flat washers";
    const got=await readEmail(`Please quote 1,250 pcs ${goods}.
Also quote 27 pcs ${sibling}.`,1250,[{description:sibling, quantity:27}]);
    const first=await db.enquiryItem.findMany({ where:{enquiryId:got.id}, orderBy:{lineNo:"asc"} });
    expect(first).toHaveLength(2);
    expect(first[0]).toMatchObject({ quantity:null, quantityToSource:0, unit:"pcs" });
    expect(first[1]).toMatchObject({ quantity:27, unit:"pcs" });
    // Emulate an existing, exact-key unconfirmed machine amount from pre-fix code.
    await db.enquiryItem.update({ where:{id:first[0].id}, data:{ quantity:1250, quantityToSource:1250,
      extractedJson:JSON.stringify({ ...JSON.parse(first[0].extractedJson??"{}"), quantity:1250 }) } });
    got.setParsedQuantity(1.25);
    await extractEnquiryById(got.id);
    const after=await db.enquiryItem.findMany({ where:{enquiryId:got.id}, orderBy:{lineNo:"asc"} });
    expect(after.map(x=>[x.id,x.quantity])).toEqual([[first[0].id,null],[first[1].id,27]]);
  });
  it("keeps a quantity explicitly confirmed by the owner", async () => {
    const got=await readEmail("Please quote 1,250 pcs "+goods+".",1250);
    await db.enquiryItem.update({ where:{id:got.line.id},data:{ quantity:412, quantityToSource:412,
      reviewStatus:"CONFIRMED", specConfirmedAt:new Date() } });
    await extractEnquiryById(got.id);
    const after=await db.enquiryItem.findMany({where:{enquiryId:got.id}});
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({ id:got.line.id, quantity:412, quantityToSource:412, reviewStatus:"CONFIRMED", unit:"pcs" });
    const retiredAt = new Date();
    await db.enquiryItem.update({ where:{id:got.line.id}, data:{ retiredAt } });
    await extractEnquiryById(got.id);
    expect(await db.enquiryItem.findMany({where:{enquiryId:got.id}})).toEqual([
      expect.objectContaining({id:got.line.id, quantity:412, reviewStatus:"CONFIRMED", retiredAt}),
    ]);
  });
  it("does not carry a quoted quantity's ambiguity into a current quote",async()=>{
    const got=await readEmail("Please quote 25 pcs "+goods+".\n\nOn Monday Buyer wrote:\n> Please quote 1,250 pcs of the previous item.",25);
    expect(got.line.reviewStatus).toBe("PENDING");
    expect(got.line.extractedJson).not.toContain("governor_ambiguous_order_quantity");
  });
});
