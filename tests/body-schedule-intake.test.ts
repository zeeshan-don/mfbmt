import {parkHistoricalExtraction} from "./fixtures/parked-historical-extraction";
import { describe, it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { ingestInboundMessage,processInboundMessage } from "../src/lib/workflow/enquiry";
import { db } from "../src/lib/db";
import { parsePlaintextDemandTable } from "../src/lib/procurement/responsesPlaintextTable";
import { verifyBodySchedule } from "../src/lib/intake/bodyScheduleProof";
import { readDemandTable } from "../src/lib/intake/procurementTable";
import { procurementUnit } from "../src/lib/catalog/procurementUnits";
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
async function park(id:string){
  const job=await db.backgroundJob.findFirstOrThrow({where:{idempotencyKey:"extract:"+id}});
  const original=await db.enquiry.findUniqueOrThrow({where:{id}});
  const rows=await db.enquiryItem.findMany({where:{enquiryId:id},orderBy:{lineNo:"asc"}});
  await parkHistoricalExtraction("org_mfbmt",job.id,"retired-body-fixture");
  expect(await db.backgroundJob.findUniqueOrThrow({where:{id:job.id}})).toMatchObject({status:"PARKED"});
  expect(await db.enquiry.findUniqueOrThrow({where:{id}})).toEqual(original);
  expect(await db.enquiryItem.findMany({where:{enquiryId:id},orderBy:{lineNo:"asc"}})).toEqual(rows);
  expect(await db.backgroundJob.count({where:{type:"SOURCING_ENQUIRY",payloadJson:{contains:id}}})).toBe(0);
  expect(await db.outboundMessage.count()).toBe(0);
}

describe("historical schedule parks; current source proof remains exact",()=>{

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
    const proof=parsePlaintextDemandTable(body);
    expect(proof.rows.map(r=>Number(r.quantityText))).toEqual([16,23,30]);
    expect(proof.rows[0].technicalConflicts?.map(r=>r.reason)).toContainEqual(expect.stringContaining("70 mm and 80 mm"));
    expect(proof.rows[1].technicalConflicts?.map(r=>r.reason)).toContainEqual(expect.stringContaining("8.8 and 8"));
    await park(id);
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
    const proof=parsePlaintextDemandTable(body);
    expect(proof.rows.map(r=>[r.orderDescription,Number(r.quantityText),procurementUnit(r.unitText)])).toEqual([["M12 x 50 hex bolt DIN 933 A2-70",23,"pcs"],["M8 flat washer DIN 125",105,"pcs"],["M10 flange nut DIN 6923 class 8",5,"set"]]);
    expect(proof.rows[0].technicalNote).toBe(";Item Text: Retain zinc-free finish\nconfirm grade A2-70 on the certificate.");
    expect(proof.rows.map(r=>r.sourceLines)).toEqual([[3,4],[5,6],[7]]);
    await park(id);
  });

  it("reads both records, including duplicate product names, without AI or owner edits",async()=>{
    const body="Please quote the following items.\nDescription\nQuantity\nUnit\nM12 x 50 hex bolt DIN 933 A2-70\n40\nPCS\nM12 x 50 hex bolt DIN 933 A2-70\n4\nPack\nThanks";
    const id=await accept(body);
    const proof=parsePlaintextDemandTable(body);
    expect(proof.rows.map(r=>[Number(r.quantityText),procurementUnit(r.unitText)])).toEqual([[40,"pcs"],[4,"pack"]]);
    expect(proof.rows.map(r=>r.sourceLines)).toEqual([[5,6,7],[8,9,10]]);
    await park(id);
  });
  it("does not queue supplier work for a truncated table even if another row was clear",async()=>{
    if(!await db.sourcingPolicy.findFirst()) await db.sourcingPolicy.create({data:{organizationId:"org_mfbmt",outreachEnabled:true}});
    const id=await accept("Please quote the following items.\nDescription\nQuantity\nUnit\nM12 hex bolt DIN 933 A2-70\n40\nPCS\nM8 washer\n4\nThanks");
    const message=await db.message.findFirstOrThrow({where:{enquiryId:id}});
    const proof=parsePlaintextDemandTable(message.body??"");
    expect(proof.unresolved.length).toBeGreaterThan(0);
    await park(id);
  });
  it("keeps missing provider sources held on forced reread and never queues sourcing",async()=>{
    if(!await db.sourcingPolicy.findFirst()) await db.sourcingPolicy.create({data:{organizationId:"org_mfbmt",outreachEnabled:true}});
    const id=await accept("Please quote the following items.\nDescription\nQuantity\nUnit\nM12 hex bolt DIN 933 A2-70\n40\nPCS",true);
    const msg=await db.message.findUniqueOrThrow({where:{enquiryId:id}});
    expect(JSON.parse(msg.rawMeta??"{}").attachmentFetchIncomplete).toBe(true);
    await park(id);
    expect(JSON.parse((await db.message.findUniqueOrThrow({where:{id:msg.id}})).rawMeta??"{}").attachmentFetchIncomplete).toBe(true);
  });
  it("traces an explicitly identified manufacturer's spare without requiring a category decision",async()=>{
    const id=await accept("Please quote the following items.\nManufacturer\nPart number\nDescription\nQty\n\nAcme Works\nAX-2024-B\nBlue interconnect module\n4 EA");
    const source=await db.message.findFirstOrThrow({where:{enquiryId:id}});
    const [row]=parsePlaintextDemandTable(source.body??"").rows;
    expect(row.identityFields).toEqual([expect.objectContaining({label:"manufacturer",text:"Acme Works"}),expect.objectContaining({label:"partNumber",text:"AX-2024-B"})]);
    expect(row.quantityText).toBe("4");
    await park(id);
  });
  it("checks native HTML data against the complete retained body before advancing it",async()=>{
    const html="<p>Please quote the following items.</p><table><tr><th>Description</th><th>Quantity</th><th>Unit</th></tr><tr><td>M12 x 50 hex bolt DIN 933 A2-70</td><td>45</td><td>PCS</td></tr></table><p>Thanks</p>";
    const id=await accept("",false,html);
    const source=await db.message.findFirstOrThrow({where:{enquiryId:id}});
    expect(source.body).toContain("M12 x 50 hex bolt DIN 933 A2-70");
    expect(source.body).toContain("45");
    await park(id);
  });
  it.each([false,true])("holds an ambiguous mapped text quantity without guessing it (HTML=%s)",async(htmlOnly)=>{
    if(!await db.sourcingPolicy.findFirst()) await db.sourcingPolicy.create({data:{organizationId:"org_mfbmt",outreachEnabled:true}});
    const body="Please quote the following items.\nDescription\nQuantity\nUnit\nM12 hex bolt DIN 933 A2-70\n1,250\nPCS\nM8 washer DIN 125\n40\nPCS\nThanks";
    const html="<p>Please quote the following items.</p><table><tr><th>Description</th><th>Quantity</th><th>Unit</th></tr><tr><td>M12 hex bolt DIN 933 A2-70</td><td>1,250</td><td>PCS</td></tr><tr><td>M8 washer DIN 125</td><td>40</td><td>PCS</td></tr></table><p>Thanks</p>";
    const id=await accept(htmlOnly?"":body,false,htmlOnly?html:undefined);
    const proof=parsePlaintextDemandTable(body);
    expect(proof.rows.map(r=>[r.quantityText,r.quantityAmbiguous??false])).toEqual([["1,250",true],["40",false]]);
    await park(id);
  });
  it("holds only the superseded machine body read when a table quantity is ambiguous",async()=>{
    const body="Please quote the following items.\nDescription\nQuantity\nUnit\nM12 hex bolt DIN 933 A2-70\n1,250\nPCS\nM8 washer DIN 125\n40\nPCS\nThanks";
    const id=await accept(body);
    const old={enquiryId:id,description:"M12 hex bolt DIN 933 A2-70",unit:"pcs",sourceRef:"Email body",extractedJson:"{}",specSource:"EXTRACTED"};
    const guessed=await db.enquiryItem.create({data:{...old,lineNo:1,quantity:1250,sourceKey:"legacy-guessed",reviewStatus:"PENDING"}});
    const confirmed=await db.enquiryItem.create({data:{...old,lineNo:2,quantity:1700,sourceKey:"legacy-owner",reviewStatus:"CONFIRMED"}});
    const proof=parsePlaintextDemandTable(body);
    expect(proof.rows[0].quantityAmbiguous).toBe(true);
    await park(id);
    expect(await db.enquiryItem.findUniqueOrThrow({where:{id:guessed.id}})).toEqual(guessed);
    expect(await db.enquiryItem.findUniqueOrThrow({where:{id:confirmed.id}})).toEqual(confirmed);
  });
  it("retains a written unfamiliar unit without converting it or releasing supplier work",async()=>{
    if(!await db.sourcingPolicy.findFirst()) await db.sourcingPolicy.create({data:{organizationId:"org_mfbmt",outreachEnabled:true}});
    const body=["Please quote the following items.","PR","Code","Details","Additional details","Qty","Unit","Plant",
      "20","4889","M12 hex bolt DIN 933 A2-70","Keep original labelled package","2","XUQ","541","", "Thanks and regards,"].join("\n");
    const id=await accept(body);
    const proof=verifyBodySchedule(body);
    if(proof.kind!=="verified")throw Error("Original schedule not proved");
    const [row]=readDemandTable(proof.table,true).rows;
    expect(row.fields.unit.value).toBe("XUQ");
    expect(row.unit).toBeNull();expect(row.issues).toContain("unit_missing_or_invalid");
    expect(parsePlaintextDemandTable(body).rows).toEqual([expect.objectContaining({quantityText:"2",unitText:"XUQ"})]);
    await park(id);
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
    const proof=verifyBodySchedule(body);
    if(proof.kind!=="verified")throw Error("Original schedule not proved");
    expect(proof.table.rows.map(row=>[row.cells[2],row.cells[3],row.cells[4]])).toEqual([["Bolt, hex head M10 x 30","Fastener dimensions per DIN 933","7"],["Bolt, hex head M10 x 45","No design standard stated","4"],["Bolt M10 x 35","DIN 933","8"],["Bolt, hex head M10 x 60","DIN 933 or DIN 931","3"],["Bolt, hex head M10 x 65","Reference only: DIN 933","2"],["Bolt, hex head M10 x 70 with matching nut","DIN 933","5"]]);
    await park(id);
  },120_000);
});
