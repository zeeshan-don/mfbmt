import { randomUUID } from "node:crypto";
import { afterAll, expect, it, vi } from "vitest";
import { db, rawDb } from "../src/lib/db";
import { sendEmail } from "../src/lib/email/send";
import { runWithTenant } from "../src/lib/tenant";
import { createNegotiationCounteroffer } from "../src/lib/workflow/negotiations";
import { createDraftSupplierQuoteRequest, sendSupplierQuoteRequest } from "../src/lib/workflow/supplierQuotes";
import { ingestSupplierReply } from "../src/lib/workflow/supplierReply";

const governor = vi.hoisted(() => ({
  enabled: vi.fn().mockReturnValue(false),
  review: vi.fn(),
}));
vi.mock("../src/lib/ai/governor", () => ({
  governorEnabled: governor.enabled,
  reviewWithGovernor: governor.review,
}));

vi.mock("../src/lib/email/send", () => ({
  activeEmailProvider: vi.fn().mockResolvedValue("microsoft365"),
  sendEmail: vi.fn().mockResolvedValue({ ok: true }),
}));

const organizationId = "org_mfbmt";
const run = randomUUID();
const email = `outlook-test-${run}@supplier.example`;
const description = "Ball valve 2 inch SS316 Class 150";
const threadId = `outlook-conversation-${run}`;
const supplierMessageId = `<outlook-quote-${run}@supplier.example>`;
const publicRef = `ENQ-OUTLOOK-${run.slice(0, 8).toUpperCase()}`;
const supplierDeliveries = () => vi.mocked(sendEmail).mock.calls.filter(([message]) => message.to === email);

afterAll(async () => {
  await runWithTenant({ organizationId, source: "test" }, async () => {
    const enquiry = await db.enquiry.findUnique({ where: { organizationId_publicRef: { organizationId, publicRef } } });
    const supplier = await db.supplier.findFirst({ where: { email } });
    await rawDb.outboundMessage.deleteMany({ where: { organizationId, recipient: email } });
    await db.supplierEmailReply.deleteMany({ where: { fromAddress: email } });
    if (enquiry) {
      await db.procurementEmailMessage.deleteMany({ where: { enquiryId: enquiry.id } });
      await db.approval.deleteMany({ where: { enquiryId: enquiry.id } });
      await db.supplierQuote.deleteMany({ where: { enquiryItem: { enquiryId: enquiry.id } } });
      await db.enquiry.delete({ where: { id: enquiry.id } });
    }
    if (supplier) await db.supplier.delete({ where: { id: supplier.id } });
  });
  await rawDb.$disconnect();
});

