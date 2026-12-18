import { beforeEach, describe, expect, it, vi } from "vitest";
import { sendSupplierPurchaseOrder } from "../src/lib/orders/purchaseOrders";
import { sendApprovedQuotation } from "../src/lib/workflow/quotations";

const mocks = vi.hoisted(() => ({
  getQuote: vi.fn(),
  updateQuote: vi.fn(),
  getPo: vi.fn(),
  commercialWorkflowMode: vi.fn(),
  sendOutboundOnce: vi.fn(),
  sendEmail: vi.fn(),
}));

vi.mock("../src/lib/db", () => ({
  db: {
    customerQuotation: { findUnique: mocks.getQuote, update: mocks.updateQuote },
    purchaseOrder: { findUnique: mocks.getPo },
  },
}));
vi.mock("../src/lib/commercial/approvalBinding", () => ({
  commercialWorkflowMode: mocks.commercialWorkflowMode,
}));
vi.mock("../src/lib/outbound/messages", () => ({ sendOutboundOnce: mocks.sendOutboundOnce }));
vi.mock("../src/lib/email/send", () => ({ sendEmail: mocks.sendEmail }));

describe("Owner-approval mode legacy commercial send entry points", () => {
  const actor = { userId: "owner", actorLabel: "Owner", to: "replacement@example.test" };

  beforeEach(() => {
    vi.resetAllMocks();
    mocks.getQuote.mockResolvedValue({ id: "quote-1", organizationId: "test-org", status: "APPROVED" });
    mocks.getPo.mockResolvedValue({ id: "po-1", organizationId: "test-org", status: "APPROVED" });
    mocks.commercialWorkflowMode.mockResolvedValue("OWNER_APPROVAL");
  });

  it("direct quote send and manual confirmation stop before updating or contacting a recipient", async () => {
    for (const channel of ["EMAIL", "WHATSAPP", "MANUAL"] as const) {
      const result = await sendApprovedQuotation({ quotationId: "quote-1", channel, ...actor });
      expect(result).toMatchObject({ ok: false, error: /open approvals/i });
    }
    expect(mocks.updateQuote).not.toHaveBeenCalled();
    expect(mocks.sendOutboundOnce).not.toHaveBeenCalled();
    expect(mocks.sendEmail).not.toHaveBeenCalled();
  });

  it("direct PO send stops before contacting a recipient", async () => {
    const result = await sendSupplierPurchaseOrder({ purchaseOrderId: "po-1", ...actor });
    expect(result).toMatchObject({ ok: false, error: /open approvals/i });
    expect(mocks.sendOutboundOnce).not.toHaveBeenCalled();
    expect(mocks.sendEmail).not.toHaveBeenCalled();
  });

  it("preserves the legacy path and its document approval requirement", async () => {
    mocks.commercialWorkflowMode.mockResolvedValue("LEGACY_STANDING");
    mocks.getQuote.mockResolvedValue({ organizationId: "test-org", status: "AWAITING_APPROVAL" });
    mocks.getPo.mockResolvedValue({ organizationId: "test-org", status: "AWAITING_APPROVAL" });
    expect(await sendApprovedQuotation({ quotationId: "quote-1", channel: "EMAIL", ...actor })).toMatchObject({
      ok: false, error: /must be approved/i,
    });
    expect(await sendSupplierPurchaseOrder({ purchaseOrderId: "po-1", ...actor })).toMatchObject({
      ok: false, error: /must be owner-approved/i,
    });
  });
});
