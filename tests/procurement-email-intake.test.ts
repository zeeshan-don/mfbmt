import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";

const RUN = randomUUID().replace(/-/g, "").slice(0, 8).toUpperCase();
const SECRET = "test-inbound-secret";

let db: any;
let rawDb: any;
let runWithTenant: any;
let POST: (request: Request) => Promise<Response>;

const refs = {
  primary: `ENQ-INTAKE-A-${RUN}`,
  second: `ENQ-INTAKE-B-${RUN}`,
  multi: `ENQ-INTAKE-ML-${RUN}`,
  multiRecipient: `ENQ-INTAKE-MR-${RUN}`,
  otherOrg: `ENQ-INTAKE-OGS-${RUN}`,
};

const created = {
  supplierId: "",
  secondarySupplierId: "",
  primaryEnquiryId: "",
  primaryItemId: "",
  secondEnquiryId: "",
  secondItemId: "",
  multiEnquiryId: "",
  multiRecipientEnquiryId: "",
  multiRecipientItemId: "",
  otherEnquiryId: "",
  otherItemId: "",
};

function approvedCopy(input: {
  messageId: string;
  from?: string;
  to: string;
  subject: string;
  text: string;
  threadId?: string;
  internetMessageId?: string;
  slug?: string;
  organizationSlug?: string;
  secret?: string;
}) {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "x-inbound-secret": input.secret ?? SECRET,
    "x-organization-slug": input.slug ?? "mfbmt",
  };
  return new Request("http://localhost:3000/api/procurement/email", {
    method: "POST",
    headers,
    body: JSON.stringify({
      messageId: input.messageId,
      direction: "OUTBOUND",
      from: input.from ?? "buyer@mfbmt.local",
      fromName: "Pilot Buyer",
      to: input.to,
      subject: input.subject,
      text: input.text,
      threadId: input.threadId,
      internetMessageId: input.internetMessageId,
      organizationSlug: input.organizationSlug,
    }),
  });
}

async function createPurchase(input: {
  organizationId: string;
  publicRef: string;
  customerName: string;
  itemDescription: string;
  quantity?: number;
}) {
  return runWithTenant({ organizationId: input.organizationId, source: "test" }, async () => {
    const enquiry = await db.enquiry.create({
      data: {
        organizationId: input.organizationId,
        publicRef: input.publicRef,
        channel: "MANUAL",
        rawText: `Intake test ${input.publicRef}`,
        customerName: input.customerName,
        currency: "AED",
        status: "SOURCING",
      },
    });
    const item = await db.enquiryItem.create({
      data: {
        organizationId: input.organizationId,
        enquiryId: enquiry.id,
        description: input.itemDescription,
        category: "Valves",
        size: "2 inch",
        material: "SS316",
        pressureRating: "Class 150",
        quantity: input.quantity ?? 10,
        unit: "pcs",
        quantityToSource: input.quantity ?? 10,
        missingFields: "[]",
        reviewStatus: "CONFIRMED",
      },
    });
    return { enquiryId: enquiry.id, itemId: item.id };
  });
}

