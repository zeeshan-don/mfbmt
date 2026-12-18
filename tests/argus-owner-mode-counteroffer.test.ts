import { beforeEach, describe, expect, it, vi } from "vitest";
import { ingestCustomerCounterofferReply, processCustomerCounterofferReview } from "../src/lib/orders/customerCounteroffer";

const mocks = vi.hoisted(() => ({
  updateReview: vi.fn(),
  findReview: vi.fn(),
  findQuote: vi.fn(),
  updateQuote: vi.fn(),
  resetUnsentQuote: vi.fn(),
  repriceItem: vi.fn(),
  cancelApproval: vi.fn(),
  findApproval: vi.fn(),
  priorSend: vi.fn(),
  createDraft: vi.fn(),
  bindApproval: vi.fn(),
  workflowMode: vi.fn(),
  sendQuote: vi.fn(),
  sendOutbound: vi.fn(),
  enqueueJob: vi.fn(),
}));

vi.mock("../src/lib/db", () => {
  const db = {
    customerAcceptanceReview: { findFirst: mocks.findReview, updateMany: mocks.updateReview },
    customerQuotation: { findUnique: mocks.findQuote, update: mocks.updateQuote, updateMany: mocks.resetUnsentQuote },
    customerQuotationItem: { update: mocks.repriceItem },
    organization: { findUnique: vi.fn(async () => ({ taxEnabled: false })) },
    user: { findFirst: vi.fn(async () => ({ id: "owner" })) },
    approval: { updateMany: mocks.cancelApproval, findFirst: mocks.findApproval },
    $transaction: (work: (tx: unknown) => unknown): unknown => work(db),
  };
  return { db };
});
vi.mock("../src/lib/db-base", () => ({ rawDb: { outboundMessage: { findFirst: mocks.priorSend } } }));
vi.mock("../src/lib/tenant", () => ({ requireTenantId: vi.fn(async () => "test-org") }));
vi.mock("../src/lib/workflow/quotations", () => ({ createQuotationDraft: mocks.createDraft, sendApprovedQuotation: mocks.sendQuote }));
vi.mock("../src/lib/outbound/messages", () => ({
  sendOutboundOnce: mocks.sendOutbound, outboundOperationKey: (parts: string[]) => parts.join(":"),
}));
vi.mock("../src/lib/email/send", () => ({ sendEmail: vi.fn() }));
vi.mock("../src/lib/orders/customerAcceptance", () => ({ correlateCustomerReply: vi.fn() }));
vi.mock("../src/lib/workflow/jobs", () => ({ enqueueJob: mocks.enqueueJob }));
vi.mock("../src/lib/commercial/approvalBinding", () => ({ commercialWorkflowMode: mocks.workflowMode }));
vi.mock("../src/lib/commercial/sendFlow", () => ({ bindQuotationApproval: mocks.bindApproval }));

const seedReview = (status: string, revisedQuotationId: string | null = null) => ({
  id: "review-1",
  quotationId: "original",
  extractionJson: JSON.stringify({ status, requestedPrice: 80, targetPrice: 80, revisedQuotationId }),
});
const input = { reviewId: "review-1" };
const revised = { id: "revision", status: "AWAITING_APPROVAL", subtotal: 100, version: 2, items: [{ id: "line-1", unitPrice: 50, quantity: 2 }] };

