import {seedPreCutoverClassifiedEnquiryForRegression} from "./fixtures/preCutoverClassifiedEnquiry";
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { JOB_TYPES } from "../src/lib/constants";
import { db } from "../src/lib/db";
import { extractEnquiryById, ingestInboundMessage } from "../src/lib/workflow/enquiry";
import { bodySupersessionIssue } from "../src/lib/workflow/verifiedBodySupersession";

const source=[
  "Please quote these items.","PR","Code","Details","Additional details","Qty","Unit","Plant",
  "581002","68321","Bench clamp","Use base plate C41","5","PC","9020",
  "581005","68388","Guide bush","Machined shell with bearing seat and a replaceable outer sleeve,",
  "Retain key 7 mm and package label.","6","XUQ","9020",
  "581030","68420","Table liner","","14","EA","9020","","Thanks,",
].join("\r\n");

async function withEarlierAiRead(overrides: {
  messageId?: string; reviewStatus?: string; specSource?: string; searched?: boolean; queued?: boolean;
} = {}) {
  const externalId=randomUUID(),from=externalId+"@example.invalid";
  await db.contact.create({data:{email:from,kind:"CUSTOMER"}});
  const {messageId}=await ingestInboundMessage({
    channel:"EMAIL",externalMessageId:externalId,from,subject:"Request for quotation",body:source,
  });
  // These rows and their owner edits already existed before the native cutover.
  const enquiryId=await seedPreCutoverClassifiedEnquiryForRegression("org_mfbmt",messageId,"previously-classified");
  const rows=await Promise.all(["Bench clamp","AI guessed wrong part"].map((description,i)=>db.enquiryItem.create({data:{
    enquiryId,lineNo:i+1,description,quantity:9,unit:"pcs",sourceRef:"Email body",
    sourceKey:JSON.stringify(["legacy","Email body","old-ai-"+i]),specSource:i===1?overrides.specSource??"EXTRACTED":"EXTRACTED",
    reviewStatus:i===1?overrides.reviewStatus??"NEEDS_REVIEW":"NEEDS_REVIEW",inventoryStatus:"CLARIFY",
    inventoryCheckedAt:new Date(),extractedJson:JSON.stringify({
      messageId:i===1?overrides.messageId??messageId:messageId,extractionQuality:{source:"ai"},
    }),
  }})));
  if(overrides.searched) await db.searchSession.create({data:{enquiryItemId:rows[1].id,status:"COMPLETED"}});
  if(overrides.queued) await db.backgroundJob.create({data:{
    type:JOB_TYPES.SOURCING_ENQUIRY,payloadJson:JSON.stringify({enquiryId}),idempotencyKey:enquiryId+"-queued",
  }});
  return {enquiryId,ids:rows.map(r=>r.id), rows, messageId};
}

async function state(enquiryId:string) {
  return db.enquiryItem.findMany({where:{enquiryId},orderBy:{lineNo:"asc"}});
}

describe("pre-cutover classified enquiry: complete wrapped original replaces only untouched provisional AI lines",()=>{
  it("atomically archives duplicate-prone fallback lines, preserves their history and yields stable proof IDs on retry",async()=>{
    const {enquiryId,ids,rows}=await withEarlierAiRead();
    expect(await extractEnquiryById(enquiryId)).toMatchObject({items:3,requiresReview:true});
    const first=await state(enquiryId);
    for(const old of rows) {
      expect(first.find(r=>r.id===old.id)).toMatchObject({
        retiredAt:expect.any(Date),quantity:old.quantity,description:old.description,sourceKey:old.sourceKey,extractedJson:old.extractedJson,
      });
    }
    const active=first.filter(r=>!r.retiredAt);
    expect(active.map(r=>[r.description,r.quantity,r.unit])).toEqual([
      ["Bench clamp",5,"pcs"],["Guide bush",6,"XUQ"],["Table liner",14,"pcs"],
    ]);
    expect(first).toHaveLength(5);
    expect(JSON.parse(active[1].extractedJson??"{}").procurementIssues).toContain("unit_missing_or_invalid");
    expect(await db.auditLog.findMany({
      where:{action:"enquiry_items.provisional_body_read_superseded",entityId:enquiryId},
    })).toEqual([expect.objectContaining({metaJson:expect.stringContaining(ids[0])})]);
    expect(await extractEnquiryById(enquiryId,{forceDocumentProcessing:true})).toMatchObject({items:3,requiresReview:true});
    expect((await state(enquiryId)).map(r=>r.id)).toEqual(first.map(r=>r.id));
    expect(await db.auditLog.count({where:{action:"enquiry_items.provisional_body_read_superseded",entityId:enquiryId}})).toBe(1);
    expect(await db.backgroundJob.count({where:{type:JOB_TYPES.SOURCING_ENQUIRY,payloadJson:{contains:enquiryId}}})).toBe(0);
    expect(await db.outboundMessage.count()).toBe(0);
  });

  it.each([
    {messageId:"another-message"}, {reviewStatus:"CONFIRMED"}, {specSource:"MANUAL"}, {searched:true}, {queued:true},
  ])("preserves every existing row and does not publish a duplicate set when any history blocks replacement: %j",async(overrides)=>{
    const {enquiryId,rows}=await withEarlierAiRead(overrides);
    expect(await extractEnquiryById(enquiryId,{forceDocumentProcessing:true})).toMatchObject({items:2,requiresReview:true});
    expect(await state(enquiryId)).toEqual(rows);
    expect((await db.enquiry.findUniqueOrThrow({where:{id:enquiryId}})).reviewReason).toContain(bodySupersessionIssue);
    expect(await db.auditLog.count({where:{action:"enquiry_items.provisional_body_read_superseded",entityId:enquiryId}})).toBe(0);
    expect(await db.backgroundJob.count({where:{type:JOB_TYPES.SOURCING_ENQUIRY,payloadJson:{contains:enquiryId}}})).toBe(overrides.queued?1:0);
    expect(await db.outboundMessage.count()).toBe(0);
  });

  it("serializes competing rereads without publishing duplicate source rows",async()=>{
    const {enquiryId}=await withEarlierAiRead();
    const calls=await Promise.allSettled([
      extractEnquiryById(enquiryId,{forceDocumentProcessing:true}),
      extractEnquiryById(enquiryId,{forceDocumentProcessing:true}),
    ]);
    expect(calls.some(call=>call.status==="fulfilled")).toBe(true);
    for(const call of calls) if(call.status==="rejected") expect(call.reason).toMatchObject({code:"P2034"});
    expect(await extractEnquiryById(enquiryId)).toMatchObject({items:3,requiresReview:true});
    expect((await state(enquiryId)).filter(r=>!r.retiredAt)).toHaveLength(3);
    expect(await db.auditLog.count({where:{action:"enquiry_items.provisional_body_read_superseded",entityId:enquiryId}})).toBe(1);
  });
});
