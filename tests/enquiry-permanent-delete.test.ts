import { randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { db, rawDb } from "../src/lib/db";
import { runWithTenant } from "../src/lib/tenant";
import { permanentlyDeleteEnquiry, ENQUIRY_DELETED_SKIP_REASON } from "../src/lib/enquiries/permanentDelete";


import { runNextJob } from "../src/lib/workflow/process";
import { ingestInboundMessage } from "../src/lib/workflow/enquiry";
import { configureRecordingTransport, getRecordedTransportMessages, resetRecordedTransportMessages } from "../src/lib/unattended/transport";
import { assertIsolatedTestEnvironment } from "./acceptance/isolated-environment";

afterEach(() => {
  vi.unstubAllGlobals();
  configureRecordingTransport(null);
  resetRecordedTransportMessages();
});

async function makeOrg(label: string) {
  assertIsolatedTestEnvironment();
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("External fetch is forbidden in this synthetic delete test")));
  const org = await rawDb.organization.create({
    data: { slug: "perm-delete-" + label + "-" + randomUUID(), name: "Delete Test", country: "AE", timezone: "Asia/Dubai", defaultCurrency: "AED", email: "sales@example.test" },
  });
  return org.id;
}

async function seedEnquiry(organizationId: string, ref: string, options: { paused: boolean; queued: boolean }) {
  return runWithTenant({ organizationId, source: "test" }, async () => {
    await db.sourcingPolicy.upsert({
      where: { organizationId },
      update: {},
      create: {
        organizationId, outreachEnabled: true, followUpEnabled: true, sourcingMode: "COMPANY_ROUNDS",
        commercialWorkflow: "OWNER_APPROVAL", pausedAt: options.paused ? new Date() : null,
      },
    });
    const supplierEmail = "supplier-" + ref.toLowerCase() + "@example.test";
    const supplier = await db.supplier.create({ data: { name: "Supplier " + ref, email: supplierEmail, status: "ACTIVE", identityStatus: "VERIFIED" } });
    const conversation = await db.conversation.create({ data: { channel: "EMAIL", externalId: "thread-" + ref + "-" + randomUUID() } });
    const externalMessageId = "<" + ref + "-" + randomUUID() + "@example.test>";
    const enquiry = await db.enquiry.create({
      data: { publicRef: ref, channel: "EMAIL", conversationId: conversation.id, rawText: "Please quote 5 pcs SS316 ball valve", currency: "AED", status: "SOURCING", customerEmail: "buyer@example.test" },
    });
    const message = await db.message.create({
      data: {
        conversationId: conversation.id, channel: "EMAIL", externalMessageId, fromAddress: "buyer@example.test",
        subject: "RFQ", body: "Please quote 5 pcs SS316 ball valve", processingStatus: "PROCESSED", enquiryId: enquiry.id,
      },
    });
    const attachment = await db.attachment.create({
      data: {
        messageId: message.id, enquiryId: enquiry.id, filename: "rfq.xlsx", storedName: randomUUID(), mimeType: "application/vnd.ms-excel",
        sizeBytes: 10, sha256: randomUUID().replace(/-/g, "").padEnd(64, "0"), storagePath: "organizations/" + organizationId + "/x.xlsx",
      },
    });
    const item = await db.enquiryItem.create({
      data: { enquiryId: enquiry.id, lineNo: 1, description: "SS316 Ball Valve 1 inch", unit: "pcs", quantity: 5, quantityToSource: 5 },
    });
    const thread = await db.supplierThread.create({
      data: { enquiryId: enquiry.id, supplierId: supplier.id, supplierEmail, token: randomUUID(), correlationToken: randomUUID(), status: "AWAITING" },
    });
    await db.supplierThreadLine.create({ data: { threadId: thread.id, enquiryItemId: item.id, lineNo: 1, requestedQty: 5, unit: "pcs" } });
    await db.sourcingOutreachPlan.create({ data: { enquiryId: enquiry.id, hash: randomUUID(), status: "FROZEN" } });
    await db.sourcingDiscoveryLine.create({ data: { enquiryId: enquiry.id, enquiryItemId: item.id, status: "DONE" } });
    await db.sourcingEvent.create({ data: { enquiryId: enquiry.id, threadId: thread.id, type: "rfq.queued" } });
    const approval = await db.approval.create({ data: { type: "SOURCING", entityType: "Enquiry", entityId: enquiry.id, enquiryId: enquiry.id, status: "PENDING" } });
    await db.stockReservation.create({
      data: { enquiryItemId: item.id, productId: (await db.product.create({ data: { sku: "SKU-" + randomUUID(), name: "Valve", unit: "pcs", category: "Valves" } })).id, quantity: 2, idempotencyKey: "res-" + randomUUID(), expiresAt: new Date(Date.now() + 86400000), status: "ACTIVE" },
    });
    await db.appSetting.create({ data: { organizationId, key: "procurement.case.v2:" + enquiry.id, value: "{}" } });
    await db.appSetting.create({ data: { organizationId, key: "procurement.agent.run.v1:" + enquiry.id, value: "{}" } });
    await db.appSetting.create({ data: { organizationId, key: "procurement.pending-sales.v1:" + message.id, value: JSON.stringify({ sourceId: message.id }) } });
    const job = await db.backgroundJob.create({
      data: { type: "EXTRACT_ENQUIRY", payloadJson: JSON.stringify({ enquiryId: enquiry.id }), idempotencyKey: "extract:" + enquiry.id, status: "QUEUED" },
    });
    let sourcingMessageId: string | null = null;
    let outboundId: string | null = null;
    if (options.queued) {
      const operationKey = "company-rfq:" + ref + ":" + supplier.id;
      const outbound = await db.outboundMessage.create({
        data: { operationKey, kind: "SUPPLIER_RFQ", channel: "EMAIL", recipient: supplierEmail, subject: "RFQ " + ref, body: "Please quote", status: "PENDING", relatedType: "Enquiry", relatedId: enquiry.id },
      });
      outboundId = outbound.id;
      const sourcingMessage = await db.sourcingMessage.create({
        data: {
          enquiryId: enquiry.id, threadId: thread.id, kind: "RFQ_INITIAL", operationKey, recipient: supplierEmail, subject: "RFQ " + ref,
          body: "Please quote", status: "QUEUED", outboundMessageId: outbound.id, decisionJson: JSON.stringify({ companyRound: true }),
        },
      });
      sourcingMessageId = sourcingMessage.id;
      await db.sourcingBatch.create({ data: { organizationId, supplierId: supplier.id, supplierName: supplier.name, supplierEmail, correlationToken: randomUUID(), status: "QUEUED", operationKey } });
      const batch = await db.sourcingBatch.findFirstOrThrow({ where: { operationKey } });
      await db.sourcingMessage.update({ where: { id: sourcingMessage.id }, data: { batchId: batch.id } });
    }
    return { enquiryId: enquiry.id, itemId: item.id, messageId: message.id, externalMessageId, attachmentId: attachment.id, approvalId: approval.id, jobId: job.id, threadId: thread.id, sourcingMessageId, outboundId };
  });
}

