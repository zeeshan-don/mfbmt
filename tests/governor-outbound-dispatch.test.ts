import { randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { db, rawDb } from "../src/lib/db";
import { runWithTenant } from "../src/lib/tenant";
import { dispatchPendingForEnquiry, enqueueUnattendedMessage } from "../src/lib/unattended/planning";
import { saveSourcingPolicy } from "../src/lib/unattended/policy";
import { configureRecordingTransport, getRecordedTransportMessages, resetRecordedTransportMessages } from "../src/lib/unattended/transport";
import { enquiryRfqSendAttention } from "../src/lib/enquiries/overview-send-attention";
import { assertIsolatedTestEnvironment } from "./acceptance/argus-flow";

const fakeReview = vi.hoisted(() => vi.fn());
const rollout = vi.hoisted(() => ({ enabled: true }));
vi.mock("../src/lib/ai/governor", () => ({ governorEnabled: () => rollout.enabled, reviewWithGovernor: fakeReview }));

afterEach(() => {
  configureRecordingTransport(null);
  resetRecordedTransportMessages();
  fakeReview.mockReset();
  rollout.enabled = true;
});

it("the real unattended dispatch path holds a contradicted draft, then sends a corrected draft exactly once", async () => {
  assertIsolatedTestEnvironment();
  const key = randomUUID().slice(0, 8);
  const org = await rawDb.organization.create({ data: {
    slug: `governor-dispatch-${key}`, name: "Governor Dispatch Test", country: "AE",
    timezone: "Asia/Dubai", defaultCurrency: "AED", status: "ACTIVE",
  } });
  configureRecordingTransport({ mode: "record" });
  await runWithTenant({ organizationId: org.id, source: "test" }, async () => {
    const policy = await saveSourcingPolicy({ outreachEnabled: true, paused: false });
    const supplier = await db.supplier.create({ data: {
      name: "Valve Company", email: `governor-${key}@example.test`, status: "ACTIVE", identityStatus: "VERIFIED",
    } });
    const enquiry = await db.enquiry.create({ data: {
      publicRef: `GOV-${key}`, channel: "MANUAL", rawText: "Please quote below", currency: "AED", status: "READY",
    } });
    const item = await db.enquiryItem.create({ data: {
      enquiryId: enquiry.id, lineNo: 18, description: "Class 600 wafer check valve", quantity: 4, unit: "pcs",
    } });
    const thread = await db.supplierThread.create({ data: {
      enquiryId: enquiry.id, supplierId: supplier.id, supplierEmail: supplier.email!,
      token: randomUUID(), correlationToken: randomUUID(),
      lines: { create: { organizationId: org.id, enquiryItemId: item.id, lineNo: 18, requestedQty: 4, unit: "pcs" } },
    } });
    const queued = await enqueueUnattendedMessage({
      enquiryId: enquiry.id, threadId: thread.id, kind: "RFQ_INITIAL", round: 1,
      operationKey: `governor-dispatch:${key}`, recipient: supplier.email!, subject: "Valve RFQ",
      body: "Line 18: Class 600 gate valve; 4 pcs.", policyVersion: policy.version,
      decision: { permission: "automatic_within_policy" },
    });
    rollout.enabled = false;
    await db.enquiryItem.update({ where: { id: item.id }, data: {
      extractedJson: JSON.stringify({ rowReview: { flags: ["conflicting_source_variant"], reviewed: false } }),
    } });
    await expect(dispatchPendingForEnquiry(enquiry.id)).resolves.toMatchObject({ attempted: 0, blocked: 1, sent: 0 });
    expect(fakeReview).not.toHaveBeenCalled();
    expect(getRecordedTransportMessages()).toHaveLength(0);
    await expect(enquiryRfqSendAttention(org.id, enquiry.id)).resolves.toEqual([{ status: "GOVERNOR_HOLD", lineNumbers: [18] }]);
    await db.enquiryItem.update({ where: { id: item.id }, data: { extractedJson: "{}" } });
    rollout.enabled = true;

    fakeReview.mockResolvedValueOnce({ ok: true, data: { decision: "BLOCK", issue: "WRONG_SPEC", draftExcerpt: "gate valve" } });
    await expect(dispatchPendingForEnquiry(enquiry.id)).resolves.toMatchObject({ attempted: 0, blocked: 1, sent: 0 });
    await expect(dispatchPendingForEnquiry(enquiry.id)).resolves.toMatchObject({ attempted: 0, blocked: 1, sent: 0 });
    expect(fakeReview).toHaveBeenCalledTimes(1);
    expect(getRecordedTransportMessages()).toHaveLength(0);
    await expect(rawDb.outboundMessage.findUnique({ where: { id: queued.outboundId! } })).resolves.toMatchObject({ status: "PENDING", attempts: 0 });
    await expect(enquiryRfqSendAttention(org.id, enquiry.id)).resolves.toEqual([{ status: "GOVERNOR_HOLD", lineNumbers: [18] }]);

    const corrected = "Line 18: Class 600 wafer check valve; 4 pcs.";
    // Simulate replacing the draft while preserving the operation key. The old verdict cannot authorize the new text.
    await db.sourcingMessage.update({ where: { id: queued.message!.id }, data: { body: corrected } });
    await rawDb.outboundMessage.update({ where: { id: queued.outboundId! }, data: { body: corrected } });
    fakeReview.mockResolvedValueOnce({ ok: true, data: { decision: "PASS", issue: "NONE", draftExcerpt: "" } });
    await expect(dispatchPendingForEnquiry(enquiry.id)).resolves.toMatchObject({ attempted: 1, sent: 1 });
    await expect(dispatchPendingForEnquiry(enquiry.id)).resolves.toMatchObject({ attempted: 0, sent: 0 });
    expect(getRecordedTransportMessages()).toHaveLength(1);
    expect(getRecordedTransportMessages()[0].text).toBe(corrected);
  });
});
