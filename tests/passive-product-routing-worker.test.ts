import {seedPreCutoverClassifiedEnquiryForRegression} from "./fixtures/preCutoverClassifiedEnquiry";
import {it,expect} from "vitest";
import {randomUUID} from "node:crypto";
import {db} from "../src/lib/db";
import {runWithTenant} from "../src/lib/tenant";
import {ingestInboundMessage} from "../src/lib/workflow/enquiry";
import {runNextJob} from "../src/lib/workflow/process";
import {hasPassiveProductRouting} from "../src/lib/workflow/passiveProductRouting";
import {updateEnquiryItemValues,updateManualItemFields} from "../src/lib/workflow/itemEdit";
import {getOwnerWorkQueue} from "../src/lib/workflow/ownerWorkQueue";

it("completes an already-classified pre-cutover read without owner work but keeps technical facts, operational alerts and final approval",async()=>{
 await runWithTenant({organizationId:"org_mfbmt",source:"test"},async()=>{
  const buyer="buyer-routing@example.invalid"; const now=new Date();
  await db.contact.create({data:{kind:"CUSTOMER",email:buyer}});
  await db.user.create({data:{email:"owner-routing@example.invalid",name:"Local observer",role:"OWNER",passwordHash:"fixture"}});
  await db.sourcingPolicy.create({data:{organizationId:"org_mfbmt",pausedAt:now,outreachEnabled:false,commercialWorkflow:"OWNER_APPROVAL"}});
  async function read(body:string,subject:string) {
    const externalMessageId=randomUUID();
    const {messageId}=await ingestInboundMessage({channel:"EMAIL",externalMessageId,from:buyer,subject:"Request for quotation "+subject,body});
    const enquiryId=await seedPreCutoverClassifiedEnquiryForRegression("org_mfbmt",messageId,"previously-classified");
    const expected=await db.backgroundJob.findFirstOrThrow({where:{idempotencyKey:"extract:"+enquiryId}});
    expect(await runNextJob("passive-routing",{organizationId:"org_mfbmt",types:["EXTRACT_ENQUIRY"]})).toMatchObject({jobId:expected.id,outcome:"completed"});
    const row=await db.enquiry.findUniqueOrThrow({where:{id:enquiryId!},include:{items:{where:{retiredAt:null}}}});
    const notices=await db.notification.findMany({where:{link:"/enquiries/"+row.id}});
    const message=await db.message.findUniqueOrThrow({where:{id:messageId}});
    return {row,notices,message};
  }
  const multi=await read(["Please quote the following items.","Description","Quantity","Unit","Shellac Bottle","1000","PCS","Jute Sack","100","Kg","Thanks"].join("\n"),"P");
  expect(multi.row.items).toHaveLength(2);
  expect(multi.row.items.map(r=>Number(r.quantity)).sort((a,b)=>a-b)).toEqual([100,1000]);
  expect(multi.row.requiresReview).toBe(true);
  expect(hasPassiveProductRouting(multi.row)).toBe(true);expect(multi.notices).toHaveLength(0);expect(multi.message.processingStatus).toBe("PROCESSED");
  expect(multi.row.items.some(i=>i.reviewStatus!=="CONFIRMED")).toBe(true);
  const before=await getOwnerWorkQueue({limit:80});
  expect(before.items.filter(i=>i.dealKey.includes(multi.row.id))).toEqual([]);
  const pack=await read(["Please quote the following items.","PR","CODE","DETAILS","ADDITIONAL DETAILS","QTY","UNIT","PLANT","872101","922101","Tape, 10m","Nominal half inch","50","ROL","8500","872102","922102","Welding electrode type J","2.4mm","2","PAC","8500","Thanks,"].join("\n"),"P-PACK");
  expect(pack.row.items.map(i=>[i.quantity,i.unit]).sort((a,b)=>Number(a[0])-Number(b[0]))).toEqual([[2,"PAC"],[50,"ROL"]]);
  expect(hasPassiveProductRouting(pack.row)).toBe(true);expect(pack.notices).toHaveLength(0);
  expect(pack.row.items.every(i=>(JSON.parse(i.extractedJson!).procurementIssues as string[]).includes("unit_missing_or_invalid"))).toBe(true);
  const kit=await read(["Please quote the following items.","Number Description Unit of Measure Quantity ExternalNote","1 HEX BOLT M16X40-1N+2W ASTM A325 set 12 ;Item text:","Bolt: ASTM A325-8.8, Nut: A563, Washer: F436.","2 HEX BOLT M20X65 ASTM A325 thread pitch: 2.5 mm each 13 ;Item text: Keep labels.","Thanks"].join("\n"),"P-ASSEMBLY");
  expect(kit.row.items).toHaveLength(2);
  const assembly=kit.row.items.find(i=>i.unit==="set")!;
  expect(assembly).toMatchObject({quantity:12,lengthMm:40,pitchMm:null});
  expect(JSON.parse(assembly.extractedJson!).rowReview.flags).toContain("structural_fastener_assembly_verification");
  expect(hasPassiveProductRouting(kit.row)).toBe(true); expect(kit.notices).toHaveLength(0);
  const op=await read(["Please quote the following items.","PR","CODE","DETAILS","ADDITIONAL DETAILS","QTY","UNIT","PLANT","872020","922020","Mounting plate type J","Material plain steel","8","ZZZ","8500","Thanks,"].join("\n"),"O");
  expect(hasPassiveProductRouting(op.row)).toBe(false);
  expect(op.notices.some(n=>n.type==="ENQUIRY_REVIEW")).toBe(true);
  expect(op.message.processingStatus).toBe("NEEDS_REVIEW");
  await db.approval.create({data:{type:"CUSTOMER_QUOTATION",entityType:"CustomerQuotation",entityId:"synthetic-ready",enquiryId:multi.row.id}});
  const queue=await getOwnerWorkQueue({limit:80});
  expect(queue.items.some(i=>i.kind==="CUSTOMER_QUOTATION"&&i.dealKey.includes(multi.row.id))).toBe(true);
  expect(queue.items.some(i=>i.kind==="ENQUIRY_REVIEW"&&i.dealKey.includes(op.row.id))).toBe(true);
  expect(await db.outboundMessage.count({where:{OR:[{kind:{not:"NOTIFICATION"}},{sentAt:{not:null}}]}})).toBe(0);
  // Editing a source-verified line is a material change, even if its incomplete
  // status and the original immutable procurementEvidence snapshot stay the same.
  const sack=multi.row.items.find(i=>i.description==="Jute Sack")!;
  await updateEnquiryItemValues({itemId:sack.id,values:{quantity:120},confirm:false});
  const edited=await db.enquiry.findUniqueOrThrow({where:{id:multi.row.id}});
  expect(hasPassiveProductRouting(edited)).toBe(false);
  const saved=await db.enquiryItem.findUniqueOrThrow({where:{id:sack.id}});
  expect(saved.quantity).toBe(120);
  expect(JSON.parse(saved.extractedJson!).procurementEvidence.quantity).toBe(100);
  // Template/fastener product edits must also invalidate the old reason in the
  // same transaction as the edit; operational reasons must never be overwritten.
  await db.enquiry.update({where:{id:multi.row.id},data:{status:multi.row.status,reviewReason:multi.row.reviewReason}});
  expect(hasPassiveProductRouting(await db.enquiry.findUniqueOrThrow({where:{id:multi.row.id}}))).toBe(true);
  await updateManualItemFields({where:{id:sack.id},data:{quantity:121}});
  expect(hasPassiveProductRouting(await db.enquiry.findUniqueOrThrow({where:{id:multi.row.id}}))).toBe(false);
  await db.enquiry.update({where:{id:multi.row.id},data:{reviewReason:"independent transport error"}});
  await updateManualItemFields({where:{id:sack.id},data:{quantity:122}});
  expect((await db.enquiry.findUniqueOrThrow({where:{id:multi.row.id}})).reviewReason).toBe("independent transport error");
  expect((await getOwnerWorkQueue({limit:80})).items.some(i=>i.kind==="CUSTOMER_QUOTATION"&&i.dealKey.includes(multi.row.id))).toBe(true);
  // An existing paused/standing policy is not opt-in for the new disposition.
  // The old narrow one-set receipt still suppresses its established notification.
  await db.sourcingPolicy.updateMany({where:{organizationId:"org_mfbmt"},data:{commercialWorkflow:"LEGACY_STANDING"}});
  const legacy=await read(["Please quote the following items.","Description","Quantity","Unit","Shellac Bottle","101","PCS","Jute Sack","66","Kg","Thanks"].join("\n"),"LEGACY");
  expect(hasPassiveProductRouting(legacy.row)).toBe(false);
  expect(legacy.notices.some(n=>n.type==="ENQUIRY_REVIEW")).toBe(true);
  expect((await getOwnerWorkQueue({limit:80})).items.some(i=>i.kind==="ENQUIRY_REVIEW"&&i.dealKey.includes(legacy.row.id))).toBe(true);
  const oldSet=await read("DEAR TEAM,\nPLEASE GIVE US BEST PRICE FOR FOLLOWING ITEMS ASAP\nSS316 Screw, 6 x 20mm, with M6 Nut and M6 Washer - 50,000 set\n\nThanks & Regards","LEGACY-SET");
  expect(oldSet.row.items).toHaveLength(1);expect(oldSet.row.items[0]).toMatchObject({quantity:50000,unit:"set"});
  expect(hasPassiveProductRouting(oldSet.row)).toBe(false);
  expect(oldSet.notices.filter(n=>n.type==="ENQUIRY_REVIEW")).toEqual([]);
  expect((await db.sourcingPolicy.findFirstOrThrow()).pausedAt).toEqual(now);
 });
},90000);