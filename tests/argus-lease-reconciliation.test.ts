import { beforeEach, expect, it, vi } from "vitest";
import { dispatchPendingForEnquiry } from "../src/lib/unattended/planning";

const mocks = vi.hoisted(() => ({ messages: vi.fn(), ledger: vi.fn(), update: vi.fn(), event: vi.fn(), transport: vi.fn() }));
vi.mock("../src/lib/db", () => ({
  db: {
    sourcingPolicy: { findFirst: async () => null },
    sourcingMessage: { findMany: mocks.messages },
    sourcingEvent: { create: mocks.event },
  },
  rawDb: { $queryRaw: mocks.ledger, $executeRaw: mocks.update },
}));
vi.mock("../src/lib/unattended/transport", () => ({ deliverThroughTransport: mocks.transport }));
beforeEach(() => { vi.resetAllMocks(); });

const fixture = {
  id: "sourcing", organizationId: "tenant", status: "SENDING", operationKey: "test-operation",
  outboundMessageId: "outbound", enquiryId: "enquiry",
};

it("reconciles an already UNKNOWN ledger once without attempting delivery", async () => {
  // A stale worker snapshot on replay still cannot record the transition twice.
  mocks.messages.mockResolvedValue([fixture]);
  mocks.ledger.mockResolvedValue([{ status: "UNKNOWN", leaseExpiresAt: null }]);
  mocks.update.mockResolvedValueOnce(1).mockResolvedValueOnce(0);
  await expect(dispatchPendingForEnquiry("enquiry")).resolves.toMatchObject({ attempted: 0, sent: 0, uncertain: 1 });
  await expect(dispatchPendingForEnquiry("enquiry")).resolves.toMatchObject({ attempted: 0, sent: 0, uncertain: 0, skipped: 1 });
  expect(mocks.event).toHaveBeenCalledOnce();
  expect(mocks.event).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ type: "message.uncertain" }) }));
  expect(mocks.transport).not.toHaveBeenCalled();
  expect(mocks.update.mock.calls[0][0].join("")).toMatch(/sm.status = 'SENDING'.*om.status = 'UNKNOWN'/s);
});

it("does not mark a send uncertain if the provider completed it during expired-lease recovery", async () => {
  mocks.messages.mockResolvedValue([fixture]);
  mocks.ledger.mockResolvedValueOnce([{ status: "SENDING", leaseExpiresAt: new Date(0) }])
    .mockResolvedValueOnce([{ status: "SENT" }]);
  mocks.update.mockResolvedValueOnce(0); // ledger compare-and-set lost to confirmed delivery
  await expect(dispatchPendingForEnquiry("enquiry")).resolves.toMatchObject({ attempted: 0, sent: 0, uncertain: 0, skipped: 1 });
  expect(mocks.update).toHaveBeenCalledOnce();
  expect(mocks.event).not.toHaveBeenCalled();
  expect(mocks.transport).not.toHaveBeenCalled();
});
