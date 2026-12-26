import { createHmac, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { useExactMockOutboundRecipients } from "./exact-mocked-outbound-fixture";
import { rawDb } from "../src/lib/db";
import { runWithTenant } from "../src/lib/tenant";
import { setSettingJson } from "../src/lib/settings";
import { env } from "../src/lib/env";
import { POST } from "../src/app/api/webhooks/whatsapp/route";
import { sendWhatsAppText } from "../src/lib/intake/whatsapp";
import { processInboundMessage } from "../src/lib/workflow/enquiry";
import { completeJson } from "../src/lib/ai/provider";
import {
  explicitPriceRequest, parseAedFils, prepareCustomerPriceReply, PRICE_REPLY_SETTING, priceReplyReviewKey,
  sendCustomerPriceReply,
} from "../src/lib/pricing/customerPriceReply";
import { HISTORY_SETTING, reviewWhatsAppPriceMessage, storeWhatsAppPriceHistory } from "../src/lib/pricing/whatsAppHistory";

const fixture = vi.hoisted(() => ({ org: "", phoneId: "1230456007" }));
vi.mock("../src/lib/integrations/whatsapp", async (importOriginal) => ({
  ...await importOriginal<typeof import("../src/lib/integrations/whatsapp")>(),
  resolveWhatsAppOrganization: async (id: string) => id === fixture.phoneId ? fixture.org : null,
  getWhatsAppConnection: async () => ({ phoneNumberId: fixture.phoneId, connected: true, coexistence: false }),
}));
vi.mock("../src/lib/intake/whatsapp", async (importOriginal) => ({
  ...await importOriginal<typeof import("../src/lib/intake/whatsapp")>(),
  sendWhatsAppText: vi.fn(),
}));
vi.mock("../src/lib/ai/provider", async (importOriginal) => ({
  ...await importOriginal<typeof import("../src/lib/ai/provider")>(),
  completeJson: vi.fn(),
}));

const org = `price-${randomUUID()}`;
const otherOrg = `price-${randomUUID()}`;
const productName = "M12 × 50 mm A4-70 stainless-steel hex bolt";
const customerPhone = "12025550118";
const autoCustomerPhone = "12025550119";
const businessPhone = "12025550120";
const asOrg = <T,>(work: () => Promise<T>, organizationId = org) => runWithTenant({ organizationId, source: "test" }, work);

let productId: string;
let priceId: string;
let stockId: string;

beforeAll(async () => {
  fixture.org = org;
  await rawDb.organization.createMany({
    data: [org, otherOrg].map((id) => ({ id, slug: id, name: "Price reply fixture", country: "AE" })),
  });
  const product = await rawDb.product.create({
    data: { organizationId: org, sku: "BOLT-M12", name: productName, category: "Fasteners", unit: "pcs" },
  });
  const location = await rawDb.inventoryLocation.create({ data: { organizationId: org, code: "MAIN", name: "Main" } });
  const stock = await rawDb.inventoryStock.create({
    data: { organizationId: org, productId: product.id, locationId: location.id, quantityOnHand: 520, quantityReserved: 20 },
  });
  const price = await rawDb.approvedSellingPrice.create({
    data: {
      organizationId: org, productId: product.id, unit: "pcs", amountFils: 230, taxTreatment: "EXCLUDED",
      validUntil: new Date(Date.now() + 86_400_000), quantityLimit: 500, autoReply: true, approvedById: "fixture-owner",
    },
  });
  productId = product.id;
  priceId = price.id;
  stockId = stock.id;
});

afterAll(async () => {
  await rawDb.organization.deleteMany({ where: { id: { in: [org, otherOrg] } } });
});

async function makeRequest(options: { body?: string; minutesAgo?: number; eligible?: boolean; from?: string } = {}) {
  const conversation = await rawDb.conversation.create({
    data: { organizationId: org, channel: "WHATSAPP", externalId: randomUUID() },
  });
  const enquiry = await rawDb.enquiry.create({
    data: { organizationId: org, conversationId: conversation.id, publicRef: randomUUID(), channel: "WHATSAPP", rawText: options.body ?? "Price for 500 x BOLT-M12" },
  });
  const message = await rawDb.message.create({
    data: {
      organizationId: org, conversationId: conversation.id, enquiryId: enquiry.id, channel: "WHATSAPP",
      externalMessageId: randomUUID(), fromAddress: options.from ?? customerPhone, toPhoneNumberId: fixture.phoneId,
      classification: "RFQ", body: enquiry.rawText, receivedAt: new Date(Date.now() - (options.minutesAgo ?? 1) * 60_000),
      rawMeta: JSON.stringify({ whatsappPriceEligible: options.eligible ?? true }),
    },
  });
  return { enquiry, message, conversation };
}

describe("approved WhatsApp pricing", () => {
  useExactMockOutboundRecipients(customerPhone, autoCustomerPhone);
  it("recognizes unambiguous requests and handles currency without floating-point input parsing", () => {
    expect(explicitPriceRequest(`Price for 500 pieces of ${productName}?`)).toEqual({ quantity: 500, unit: "pcs", product: productName });
    expect(explicitPriceRequest("Spec M12 × 50 mm; please quote 500")).toBeNull();
    expect(explicitPriceRequest("Price for 500 x BOLT-M12\nand 10 hammers")).toBeNull();
    expect(parseAedFils("2.30")).toBe(230);
    expect(parseAedFils("2.301")).toBeNull();
  });

  it("stores signed Coexistence history as review evidence only and deduplicates repeats", async () => {
    await asOrg(() => setSettingJson(HISTORY_SETTING, true));
    const externalMessageId = randomUUID();
    const raw = JSON.stringify({ entry: [{ changes: [{ field: "history", value: {
      metadata: { phone_number_id: fixture.phoneId, display_phone_number: businessPhone },
      messages: [{ id: externalMessageId, from: customerPhone, type: "text", text: { body: "Price for 20 x BOLT-M12?" } }],
      history: [{ threads: [{ id: customerPhone, messages: [
        { from: businessPhone, id: externalMessageId, type: "text", text: { body: "BOLT-M12 AED 2.30 each." }, timestamp: Math.floor(Date.now() / 1000) - 600 },
      ] }] }],
    } }] }] });
    const signature = "sha256=" + createHmac("sha256", env.META_APP_SECRET).update(raw).digest("hex");
    const submit = () => POST(new Request("http://localhost/api/webhooks/whatsapp", {
      method: "POST", headers: { "x-hub-signature-256": signature }, body: raw,
    }));
    expect((await submit()).status).toBe(200);
    expect((await submit()).status).toBe(200);
    const row = await rawDb.whatsAppPriceMessage.findMany({ where: { organizationId: org, externalMessageId } });
    expect(row).toHaveLength(1);
    expect(row[0]).toMatchObject({ origin: "HISTORY", direction: "OUTBOUND", reviewStatus: "UNREVIEWED" });
    expect(await rawDb.message.count({ where: { organizationId: org, externalMessageId } })).toBe(0);
    expect(await rawDb.customerPriceReply.count({ where: { organizationId: org } })).toBe(0);
    const oldPrice = { product: "BOLT-M12", currency: "AED", unit: "pcs", quantity: null, basis: "UNIT_PRICE" };
    vi.mocked(completeJson).mockResolvedValue({
      ok: true,
      data: { prices: [
        { ...oldPrice, priceText: "2.30", quote: "AED 2.30 each." },
        { ...oldPrice, priceText: "1.00", quote: "AED 1.00 each." },
      ] },
    });
    expect(await asOrg(() => reviewWhatsAppPriceMessage(row[0].id))).toBe(true);
    const reviewed = await rawDb.whatsAppPriceMessage.findUniqueOrThrow({ where: { id: row[0].id } });
    expect(JSON.parse(reviewed.observationsJson)).toEqual([{ ...oldPrice, priceText: "2.30", quote: "AED 2.30 each." }]);
    expect(await rawDb.approvedSellingPrice.count({ where: { organizationId: org } })).toBe(1);
    expect(sendWhatsAppText).not.toHaveBeenCalled();
  });

  it("prepares the requested message exactly and sends it once only after review", async () => {
    vi.mocked(sendWhatsAppText).mockResolvedValue({ ok: true, messageId: "fixture-reply-1", detail: "accepted" });
    await asOrg(() => setSettingJson(PRICE_REPLY_SETTING, "DRAFT"));
    const { enquiry, conversation, message } = await makeRequest();
    const id = await asOrg(() => prepareCustomerPriceReply(enquiry.id));
    expect(await asOrg(() => prepareCustomerPriceReply(enquiry.id))).toBe(id);
    const draft = await rawDb.customerPriceReply.findUniqueOrThrow({ where: { id: id! } });
    expect(draft.productId).toBe(productId);
    expect(draft.body).toContain(`We have identified the requested ${productName}.\n\n- Quantity: 500 pieces\n- Unit price: AED 2.30\n- Total: AED 1,150`);
    expect(draft.body).toContain("Would you like us to prepare a formal quotation?");
    expect((await asOrg(() => sendCustomerPriceReply(draft.id, null))).ok).toBe(false);
    expect((await asOrg(() => sendCustomerPriceReply(draft.id, priceReplyReviewKey(draft)), otherOrg)).ok).toBe(false);
    const send = () => asOrg(() => sendCustomerPriceReply(draft.id, priceReplyReviewKey(draft)));
    await Promise.all([send(), send()]);
    expect(sendWhatsAppText).toHaveBeenCalledTimes(1);
    expect(sendWhatsAppText).toHaveBeenCalledWith(customerPhone, draft.body, {
      expectedPhoneNumberId: fixture.phoneId, replyToMessageId: message.externalMessageId,
    });
    const followUp = await rawDb.message.create({
      data: {
        organizationId: org, channel: "WHATSAPP", externalMessageId: randomUUID(), conversationId: conversation.id,
        fromAddress: customerPhone, toPhoneNumberId: fixture.phoneId, body: "Yes, please!",
        receivedAt: new Date(),
        rawMeta: JSON.stringify({ whatsappPriceEligible: true, whatsappReplyToId: "fixture-reply-1" }),
      },
    });
    const record = () => asOrg(() => processInboundMessage(followUp.id));
    const enquiriesBefore=await rawDb.enquiry.count({where:{organizationId:org}}),quotesBefore=await rawDb.customerQuotation.count({where:{organizationId:org}});
    expect((await record()).outcome).toBe("agent_policy_held");
    expect((await record()).outcome).toBe("agent_policy_held");
    const retained=await rawDb.message.findUniqueOrThrow({where:{id:followUp.id}});
    expect(retained).toMatchObject({organizationId:org,enquiryId:null,body:followUp.body,rawMeta:followUp.rawMeta,processingStatus:"NEEDS_REVIEW"});
    expect(await rawDb.enquiry.count({where:{organizationId:org}})).toBe(enquiriesBefore);
    expect(await rawDb.customerQuotation.count({where:{organizationId:org}})).toBe(quotesBefore);
    expect(await rawDb.notification.count({ where: { organizationId: org, type: "PRICE_REPLY_QUOTATION_REQUEST" } })).toBe(0);
    expect(sendWhatsAppText).toHaveBeenCalledTimes(1);
  });

  it("withholds expired, excess-quantity, changed-price, and staff-answered requests", async () => {
    const tooOld = await makeRequest({ minutesAgo: 24 * 60 + 2 });
    const tooMany = await makeRequest({ body: "Price for 501 x BOLT-M12" });
    const historyLike = await makeRequest({ eligible: false });
    for (const request of [tooOld, tooMany, historyLike]) {
      expect(await asOrg(() => prepareCustomerPriceReply(request.enquiry.id))).toBeNull();
    }
    const request = await makeRequest();
    const id = await asOrg(() => prepareCustomerPriceReply(request.enquiry.id));
    const draft = await rawDb.customerPriceReply.findUniqueOrThrow({ where: { id: id! } });
    await rawDb.approvedSellingPrice.update({ where: { id: priceId }, data: { amountFils: 250 } });
    expect((await asOrg(() => sendCustomerPriceReply(draft.id, priceReplyReviewKey(draft)))).ok).toBe(false);
    await rawDb.approvedSellingPrice.update({ where: { id: priceId }, data: { amountFils: 230 } });
    await asOrg(() => prepareCustomerPriceReply(request.enquiry.id, true));
    const refreshed = await rawDb.customerPriceReply.findUniqueOrThrow({ where: { id: id! } });
    await asOrg(() => storeWhatsAppPriceHistory([{
      businessPhoneId: fixture.phoneId, peer: customerPhone, externalMessageId: randomUUID(), origin: "APP_ECHO",
      direction: "OUTBOUND", body: null, occurredAt: new Date(),
    }]));
    expect(await asOrg(() => sendCustomerPriceReply(refreshed.id, priceReplyReviewKey(refreshed)))).toMatchObject({ ok: false, detail: expect.stringContaining("staff") });
    await rawDb.inventoryStock.update({ where: { id: stockId }, data: { quantityReserved: 21 } });
    const shortage = await makeRequest();
    expect(await asOrg(() => prepareCustomerPriceReply(shortage.enquiry.id))).toBeNull();
    await rawDb.inventoryStock.update({ where: { id: stockId }, data: { quantityReserved: 20 } });
    expect(sendWhatsAppText).toHaveBeenCalledTimes(1);
  });

  it("queues only opt-in auto replies and never retries an uncertain delivery automatically", async () => {
    const body = `Price for 20 pieces of ${productName.replace("×", "x")}?`;
    const recent = await makeRequest({ body, minutesAgo: 2, from: autoCustomerPhone });
    await asOrg(() => setSettingJson(PRICE_REPLY_SETTING, "OFF"));
    expect(await asOrg(() => prepareCustomerPriceReply(recent.enquiry.id))).toBeNull();
    await asOrg(() => setSettingJson(PRICE_REPLY_SETTING, "AUTO"));
    const id = await asOrg(() => prepareCustomerPriceReply(recent.enquiry.id));
    const job = await rawDb.backgroundJob.findFirstOrThrow({ where: { organizationId: org, idempotencyKey: `whatsapp-price:${id}` } });
    expect(job.runAfter.getTime()).toBeGreaterThan(Date.now());
    vi.mocked(sendWhatsAppText).mockClear();
    vi.mocked(sendWhatsAppText).mockResolvedValue({ ok: false, uncertain: true, detail: "timeout" });
    const auto = () => asOrg(() => sendCustomerPriceReply(id!, null));
    await auto();
    await auto();
    expect(sendWhatsAppText).toHaveBeenCalledTimes(1);
    const draft = await rawDb.customerPriceReply.findUniqueOrThrow({ where: { id: id! } });
    expect(draft.status).toBe("NEEDS_RECONCILIATION");
  });
});
