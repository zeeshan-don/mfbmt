import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";

const RUN = randomUUID().slice(0, 8);

let db: typeof import("../src/lib/db")["db"];
let rawDb: typeof import("../src/lib/db-base")["rawDb"];
let runWithTenant: typeof import("../src/lib/tenant")["runWithTenant"];
let enqueueJob: typeof import("../src/lib/workflow/jobs")["enqueueJob"];
let runNextJob: typeof import("../src/lib/workflow/process")["runNextJob"];
let JOB_TYPES: typeof import("../src/lib/constants")["JOB_TYPES"];
let saveIntegration: typeof import("../src/lib/integrations/store")["saveIntegration"];

let organizationId = "org_mfbmt";
let enquiryId = "";
let itemId = "";
let independentSupplierId = "";

beforeAll(async () => {
  // The provider selector requires an app ID even with the connected mock integration.
  vi.stubEnv("MICROSOFT_CLIENT_ID", "sent-items-test-app");
  ({ db } = await import("../src/lib/db"));
  ({ rawDb } = await import("../src/lib/db-base"));
  ({ runWithTenant } = await import("../src/lib/tenant"));
  ({ enqueueJob } = await import("../src/lib/workflow/jobs"));
  ({ runNextJob } = await import("../src/lib/workflow/process"));
  ({ JOB_TYPES } = await import("../src/lib/constants"));
  ({ saveIntegration } = await import("../src/lib/integrations/store"));

  organizationId = process.env.TEST_ORGANIZATION_ID ?? "org_mfbmt";
  await runWithTenant({ organizationId, source: "test" }, async () => {
    await db.supplier.create({ data: { organizationId, name: `Sent Sync Supplier ${RUN}`, email: `sent-${RUN}-supplier@supplier.example`, status: "ACTIVE", identityStatus: "VERIFIED", lastQuotedAt: new Date(Date.now() + 60_000) } });
    const independentSupplier = await db.supplier.create({ data: { organizationId, name: `Sent Sync Independent ${RUN}`, email: `sent-${RUN}-independent@supplier.example`, status: "ACTIVE", identityStatus: "VERIFIED", lastQuotedAt: new Date("2030-01-01T00:00:00Z") } });
    independentSupplierId = independentSupplier.id;
    const enquiry = await db.enquiry.create({ data: { organizationId, publicRef: `ENQ-SENT-${RUN.toUpperCase()}`, channel: "MANUAL", rawText: "Sent items sync", customerName: "Sent Buyer", currency: "AED", status: "SOURCING" } });
    enquiryId = enquiry.id;
    const item = await db.enquiryItem.create({ data: { organizationId, enquiryId: enquiry.id, description: "Ball valve 2 inch SS316", category: "Valves", quantity: 10, unit: "pcs", quantityToSource: 10, reviewStatus: "CONFIRMED", missingFields: "[]" } });
    itemId = item.id;
    await db.supplierOffer.create({
      data: {
        organizationId,
        enquiryItemId: itemId,
        supplierId: independentSupplierId,
        supplierName: `Sent Sync Independent ${RUN}`,
        productTitle: "Ball valve 2 inch SS316",
        matchStatus: "EXACT",
        unitPrice: 90,
        currency: "AED",
        status: "VERIFIED",
        sourceType: "INTERNAL_DB",
        offerSource: "INDEPENDENT",
        isEligible: true,
        verificationStatus: "VERIFIED",
      },
    });
    await db.appSetting.upsert({
      where: { organizationId_key: { organizationId, key: "procurement.automation" } },
      create: { organizationId, key: "procurement.automation", value: JSON.stringify({ autoCounteroffer: false, counterofferDiscountPct: 10, autoIndependentOutreach: false, maxIndependentSuppliers: 1, autoVerbalConfirmation: false }) },
      update: { value: JSON.stringify({ autoCounteroffer: false, counterofferDiscountPct: 10, autoIndependentOutreach: false, maxIndependentSuppliers: 1, autoVerbalConfirmation: false }) },
    });
    await db.supplier.updateMany({ where: { organizationId, name: { contains: "(sample)" } }, data: { doNotContact: true } });

    await saveIntegration({
      key: "MICROSOFT365",
      status: "CONNECTED",
      accountLabel: `sent-${RUN}@mfbmt.local`,
      secrets: { ACCESS_TOKEN: "test-token", REFRESH_TOKEN: "", EXPIRES_AT: String(Date.now() + 3600_000), GRANTED_SCOPES: "openid profile email offline_access User.Read Mail.Read" },
      config: {
        accountEmail: "owner@mfbmt.local",
        folder: "inbox",
        initialSyncDays: 30,
        initialSyncCompleted: true,
        deltaLink: null,
        sentItemsSyncEnabled: true,
        sentItemsSyncEnabledAt: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
        sentFolder: "sentitems",
        sentDeltaLink: null,
        sentItemsDeltaLink: null,
        outboundDeltaLink: null,
      },
    });
  });
});

