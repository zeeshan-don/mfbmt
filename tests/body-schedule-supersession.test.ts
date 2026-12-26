import {parkHistoricalExtraction} from "./fixtures/parked-historical-extraction";
import {seedPreCutoverClassifiedEnquiryForRegression} from "./fixtures/preCutoverClassifiedEnquiry";
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { JOB_TYPES } from "../src/lib/constants";
import { db } from "../src/lib/db";
import { ingestInboundMessage } from "../src/lib/workflow/enquiry";
import { runNextJob } from "../src/lib/workflow/process";
import { verifyBodySchedule } from "../src/lib/intake/bodyScheduleProof";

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


async function park(enquiryId:string){
 const original=await db.enquiry.findUniqueOrThrow({where:{id:enquiryId}});
 const job=await db.backgroundJob.findFirstOrThrow({where:{idempotencyKey:"extract:"+enquiryId}});
 await parkHistoricalExtraction("org_mfbmt",job.id,"retired-supersession");
 expect(await db.backgroundJob.findUniqueOrThrow({where:{id:job.id}})).toMatchObject({status:"PARKED"});
 expect(await db.enquiry.findUniqueOrThrow({where:{id:enquiryId}})).toEqual(original);
}
describe("historical classified wrapped source keeps all earlier lines immutable",()=>{
 it("retains the source proof without archiving or publishing historical rows",async()=>{
  const {enquiryId,rows}=await withEarlierAiRead();
  const proof=verifyBodySchedule(source);if(proof.kind!=="verified")throw Error("Expected source proof");
  expect(proof.table.rows.map(r=>[r.cells[2],r.cells[4],r.cells[5]])).toEqual([["Bench clamp","5","PC"],["Guide bush","6","XUQ"],["Table liner","14","EA"]]);
  await park(enquiryId);
  expect(await state(enquiryId)).toEqual(rows);
  expect(await db.auditLog.count({where:{action:"enquiry_items.provisional_body_read_superseded",entityId:enquiryId}})).toBe(0);
  expect(await db.outboundMessage.count()).toBe(0);
 });
 it.each([{messageId:"another-message"},{reviewStatus:"CONFIRMED"},{specSource:"MANUAL"},{searched:true},{queued:true}])("preserves prior rows and parks historical work for %j",async(overrides)=>{
  const {enquiryId,rows}=await withEarlierAiRead(overrides);
  await park(enquiryId);expect(await state(enquiryId)).toEqual(rows);
  if(overrides.queued){
   const old=await db.backgroundJob.findFirstOrThrow({where:{idempotencyKey:enquiryId+"-queued"}});
   expect(await runNextJob("retired-source",{organizationId:"org_mfbmt",types:[JOB_TYPES.SOURCING_ENQUIRY]})).toMatchObject({jobId:old.id,outcome:"parked"});
  }
  expect(await state(enquiryId)).toEqual(rows);
  expect(await db.auditLog.count({where:{action:"enquiry_items.provisional_body_read_superseded",entityId:enquiryId}})).toBe(0);
  expect(await db.outboundMessage.count()).toBe(0);
 });
 it("serializes racing jobs without creating duplicate source rows",async()=>{
  const {enquiryId,rows}=await withEarlierAiRead();
  const scope={organizationId:"org_mfbmt",types:[JOB_TYPES.EXTRACT_ENQUIRY] as const};
  const jobs=await Promise.all([runNextJob("retired-one",scope),runNextJob("retired-two",scope)]);
  expect(jobs.map(j=>j.outcome).sort()).toEqual(["none","parked"]);
  expect(await state(enquiryId)).toEqual(rows);
  expect(await db.outboundMessage.count()).toBe(0);
 });
});