beforeAll(async () => {
  // This file proves the simulated delivery path, so the demo adapter must be on
  // before the env module and the route handler are first imported.
  process.env.DEMO_MODE = "true";
  process.env.INBOUND_EMAIL_SECRET = SECRET;
  ({ db } = await import("../src/lib/db"));
  ({ rawDb } = await import("../src/lib/db-base"));
  ({ runWithTenant } = await import("../src/lib/tenant"));
  ({ POST } = await import("../src/app/api/procurement/email/route"));

  const supplier = await runWithTenant({ organizationId: "org_mfbmt", source: "test" }, () =>
    db.supplier.create({
      data: {
        organizationId: "org_mfbmt",
        name: `Intake Supplier ${RUN}`,
        email: `intake-supplier-${RUN}@supplier.example`,
        status: "ACTIVE",
        identityStatus: "VERIFIED",
        lastQuotedAt: new Date(Date.now() + 60_000),
      },
    }),
  );
  created.supplierId = supplier.id;

  const secondarySupplier = await runWithTenant({ organizationId: "org_mfbmt", source: "test" }, () =>
    db.supplier.create({
      data: {
        organizationId: "org_mfbmt",
        name: `Intake Secondary Supplier ${RUN}`,
        email: `intake-secondary-${RUN}@supplier.example`,
        status: "ACTIVE",
        identityStatus: "VERIFIED",
      },
    }),
  );
  created.secondarySupplierId = secondarySupplier.id;

  await runWithTenant({ organizationId: "org_mfbmt", source: "test" }, async () => {
    await db.appSetting.upsert({
      where: { organizationId_key: { organizationId: "org_mfbmt", key: "procurement.automation" } },
      create: {
        organizationId: "org_mfbmt",
        key: "procurement.automation",
        value: JSON.stringify({
          autoCounteroffer: true,
          counterofferDiscountPct: 10,
          autoIndependentOutreach: false,
          maxIndependentSuppliers: 1,
          autoVerbalConfirmation: false,
        }),
      },
      update: {
        value: JSON.stringify({
          autoCounteroffer: true,
          counterofferDiscountPct: 10,
          autoIndependentOutreach: false,
          maxIndependentSuppliers: 1,
          autoVerbalConfirmation: false,
        }),
      },
    });
  });

  const primary = await createPurchase({
    organizationId: "org_mfbmt",
    publicRef: refs.primary,
    customerName: "Pilot Buyer",
    itemDescription: "Ball valve 2 inch SS316 Class 150",
  });
  created.primaryEnquiryId = primary.enquiryId;
  created.primaryItemId = primary.itemId;

  const second = await createPurchase({
    organizationId: "org_mfbmt",
    publicRef: refs.second,
    customerName: "Second Buyer",
    itemDescription: "Gate valve 3 inch SS316 Class 150",
  });
  created.secondEnquiryId = second.enquiryId;
  created.secondItemId = second.itemId;

  const multi = await runWithTenant({ organizationId: "org_mfbmt", source: "test" }, async () => {
    const enquiry = await db.enquiry.create({
      data: {
        organizationId: "org_mfbmt",
        publicRef: refs.multi,
        channel: "MANUAL",
        rawText: "Two-line intake test",
        customerName: "Multi Line Buyer",
        currency: "AED",
        status: "SOURCING",
      },
    });
    await db.enquiryItem.createMany({
      data: [
        { organizationId: "org_mfbmt", enquiryId: enquiry.id, description: "Line one valve", category: "Valves", quantity: 2, unit: "pcs", quantityToSource: 2, missingFields: "[]", reviewStatus: "CONFIRMED" },
        { organizationId: "org_mfbmt", enquiryId: enquiry.id, description: "Line two valve", category: "Valves", quantity: 3, unit: "pcs", quantityToSource: 3, missingFields: "[]", reviewStatus: "CONFIRMED" },
      ],
    });
    return enquiry.id;
  });
  created.multiEnquiryId = multi;

  const multiRecipient = await createPurchase({
    organizationId: "org_mfbmt",
    publicRef: refs.multiRecipient,
    customerName: "Several Recipient Buyer",
    itemDescription: "Check valve 1 inch SS316",
  });
  created.multiRecipientEnquiryId = multiRecipient.enquiryId;
  created.multiRecipientItemId = multiRecipient.itemId;

  const other = await createPurchase({
    organizationId: "org_ogs",
    publicRef: refs.otherOrg,
    customerName: "Other Organization Buyer",
    itemDescription: "Butterfly valve 4 inch SS316",
  });
  created.otherEnquiryId = other.enquiryId;
  created.otherItemId = other.itemId;
});

