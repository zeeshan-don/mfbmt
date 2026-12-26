import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { db } from "../src/lib/db";
import { normalizeEmailCount } from "../src/lib/intake/emailCountEvidence";
import { ingestInboundMessage } from "../src/lib/workflow/enquiry";
import { runNextJob } from "../src/lib/workflow/process";
const description = "M12 × 50 mm fully threaded hex bolts, DIN 933, property class 8.8, zinc plated";
const quote = "100 " + description;
const body = "Could you quote " + quote + ", for delivery to Dubai?";

describe("historical unit-blocked email retains proof without old automated writes",()=>{
 it.each(["EXTRACTED","MANUAL"] as const)("parks a unit-blocked %s row rather than changing it or queuing a second sourcing job",async specSource=>{
  const marker=randomUUID();
  const ingest=await ingestInboundMessage({channel:"EMAIL",externalMessageId:marker,from:"count-buyer@example.test",subject:"Request for quotation: bolts",body});
  const enquiry=await db.enquiry.create({data:{publicRef:"COUNT-"+marker,channel:"EMAIL",rawText:body}});
  await db.message.update({where:{id:ingest.messageId},data:{enquiryId:enquiry.id}});
  const line=await db.enquiryItem.create({data:{enquiryId:enquiry.id,description,quantity:100,unit:null,reviewStatus:"NEEDS_CLARIFICATION",missingFields:'["Unit"]',specSource}});
  const original={description,quantity:100,unit:null,sourceRef:"Email body",evidence:[{field:"countUnit",value:"pcs",quote,sourceRef:"Email body"}]};
  expect(normalizeEmailCount(original,body)).toMatchObject({unit:"pcs",quantity:100});
  expect(normalizeEmailCount({...original,evidence:[]},body).unit).toBeNull();
  const jobs=await Promise.all([1,2].map(n=>db.backgroundJob.create({data:{type:"EXTRACT_ENQUIRY",payloadJson:JSON.stringify({enquiryId:enquiry.id}),idempotencyKey:marker+"-retired-"+n}})));
  for(let n=0;n<jobs.length;n++)expect(await runNextJob("retired-count",{organizationId:"org_mfbmt",types:["EXTRACT_ENQUIRY"]})).toMatchObject({outcome:"parked"});
  expect(await db.enquiryItem.findMany({where:{enquiryId:enquiry.id}})).toEqual([line]);
  expect(await db.backgroundJob.count({where:{type:"SOURCING_ENQUIRY",payloadJson:{contains:enquiry.id}}})).toBe(0);
  expect(await db.supplierThread.count({where:{enquiryId:enquiry.id}})).toBe(0);
 });
});