afterAll(async () => {
  if (!db) return;
  await runWithTenant({ organizationId, source: "test" }, async () => {
    await db.procurementEmailMessage.deleteMany({ where: { organizationId, enquiryId } });
    await db.decisionPackage.deleteMany({ where: { enquiryId } });
    await db.priceComparison.deleteMany({ where: { enquiryId } });
    await db.buyerOffer.deleteMany({ where: { enquiryId } });
    await db.supplierOffer.deleteMany({ where: { organizationId, enquiryItem: { enquiryId } } });
    await db.supplierQuote.deleteMany({ where: { enquiryItemId: itemId } });
    await db.enquiry.deleteMany({ where: { id: enquiryId } });
    await db.supplier.deleteMany({ where: { email: { startsWith: `sent-${RUN}` } } });
    await db.appSetting.deleteMany({ where: { organizationId, key: "procurement.automation" } });
  });
  await rawDb.$disconnect();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

function sentMessage(externalId: string, subjectExtra = "") {
  return {
    id: `graph-${externalId}`,
    internetMessageId: `<${externalId}@mfbmt.local>`,
    conversationId: `thread-${externalId}`,
    subject: `RFQ ENQ-SENT-${RUN.toUpperCase()} ${subjectExtra}`.trim(),
    from: { emailAddress: { address: "owner@mfbmt.local", name: "Demo Owner" } },
    toRecipients: [{ emailAddress: { address: `sent-${RUN}-supplier@supplier.example`, name: "Sent Supplier" } }],
    receivedDateTime: new Date().toISOString(),
    body: { contentType: "text", content: ["Item: Ball valve 2 inch SS316", "Quantity: 10 pcs", "Buyer target: AED 1000 delivered."].join("\n") },
  };
}

function mockFetchFor(sentMessages: ReturnType<typeof sentMessage>[]) {
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("/messages/") && !url.includes("delta")) {
      const id = decodeURIComponent(url.split("/messages/")[1]?.split("?")[0] ?? "");
      const message = sentMessages.find((item) => item.id === id) ?? sentMessages[0];
      return new Response(JSON.stringify(message), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (url.includes("sentitems")) {
      return new Response(JSON.stringify({ value: sentMessages.map(({ body: _body, ...rest }) => rest), "@odata.deltaLink": "https://graph.microsoft.com/v1.0/me/mailFolders/sentitems/messages/delta?$deltatoken=sent-cursor-new" }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return new Response(JSON.stringify({ value: [], "@odata.deltaLink": "https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$deltatoken=inbox-cursor-new" }), { status: 200, headers: { "Content-Type": "application/json" } });
  }));
}

async function runSync() {
  const job = await runWithTenant({ organizationId, source: "test" }, () =>
    enqueueJob({ type: JOB_TYPES.SYNC_EMAIL, payload: { trigger: "poll" }, idempotencyKey: `sent-sync-${randomUUID()}`, maxAttempts: 3 }),
  );
  let result: Awaited<ReturnType<typeof runNextJob>> | undefined;
  for (let attempt = 0; attempt < 10; attempt += 1) {
    result = await runNextJob(`test-worker-${RUN}`);
    if (!result?.ran) break;
  }
  return { job, result };
}

describe("outlook sent items sync", () => {
  it("a sent RFQ with no pre-filled record IDs starts one price check", async () => {
    mockFetchFor([sentMessage(`sent-clear-${RUN}`)]);
    await runSync();

    const messages = await runWithTenant({ organizationId, source: "test" }, () =>
      db.procurementEmailMessage.findMany({ where: { organizationId, enquiryId } }),
    );
    expect(messages.some((m) => m.status === "LINKED")).toBe(true);

    for (let attempt = 0; attempt < 60; attempt += 1) {
      const count = await runWithTenant({ organizationId, source: "test" }, () => db.supplierQuote.count({ where: { enquiryItemId: itemId } }));
      if (count > 1) break;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    const allQuotes = await runWithTenant({ organizationId, source: "test" }, () => db.supplierQuote.findMany({ where: { enquiryItemId: itemId }, select: { id: true, supplierId: true, status: true } }));
    expect(allQuotes.length).toBeGreaterThan(1);
    expect(allQuotes.some((quote) => quote.status !== "SENT")).toBe(true);
  });

  it("a replay starts no check", async () => {
    // Reset cursor so the same message is returned again.
    await runWithTenant({ organizationId, source: "test" }, async () => {
      const integration = await db.integration.findFirst({ where: { organizationId, key: "MICROSOFT365" } });
      const config = JSON.parse(integration!.configJson!);
      config.sentDeltaLink = null;
      config.sentItemsDeltaLink = null;
      config.outboundDeltaLink = null;
      await db.integration.update({ where: { id: integration!.id }, data: { configJson: JSON.stringify(config) } });
    });

    const before = await runWithTenant({ organizationId, source: "test" }, () => db.supplierQuote.count({ where: { enquiryItemId: itemId } }));
    mockFetchFor([sentMessage(`sent-clear-${RUN}`)]);
    await runSync();
    const after = await runWithTenant({ organizationId, source: "test" }, () => db.supplierQuote.count({ where: { enquiryItemId: itemId } }));
    expect(after).toBe(before);
  });

  it("an incremental poll skips an older RFQ returned with a new one", async () => {
    // Make this an incremental poll by storing a cursor. The delta then returns
    // an older RFQ alongside a new one; only the new one may be captured.
    await runWithTenant({ organizationId, source: "test" }, async () => {
      const integration = await db.integration.findFirst({ where: { organizationId, key: "MICROSOFT365" } });
      const config = JSON.parse(integration!.configJson!);
      config.sentDeltaLink = "https://graph.microsoft.com/v1.0/me/mailFolders/sentitems/messages/delta?$skiptoken=existing";
      config.sentItemsDeltaLink = "https://graph.microsoft.com/v1.0/me/mailFolders/sentitems/messages/delta?$skiptoken=existing";
      config.outboundDeltaLink = "https://graph.microsoft.com/v1.0/me/mailFolders/sentitems/messages/delta?$skiptoken=existing";
      await db.integration.update({ where: { id: integration!.id }, data: { configJson: JSON.stringify(config) } });
    });

    // Start from a clean quote set so this RFQ can create its own draft.
    await runWithTenant({ organizationId, source: "test" }, async () => {
      await db.supplierOffer.deleteMany({ where: { organizationId, enquiryItem: { enquiryId } } });
      await db.supplierQuote.deleteMany({ where: { enquiryItemId: itemId } });
      await db.supplierOffer.create({
        data: {
          organizationId,
          enquiryItemId: itemId,
          supplierId: independentSupplierId,
          supplierName: `Sent Sync Independent ${RUN}`,
          productTitle: "Ball valve 2 inch SS316",
          matchStatus: "EXACT",
          unitPrice: 90,
          currency: "AED",
          status: "VERIFIED",
          sourceType: "INTERNAL_DB",
          offerSource: "INDEPENDENT",
          isEligible: true,
          verificationStatus: "VERIFIED",
        },
      });
    });

    const oldExternalId = `sent-old-${RUN}`;
    const newExternalId = `sent-new-${RUN}`;
    const oldMessage = sentMessage(oldExternalId);
    oldMessage.receivedDateTime = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
    const newMessage = sentMessage(newExternalId);
    newMessage.receivedDateTime = new Date().toISOString();

    const beforeDrafts = await runWithTenant({ organizationId, source: "test" }, () =>
      db.supplierQuote.count({ where: { enquiryItemId: itemId, status: { not: "SENT" } } }),
    );

    const beforeOldMessages = await runWithTenant({ organizationId, source: "test" }, () =>
      db.procurementEmailMessage.count({ where: { organizationId, externalMessageId: `<${oldExternalId}@mfbmt.local>` } }),
    );

    mockFetchFor([oldMessage, newMessage]);
    await runSync();


    const oldAfter = await runWithTenant({ organizationId, source: "test" }, () =>
      db.procurementEmailMessage.count({ where: { organizationId, externalMessageId: `<${oldExternalId}@mfbmt.local>` } }),
    );
    expect(oldAfter).toBe(beforeOldMessages);

    const newLinked = await runWithTenant({ organizationId, source: "test" }, () =>
      db.procurementEmailMessage.findFirst({ where: { organizationId, externalMessageId: `<${newExternalId}@mfbmt.local>` } }),
    );
    expect(newLinked).not.toBeNull();
    expect(newLinked!.status).toBe("LINKED");

    const afterDrafts = await runWithTenant({ organizationId, source: "test" }, () =>
      db.supplierQuote.count({ where: { enquiryItemId: itemId, status: { not: "SENT" } } }),
    );

    // Only the new RFQ may have created an additional independent draft.
    expect(afterDrafts).toBe(beforeDrafts + 1);
  });

  it("an ambiguous RFQ appears for clarification", async () => {
    mockFetchFor([{
      id: `graph-ambiguous-${RUN}`,
      internetMessageId: `<ambiguous-${RUN}@mfbmt.local>`,
      conversationId: `ambiguous-thread-${RUN}`,
      subject: "Please quote this",
      from: { emailAddress: { address: "owner@mfbmt.local", name: "Demo Owner" } },
      toRecipients: [{ emailAddress: { address: "unknown-supplier@example.invalid", name: "Unknown" } }],
      receivedDateTime: new Date().toISOString(),
      body: { contentType: "text", content: "No purchase reference and no known supplier." },
    }]);
    await runSync();

    const messages = await runWithTenant({ organizationId, source: "test" }, () =>
      db.procurementEmailMessage.findMany({ where: { organizationId, status: "NEEDS_REVIEW" } }),
    );
    expect(messages.length).toBeGreaterThan(0);
  });
});