afterAll(async () => {
  if (!db) return;
  const enquiries = [
    created.primaryEnquiryId,
    created.secondEnquiryId,
    created.multiEnquiryId,
    created.multiRecipientEnquiryId,
    created.otherEnquiryId,
  ].filter(Boolean);
  const items = [
    created.primaryItemId,
    created.secondItemId,
    created.multiRecipientItemId,
    created.otherItemId,
  ].filter(Boolean);
  const refList = Object.values(refs);

  await runWithTenant({ organizationId: "org_mfbmt", source: "test" }, async () => {
    await db.procurementEmailMessage.deleteMany({ where: { organizationId: "org_mfbmt", enquiryId: { in: enquiries } } });
    await db.decisionPackage.deleteMany({ where: { enquiryId: { in: enquiries } } });
    await db.priceComparison.deleteMany({ where: { enquiryId: { in: enquiries } } });
    await db.buyerOffer.deleteMany({ where: { enquiryId: { in: enquiries } } });
    await db.supplierOffer.deleteMany({ where: { enquiryItemId: { in: items } } });
    await db.supplierQuote.deleteMany({ where: { enquiryItemId: { in: items } } });
    await db.approval.deleteMany({ where: { enquiryId: { in: enquiries } } });
    await db.enquiry.deleteMany({ where: { publicRef: { in: refList } } });
    await db.supplier.deleteMany({ where: { id: { in: [created.supplierId, created.secondarySupplierId] } } });
    await db.appSetting.deleteMany({ where: { organizationId: "org_mfbmt", key: "procurement.automation" } });
    await rawDb.outboundMessage.deleteMany({ where: { organizationId: "org_mfbmt", recipient: { contains: `intake-supplier-${RUN}` } } });
  });

  await runWithTenant({ organizationId: "org_ogs", source: "test" }, async () => {
    await db.procurementEmailMessage.deleteMany({ where: { organizationId: "org_ogs", enquiryId: { in: enquiries } } });
    await db.enquiry.deleteMany({ where: { publicRef: { in: refList } } });
  });
  await rawDb.$disconnect();
});

