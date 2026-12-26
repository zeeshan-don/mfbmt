import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { db } from "../src/lib/db";
import { POST as whatsappPOST, GET as whatsappGET } from "../src/app/api/webhooks/whatsapp/route";
import { hmacSignature } from "../src/lib/crypto";

import {processInboundMessage} from "../src/lib/workflow/enquiry";




import {authorizedNativeWhatsAppFixture,recordingNativeWaPlanner} from "./fixtures/nativeWaRecording";


const APP_SECRET = "test-app-secret";
const PHONE_ID = "100000000000761";

function whatsappPayload(input: { id: string; from: string; body: string; toPhoneNumberId?: string }) {
  return {
    object: "whatsapp_business_account",
    entry: [
      {
        id: "WABA-E2E",
        changes: [
          {
            field: "messages",
            value: {
              messaging_product: "whatsapp",
              metadata: { display_phone_number: "971500000000", phone_number_id: input.toPhoneNumberId ?? PHONE_ID },
              messages: [
                {
                  from: input.from,
                  id: input.id,
                  timestamp: String(Math.floor(Date.now() / 1000)),
                  type: "text",
                  text: { body: input.body },
                },
              ],
            },
          },
        ],
      },
    ],
  };
}

async function deliver(payload: unknown, options: { badSignature?: boolean; path?: string } = {}) {
  const raw = JSON.stringify(payload);
  const signature = options.badSignature ? hmacSignature("wrong-secret", raw) : hmacSignature(APP_SECRET, raw);
  const request = new Request(`http://localhost:3000/api/webhooks/whatsapp${options.path ?? ""}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-hub-signature-256": signature },
    body: raw,
  });
  return whatsappPOST(request);
}

async function resetDatabase() {
  await db.webhookEvent.deleteMany();
  await db.customerQuotationItem.deleteMany();
  await db.customerQuotation.deleteMany();
  await db.approval.deleteMany();
  await db.supplierOffer.deleteMany();
  await db.supplierQuoteItem.deleteMany();
  await db.supplierQuote.deleteMany();
  await db.enquiryItem.deleteMany();
  await db.enquiry.deleteMany();
  await db.attachment.deleteMany();
  await db.message.deleteMany();
  await db.conversation.deleteMany();
  await db.contact.deleteMany();
  await db.excludedContact.deleteMany();
  await db.backgroundJob.deleteMany();
  await db.auditLog.deleteMany();
  await db.notification.deleteMany();
  await db.inventoryMovement.deleteMany();
  await db.inventoryStock.deleteMany();
  await db.inventoryLocation.deleteMany();
  await db.materialEquivalence.deleteMany();
  await db.product.deleteMany();
  await db.supplierProduct.deleteMany();
  await db.supplier.deleteMany();
  await db.pricingRule.deleteMany();
  // Organizations are provisioned by the migration and never deleted by tests:
  // deleting them would cascade every tenant and destroy the isolation fixtures.
  await db.session.deleteMany();
  await db.user.deleteMany();
  await db.integration.deleteMany();
  await db.appSetting.deleteMany({where:{key:"procurement.agent.v1"}});
}

async function seedBasics() {
  await db.organization.update({
    where: { id: "org_mfbmt" },
    data: {
      name: "Test Trading LLC",
      defaultCurrency: "AED",
      taxEnabled: true,
      taxRatePct: 5,
      taxLabel: "VAT",
      quotationValidityDays: 14,
      inventoryMode: "STOCK_FIRST",
    },
  });
  // The webhook routes by the receiving WhatsApp Phone Number ID, so this
  // tenant must own a connected WhatsApp integration for the fixture number.
  const { ensureIntegrations, saveIntegration } = await import("../src/lib/integrations/store");
  await ensureIntegrations();
  await saveIntegration({
    key: "WHATSAPP",
    status: "CONNECTED",
    accountLabel: "E2E test number",
    secrets: { ACCESS_TOKEN: "e2e-token", WABA_ID: "WABA-E2E", PHONE_NUMBER_ID: PHONE_ID },
  });
  await db.pricingRule.create({
    data: { scope: "GLOBAL", category: null, type: "PERCENT_MARKUP", value: 20, priority: 100, isActive: true },
  });
  const location = await db.inventoryLocation.create({ data: { code: "E2E", name: "Test store" } });
  const product = await db.product.create({
    data: {
      sku: "E2E-ELB-316-1",
      name: "Stainless Steel Elbow 90° 1 inch SS316",
      category: "Pipe Fittings",
      size: "1 inch",
      material: "SS316",
      unit: "pcs",
    },
  });
  await db.inventoryStock.create({
    data: { productId: product.id, locationId: location.id, quantityOnHand: 6, quantityReserved: 0, lastUpdatedAt: new Date() },
  });
  return { product, location };
}

beforeEach(async () => {
  await resetDatabase();
});

afterAll(async () => {
  await db.$disconnect();
});

describe("end-to-end procurement workflow", () => {
  it("verifies the Meta webhook challenge and rejects an unsigned delivery", async () => {
    const verified = await whatsappGET(
      new Request(
        "http://localhost:3000/api/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=test-verify-token&hub.challenge=challenge-123",
      ),
    );
    expect(verified.status).toBe(200);
    expect(await verified.text()).toBe("challenge-123");

    const forged = await deliver(whatsappPayload({ id: "wamid.forged", from: "971500000301", body: "quote please" }), {
      badSignature: true,
    });
    expect(forged.status).toBe(401);
    expect(await db.message.count()).toBe(0);
  });

  it("runs a fresh signed first-contact WhatsApp inline RFQ through native source proof and exact partial inventory",async()=>{
    await seedBasics();await authorizedNativeWhatsAppFixture("org_mfbmt",PHONE_ID);
    const body="Please quote 20 pcs SS316 elbow, 1 inch.";
    const externalId="wamid."+randomUUID(),payload=whatsappPayload({id:externalId,from:"971500000301",body});
    expect((await deliver(payload)).status).toBe(200);expect((await deliver(payload)).status).toBe(200);
    const message=await db.message.findFirstOrThrow({where:{externalMessageId:externalId}});
    expect(await db.message.count({where:{externalMessageId:externalId}})).toBe(1);
    expect(await db.webhookEvent.count({where:{externalId}})).toBe(1);
    const opened=await processInboundMessage(message.id);expect(opened.outcome).toBe("neutral_case_created");
    const id=opened.enquiryId!;
    const planner=recordingNativeWaPlanner(new Map([[body,{body,disposition:"DEMAND",rows:[{sourceLine:1,description:"SS316 elbow, 1 inch",quantityText:"20",unitText:"pcs"}]}]]));
    try{
      await planner.run("org_mfbmt");
      const enquiry=await db.enquiry.findUniqueOrThrow({where:{id}});expect(enquiry.classification).toBe("RFQ");
      const rows=await db.enquiryItem.findMany({where:{enquiryId:id}});expect(rows,JSON.stringify(planner.trace)).toHaveLength(1);
      expect(rows[0]).toMatchObject({description:"SS316 elbow, 1 inch",quantity:20,unit:"pcs",material:"SS316",inventoryStatus:"PARTIAL",quantityFromStock:6,quantityToSource:14});
      expect(rows[0].size).toContain("1");expect(JSON.parse(rows[0].extractedJson!).inlineRequestProof).toMatchObject({rawText:body,quantityText:"20",unitText:"pcs"});
      expect(planner.trace.map(x=>x.tool)).toEqual(expect.arrayContaining(["request_read_request","request_record_case_disposition","request_save_extracted_demand","request_get_inventory_coverage"]));
      expect(await processInboundMessage(message.id)).toEqual({outcome:"enquiry_exists",enquiryId:id});
      expect(await db.enquiryItem.count({where:{enquiryId:id}})).toBe(1);
      expect(await db.outboundMessage.count({where:{relatedId:id}})).toBe(0);
    }finally{planner.restore();}
  });

  // This deliberately exercises the historically classified case's manual commercial
  // continuation, rather than reassigning a fresh native-owned case to another processor.
  

  it("never stores, classifies or queues an excluded family message", async () => {
    await seedBasics();
    await db.excludedContact.create({
      data: { identifier: "+971500000099", category: "FAMILY", label: "Brother" },
    });

    const externalId = `wamid.${randomUUID()}`;
    const response = await deliver(
      whatsappPayload({ id: externalId, from: "971500000099", body: "Happy birthday, dinner at 8?" }),
    );
    expect(response.status).toBe(200);

    const message = await db.message.findFirst({ where: { externalMessageId: externalId } });
    expect(message?.processingStatus).toBe("IGNORED");
    expect(message?.body ?? "").toBe("");
    expect(message?.subject).toBeNull();
    expect(await db.attachment.count({ where: { messageId: message!.id } })).toBe(0);
    expect(await db.enquiry.count()).toBe(0);
    expect(await db.backgroundJob.count()).toBe(0);
  });

  it("classifies non-demand from a freshly authorized unknown sender without searching suppliers", async () => {
    await seedBasics();await authorizedNativeWhatsAppFixture("org_mfbmt",PHONE_ID);
    const externalId = `wamid.${randomUUID()}`;
    const response = await deliver(
      whatsappPayload({ id: externalId, from: "971500000777", body: "Bro, are we still meeting tomorrow at the cafe?" }),
    );
    expect(response.status).toBe(200);

    const message = await db.message.findFirst({ where: { externalMessageId: externalId } });
    const accepted=await processInboundMessage(message!.id);expect(accepted.outcome).toBe("neutral_case_created");
    const body="Bro, are we still meeting tomorrow at the cafe?",planner=recordingNativeWaPlanner(new Map([[body,{body,disposition:"NON_DEMAND"}]]));
    try{await planner.run("org_mfbmt");}finally{planner.restore();}
    const reloaded = await db.message.findFirst({ where: { externalMessageId: externalId } });
    expect(reloaded?.classification).toBe("BUSINESS_OTHER");
    const enquiry = await db.enquiry.findUniqueOrThrow({where:{id:accepted.enquiryId!}});
    expect(enquiry).toMatchObject({status:"IGNORED",requiresReview:false});
    expect(await db.enquiryItem.count({where:{enquiryId:enquiry.id}})).toBe(0);
    expect(await db.backgroundJob.count({ where: { type: "RUN_SOURCING" } })).toBe(0);
    expect(await db.customerQuotation.count()).toBe(0);
  });
});
