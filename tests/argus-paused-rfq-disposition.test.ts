import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { approveSupplierDraftsAction } from "../src/app/actions/supplierOutreach";
import { JOB_TYPES } from "../src/lib/constants";
import { processJob } from "../src/lib/workflow/process";
import { runWithTenant } from "../src/lib/tenant";
import { sendSupplierQuoteRequest } from "../src/lib/workflow/supplierQuotes";

const mocks = vi.hoisted(() => ({
  policy: vi.fn(), quote: vi.fn(), approve: vi.fn(), findApproval: vi.fn(), updateApproval: vi.fn(), updateQuote: vi.fn(),
  job: vi.fn(), grouped: vi.fn(), audit: vi.fn(), provider: vi.fn(), progress: vi.fn(),
}));
vi.mock("../src/lib/auth", () => ({ authorizeOwner: async () => ({ id: "owner", organizationId: "tenant", name: "Owner" }) }));
vi.mock("next/navigation", () => ({ redirect: (href: string) => { throw new Error(href); } }));
vi.mock("../src/lib/revalidate", () => ({ revalidateOrgPath: vi.fn() }));
vi.mock("../src/lib/suppliers/sendGuard", () => ({ supplierSendGuard: async () => ({ ok: true }) }));
vi.mock("../src/lib/db", () => ({
  db: {
    sourcingPolicy: { findFirst: mocks.policy },
    supplierQuote: { findUnique: mocks.quote, update: mocks.updateQuote },
    approval: { create: mocks.approve, findFirst: mocks.findApproval, update: mocks.updateApproval },
    backgroundJob: { findUnique: mocks.job },
  },
  rawDb: {},
}));
vi.mock("../src/lib/unattended/orchestrator", () => ({ runUnattendedForEnquiry: mocks.grouped }));
vi.mock("../src/lib/audit", () => ({ writeAudit: mocks.audit, notifyOwner: vi.fn() }));
vi.mock("../src/lib/email/send", () => ({ sendEmail: mocks.provider, activeEmailProvider: vi.fn() }));
vi.mock("../src/lib/workflow/progress", async (original) => ({
  ...await original<typeof import("../src/lib/workflow/progress")>(), recordProgress: mocks.progress,
}));

const quote = {
  id: "rfq", status: "DRAFT", organizationId: "tenant", supplierId: "supplier-id", enquiryId: "enquiry",
  enquiryItemId: null, supplier: { name: "Supplier" }, subject: "RFQ", messageBody: "Please quote",
};
function form() {
  const data = new FormData();
  data.set("quoteIds", quote.id);
  return data;
}
beforeEach(() => {
  vi.resetAllMocks();
  mocks.quote.mockResolvedValue(quote);
  mocks.approve.mockResolvedValue({ id: "approval" });
  mocks.job.mockResolvedValue({ id: "job", type: JOB_TYPES.SEND_SUPPLIER_RFQ, payloadJson: JSON.stringify({ supplierQuoteId: quote.id }) });
  mocks.grouped.mockResolvedValue({});
});
afterEach(() => { expect(mocks.provider).not.toHaveBeenCalled(); });

it("returns a paused policy block before delegating or attempting provider delivery", async () => {
  mocks.policy.mockResolvedValue({ pausedAt: new Date() });
  await expect(sendSupplierQuoteRequest(quote.id)).resolves.toMatchObject({ ok: false, disposition: "POLICY_BLOCKED" });
  expect(mocks.grouped).not.toHaveBeenCalled();
  expect(mocks.quote).not.toHaveBeenCalled();

  await expect(processJob("job", "test-worker")).resolves.toMatchObject({
    ok: false, failure: { kind: "POLICY_BLOCKED", retry: false, message: /paused.*no RFQ was sent/i },
  });
  expect(mocks.grouped).not.toHaveBeenCalled();
});

it("fails closed on a policy read error, but allows verified no-policy legacy approval checks", async () => {
  mocks.policy.mockRejectedValueOnce(new Error("Transient read error"));
  await expect(sendSupplierQuoteRequest(quote.id)).resolves.toMatchObject({
    ok: false, disposition: "POLICY_BLOCKED", detail: "Could not verify sourcing settings. No RFQ was sent.",
  });
  expect(mocks.quote).not.toHaveBeenCalled();
  expect(mocks.grouped).not.toHaveBeenCalled();

  mocks.policy.mockResolvedValueOnce(null);
  mocks.findApproval.mockResolvedValueOnce(null);
  await runWithTenant({ organizationId: "tenant", source: "test" }, async () => {
    await expect(sendSupplierQuoteRequest(quote.id)).resolves.toMatchObject({ ok: false, detail: /not been approved/i });
  });
  expect(mocks.findApproval).toHaveBeenCalledOnce();
  expect(mocks.grouped).not.toHaveBeenCalled();
});

it("tells owner batch approval that a paused draft was not sent instead of counting it", async () => {
  mocks.policy.mockResolvedValue({ pausedAt: new Date() });
  await expect(approveSupplierDraftsAction(form())).rejects.toThrow(/outreach\?error=.*paused/i);
  expect(mocks.grouped).not.toHaveBeenCalled();
  expect(mocks.audit.mock.calls.some(([event]) => event.action === "supplier_quote.batch_sent")).toBe(false);
});

it("keeps unpaused hand-off without counting it as an individual email", async () => {
  mocks.policy.mockResolvedValue({ pausedAt: null });
  await expect(processJob("job", "test-worker")).resolves.toMatchObject({ ok: true, message: /grouped sourcing.*no email/i });
  await expect(approveSupplierDraftsAction(form())).rejects.toThrow("/suppliers/outreach?delegated=1");
  expect(mocks.grouped).toHaveBeenCalledTimes(2);
  expect(mocks.audit).toHaveBeenCalledWith(expect.objectContaining({ action: "supplier_quote.batch_delegated" }));
  expect(mocks.audit.mock.calls.some(([event]) => event.action === "supplier_quote.batch_sent")).toBe(false);
});