describe("procurement email intake through the approved endpoint", () => {
  it("links a buyer email to one purchase and sends the counteroffer in the same thread", async () => {
    const threadId = `intake-thread-a-${RUN}`;
    const response = await POST(
      approvedCopy({
        messageId: `intake-out-a-${RUN}`,
        to: `intake-supplier-${RUN}@supplier.example`,
        subject: `RFQ ${refs.primary} — ball valve`,
        text: [
          "Please quote the item below.",
          "Item: Ball valve 2 inch SS316 Class 150",
          "Quantity: 10 pcs",
          "Buyer price: AED 10,000.00 delivered.",
        ].join("\n"),
        threadId,
        internetMessageId: `<intake-out-a-${RUN}@mfbmt.local>`,
      }),
    );
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.status).toBe("LINKED");
    expect(body.enquiryId).toBe(created.primaryEnquiryId);
    expect(body.supplierId).toBe(created.supplierId);
    expect(body.buyerOfferId).toBeTruthy();

    await runWithTenant({ organizationId: "org_mfbmt", source: "test" }, async () => {
      const quote = await db.supplierQuote.findFirst({
        where: { enquiryItemId: created.primaryItemId, supplierId: created.supplierId, kind: "RFQ" },
      });
      expect(quote?.providerThreadId).toBe(threadId);
      expect(quote?.sentTo).toBe(`intake-supplier-${RUN}@supplier.example`);
      const offer = await db.buyerOffer.findFirst({ where: { enquiryItemId: created.primaryItemId } });
      expect(offer?.price).toBe(10000);
    });

    // Replaying the same provider event must not create another quote or offer.
    const replay = await POST(
      approvedCopy({
        messageId: `intake-out-a-${RUN}`,
        to: `intake-supplier-${RUN}@supplier.example`,
        subject: `RFQ ${refs.primary} — ball valve`,
        text: "replayed",
        threadId,
      }),
    );
    const replayBody = await replay.json();
    expect(replayBody.duplicate).toBe(true);

    await runWithTenant({ organizationId: "org_mfbmt", source: "test" }, async () => {
      const quotes = await db.supplierQuote.count({
        where: { enquiryItemId: created.primaryItemId, supplierId: created.supplierId, kind: "RFQ" },
      });
      expect(quotes).toBe(1);
    });

    // The supplier replies in the same thread. The existing automation creates
    // one counteroffer and the demo adapter records it as sent.
    const { ingestSupplierReply } = await import("../src/lib/workflow/supplierReply");
    const sourceReply = await runWithTenant({ organizationId: "org_mfbmt", source: "test" }, () =>
      ingestSupplierReply({
        provider: "GMAIL",
        externalMessageId: `intake-reply-a-${RUN}`,
        providerThreadId: threadId,
        from: `intake-supplier-${RUN}@supplier.example`,
        subject: `Re: RFQ ${refs.primary}`,
        body: [
          "Dear Procurement,",
          "We can offer: Ball valve 2 inch SS316 Class 150",
          "Unit price: AED 9,500.00/pc",
          "Quantity available: 10 pcs",
          "Delivery is included in the price.",
          "Lead time: 5 days",
          "Validity: 30 days",
        ].join("\n"),
      }),
    );
    expect(sourceReply.offerId).toBeTruthy();

    // In the test there is no ambient worker, so drain the real scheduled job.
    const { drainScheduledWork, newScheduledInvocationId } = await import("../src/lib/workflow/scheduled");
    const drained = await drainScheduledWork({
      invocationId: newScheduledInvocationId(),
      scope: { organizationId: "org_mfbmt", types: ["COUNTEROFFER_FOLLOWUP", "SEND_SUPPLIER_RFQ"] },
      maxJobs: 5,
      concurrency: 1,
    });
    expect(drained.error).toBeNull();

    const counterofferId = await runWithTenant({ organizationId: "org_mfbmt", source: "test" }, async () => {
      const counteroffer = await db.supplierQuote.findFirstOrThrow({
        where: {
          enquiryItemId: created.primaryItemId,
          supplierId: created.supplierId,
          kind: "NEGOTIATION_COUNTEROFFER",
        },
        orderBy: { createdAt: "desc" },
      });
      expect(counteroffer.providerThreadId).toBe(threadId);
      expect(counteroffer.sentTo).toBe(`intake-supplier-${RUN}@supplier.example`);
      const approval = await db.approval.findFirst({
        where: { entityId: counteroffer.id, type: "SUPPLIER_QUOTE_SEND" },
        orderBy: { createdAt: "desc" },
      });
      const payload = JSON.parse(approval?.payloadJson ?? "{}");
      expect(payload.to).toBe(`intake-supplier-${RUN}@supplier.example`);
      expect(approval?.status).toBe("APPROVED");
      expect(counteroffer.status).toBe("SENT");
      return counteroffer.id;
    });

    // The revised reply must reach the approved, simulated send and show in Assistant.
    const revisedReply = await runWithTenant({ organizationId: "org_mfbmt", source: "test" }, () =>
      ingestSupplierReply({
        provider: "GMAIL",
        externalMessageId: `intake-revised-a-${RUN}`,
        providerThreadId: threadId,
        from: `intake-supplier-${RUN}@supplier.example`,
        subject: `Re: RFQ ${refs.primary}`,
        body: [
          "Dear Procurement,",
          "Revised offer for: Ball valve 2 inch SS316 Class 150",
          "Revised unit price: AED 8,500.00/pc",
          "Quantity available: 10 pcs",
          "Delivery is included in the price.",
          "Lead time: 5 days",
          "Validity: 21 days",
        ].join("\n"),
      }),
    );
    expect(revisedReply).toMatchObject({ status: "MATCHED", quoteId: counterofferId });
    expect(revisedReply.offerId).toBeTruthy();

    const { buildProcurementBrief } = await import("../src/lib/assistant/procurementBrief");
    const brief = await runWithTenant({ organizationId: "org_mfbmt", source: "test" }, () =>
      buildProcurementBrief("org_mfbmt"),
    );
    const item = brief.attention.find((row: any) => row.enquiryId === created.primaryEnquiryId);
    expect(item?.title).toBe("The supplier revised the quote.");
  });

  it("holds a second purchase that shares the first thread and sends nothing", async () => {
    const threadId = `intake-thread-a-${RUN}`;
    const response = await POST(
      approvedCopy({
        messageId: `intake-out-b-${RUN}`,
        to: `intake-supplier-${RUN}@supplier.example`,
        subject: `RFQ ${refs.second} — gate valve`,
        text: [
          "Please quote the item below.",
          "Item: Gate valve 3 inch SS316 Class 150",
          "Quantity: 4 pcs",
          "Buyer price: AED 4,000.00 delivered.",
        ].join("\n"),
        threadId,
      }),
    );
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.status).toBe("NEEDS_REVIEW");
    expect(body.reason).toContain("conflicts");

    await runWithTenant({ organizationId: "org_mfbmt", source: "test" }, async () => {
      const quotes = await db.supplierQuote.count({ where: { enquiryItemId: created.secondItemId } });
      expect(quotes).toBe(0);
      const offers = await db.buyerOffer.count({ where: { enquiryId: created.secondEnquiryId } });
      expect(offers).toBe(0);
    });
  });

  it("holds a multi-line purchase until the line is clear", async () => {
    const response = await POST(
      approvedCopy({
        messageId: `intake-out-ml-${RUN}`,
        to: `intake-supplier-${RUN}@supplier.example`,
        subject: `RFQ ${refs.multi} — two lines`,
        text: "Please quote these items. Buyer price: AED 1,000",
        threadId: `intake-thread-ml-${RUN}`,
      }),
    );
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.status).toBe("NEEDS_REVIEW");
    expect(body.reason).toContain("several purchase lines");

    await runWithTenant({ organizationId: "org_mfbmt", source: "test" }, async () => {
      const quotes = await db.supplierQuote.count({
        where: { enquiryItem: { enquiryId: created.multiEnquiryId } },
      });
      expect(quotes).toBe(0);
    });
  });

  it("holds an email that names two approved suppliers", async () => {
    const response = await POST(
      approvedCopy({
        messageId: `intake-out-mr-${RUN}`,
        to: `intake-supplier-${RUN}@supplier.example, intake-secondary-${RUN}@supplier.example`,
        subject: `RFQ ${refs.multiRecipient} — check valve`,
        text: [
          "Please quote the item below.",
          "Item: Check valve 1 inch SS316",
          "Quantity: 10 pcs",
          "Buyer price: AED 1,500.00 delivered.",
        ].join("\n"),
        threadId: `intake-thread-mr-${RUN}`,
      }),
    );
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.status).toBe("NEEDS_REVIEW");
    expect(body.reason).toContain("More than one approved supplier");

    await runWithTenant({ organizationId: "org_mfbmt", source: "test" }, async () => {
      const quotes = await db.supplierQuote.count({ where: { enquiryItemId: created.multiRecipientItemId } });
      expect(quotes).toBe(0);
      const offers = await db.buyerOffer.count({ where: { enquiryId: created.multiRecipientEnquiryId } });
      expect(offers).toBe(0);
    });
  });

  it("cannot record a message under an organization that does not own the purchase", async () => {
    const response = await POST(
      approvedCopy({
        messageId: `intake-out-ogs-${RUN}`,
        to: `intake-supplier-${RUN}@supplier.example`,
        subject: `RFQ ${refs.otherOrg} — butterfly valve`,
        text: "Please quote the item below. Buyer price: AED 2,000",
        threadId: `intake-thread-ogs-${RUN}`,
        // The payload tries to name the other workspace; the signed header wins.
        organizationSlug: "ogs",
      }),
    );
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.status).toBe("NEEDS_REVIEW");
    expect(body.reason).toContain("No purchase reference matched");

    await runWithTenant({ organizationId: "org_mfbmt", source: "test" }, async () => {
      const row = await db.procurementEmailMessage.findFirst({
        where: { organizationId: "org_mfbmt", externalMessageId: `intake-out-ogs-${RUN}` },
      });
      expect(row?.enquiryId).toBeNull();
      const quotes = await db.supplierQuote.count({ where: { enquiryItemId: created.otherItemId } });
      expect(quotes).toBe(0);
    });
    const foreignRow = await rawDb.procurementEmailMessage.findFirst({
      where: { organizationId: "org_ogs", externalMessageId: `intake-out-ogs-${RUN}` },
    });
    expect(foreignRow).toBeNull();
  });

  it("rejects an event with the wrong forwarding secret", async () => {
    const response = await POST(
      approvedCopy({
        messageId: `intake-out-bad-${RUN}`,
        to: `intake-supplier-${RUN}@supplier.example`,
        subject: "Unauthorized event",
        text: "This must not be stored.",
        secret: "wrong-secret",
      }),
    );
    expect(response.status).toBe(401);
    const row = await rawDb.procurementEmailMessage.findFirst({
      where: { externalMessageId: `intake-out-bad-${RUN}` },
    });
    expect(row).toBeNull();
  });
});