it("permanently deletes an enquiry with its queued supplier sends, jobs and dependent records, and unpausing automation sends nothing for it", async () => {
  const organizationId = await makeOrg("main");
  const seeded = await seedEnquiry(organizationId, "DEL-1", { paused: true, queued: true });
  const kept = await seedEnquiry(organizationId, "KEEP-1", { paused: true, queued: true });

  const result = await runWithTenant({ organizationId, source: "test" }, () => permanentlyDeleteEnquiry({ organizationId, enquiryId: seeded.enquiryId }));
  expect(result).toMatchObject({ ok: true, publicRef: "DEL-1" });

  await runWithTenant({ organizationId, source: "test" }, async () => {
    expect(await db.enquiry.findFirst({ where: { id: seeded.enquiryId } })).toBeNull();
    expect(await db.enquiryItem.count({ where: { enquiryId: seeded.enquiryId } })).toBe(0);
    expect(await db.backgroundJob.findFirst({ where: { id: seeded.jobId } })).toBeNull();
    expect(await db.sourcingOutreachPlan.count({ where: { enquiryId: seeded.enquiryId } })).toBe(0);
    expect(await db.sourcingDiscoveryLine.count({ where: { enquiryId: seeded.enquiryId } })).toBe(0);
    expect(await db.sourcingEvent.count({ where: { enquiryId: seeded.enquiryId } })).toBe(0);
    expect(await db.supplierThread.count({ where: { enquiryId: seeded.enquiryId } })).toBe(0);
    expect(await db.approval.findFirst({ where: { id: seeded.approvalId } })).toBeNull();
    expect((await db.sourcingMessage.findFirstOrThrow({ where: { id: seeded.sourcingMessageId! } })).status).toBe("CANCELLED");
    expect((await db.outboundMessage.findFirstOrThrow({ where: { id: seeded.outboundId! } })).status).toBe("CANCELLED");
    expect(await db.stockReservation.count({ where: { enquiryItemId: seeded.itemId, status: "ACTIVE" } })).toBe(0);
    expect(await db.appSetting.count({ where: { organizationId, key: { in: ["procurement.case.v2:" + seeded.enquiryId, "procurement.agent.run.v1:" + seeded.enquiryId, "procurement.pending-sales.v1:" + seeded.messageId] } } })).toBe(0);
    const tombstone = await db.message.findFirstOrThrow({ where: { id: seeded.messageId } });
    expect(tombstone).toMatchObject({ enquiryId: null, processingStatus: "IGNORED", skipReason: ENQUIRY_DELETED_SKIP_REASON, externalMessageId: seeded.externalMessageId });
    // The other enquiry in the same organization is untouched.
    expect(await db.enquiry.findFirst({ where: { id: kept.enquiryId } })).not.toBeNull();
    expect(await db.supplierThread.count({ where: { enquiryId: kept.enquiryId } })).toBe(1);
  });

  // Mailbox replay of the same email is still recognised as a duplicate.
  const replay = await runWithTenant({ organizationId, source: "test" }, () => ingestInboundMessage({
    channel: "EMAIL", externalMessageId: seeded.externalMessageId, from: "buyer@example.test", subject: "RFQ", body: "Please quote 5 pcs SS316 ball valve",
  } as Parameters<typeof ingestInboundMessage>[0]));
  expect(replay.duplicate).toBe(true);

  // Owner unpauses supplier automation; every scheduled path runs.
  await runWithTenant({ organizationId, source: "test" }, async () => {
    await db.sourcingPolicy.updateMany({ where: { organizationId }, data: { pausedAt: null } });
    configureRecordingTransport({ mode: "record" });
    for (let i = 0; i < 10; i++) {
      const run = await runNextJob("perm-delete-test-worker");
      if (!run.ran) break;
    }
    const stale=await db.backgroundJob.create({data:{type:"SOURCING_ENQUIRY",payloadJson:JSON.stringify({enquiryId:seeded.enquiryId}),idempotencyKey:"retired-deleted-"+seeded.enquiryId}});
    expect(await runNextJob("deleted-retired-job",{organizationId,types:["SOURCING_ENQUIRY"]})).toMatchObject({jobId:stale.id,outcome:"parked"});
    const recorded = getRecordedTransportMessages().filter((m) => JSON.stringify(m).includes("DEL-1"));
    expect(recorded).toHaveLength(0);
    expect(await db.outboundMessage.count({ where: { relatedId: seeded.enquiryId, status: "SENT" } })).toBe(0);
    expect((await db.outboundMessage.findFirstOrThrow({ where: { id: seeded.outboundId! } })).status).toBe("CANCELLED");
    expect(await db.enquiry.count({ where: { customerEmail: "buyer@example.test", id: seeded.enquiryId } })).toBe(0);
    expect(await db.message.count({ where: { externalMessageId: seeded.externalMessageId } })).toBe(1);
    // The undeleted enquiry's queued RFQ is left exactly as it was.
    expect((await db.outboundMessage.findFirstOrThrow({ where: { relatedId: kept.enquiryId } })).status).toBe("PENDING");
    expect((await db.sourcingMessage.findFirstOrThrow({ where: { enquiryId: kept.enquiryId } })).status).toBe("QUEUED");
    // Direct dispatch for the deleted enquiry id (as a stale worker or recovery would) sends nothing.
    const { dispatchPendingForEnquiry } = await import("../src/lib/unattended/planning");
    const direct = await dispatchPendingForEnquiry(seeded.enquiryId);
    expect(direct.sent).toBe(0);
    expect(getRecordedTransportMessages().filter((m) => m.kind !== "NOTIFICATION")).toHaveLength(0);
  });
}, 120000);