describe("Counteroffer owner-approval workflow", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.findReview.mockResolvedValue(seedReview("REVISION_PENDING"));
    mocks.findQuote.mockImplementation(async ({ where }) => where.id === "original"
      ? { id: "original", enquiryId: "enquiry-1", subtotal: 100, customerEmail: "buyer@example.test" }
      : revised);
    mocks.createDraft.mockResolvedValue({ ok: true, quotationId: revised.id });
    mocks.bindApproval.mockResolvedValue({ ok: true, approvalId: "bound-approval" });
    mocks.workflowMode.mockResolvedValue("OWNER_APPROVAL");
    mocks.sendQuote.mockResolvedValue({ ok: true });
    mocks.priorSend.mockResolvedValue(null);
  });

  it("reprices before binding an approval, completes the job, and does not send", async () => {
    expect(await processCustomerCounterofferReview(input)).toMatchObject({ ok: true, quotationId: revised.id });
    expect(mocks.repriceItem).toHaveBeenCalledWith({ where: { id: "line-1" }, data: { unitPrice: 40, lineTotal: 80, priceStatus: "PRICED" } });
    expect(mocks.updateQuote).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ total: 80, status: "AWAITING_APPROVAL" }) }));
    expect(mocks.cancelApproval).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: "CANCELLED" }) }));
    expect(mocks.bindApproval).toHaveBeenCalledTimes(1);
    expect(mocks.bindApproval).toHaveBeenCalledWith(revised.id);
    expect(mocks.updateQuote.mock.invocationCallOrder[0]).toBeLessThan(mocks.bindApproval.mock.invocationCallOrder[0]);
    expect(JSON.parse(mocks.updateReview.mock.lastCall?.[0].data.extractionJson)).toMatchObject({
      status: "REVISION_AWAITING_APPROVAL", revisedQuotationId: revised.id,
    });
    expect(mocks.sendQuote).not.toHaveBeenCalled();
    expect(mocks.sendOutbound).not.toHaveBeenCalled();
  });

  it("a duplicate mailbox delivery or replay waits for the owner without another job or send", async () => {
    mocks.findReview.mockResolvedValue(seedReview("REVISION_AWAITING_APPROVAL", revised.id));
    expect(await ingestCustomerCounterofferReply({
      provider: "MICROSOFT365", externalMessageId: "test-mail", from: "buyer@example.test",
      body: "Could you lower the total to AED 80?",
    })).toMatchObject({ handled: true, duplicate: true, quotationId: revised.id });
    expect(await processCustomerCounterofferReview(input)).toMatchObject({ ok: true, duplicate: true, quotationId: revised.id });
    expect(mocks.enqueueJob).not.toHaveBeenCalled();
    expect(mocks.createDraft).not.toHaveBeenCalled();
    expect(mocks.bindApproval).not.toHaveBeenCalled();
    expect(mocks.sendQuote).not.toHaveBeenCalled();
  });

  it("legacy mode retains its automatic send path", async () => {
    mocks.workflowMode.mockResolvedValue("LEGACY_STANDING");
    expect(await processCustomerCounterofferReview(input)).toMatchObject({ ok: true, quotationId: revised.id });
    expect(mocks.updateQuote).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: "APPROVED" }) }));
    expect(mocks.bindApproval).not.toHaveBeenCalled();
    expect(mocks.sendQuote).toHaveBeenCalledTimes(1);
    expect(mocks.sendQuote).toHaveBeenCalledWith(expect.objectContaining({ quotationId: revised.id, channel: "EMAIL" }));
    expect(JSON.parse(mocks.updateReview.mock.lastCall?.[0].data.extractionJson)).toMatchObject({ status: "REVISION_SENT" });
  });

  it("recovery does not bind a second send when an older delivery is unresolved", async () => {
    mocks.findReview.mockResolvedValue(seedReview("REVISION_CREATED", revised.id));
    mocks.priorSend.mockResolvedValue({ status: "UNKNOWN" });
    expect(await processCustomerCounterofferReview(input)).toMatchObject({ ok: true, quotationId: revised.id, reason: /reconciled/ });
    expect(JSON.parse(mocks.updateReview.mock.lastCall?.[0].data.extractionJson)).toMatchObject({ status: "REVISION_UNCERTAIN" });
    expect(mocks.bindApproval).not.toHaveBeenCalled();
    expect(mocks.sendQuote).not.toHaveBeenCalled();
  });
});
