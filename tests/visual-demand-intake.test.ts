
import { beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import sharp from "sharp";
import { classifyProcurementPacket } from "../src/lib/intake/procurementPacket";
import { ingestInboundMessage, processInboundMessage, extractEnquiryById } from "../src/lib/workflow/enquiry";
import { discoverEnquiryLines } from "../src/lib/unattended/discovery";
import { db } from "../src/lib/db";
import { env } from "../src/lib/env";

const completeJson = vi.hoisted(() => vi.fn());
vi.mock("../src/lib/ai/provider", async (original) => ({
  ...await original<typeof import("../src/lib/ai/provider")>(),
  aiStatus: () => ({ configured: true, provider: "test", model: "test-vision" }),
  completeJson,
}));

const body = "Hello, please quote the items listed in the attached image.";
const fixtureImage = "data:image/png;base64,AAAA";
const visualCalls = () => completeJson.mock.calls.filter(([arg]) => arg.images?.length);

beforeEach(() => {
  env.AI_PROVIDER = "test";
  env.AI_API_KEY = "not-real"; env.AI_VISION_MODEL = "first-test-reader"; env.AI_VISION_VERIFIER_MODEL = "";
  env.AI_FOR_UNKNOWN_SENDERS = "false";
  completeJson.mockReset();
  completeJson.mockImplementation(async (request) => request.images?.length ? {
    ok: true,
    data: { rowCountSeen: 1, rows: [
      { rowIndex: 1, description: "THREADED ROD NT33008 8 MM 3 METER LENGTH", quantity: 1600, unsure: false, unsureReason: null },
    ], unreadableParts: [], notes: null },
  } : { ok: false, error: "Test deliberately uses rules for email intent" });
});

const makeDocument = (filename: string, width = 850, height = 500) => ({
  filename, kind: "image" as const, text: "", images: [fixtureImage], metadata: { width, height },
});

async function intake(customer: boolean, filename = "rfq-photo.png", mailBody = body) {
  const key = randomUUID();
  const from = "buyer-" + key + "@example.invalid";
  if (customer) await db.contact.create({ data: { email: from, kind: "CUSTOMER" } });
  const buffer = await sharp({ create: { width: 850, height: 500, channels: 3, background: "#fff" } }).png().toBuffer();
  const pending = await ingestInboundMessage({
    channel: "EMAIL", externalMessageId: key, from, subject: "RFQ", body: mailBody,
    attachments: [{ filename, buffer }],
  });
  const result = await processInboundMessage(pending.messageId);
  expect(result.enquiryId).toBeTruthy();
  return result.enquiryId!;
}

describe("visual-only RFQ intake", () => {
  it("routes an explicitly requested schedule and not logos, reference files, or quoted history", () => {
    const photo = makeDocument("rfq-photo.png");
    const logo = makeDocument("company-logo.png");
    const tiny = makeDocument("image001.png", 80, 40);
    const catalogue = makeDocument("catalogue.png");
    const email = { id: "test", subject: "RFQ", body };
    const packet = classifyProcurementPacket([photo, logo, tiny, catalogue], email);
    expect(packet.demandDocuments).toEqual([photo]);
    expect(packet.visionReviewDocuments).toEqual([photo]);
    expect(packet.issues.some(x=>x.includes(photo.filename))).toBe(true);
    expect(classifyProcurementPacket([photo], { id: "test", body: "Thanks for your message.\n> " + body }).visionReviewDocuments).toHaveLength(0);
  });

  it("runs real image attachment intake and keeps vision-only lines out of unattended sourcing", async () => {
    if (!(await db.sourcingPolicy.findFirst())) await db.sourcingPolicy.create({data:{organizationId:"org_mfbmt",outreachEnabled:true}});
    const enquiryId = await intake(true);
    const initial = await extractEnquiryById(enquiryId, {forceDocumentProcessing:true});
    expect(visualCalls()).toHaveLength(1);
    expect(initial).toMatchObject({items:1, requiresReview:true});
    const line = await db.enquiryItem.findFirstOrThrow({where:{enquiryId}});
    expect(line).toMatchObject({quantity:1600, reviewStatus:"NEEDS_REVIEW"});
    expect(line.sourceRef).toMatch(/^rfq-photo\.png image row 1$/i);
    expect(line.extractedJson).toContain("governor_visual_source_needs_review");
    expect(await db.backgroundJob.count({where:{type:"SOURCING_ENQUIRY",payloadJson:{contains:enquiryId}}})).toBe(0);
    const discovery = await discoverEnquiryLines(enquiryId);
    expect(discovery.lines[0]).toMatchObject({action:"CLARIFY",reason:expect.stringMatching(/original image/i)});
    expect(await db.outboundMessage.count()).toBe(0);
  });

  it.each([false,true])("requires an independent matching read before marking a visual enquiry ready (mismatch=%s)", async (mismatch) => {
    env.AI_VISION_VERIFIER_MODEL = "second-test-reader";
    completeJson.mockImplementation(async (request) => {
      if (!request.images?.length) return {ok:false,error:"Use rules for email intent"};
      const quantity=mismatch && request.model==="second-test-reader" ? 48 : 46;
      return {ok:true,data:{rowCountSeen:1,rows:[{
        rowIndex:1,role:"REQUEST",description:"M12 x 50 Hex Bolt DIN 933 A2-70",
        rowText:"1 | M12 x 50 Hex Bolt DIN 933 A2-70 | " + quantity + " PCS",
        quantity, attributes:{unit:{value:"PCS",evidence:"PCS"}},unsure:false,
      }],unreadableParts:[],notes:null}};
    });
    const enquiryId=await intake(true, mismatch ? "rfq-conflicting.png" : "rfq-automatic.png", "Hello, please quote your best price.");
    const result=await extractEnquiryById(enquiryId,{forceDocumentProcessing:true});
    expect(visualCalls().map(([req])=>req.model)).toEqual(["first-test-reader","second-test-reader"]);
    expect(visualCalls()[1][0].user).toContain("<ocr_text>(none)</ocr_text>");
    expect(result).toMatchObject({items:1,requiresReview:mismatch});
    const current=await db.enquiry.findUniqueOrThrow({where:{id:enquiryId}});
    expect(current.status).toBe(mismatch ? "NEEDS_REVIEW" : "READY");
    const line=await db.enquiryItem.findFirstOrThrow({where:{enquiryId}});
    expect(line.quantity).toBe(46);
    expect(line.reviewStatus).toBe(mismatch ? "NEEDS_REVIEW" : "PENDING");
    expect(await db.backgroundJob.count({where:{type:"SOURCING_ENQUIRY",payloadJson:{contains:enquiryId}}})).toBe(0);
    expect(await db.outboundMessage.count()).toBe(0);
  });

  it("does not send first-time sender pixels to AI even on forced extraction", async () => {
    const enquiryId = await intake(false);
    const first = await extractEnquiryById(enquiryId);
    const retry = await extractEnquiryById(enquiryId, {forceDocumentProcessing:true});
    expect(visualCalls()).toHaveLength(0);
    expect(first).toMatchObject({items:0, requiresReview:true});
    expect(retry).toMatchObject({items:0, requiresReview:true});
    const enquiry = await db.enquiry.findUniqueOrThrow({ where: {id:enquiryId} });
    expect(enquiry.reviewReason).toMatch(/not a confirmed contact/i);
  });

  it("does not create a line if the model cannot read the image", async () => {
    completeJson.mockResolvedValue({ok:false,error:"Test provider unavailable"});
    const enquiryId = await intake(true, "unavailable-photo.png");
    const result = await extractEnquiryById(enquiryId,{forceDocumentProcessing:true});
    expect(visualCalls().length).toBeGreaterThan(0);
    expect(result).toMatchObject({items:0,requiresReview:true});
    expect(await db.enquiryItem.count({where:{enquiryId}})).toBe(0);
  });
});

