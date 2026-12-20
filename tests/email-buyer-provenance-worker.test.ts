import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { db } from "../src/lib/db";
import { runWithTenant } from "../src/lib/tenant";
import { ingestInboundMessage } from "../src/lib/workflow/enquiry";
import { runNextJob } from "../src/lib/workflow/process";
import { procurementReadiness } from "../src/lib/workflow/procurementReadiness";

const tenant = "org_mfbmt";
const intro = "Please quote the following items.\nManufacturer\nPart number\nDescription\nQty";
const clearRow = "Acme Works\nAX-2024-B\nBlue interconnect module\n4 EA";
const heldRow = "TBC\nZX-57-A\nBolt M10 x 35\n3 EA";
const simpleBody = intro + "\n\n" + clearRow;
const mixedBody = simpleBody + "\n\n" + heldRow;
const address = () => randomUUID() + "@example.invalid";
const planJobs = (enquiryId: string) => db.backgroundJob.count({
  where: { type: "SOURCING_ENQUIRY", payloadJson: { contains: enquiryId } },
});

async function processed(from: string, options: {
  conversationExternalId?: string; body?: string; headers?: Record<string, string>; afterIntake?: (id: string) => Promise<void>;
} = {}) {
  const mail = await ingestInboundMessage({
    channel: "EMAIL", externalMessageId: randomUUID(), from, subject: "Request for quotation",
    body: options.body ?? simpleBody, conversationExternalId: options.conversationExternalId, headers: options.headers,
  });
  expect((await runNextJob("buyer-intake", { organizationId: tenant, types: ["INGEST_MESSAGE"] })).outcome).toBe("completed");
  const source = await db.message.findUniqueOrThrow({ where: { id: mail.messageId } });
  expect(source.enquiryId).toBeTruthy();
  if (options.afterIntake) await options.afterIntake(source.enquiryId!);
  expect((await runNextJob("buyer-extract", { organizationId: tenant, types: ["EXTRACT_ENQUIRY"] })).outcome).toBe("completed");
  return db.enquiry.findUniqueOrThrow({ where: { id: source.enquiryId! } });
}

async function thread(contactId: string) {
  const externalId = randomUUID();
  return db.conversation.create({ data: { channel: "EMAIL", externalId, contactId } });
}

beforeAll(async () => {
  await db.organization.update({ where: { id: tenant }, data: { inventoryMode: "SOURCING_FIRST" } });
  await db.sourcingPolicy.create({
    data: { organizationId: tenant, outreachEnabled: true, pausedAt: new Date(), maxItemsPerEnquiry: 20 },
  });
});

