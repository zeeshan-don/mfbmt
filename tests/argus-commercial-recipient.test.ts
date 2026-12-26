import { beforeEach, describe, expect, it, vi } from "vitest";
import { dispatchPendingForEnquiry } from "../src/lib/unattended/planning";

const mocks = vi.hoisted(() => ({
  policy: vi.fn(), messages: vi.fn(), update: vi.fn(), quote: vi.fn(), po: vi.fn(), invoice: vi.fn(),
  event: vi.fn(), approve: vi.fn(), transport: vi.fn(), readPdf: vi.fn(), tx: vi.fn(), claim: vi.fn(),
}));

vi.mock("../src/lib/db", () => ({
  db: {
    sourcingPolicy: { findFirst: mocks.policy },
    sourcingMessage: { findMany: mocks.messages, update: mocks.update },
    customerQuotation: { findUnique: mocks.quote },
    purchaseOrder: { findUnique: mocks.po },
    customerInvoice: { findUnique: mocks.invoice },
    sourcingEvent: { create: mocks.event },
    $transaction: mocks.tx,
  },
  rawDb: { sourcingPolicy: { findUnique: mocks.policy }, appSetting: { findUnique: async () => null } },
}));
vi.mock("../src/lib/email/mailboxes", async (original) => ({
  ...await original<typeof import("../src/lib/email/mailboxes")>(),
  mailboxAddressForRole: async () => "sending@example.test",
}));
vi.mock("../src/lib/commercial/approvalBinding", async (original) => ({
  ...await original<typeof import("../src/lib/commercial/approvalBinding")>(),
  assertCommercialSendAllowed: mocks.approve,
}));
vi.mock("../src/lib/storage", () => ({ readBuffer: mocks.readPdf }));
vi.mock("../src/lib/commercial/enquiryLock", () => ({ lockCommercialEnquiry: async () => undefined }));
vi.mock("../src/lib/ai/governor", () => ({ governorEnabled: () => false, reviewWithGovernor: vi.fn() }));
vi.mock("../src/lib/supervisor", () => ({ supervise: async () => undefined }));
vi.mock("../src/lib/unattended/transport", () => ({ deliverThroughTransport: mocks.transport }));

const queuedRecipient = "previous@example.test";
const fixture = (kind: string) => ({
  id: "message-" + kind, enquiryId: "enquiry", organizationId: "organization",
  status: "QUEUED", kind, operationKey: "operation-" + kind, threadId: null, batchId: null,
  recipient: queuedRecipient, subject: "Document", body: "Please find the PDF attached.",
  outboundMessageId: null as string | null,
  decisionJson: JSON.stringify({ relatedId: "document" }),
});

beforeEach(() => {
  vi.resetAllMocks();
  mocks.policy.mockResolvedValue({ organizationId: "organization", commercialWorkflow: "OWNER_APPROVAL", pausedAt: null });
  mocks.event.mockResolvedValue(undefined);
});

describe("commercial dispatch authoritative recipient", () => {
  it.each(["recipient@example.test", "", null])("holds all stale destinations before approval/PDF/transport: %s", async (current) => {
    mocks.messages.mockResolvedValue([fixture("CUSTOMER_QUOTE"), fixture("CUSTOMER_PO"), fixture("CUSTOMER_INVOICE")]);
    mocks.quote.mockResolvedValue({ customerEmail: current });
    mocks.po.mockResolvedValue({ supplier: { email: current } });
    mocks.invoice.mockResolvedValue({ status: "ISSUED", salesOrder: { customerEmail: current }, customer: { email: queuedRecipient } });

    await expect(dispatchPendingForEnquiry("enquiry")).resolves.toMatchObject({ blocked: 3, attempted: 0, sent: 0 });
    expect(mocks.update).toHaveBeenCalledTimes(3);
    for (const [update] of mocks.update.mock.calls) {
      expect(update.data).toMatchObject({ status: "CANCELLED", error: /recipient changed or was removed/i });
    }
    expect(mocks.readPdf).not.toHaveBeenCalled();
    expect(mocks.approve).not.toHaveBeenCalled();
    expect(mocks.tx).not.toHaveBeenCalled();
    expect(mocks.transport).not.toHaveBeenCalled();
  });

  it("uses the normalized accepted sales order address but rechecks it before claiming", async () => {
    const message = { ...fixture("CUSTOMER_INVOICE"), outboundMessageId: "invoice-outbound" };
    mocks.messages.mockResolvedValueOnce([message]).mockResolvedValueOnce([]);
    mocks.invoice.mockResolvedValue({
      id: "document", status: "ISSUED", invoiceDate: new Date("2026-12-19"), lines: [], total: 10,
      salesOrder: { customerEmail: " " + queuedRecipient.toUpperCase() + " " },
      customer: { email: "new-profile@example.test" }, pdfPath: "test.pdf",
    });
    mocks.readPdf.mockResolvedValue(Buffer.from("%PDF mock"));
    mocks.approve.mockResolvedValue({ ok: true, approvalId: "approval" });
    const updateOutbox = vi.fn();
    const readCurrentInvoice = vi.fn().mockResolvedValue({ salesOrder: { customerEmail: "corrected@example.test" } });
    mocks.tx.mockImplementation(async (callback) => callback({
      sourcingMessage: { findUnique: async () => message, update: mocks.update },
      customerInvoice: { findUnique: readCurrentInvoice },
      outboundMessage: { updateMany: updateOutbox },
      $queryRaw: mocks.claim,
    }));

    await expect(dispatchPendingForEnquiry("enquiry", { exactCommercialOperationKey: message.operationKey })).resolves.toMatchObject({ blocked: 1, attempted: 0, sent: 0 });
    expect(mocks.approve).toHaveBeenCalledWith(expect.objectContaining({ type: "CUSTOMER_INVOICE", currentRecipient: queuedRecipient }));
    expect(readCurrentInvoice).toHaveBeenCalledOnce();
    expect(mocks.messages).toHaveBeenNthCalledWith(1, expect.objectContaining({ where: expect.objectContaining({ enquiryId: "enquiry", operationKey: message.operationKey }) }));
    expect(updateOutbox).toHaveBeenCalledWith(expect.objectContaining({
      data: { status: "CANCELLED", lastError: expect.stringMatching(/recipient changed/i) },
    }));
    expect(mocks.claim).not.toHaveBeenCalled();
    expect(mocks.transport).not.toHaveBeenCalled();
  });
});