it("refuses to permanently delete an enquiry that has a sales order or purchase order and leaves it untouched", async () => {
  const organizationId = await makeOrg("orders");
  const seeded = await seedEnquiry(organizationId, "ORD-1", { paused: true, queued: true });
  await runWithTenant({ organizationId, source: "test" }, async () => {
    const quotation = await db.customerQuotation.create({
      data: { enquiryId: seeded.enquiryId, quoteNumber: "QT-ORD-1", version: 1, customerName: "Buyer", status: "SENT", currency: "AED" },
    });
    const salesOrder = await db.salesOrder.create({
      data: { orderNumber: "SO-ORD-1", idempotencyKey: "so-" + randomUUID(), quotationId: quotation.id, quotationVersion: 1, enquiryId: seeded.enquiryId, customerName: "Buyer", currency: "AED", status: "ORDER_CONFIRMED" },
    });
    const supplier = await db.supplier.create({ data: { name: "PO Supplier", email: "po@example.test", status: "ACTIVE" } });
    await db.purchaseOrder.create({ data: { poNumber: "PO-ORD-1", idempotencyKey: "po-" + randomUUID(), salesOrderId: salesOrder.id, supplierId: supplier.id, currency: "AED", status: "SENT" } });
  });

  const result = await runWithTenant({ organizationId, source: "test" }, () => permanentlyDeleteEnquiry({ organizationId, enquiryId: seeded.enquiryId }));
  expect(result.ok).toBe(false);
  if (!result.ok) {
    expect(result.code).toBe("HAS_ORDERS");
    expect(result.message).toContain("SO-ORD-1");
    expect(result.message).toContain("PO-ORD-1");
  }
  await runWithTenant({ organizationId, source: "test" }, async () => {
    expect(await db.enquiry.findFirst({ where: { id: seeded.enquiryId } })).not.toBeNull();
    expect(await db.backgroundJob.findFirst({ where: { id: seeded.jobId } })).not.toBeNull();
    expect((await db.sourcingMessage.findFirstOrThrow({ where: { id: seeded.sourcingMessageId! } })).status).toBe("QUEUED");
    expect((await db.outboundMessage.findFirstOrThrow({ where: { id: seeded.outboundId! } })).status).toBe("PENDING");
    expect((await db.message.findFirstOrThrow({ where: { id: seeded.messageId } })).enquiryId).toBe(seeded.enquiryId);
  });
}, 60000);

