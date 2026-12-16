import { randomUUID } from "node:crypto";
import { afterAll, expect, it, vi } from "vitest";
import { db, rawDb } from "../src/lib/db";
import { sendEmail } from "../src/lib/email/send";
import { runWithTenant } from "../src/lib/tenant";
import { createDraftSupplierQuoteRequest, sendSupplierQuoteRequest } from "../src/lib/workflow/supplierQuotes";
import { syncEmailIntake } from "../src/lib/email/sync";
import { saveIntegration } from "../src/lib/integrations/store";
import { drainScheduledWork, newScheduledInvocationId } from "../src/lib/workflow/scheduled";
import { env } from "../src/lib/env";
import * as jobsModule from "../src/lib/workflow/jobs";

vi.mock("../src/lib/email/send", () => ({
  activeEmailProvider: vi.fn().mockResolvedValue("microsoft365"),
  sendEmail: vi.fn().mockResolvedValue({ ok: true }),
}));

const organizationId = "org_mfbmt";
const run = randomUUID();
const email = `sync-cursor-${run}@supplier.example`;
const description = "Ball valve 2 inch SS316 Class 150";
const threadId = `sync-cursor-conversation-${run}`;
const supplierMessageId = `<sync-cursor-quote-${run}@supplier.example>`;
const publicRef = `ENQ-SYNCCURSOR-${run.slice(0, 8).toUpperCase()}`;
const oldCursor = `https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$skiptoken=old-${run}`;
const newCursor = `https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$skiptoken=new-${run}`;

afterAll(async () => {
  await runWithTenant({ organizationId, source: "test" }, async () => {
    const enquiry = await db.enquiry.findUnique({ where: { organizationId_publicRef: { organizationId, publicRef } } });
    const supplier = await db.supplier.findFirst({ where: { email } });
    await rawDb.outboundMessage.deleteMany({ where: { organizationId, recipient: email } });
    await db.supplierEmailReply.deleteMany({ where: { fromAddress: email } });
    await db.backgroundJob.deleteMany({ where: { organizationId } });
    await db.integration.deleteMany({ where: { organizationId, key: "MICROSOFT365" } });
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

it("keeps the old cursor after an enqueue failure and retries the reply on the next poll", async () => {
  env.GRAPH_WEBHOOK_CLIENT_STATE = "";
  await runWithTenant({ organizationId, source: "test" }, async () => {
    const supplier = await db.supplier.create({ data: { name: "Sync cursor supplier", email, status: "ACTIVE", identityStatus: "VERIFIED" } });
    const enquiry = await db.enquiry.create({ data: { publicRef, channel: "MANUAL", rawText: description, customerName: "Sync cursor buyer", currency: "AED", status: "SOURCING" } });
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

    await saveIntegration({
      key: "MICROSOFT365",
      status: "CONNECTED",
      accountLabel: email,
      secrets: { ACCESS_TOKEN: "test-token", EXPIRES_AT: String(Date.now() + 3600_000) },
      config: { deltaLink: oldCursor, accountEmail: email, folder: "inbox" },
    });

    const graphMessage = {
      id: "graph-msg-1",
      conversationId: threadId,
      internetMessageId: supplierMessageId,
      subject: `Re: ${original.subject}`,
      from: { emailAddress: { address: email, name: "Supplier" } },
      receivedDateTime: new Date().toISOString(),
      body: { contentType: "text", content: `${description}\nUnit price: AED 120.00/pc\nQuantity available: 10 pcs\nDelivery is included in the price.\nLead time: 5 days\nValidity: 30 days` },
      hasAttachments: false,
    };

    const originalEnqueue = jobsModule.enqueueJob.bind(jobsModule);
    let failedOnce = false;
    const spy = vi.spyOn(jobsModule, "enqueueJob").mockImplementation(async (input: any, client?: any) => {
      if (!failedOnce && input?.type === "COUNTEROFFER_FOLLOWUP") {
        failedOnce = true;
        throw new Error("injected enqueue failure");
      }
      return originalEnqueue(input, client);
    });

    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === oldCursor) {
        return new Response(JSON.stringify({ value: [graphMessage], "@odata.deltaLink": newCursor }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url === newCursor) {
        return new Response(JSON.stringify({ value: [], "@odata.deltaLink": newCursor }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("not found", { status: 404 });
    }));

    const firstSync = await syncEmailIntake({ trigger: "poll" });
    expect(firstSync.ok).toBe(false);

    const integrationAfterFirst = await db.integration.findFirst({ where: { key: "MICROSOFT365" } });
    const configAfterFirst = JSON.parse(integrationAfterFirst?.configJson ?? "{}");
    expect(configAfterFirst.deltaLink).toBe(oldCursor);

    spy.mockRestore();

    const secondSync = await syncEmailIntake({ trigger: "poll" });
    expect(secondSync.ok).toBe(true);

    const integrationAfterSecond = await db.integration.findFirst({ where: { key: "MICROSOFT365" } });
    const configAfterSecond = JSON.parse(integrationAfterSecond?.configJson ?? "{}");
    expect(configAfterSecond.deltaLink).toBe(newCursor);

    const firstPoll = await drainScheduledWork({ invocationId: newScheduledInvocationId(), recurring: async () => undefined, maxJobs: 20 });
    expect(firstPoll.error).toBeNull();

    const deliveries = vi.mocked(sendEmail).mock.calls.filter(([message]) => message.to === email);
    expect(deliveries).toHaveLength(2);
  });
});