describe("the email enquiry trusts the current workspace's exact buyer, not the thread", () => {
  it("continues a registered current buyer's clean row while holding its deficient sibling", async () => {
    const former = await db.contact.create({ data: { kind: "UNKNOWN", email: address() } });
    const linkedThread = await thread(former.id);
    const actual = await db.contact.create({ data: { kind: "CUSTOMER", email: address() } });
    const supplier = await db.supplier.create({
      data: { name: "Acme industrial distribution", email: "quotes@acme.example.invalid", status: "ACTIVE", identityStatus: "VERIFIED" },
    });
    await db.supplierProduct.create({
      data: { supplierId: supplier.id, title: "Acme Works AX-2024-B Blue interconnect module", sku: "AX-2024-B",
        unitPrice: 42, currency: "AED" },
    });

    const enq = await processed(actual.email!, {
      conversationExternalId: linkedThread.externalId!, body: mixedBody,
      headers: { From: actual.email!, "Reply-To": former.email! },
    });
    expect(enq).toMatchObject({ contactId: actual.id, customerEmail: actual.email, classification: "RFQ" });
    expect(enq.reviewReason).not.toContain("not a confirmed buyer");
    const items = await db.enquiryItem.findMany({ where: { enquiryId: enq.id }, orderBy: { lineNo: "asc" } });
    expect(items.map(item => [item.quantity, item.unit, procurementReadiness(item).canRequest])).toEqual([
      [4, "pcs", true], [3, "pcs", false],
    ]);
    expect(enq.requiresReview).toBe(true);
    expect(await planJobs(enq.id)).toBe(1);
    expect((await runNextJob("buyer-plan", { organizationId: tenant, types: ["SOURCING_ENQUIRY"] })).outcome).toBe("completed");
    const plan = await db.sourcingOutreachPlan.findFirstOrThrow({ where: { enquiryId: enq.id } });
    const parsed = JSON.parse(plan.planJson);
    expect(parsed.lines).toEqual([expect.objectContaining({ enquiryItemId: items[0].id, quantity: 4, supplierIds: [supplier.id] })]);
    expect(parsed.uncovered).toContainEqual(expect.objectContaining({ enquiryItemId: items[1].id, reason: expect.stringMatching(/needs source review/i) }));
    const outbox = await db.outboundMessage.findMany({ select: {
      kind: true, status: true, attempts: true, claimedAt: true, providerMessageId: true, sentAt: true,
    } });
    expect(outbox).toEqual([{
      kind: "SUPPLIER_RFQ", status: "PENDING", attempts: 0, claimedAt: null, providerMessageId: null, sentAt: null,
    }]);
    expect(await db.sourcingMessage.count({ where: { enquiryId: enq.id, status: { in: ["SENDING", "SENT", "UNKNOWN"] } } })).toBe(0);
  });

  it("does not use a known thread contact or Reply-To for an unconfirmed current participant", async () => {
    const former = await db.contact.create({ data: { kind: "CUSTOMER", email: address() } });
    const linkedThread = await thread(former.id);
    const from = address();
    const enq = await processed(from, {
      conversationExternalId: linkedThread.externalId!, headers: { "Reply-To": former.email! },
    });
    const current = await db.contact.findFirstOrThrow({ where: { email: from } });
    expect(current.kind).toBe("UNKNOWN");
    expect(enq).toMatchObject({ contactId: current.id, customerEmail: from, classification: "RFQ", requiresReview: true });
    expect(enq.reviewReason).toMatch(/not a confirmed buyer/);
    expect(await planJobs(enq.id)).toBe(0);
  });

  it("does not borrow another workspace's exact-address buyer status", async () => {
    const from = address();
    await runWithTenant({ organizationId: "org_ogs", source: "test" }, () =>
      db.contact.create({ data: { kind: "CUSTOMER", email: from } }));
    const enq = await processed(from);
    expect(enq).toMatchObject({ customerEmail: from, classification: "RFQ", requiresReview: true });
    expect(enq.reviewReason).toMatch(/not a confirmed buyer/);
    expect(await planJobs(enq.id)).toBe(0);
  });

  it("keeps recorded sender disagreement separate from a clear quotation intent", async () => {
    const outboxBefore = await db.outboundMessage.count();
    const buyer = await db.contact.create({ data: { kind: "CUSTOMER", email: address() } });
    const enq = await processed(buyer.email!, { headers: { From: address() } });
    expect(enq).toMatchObject({ contactId: null, classification: "RFQ", requiresReview: true });
    expect(enq.reviewReason).toMatch(/sender information disagrees/);
    expect(await planJobs(enq.id)).toBe(0);
    expect(await db.outboundMessage.count()).toBe(outboxBefore);
  });

  it("does not let a stale enquiry contact confer another address's customer approval on recheck", async () => {
    const buyer = await db.contact.create({ data: { kind: "CUSTOMER", email: address() } });
    const enq = await processed(address(), { afterIntake: async (id) => {
      await db.enquiry.update({ where: { id }, data: { contactId: buyer.id } });
    } });
    expect(enq.reviewReason).toMatch(/not a confirmed buyer/);
    expect(await planJobs(enq.id)).toBe(0);
  });

  it("holds conflicting tenant contact records for the exact same current address", async () => {
    const from = address();
    await db.contact.createMany({ data: [{ email: from, kind: "CUSTOMER" }, { email: from, kind: "UNKNOWN" }] });
    const enq = await processed(from);
    expect(enq).toMatchObject({ contactId: null, classification: "RFQ", requiresReview: true });
    expect(enq.reviewReason).toMatch(/not a confirmed buyer/);
    expect(await planJobs(enq.id)).toBe(0);
  });

  it("retains privacy exclusions on the current exact sender's linked phone", async () => {
    const current = await db.contact.create({ data: { kind: "CUSTOMER", email: address(), phone: "+971500001555" } });
    await db.excludedContact.create({ data: { identifier: current.phone!, category: "PERSONAL" } });
    const mail = await ingestInboundMessage({
      channel: "EMAIL", externalMessageId: randomUUID(), from: current.email!, subject: "Request for quotation", body: simpleBody,
    });
    expect((await runNextJob("buyer-intake", { organizationId: tenant, types: ["INGEST_MESSAGE"] })).outcome).toBe("completed");
    expect(await db.message.findUniqueOrThrow({ where: { id: mail.messageId } })).toMatchObject({
      processingStatus: "IGNORED", enquiryId: null, body: null, bodyRetained: false,
    });
  });
});
