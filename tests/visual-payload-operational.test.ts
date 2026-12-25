import {expect,it,vi} from "vitest";
import {randomUUID} from "node:crypto";
import sharp from "sharp";
import {db} from "../src/lib/db";
import {runWithTenant} from "../src/lib/tenant";
import {env} from "../src/lib/env";
import {ingestInboundMessage} from "../src/lib/workflow/enquiry";
import {runNextJob} from "../src/lib/workflow/process";
import {getOwnerWorkQueue} from "../src/lib/workflow/ownerWorkQueue";
import {hasPassiveImageIntake} from "../src/lib/workflow/passiveImageIntake";

const faults=vi.hoisted(()=>({jpegAttempts:0,provider:vi.fn(async()=>{throw Error("No provider use in an image preparation test");})}));
vi.mock("sharp",async(load)=>{
 const {default:real}=await load<{default:typeof import("sharp")}>();
 return {default:(...args:Parameters<typeof real>)=>{
  const image=real(...args);
  // Keep genuine original decoding and lossless PNG normalization. Only
  // fail the subsequent JPEG encodes used to prepare the vision payload.
  image.jpeg=()=>{faults.jpegAttempts++;throw Error("Synthetic JPEG encoder error");};
  return image;
 }};
});
vi.mock("../src/lib/ai/provider",async(load)=>({...await load<typeof import("../src/lib/ai/provider")>(),
  aiStatus:()=>({configured:true,provider:"test",model:"fixture-vision"}), completeJson:faults.provider}));

it("keeps a configured vision payload failure visible as operational, not quiet reader unavailability",async()=>{
 const saved={provider:env.AI_PROVIDER,key:env.AI_API_KEY,vision:env.AI_VISION_MODEL,ocr:env.OCR_PROVIDER};
 const fetch=vi.spyOn(globalThis,"fetch").mockImplementation(async()=>{throw Error("No network use in this test");});
 try{
  env.AI_PROVIDER="test";env.AI_API_KEY="not-a-real-key";env.AI_VISION_MODEL="fixture-vision";env.OCR_PROVIDER="none";
  await runWithTenant({organizationId:"org_mfbmt",source:"test"},async()=>{
   const id=randomUUID(),buyer=id+"@example.invalid";
   const organizationId="org_mfbmt";
   const png=await sharp({create:{width:480,height:240,channels:3,background:"#fff"}}).png().toBuffer();
   await db.contact.create({data:{email:buyer,kind:"CUSTOMER"}});
   await db.sourcingPolicy.create({data:{organizationId,pausedAt:new Date(),outreachEnabled:false,commercialWorkflow:"OWNER_APPROVAL"}});
   const {messageId}=await ingestInboundMessage({channel:"EMAIL",externalMessageId:id,from:buyer,subject:"RFQ",
     body:"Dear team,\nPlease send quote.",attachments:[{filename:"image001.png",buffer:png}]});
   expect(await runNextJob("fixture-image-payload",{organizationId,types:["INGEST_MESSAGE"]})).toMatchObject({outcome:"completed"});
   expect(await runNextJob("fixture-image-payload",{organizationId,types:["EXTRACT_ENQUIRY"]})).toMatchObject({outcome:"completed"});
   const mail=await db.message.findUniqueOrThrow({where:{id:messageId}});
   expect(mail).toMatchObject({classification:"RFQ",processingStatus:"NEEDS_REVIEW"});
   const enquiry=await db.enquiry.findUniqueOrThrow({where:{id:mail.enquiryId!},include:{attachments:true,items:true}});
   expect(faults.jpegAttempts).toBeGreaterThanOrEqual(2);
   expect(enquiry.attachments).toHaveLength(1);
   expect(JSON.parse(enquiry.attachments[0].metadataJson??"{}")).toMatchObject({width:480,height:240,frameCount:1,imageReaderState:"VISION_PAYLOAD_UNAVAILABLE"});
   expect(enquiry.items).toHaveLength(0);
   expect(hasPassiveImageIntake(enquiry,enquiry.items.length)).toBe(false);
   expect(enquiry.reviewReason).toContain("could not prepare an original attachment for the configured image reader");
   expect((await getOwnerWorkQueue()).items.some(item=>item.kind==="ENQUIRY_REVIEW"&&item.dealKey.includes(enquiry.id))).toBe(true);
   expect(await db.outboundMessage.count()).toBe(0);
   expect(await db.sourcingMessage.count()).toBe(0);
   expect(await db.backgroundJob.count({where:{type:"SOURCING_ENQUIRY"}})).toBe(0);
  });
  expect(faults.provider).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
 } finally {
  env.AI_PROVIDER=saved.provider;env.AI_API_KEY=saved.key;env.AI_VISION_MODEL=saved.vision;env.OCR_PROVIDER=saved.ocr;
  fetch.mockRestore();
 }
},90000);
