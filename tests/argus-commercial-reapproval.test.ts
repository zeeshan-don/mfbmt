import { beforeEach, expect, it, vi } from "vitest";
import { enqueueReviewedCommercialMessage } from "../src/lib/commercial/approvedQueue";

const mocks = vi.hoisted(() => ({ source: vi.fn(), approval: vi.fn(), ledger: vi.fn(), update: vi.fn(), enqueue: vi.fn(), lock: vi.fn() }));
vi.mock("../src/lib/db", () => ({
  db: {
    $transaction: (work: (tx: unknown) => unknown) => work({
      sourcingMessage: { findUnique: mocks.source, updateMany: mocks.update },
      outboundMessage: { updateMany: mocks.ledger },
      approval: { findFirst: mocks.approval },
    }),
  },
}));
vi.mock("../src/lib/commercial/enquiryLock", () => ({ lockCommercialEnquiry: mocks.lock }));
vi.mock("../src/lib/email/mailboxes", () => ({
  mailboxRoleForApprovalType: () => "PROCUREMENT",
  mailboxSenderForRole: async () => "procurement@example.test",
}));
vi.mock("../src/lib/unattended/planning", () => ({ enqueueUnattendedMessage: mocks.enqueue }));

const input = {
  enquiryId: "enquiry", kind: "CUSTOMER_PO" as const, threadId: null, round: 1,
  operationKey: "supplier-po:po", recipient: "new@example.test", subject: "Current purchase order", body: "Current terms",
  policyVersion: 2, decision: { relatedId: "po" },
  attachmentStorage: [{ filename: "PO.pdf", contentType: "application/pdf", storagePath: "PO.pdf", sha256: "digest", sizeBytes: 83 }],
};
const binding = { organizationId: "tenant", entityId: "po", approvalId: "owner-approved", hash: "current-hash", approvedSender: "procurement@example.test" };
const existing = { id: "source", outboundMessageId: "outbox", enquiryId: "enquiry", kind: "CUSTOMER_PO", status: "CANCELLED", decisionJson: '{"relatedId":"po","outboundGovernor":{"stale":true}}' };

beforeEach(() => {
  vi.resetAllMocks();
  mocks.source.mockResolvedValue(existing);
  mocks.approval.mockResolvedValue({
    id: binding.approvalId, status: "APPROVED", contentHash: binding.hash, boundRecipient: input.recipient,
    boundSender: binding.approvedSender, boundMailboxRole: "PROCUREMENT",
  });
  mocks.update.mockResolvedValue({ count: 1 });
});

it("refreshes both cancelled pre-transport rows under the lock without changing the operation key", async () => {
  mocks.ledger.mockResolvedValue({ count: 1 });
  await enqueueReviewedCommercialMessage(input, binding);
  expect(mocks.lock).toHaveBeenCalledWith(expect.anything(), input.enquiryId);
  expect(mocks.ledger).toHaveBeenCalledWith(expect.objectContaining({
    where: expect.objectContaining({ id: "outbox", operationKey: input.operationKey, attempts: 0, claimedAt: null, sentAt: null, reconciledAt: null }),
    data: expect.objectContaining({ status: "PENDING", recipient: input.recipient, body: input.body }),
  }));
  const [{ where, data }] = mocks.update.mock.calls[0];
  expect(where).toMatchObject({ id: "source", operationKey: input.operationKey, status: "CANCELLED" });
  expect(data).toMatchObject({ status: "QUEUED", recipient: input.recipient, body: input.body });
  expect(JSON.parse(data.attachmentStorageJson)).toEqual(input.attachmentStorage);
  expect(JSON.parse(data.decisionJson)).not.toHaveProperty("outboundGovernor");
  expect(mocks.enqueue).not.toHaveBeenCalled();
});

it("leaves the source untouched when the ledger reports an attempted, claimed, or reconciled row", async () => {
  mocks.ledger.mockResolvedValue({ count: 0 });
  await enqueueReviewedCommercialMessage(input, binding);
  expect(mocks.ledger).toHaveBeenCalledWith(expect.objectContaining({
    where: expect.objectContaining({ attempts: 0, claimToken: null, providerMessageId: null, reconciledAt: null }),
  }));
  expect(mocks.update).not.toHaveBeenCalled();
  expect(mocks.enqueue).not.toHaveBeenCalled();
});

it("requires the latest matching owner approval before trying to reopen a cancelled message", async () => {
  mocks.approval.mockResolvedValue({ id: "different-approval", status: "APPROVED" });
  await enqueueReviewedCommercialMessage(input, binding);
  expect(mocks.ledger).not.toHaveBeenCalled();
  expect(mocks.update).not.toHaveBeenCalled();
});
