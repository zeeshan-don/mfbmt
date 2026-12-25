import { describe, it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { ingestInboundMessage,processInboundMessage,extractEnquiryById } from "../src/lib/workflow/enquiry";
import { db } from "../src/lib/db";
import {seedPreCutoverClassifiedEnquiryForRegression} from "./fixtures/preCutoverClassifiedEnquiry";

async function accept(body:string,attachmentFetchIncomplete=false,bodyHtml?:string) {
  const key=randomUUID(),from=key+"@example.invalid";
  await db.contact.create({data:{email:from,kind:"CUSTOMER"}});
  const {messageId}=await ingestInboundMessage({channel:"EMAIL",externalMessageId:key,from,subject:"Request for quotation",body,bodyHtml,attachmentFetchIncomplete});
  const p=await processInboundMessage(messageId);
  expect(p.outcome).toBe("agent_policy_held");expect(p.enquiryId).toBeFalsy();
  // All assertions below exercise historical classified downstream semantics:
  // the new unprovisioned source is held above; a test-only prior checkpoint
  // feeds the exact same retained bytes to the old case continuation.
  return seedPreCutoverClassifiedEnquiryForRegression("org_mfbmt",messageId);
}
describe("historical classified body schedule retains downstream proof and safeguards",()=>{

  it("explains source-bound conflicts on the worker's persisted rows and sends nothing", async () => {
    const body=[
      "Please quote the following items.",
      "Number Description Unit of Measure Quantity ExternalNote",
      "1 BOLT;HEX,M24,80MM,CLASS 8.8 each 16 ;Item text:",
      "Overall length: 80 mm; thread length: 35 mm; BOLT,HEXAGONAL M24*70MM",
      "2 WSHR;SPRING WASHER M20 each 23 ;Item text:",
      "Material grade: CL 8.8MATERIAL SPECIFICATION: DIN 127; SPRING WASHER M20GR.8",
      "3 WASHER SET SPHERICAL M14 each 30 ;Item text: 1 EA = 2 PC (WASHER AND SEAT)",
      "Best regards,",
    ].join("\n");
    const id=await accept(body);
    expect(await extractEnquiryById(id)).toMatchObject({items:3,requiresReview:true});
    const rows=await db.enquiryItem.findMany({where:{enquiryId:id,retiredAt:null},orderBy:{lineNo:"asc"}});
    expect(rows.map(row=>row.quantity)).toEqual([16,23,30]);
    expect(rows[0]).toMatchObject({lengthMm:null,reviewStatus:"NEEDS_REVIEW"});
    expect(rows[1]).toMatchObject({grade:null,reviewStatus:"NEEDS_REVIEW"});
    expect(JSON.parse(rows[0].extractedJson??"{}").rowReview?.reasons).toContainEqual(expect.stringContaining("70 mm and 80 mm"));
    expect(JSON.parse(rows[1].extractedJson??"{}").rowReview?.reasons).toContainEqual(expect.stringContaining("8.8 and 8"));
    expect(await db.backgroundJob.count({where:{type:"SOURCING_ENQUIRY",payloadJson:{contains:id}}})).toBe(0);
    expect(await db.outboundMessage.count()).toBe(0);
  });
  it("recovers the explicit units and order counts of a wrapped numbered schedule", async () => {
    const body = [
      "Please quote the following items.",
      "Number Description Unit of Measure Quantity ExternalNote",
      "1 M12 x 50 hex bolt DIN 933 A2-70 Each 23 ;Item Text: Retain zinc-free finish",
      "confirm grade A2-70 on the certificate.",
      "2 M8 flat washer DIN 125 Number 105 ;Item Text: Pack on supplier standard",
      "complete packing slip for each shipment.",
      "3 M10 flange nut DIN 6923 class 8 Set 5 ;Item Text: 20 pieces per set.",
      "",
      "Best regards,",
      "Example sender",
    ].join("\n");
    const id = await accept(body);
    expect(await extractEnquiryById(id)).toEqual({items:3,requiresReview:true});
    const rows = await db.enquiryItem.findMany({where:{enquiryId:id,retiredAt:null},orderBy:{lineNo:"asc"}});
    expect(rows.map(r=>[r.description,r.quantity,r.unit])).toEqual([
      ["M12 x 50 hex bolt DIN 933 A2-70",23,"pcs"],
      ["M8 flat washer DIN 125",105,"pcs"],
      ["M10 flange nut DIN 6923 class 8",5,"set"],
    ]);
    expect(JSON.parse(rows[0].extractedJson ?? "{}").otherSpecs.source_external_note)
      .toBe(";Item Text: Retain zinc-free finish\nconfirm grade A2-70 on the certificate.");
    expect(JSON.parse((await db.enquiry.findUniqueOrThrow({where:{id}})).extractedJson ?? "{}").procurement.bodyVerification)
      .toMatchObject({completeBody:false,spans:[{from:3,to:4},{from:5,to:6},{from:7,to:7}]});
    expect(await db.backgroundJob.count({where:{type:"SOURCING_ENQUIRY",payloadJson:{contains:id}}})).toBe(0);
    expect(await db.outboundMessage.count()).toBe(0);
  });

  it("reads both records, including duplicate product names, without AI or owner edits",async()=>{
    const body="Please quote the following items.\nDescription\nQuantity\nUnit\nM12 x 50 hex bolt DIN 933 A2-70\n40\nPCS\nM12 x 50 hex bolt DIN 933 A2-70\n4\nPack\nThanks";
    const id=await accept(body);
    const read=await extractEnquiryById(id,{skipAutoSourcing:true});
    expect(read.items).toBe(2);
    const items=await db.enquiryItem.findMany({where:{enquiryId:id,retiredAt:null},orderBy:{lineNo:"asc"}});
    expect(items.map(i=>[i.quantity,i.unit])).toEqual([[40,"pcs"],[4,"pack"]]);
    const enq=await db.enquiry.findUniqueOrThrow({where:{id}});
    expect(JSON.parse(enq.extractedJson ?? "{}").procurement.bodyVerification.spans).toEqual([{from:5,to:7},{from:8,to:10}]);
    const second=await extractEnquiryById(id,{skipAutoSourcing:true});
    expect(second.items).toBe(2);
    expect((await db.enquiryItem.findMany({where:{enquiryId:id},orderBy:{lineNo:"asc"}})).map(l=>l.id)).toEqual(items.map(l=>l.id));
    expect(await db.outboundMessage.count()).toBe(0);
  });
  it("does not queue supplier work for a truncated table even if another row was clear",async()=>{
    if(!await db.sourcingPolicy.findFirst()) await db.sourcingPolicy.create({data:{organizationId:"org_mfbmt",outreachEnabled:true}});
    const id=await accept("Please quote the following items.\nDescription\nQuantity\nUnit\nM12 hex bolt DIN 933 A2-70\n40\nPCS\nM8 washer\n4\nThanks");
    const result=await extractEnquiryById(id);
    expect(result.requiresReview).toBe(true);
    expect(await db.backgroundJob.count({where:{type:"SOURCING_ENQUIRY",payloadJson:{contains:id}}})).toBe(0);
    expect(await db.outboundMessage.count()).toBe(0);
  });
  it("keeps missing provider sources held on forced reread and never queues sourcing",async()=>{
    if(!await db.sourcingPolicy.findFirst()) await db.sourcingPolicy.create({data:{organizationId:"org_mfbmt",outreachEnabled:true}});
    const id=await accept("Please quote the following items.\nDescription\nQuantity\nUnit\nM12 hex bolt DIN 933 A2-70\n40\nPCS",true);
    const msg=await db.message.findUniqueOrThrow({where:{enquiryId:id}});
    expect(JSON.parse(msg.rawMeta??"{}").attachmentFetchIncomplete).toBe(true);
    const result=await extractEnquiryById(id,{forceDocumentProcessing:true});
    expect(result.requiresReview).toBe(true);
    expect((await db.enquiry.findUniqueOrThrow({where:{id}})).reviewReason).toMatch(/attachment/i);
    expect(await db.backgroundJob.count({where:{type:"SOURCING_ENQUIRY",payloadJson:{contains:id}}})).toBe(0);
    expect(await db.outboundMessage.count()).toBe(0);
  });
  it("traces an explicitly identified manufacturer's spare without requiring a category decision",async()=>{
    const id=await accept("Please quote the following items.\nManufacturer\nPart number\nDescription\nQty\n\nAcme Works\nAX-2024-B\nBlue interconnect module\n4 EA");
    const result=await extractEnquiryById(id,{skipAutoSourcing:true});
    const row=await db.enquiryItem.findFirstOrThrow({where:{enquiryId:id}});
    expect(row.brand).toBe("Acme Works");
    const extraction=JSON.parse(row.extractedJson??"{}");
    expect(extraction.otherSpecs.partNumber).toBe("AX-2024-B");
    expect(extraction.procurementIssues).not.toContain("category_uncertain");
    expect(result).toMatchObject({items:1,requiresReview:false});
  });
  it("checks native HTML data against the complete retained body before advancing it",async()=>{
    const html="<p>Please quote the following items.</p><table><tr><th>Description</th><th>Quantity</th><th>Unit</th></tr><tr><td>M12 x 50 hex bolt DIN 933 A2-70</td><td>45</td><td>PCS</td></tr></table><p>Thanks</p>";
    const id=await accept("",false,html);
    await extractEnquiryById(id,{skipAutoSourcing:true});
    const enq=await db.enquiry.findUniqueOrThrow({where:{id}});
    expect(JSON.parse(enq.extractedJson??"{}").procurement.bodyVerification?.spans).toHaveLength(1);
    const rows=await db.enquiryItem.findMany({where:{enquiryId:id}});
    expect(rows).toHaveLength(1); expect(rows[0]).toMatchObject({quantity:45,unit:"pcs"});
  });
  it.each([false,true])("holds an ambiguous mapped text quantity without guessing it (HTML=%s)",async(htmlOnly)=>{
    if(!await db.sourcingPolicy.findFirst()) await db.sourcingPolicy.create({data:{organizationId:"org_mfbmt",outreachEnabled:true}});
    const body="Please quote the following items.\nDescription\nQuantity\nUnit\nM12 hex bolt DIN 933 A2-70\n1,250\nPCS\nM8 washer DIN 125\n40\nPCS\nThanks";
    const html="<p>Please quote the following items.</p><table><tr><th>Description</th><th>Quantity</th><th>Unit</th></tr><tr><td>M12 hex bolt DIN 933 A2-70</td><td>1,250</td><td>PCS</td></tr><tr><td>M8 washer DIN 125</td><td>40</td><td>PCS</td></tr></table><p>Thanks</p>";
    const id=await accept(htmlOnly?"":body,false,htmlOnly?html:undefined);
    expect(await extractEnquiryById(id)).toMatchObject({items:2,requiresReview:true});
    const rows=await db.enquiryItem.findMany({where:{enquiryId:id,retiredAt:null},orderBy:{lineNo:"asc"}});
    expect(rows.map(row=>row.quantity)).toEqual([null,40]);
    expect(JSON.parse(rows[0].extractedJson??"{}").procurementIssues).toContain("quantity_notation_ambiguous");
    expect((await db.enquiry.findUniqueOrThrow({where:{id}})).reviewReason).toMatch(/thousands separator/i);
    expect(await db.backgroundJob.count({where:{type:"SOURCING_ENQUIRY",payloadJson:{contains:id}}})).toBe(0);
    expect(await db.outboundMessage.count()).toBe(0);
  });
  it("holds only the superseded machine body read when a table quantity is ambiguous",async()=>{
    const body="Please quote the following items.\nDescription\nQuantity\nUnit\nM12 hex bolt DIN 933 A2-70\n1,250\nPCS\nM8 washer DIN 125\n40\nPCS\nThanks";
    const id=await accept(body);
    const old={enquiryId:id,description:"M12 hex bolt DIN 933 A2-70",unit:"pcs",sourceRef:"Email body",extractedJson:"{}",specSource:"EXTRACTED"};
    const guessed=await db.enquiryItem.create({data:{...old,lineNo:1,quantity:1250,sourceKey:"legacy-guessed",reviewStatus:"PENDING"}});
    const confirmed=await db.enquiryItem.create({data:{...old,lineNo:2,quantity:1700,sourceKey:"legacy-owner",reviewStatus:"CONFIRMED"}});
    expect(await extractEnquiryById(id)).toMatchObject({requiresReview:true});
    const oldAfter=await db.enquiryItem.findUniqueOrThrow({where:{id:guessed.id}});
    expect(oldAfter.reviewStatus).toBe("NEEDS_REVIEW");
    expect(oldAfter.extractedJson).toContain("governor_ambiguous_order_quantity");
    expect(await db.enquiryItem.findUniqueOrThrow({where:{id:confirmed.id}})).toMatchObject({quantity:1700,reviewStatus:"CONFIRMED"});
    expect(await db.enquiryItem.findFirstOrThrow({where:{enquiryId:id,description:"M8 washer DIN 125"}})).toMatchObject({quantity:40,unit:"pcs"});
    expect(await db.backgroundJob.count({where:{type:"SOURCING_ENQUIRY",payloadJson:{contains:id}}})).toBe(0);
    expect(await db.outboundMessage.count()).toBe(0);
  });
  it("retains a written unfamiliar unit without converting it or releasing supplier work",async()=>{
    if(!await db.sourcingPolicy.findFirst()) await db.sourcingPolicy.create({data:{organizationId:"org_mfbmt",outreachEnabled:true}});
    const body=["Please quote the following items.","PR","Code","Details","Additional details","Qty","Unit","Plant",
      "20","4889","M12 hex bolt DIN 933 A2-70","Keep original labelled package","2","XUQ","541","", "Thanks and regards,"].join("\n");
    const id=await accept(body);
    const result=await extractEnquiryById(id);
    expect(result).toEqual({items:1,requiresReview:true});
    const row=await db.enquiryItem.findFirstOrThrow({where:{enquiryId:id}});
    expect(row.unit).toBe("XUQ");
    expect(JSON.parse(row.extractedJson??"{}").procurementIssues).toContain("unit_missing_or_invalid");
    expect(await db.backgroundJob.count({where:{type:"SOURCING_ENQUIRY",payloadJson:{contains:id}}})).toBe(0);
    expect(await db.outboundMessage.count()).toBe(0);
  });

  it("binds a reversed exact hex-bolt name to its own verified standard cell, never a neighboring or conflicting one",async()=>{
    const body=["Please quote the following items.","Line","Item code","Description","Additional details","Quantity","Unit","Site",
      "101","501","Bolt, hex head M10 x 30","Fastener dimensions per DIN 933","7","EA","1",
      "102","502","Bolt, hex head M10 x 45","No design standard stated","4","EA","1",
      "103","503","Bolt M10 x 35","DIN 933","8","EA","1",
      "104","504","Bolt, hex head M10 x 60","DIN 933 or DIN 931","3","EA","1",
      "105","505","Bolt, hex head M10 x 65","Reference only: DIN 933","2","EA","1",
      "106","506","Bolt, hex head M10 x 70 with matching nut","DIN 933","5","EA","1","Thanks"].join("\n");
    const id=await accept(body);
    const outcome=await extractEnquiryById(id,{skipAutoSourcing:true});
    expect(outcome).toMatchObject({items:6,requiresReview:true});
    const rows=await db.enquiryItem.findMany({where:{enquiryId:id,retiredAt:null},orderBy:{lineNo:"asc"}});
    const byQty=new Map(rows.map(row=>[row.quantity,row]));
    const exact=byQty.get(7)!;
    expect(exact).toMatchObject({description:"Bolt, hex head M10 x 30",unit:"pcs",fastenerType:"HEX_BOLT",standard:"DIN 933"});
    expect(JSON.parse(exact.missingFields)).not.toContain("Product type");
    const captured=JSON.parse(exact.extractedJson??"{}");
    expect(captured.otherSpecs.source_additional_details).toBe("Fastener dimensions per DIN 933");
    expect(captured.sourceEvidence.originalDescription).toBe(exact.description);
    expect(captured.sourceEvidence.productType).toMatchObject({stated:"HEX BOLT",ambiguous:false,restored:false});
    for (const qty of [4,8,3,2,5]) {
      const row=byQty.get(qty)!;
      expect(row.fastenerType).toBeNull();
      expect(row.standard).toBeNull();
      expect(JSON.parse(row.missingFields)).toContain("Product type");
    }
    expect(await db.outboundMessage.count()).toBe(0);
  },120_000);
});