it("sends an approved Outlook counteroffer anchored to the verified supplier reply", async () => {
  await runWithTenant({ organizationId, source: "test" }, async () => {
    const supplier = await db.supplier.create({
      data: { name: "Outlook pilot supplier", email, status: "ACTIVE", identityStatus: "VERIFIED" },
    });
    const enquiry = await db.enquiry.create({
      data: { publicRef, channel: "MANUAL", rawText: description, customerName: "Outlook pilot buyer", currency: "AED", status: "SOURCING" },
    });
    const item = await db.enquiryItem.create({
      data: {
        enquiryId: enquiry.id, description, category: "Valves", size: "2 inch", material: "SS316",
        pressureRating: "Class 150", quantity: 10, unit: "pcs", quantityToSource: 10,
        missingFields: "[]", reviewStatus: "CONFIRMED",
      },
    });
    const draft = await createDraftSupplierQuoteRequest({ supplierId: supplier.id, enquiryItemId: item.id, userId: "system", actorLabel: "Test" });
    if (!draft.ok) throw new Error(draft.error);
    await db.approval.create({
      data: { enquiryId: enquiry.id, type: "SUPPLIER_QUOTE_SEND", entityType: "SupplierQuote", entityId: draft.quoteId, status: "APPROVED", requestedBy: "Test" },
    });
    governor.enabled.mockReturnValue(true);
    governor.review.mockResolvedValueOnce({ ok: false, reason: "unavailable" });
    const held = await sendSupplierQuoteRequest(draft.quoteId);
    expect(held).toMatchObject({ ok: false, detail: expect.stringContaining("Nothing was sent") });
    expect(supplierDeliveries()).toHaveLength(0);
    governor.review.mockResolvedValueOnce({ ok: true, data: { decision: "PASS", issue: "NONE", draftExcerpt: "" } });
    const sent = await sendSupplierQuoteRequest(draft.quoteId);
    governor.enabled.mockReturnValue(false);
    expect(sent.ok, sent.detail).toBe(true);
    const original = await db.supplierQuote.findUniqueOrThrow({ where: { id: draft.quoteId } });
    expect(original).toMatchObject({ providerThreadId: null, providerMessageId: null, sentTo: email });

    const reply = await ingestSupplierReply({
      provider: "MICROSOFT365", externalMessageId: supplierMessageId, providerThreadId: threadId,
      internetMessageId: supplierMessageId, from: email, subject: `Re: ${original.subject}`,
      body: `${description}\nUnit price: AED 120.00/pc\nQuantity available: 10 pcs\nDelivery is included in the price.\nLead time: 5 days\nValidity: 30 days`,
    });
    expect(reply).toMatchObject({ status: "MATCHED", quoteId: original.id });
    expect(reply.offerId).toBeTruthy();
    const threaded = await db.supplierQuote.findUniqueOrThrow({ where: { id: original.id } });
    expect(threaded).toMatchObject({ providerThreadId: threadId, providerMessageId: null });
    expect(supplierDeliveries()).toHaveLength(1);

    let counteroffer = await db.supplierQuote.findFirst({ where: { sourceQuoteId: original.id, kind: "NEGOTIATION_COUNTEROFFER" } });
    if (!counteroffer) {
      const created = await createNegotiationCounteroffer({ sourceQuoteId: original.id, concession: "PRICE", targetPrice: 100, targetCurrency: "AED", userId: "system", actorLabel: "Test" });
      if (!created.ok) throw new Error(created.error);
      counteroffer = await db.supplierQuote.findUniqueOrThrow({ where: { id: created.quoteId } });
    }
    await db.approval.deleteMany({ where: { entityId: counteroffer.id, type: "SUPPLIER_QUOTE_SEND" } });
    await db.approval.create({
      data: {
        enquiryId: enquiry.id, type: "SUPPLIER_QUOTE_SEND", entityType: "SupplierQuote", entityId: counteroffer.id,
        status: "APPROVED", requestedBy: "Test",
        payloadJson: JSON.stringify({ sourceQuoteId: original.id, subject: counteroffer.subject, body: counteroffer.messageBody, to: email }),
      },
    });
    const counterofferSent = await sendSupplierQuoteRequest(counteroffer.id);
    expect(counterofferSent.ok, counterofferSent.detail).toBe(true);
    expect(supplierDeliveries()).toHaveLength(2);
    expect(supplierDeliveries().at(-1)?.[0]).toMatchObject({
      to: email, threadId, inReplyTo: supplierMessageId, references: supplierMessageId,
    });

    const revisedMessageId = `<outlook-revision-${run}@supplier.example>`;
    const revised = await ingestSupplierReply({
      provider: "MICROSOFT365", externalMessageId: revisedMessageId, providerThreadId: threadId,
      internetMessageId: revisedMessageId, from: email, subject: `Re: ${original.subject}`,
      inReplyTo: `<outlook-counteroffer-${run}@example.test>`, references: supplierMessageId,
      body: `${description}\nRevised unit price: AED 100.00/pc\nQuantity available: 10 pcs\nDelivery is included in the price.\nLead time: 5 days\nValidity: 30 days`,
    });
    expect(revised).toMatchObject({ status: "MATCHED", quoteId: counteroffer.id });
    expect(revised.offerId).toBeTruthy();
    expect(supplierDeliveries()).toHaveLength(2);
  });
});
