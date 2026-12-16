import { randomUUID } from "node:crypto";
import { afterAll, expect, it, vi } from "vitest";
import { db, rawDb } from "../src/lib/db";
import { sendEmail } from "../src/lib/email/send";
import { runWithTenant } from "../src/lib/tenant";
import { createDraftSupplierQuoteRequest, sendSupplierQuoteRequest } from "../src/lib/workflow/supplierQuotes";
import { ingestSupplierReply } from "../src/lib/workflow/supplierReply";
import { drainScheduledWork, newScheduledInvocationId } from "../src/lib/workflow/scheduled";
import * as jobsModule from "../src/lib/workflow/jobs";

vi.mock("../src/lib/email/send", () => ({
  activeEmailProvider: vi.fn().mockResolvedValue("microsoft365"),
  sendEmail: vi.fn().mockResolvedValue({ ok: true }),
}));

const organizationId = "org_mfbmt";
const run = randomUUID();
const email = `transaction-recovery-${run}@supplier.example`;
const description = "Ball valve 2 inch SS316 Class 150";
const threadId = `transaction-recovery-conversation-${run}`;
const supplierMessageId = `<transaction-recovery-quote-${run}@supplier.example>`;
const publicRef = `ENQ-TXRECOVERY-${run.slice(0, 8).toUpperCase()}`;

afterAll(async () => {
  await runWithTenant({ organizationId, source: "test" }, async () => {
    const enquiry = await db.enquiry.findUnique({ where: { organizationId_publicRef: { organizationId, publicRef } } });
    const supplier = await db.supplier.findFirst({ where: { email } });
    await rawDb.outboundMessage.deleteMany({ where: { organizationId, recipient: email } });
    await db.supplierEmailReply.deleteMany({ where: { fromAddress: email } });
    await db.backgroundJob.deleteMany({ where: { organizationId } });
    if (enquiry) {
      await db.procurementEmailMessage.deleteMany({ where: { enquiryId: enquiry.id } });
      await db.approval.deleteMany({ where: { enquiryId: enquiry.id } });
      await db.supplierQuote.deleteMany({ where: { enquiryItem: { enquiryId: enquiry.id } } });
      await db.enquiry.delete({ where: { id: enquiry.id } });
    }
    if (supplier) await db.supplier.delete({ where: { id: supplier.id } });
    await db.appSetting.deleteMany({ where: { organizationId, key: "procurement.automation" } });
  });
  await rawDb.$disconnect();
});

it("recovers a failed counteroffer transaction, with scheduled polls only", async () => {
  await runWithTenant({ organizationId, source: "test" }, async () => {
    const supplier = await db.supplier.create({ data: { name: "Transaction recovery supplier", email, status: "ACTIVE", identityStatus: "VERIFIED" } });
    const enquiry = await db.enquiry.create({ data: { publicRef, channel: "MANUAL", rawText: description, customerName: "Transaction recovery buyer", currency: "AED", status: "SOURCING" } });
    const item = await db.enquiryItem.create({ data: { enquiryId: enquiry.id, description, category: "Valves", size: "2 inch", material: "SS316", pressureRating: "Class 150", quantity: 10, unit: "pcs", quantityToSource: 10, missingFields: "[]", reviewStatus: "CONFIRMED" } });
    await db.appSetting.upsert({
      where: { organizationId_key: { organizationId, key: "procurement.automation" } },
      create: { organizationId, key: "procurement.automation", value: JSON.stringify({ autoCounteroffer: true, counterofferDiscountPct: 10, autoIndependentOutreach: false, maxIndependentSuppliers: 1, autoVerbalConfirmation: false }) },
      update: { value: JSON.stringify({ autoCounteroffer: true, counterofferDiscountPct: 10, autoIndependentOutreach: false, maxIndependentSuppliers: 1, autoVerbalConfirmation: false }) },
    });

    const draft = await createDraftSupplierQuoteRequest({ supplierId: supplier.id, enquiryItemId: item.id, userId: "system", actorLabel: "Test" });
    if (!draft.ok) throw new Error(draft.error);
    await db.approval.create({ data: { enquiryId: enquiry.id, type: "SUPPLIER_QUOTE_SEND", entityType: "SupplierQuote", entityId: draft.quoteId, status: "APPROVED", requestedBy: "Test" } });
    const sent = await sendSupplierQuoteRequest(draft.quoteId);
    if (!sent.ok) throw new Error(sent.detail);
    const original = await db.supplierQuote.findUniqueOrThrow({ where: { id: draft.quoteId } });

    const originalEnqueue = jobsModule.enqueueJob.bind(jobsModule);
    let failedOnce = false;
    const spy = vi.spyOn(jobsModule, "enqueueJob").mockImplementation(async (input: any, client?: any) => {
      if (!failedOnce && input?.type === "SEND_SUPPLIER_RFQ") {
        failedOnce = true;
        throw new Error("injected enqueue failure");
      }
      return originalEnqueue(input, client);
    });

    const reply = await ingestSupplierReply({
      provider: "MICROSOFT365",
      externalMessageId: supplierMessageId,
      providerThreadId: threadId,
      internetMessageId: supplierMessageId,
      from: email,
      subject: `Re: ${original.subject}`,
      body: `${description}\nUnit price: AED 120.00/pc\nQuantity available: 10 pcs\nDelivery is included in the price.\nLead time: 5 days\nValidity: 30 days`,
    });
    expect(reply).toMatchObject({ status: "MATCHED", quoteId: original.id });

    const firstPoll = await drainScheduledWork({ invocationId: newScheduledInvocationId(), recurring: async () => undefined, maxJobs: 20 });
    // The counteroffer transaction fails on the first poll.
    expect(firstPoll.deadLettered + firstPoll.retried).toBeGreaterThanOrEqual(1);

    const failedJob = await db.backgroundJob.findFirst({ where: { type: "COUNTEROFFER_FOLLOWUP" }, orderBy: { createdAt: "desc" } });
    expect(failedJob).toBeTruthy();
    await db.backgroundJob.update({ where: { id: failedJob!.id }, data: { runAfter: new Date(Date.now() - 1000), status: "QUEUED" } });

    spy.mockRestore();

    const secondPoll = await drainScheduledWork({ invocationId: newScheduledInvocationId(), recurring: async () => undefined, maxJobs: 20 });
    expect(secondPoll.error).toBeNull();

    const deliveries = vi.mocked(sendEmail).mock.calls.filter(([message]) => message.to === email);
    expect(deliveries).toHaveLength(2);
  });
});