it("does not delete an enquiry that belongs to another organization", async () => {
  const orgA = await makeOrg("tenant-a");
  const orgB = await makeOrg("tenant-b");
  const a = await seedEnquiry(orgA, "TEN-A", { paused: true, queued: true });
  const b = await seedEnquiry(orgB, "TEN-B", { paused: true, queued: true });

  const cross = await runWithTenant({ organizationId: orgA, source: "test" }, () => permanentlyDeleteEnquiry({ organizationId: orgA, enquiryId: b.enquiryId }));
  expect(cross).toMatchObject({ ok: false, code: "NOT_FOUND" });
  const mismatched = await runWithTenant({ organizationId: orgA, source: "test" }, () => permanentlyDeleteEnquiry({ organizationId: orgB, enquiryId: b.enquiryId }));
  expect(mismatched.ok).toBe(false);

  expect(await rawDb.enquiry.findUnique({ where: { id: b.enquiryId } })).not.toBeNull();
  expect((await rawDb.sourcingMessage.findUniqueOrThrow({ where: { id: b.sourcingMessageId! } })).status).toBe("QUEUED");
  expect((await rawDb.outboundMessage.findUniqueOrThrow({ where: { id: b.outboundId! } })).status).toBe("PENDING");
  expect(await rawDb.backgroundJob.findUnique({ where: { id: b.jobId } })).not.toBeNull();
  expect(await rawDb.enquiry.findUnique({ where: { id: a.enquiryId } })).not.toBeNull();
}, 60000);
