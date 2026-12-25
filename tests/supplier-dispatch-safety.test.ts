import { dispatchPendingForEnquiry } from "../src/lib/unattended/planning";
import { createHash } from "node:crypto";
import ExcelJS from "exceljs";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { consolidatedRfqSupplierIsEligible, verifiedSupplierDispatchAttachments } from "../src/lib/unattended/supplierDispatchSafety";

const baseSupplier = { status: "ACTIVE", isDemo: false, doNotContact: false, bouncedAt: null as Date | null,
  email: "rfq@vendor.example", contacts: [{ email: "procurement@vendor.example" }] };
const baseRecipient = { queuedRecipient: " RFQ@Vendor.Example ", pinnedBatchRecipient: "rfq@vendor.example",
  batchStatus: "QUEUED", supplier: baseSupplier, excluded: [] as string[] };

describe("consolidated RFQ current supplier and exact recipient", () => {
  it("permits a still-authorized pinned contact case-insensitively", () => {
    expect(consolidatedRfqSupplierIsEligible(baseRecipient)).toBe(true);
  });
  it.each([
    { doNotContact: true }, { status: "BLOCKED" }, { status: "INACTIVE" },
    { bouncedAt: new Date("2026-01-01") }, { isDemo: true },
    { email: "replacement@vendor.example" },
    { email: "replacement@vendor.example", contacts: [{ email: "rfq@vendor.example" }] },
  ])("blocks a currently disallowed or replaced supplier contact (%j)", (changes) => {
    expect(consolidatedRfqSupplierIsEligible({ ...baseRecipient, supplier: { ...baseSupplier, ...changes } })).toBe(false);
  });
  it("blocks excluded addresses, including a supplier address not selected to send", () => {
    expect(consolidatedRfqSupplierIsEligible({ ...baseRecipient, excluded: ["RFQ@vendor.example"] })).toBe(false);
    expect(consolidatedRfqSupplierIsEligible({ ...baseRecipient, excluded: ["procurement@vendor.example"] })).toBe(false);
  });
  it("refuses a newly pinned address, a closed batch and a missing supplier", () => {
    expect(consolidatedRfqSupplierIsEligible({ ...baseRecipient, pinnedBatchRecipient: "procurement@vendor.example" })).toBe(false);
    expect(consolidatedRfqSupplierIsEligible({ ...baseRecipient, batchStatus: "CANCELLED" })).toBe(false);
    expect(consolidatedRfqSupplierIsEligible({ ...baseRecipient, supplier: null })).toBe(false);
  });
});

describe("queued supplier attachment manifest", () => {
  const filename = "rfq.xlsx";
  const contentType = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
  const path = "fixture/org/workbook";
  const body = "A spreadsheet with editable quotation columns is attached. Please reply with the completed workbook.";
  let bytes: Buffer;
  let attachmentsJson: string;
  let storageRow: { filename: string; contentType: string; sizeBytes: number; storagePath: string; sha256: string };
  beforeAll(async () => {
    const workbook = new ExcelJS.Workbook();
    workbook.addWorksheet("RFQ").addRow(["Item", "Quantity", "Quote"]);
    bytes = Buffer.from(await workbook.xlsx.writeBuffer());
    storageRow = { filename, contentType, sizeBytes: bytes.length, storagePath: path,
      sha256: createHash("sha256").update(bytes).digest("hex") };
    attachmentsJson = JSON.stringify([{ filename, contentType, size: bytes.length }]);
  });

  const read = () => vi.fn().mockImplementation(async (requested: string) => {
    if (requested !== path) throw new Error("Not found");
    return bytes;
  });
  const input = () => ({ body, html: null, companyRfq: true, attachmentsJson,
    attachmentStorageJson: JSON.stringify([storageRow]) });

  it("passes only the unchanged queued workbook bytes to transport preparation", async () => {
    const load = read();
    await expect(verifiedSupplierDispatchAttachments(input(), load)).resolves.toMatchObject({ ok: true,
      attachments: [{ filename, contentType, content: bytes }],
      attachmentHashes: [{ filename, sha256: storageRow.sha256, size: bytes.length }] });
    expect(load).toHaveBeenCalledTimes(1);
    expect(load).toHaveBeenCalledWith(path);
  });

  it("never sends cover-note-only when both attachment records disappear", async () => {
    const load = read();
    await expect(verifiedSupplierDispatchAttachments({ ...input(), attachmentsJson: "[]", attachmentStorageJson: "[]" }, load))
      .resolves.toMatchObject({ ok: false, supplierSafetyHold: true, reason: expect.stringContaining("promised workbook") });
    expect(load).not.toHaveBeenCalled();
  });

  it("permits a genuine company inline RFQ when no workbook was ever promised", async () => {
    await expect(verifiedSupplierDispatchAttachments({ ...input(), body: "You may reply in the email body or with a spreadsheet.",
      attachmentsJson: "[]", attachmentStorageJson: "[]" }, read())).resolves.toEqual({ ok: true, attachments: [], attachmentHashes: [] });
  });

  it("blocks missing metadata, malformed JSON, changed file type, and missing storage path", async () => {
    for (const attachmentStorageJson of ["[]", "malformed", "[null]", JSON.stringify([{ ...storageRow, contentType: "text/plain" }]),
      JSON.stringify([{ ...storageRow, storagePath: "" }])]) {
      const load = read();
      await expect(verifiedSupplierDispatchAttachments({ ...input(), attachmentStorageJson }, load))
        .resolves.toMatchObject({ ok: false, supplierSafetyHold: true });
      expect(load).not.toHaveBeenCalled();
    }
  });

  it.each(["ENOENT", "EACCES"])("blocks missing or unreadable workbook bytes (%s)", async (failure) => {
    await expect(verifiedSupplierDispatchAttachments(input(), vi.fn().mockRejectedValue(new Error(failure))))
      .resolves.toMatchObject({ ok: false, supplierSafetyHold: true, reason: expect.stringContaining("missing or unreadable") });
  });

  it("blocks replaced bytes even if file size has not changed", async () => {
    const altered = Buffer.from(bytes);
    altered[0] = altered[0]! ^ 0x01;
    await expect(verifiedSupplierDispatchAttachments(input(), vi.fn().mockResolvedValue(altered)))
      .resolves.toMatchObject({ ok: false, supplierSafetyHold: true, reason: expect.stringContaining("changed") });
  });
});

const mock = vi.hoisted(() => ({
  governor: vi.fn(),
  claimRfq: vi.fn(),
  cancelRecipient: vi.fn(),
  read: vi.fn(),
  review: vi.fn(),
  transport: vi.fn(),
  db: {
    appSetting: { findFirst: vi.fn().mockResolvedValue(null) },
    sourcingPolicy: { findFirst: vi.fn() },
    sourcingMessage: { findMany: vi.fn(), findFirst: vi.fn(), updateMany: vi.fn(), update: vi.fn() },
    sourcingBatch: { findFirst: vi.fn(), updateMany: vi.fn() },
    sourcingBatchLineAllocation: { findMany: vi.fn() },
    enquiry: { findMany: vi.fn() },
    enquiryItem: { findMany: vi.fn() },
    supplier: { findFirst: vi.fn() },
    excludedContact: { findMany: vi.fn() },
    sourcingEvent: { create: vi.fn() },
  },
  rawDb: { $queryRaw: vi.fn(), $executeRaw: vi.fn() },
}));
vi.mock("../src/lib/db", () => ({ db: mock.db, rawDb: mock.rawDb }));
vi.mock("../src/lib/unattended/rfqDispatchLedger", async (original) => ({
  ...await original<typeof import("../src/lib/unattended/rfqDispatchLedger")>(),
  rfqDispatchRecoveryCandidates: vi.fn().mockResolvedValue(new Set()),
  claimLinkedRfqDispatch: mock.claimRfq,
  cancelIneligibleCompanyRfqBeforeClaim: mock.cancelRecipient,
  finalizeLinkedRfqDispatch: vi.fn().mockResolvedValue(true),
  cancelLinkedRfqBeforeClaim: vi.fn().mockResolvedValue(true),
}));
vi.mock("../src/lib/ai/governor", async (original) => ({
  ...await original<typeof import("../src/lib/ai/governor")>(), governorEnabled: mock.governor,
}));
vi.mock("../src/lib/unattended/outboundGovernor", async (original) => ({
  ...await original<typeof import("../src/lib/unattended/outboundGovernor")>(), verifyOutboundDraft: mock.review,
}));
vi.mock("../src/lib/storage", async (original) => ({
  ...await original<typeof import("../src/lib/storage")>(), readBuffer: mock.read,
}));
vi.mock("../src/lib/unattended/transport", async (original) => ({
  ...await original<typeof import("../src/lib/unattended/transport")>(), deliverThroughTransport: mock.transport,
}));
vi.mock("../src/lib/email/mailboxes", async (original) => ({
  ...await original<typeof import("../src/lib/email/mailboxes")>(),
  mailboxAddressForRole: vi.fn().mockResolvedValue("procurement@buyer.example"),
}));
vi.mock("../src/lib/supervisor", async (original) => ({
  ...await original<typeof import("../src/lib/supervisor")>(), supervise: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../src/lib/workflow/procurementReadiness", async (original) => ({
  ...await original<typeof import("../src/lib/workflow/procurementReadiness")>(), procurementReadiness: () => ({ canRequest: true }),
}));

describe("threadless company RFQ dispatch with recording-only transport", () => {
  const description = "Valve DN25 ASME B16.34";
  const body = "Valve DN25. A spreadsheet with editable quotation columns is attached.";
  const filename = "rfq.xlsx";
  const contentType = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
  let content: Buffer;
  beforeAll(async () => {
    const workbook = new ExcelJS.Workbook();
    workbook.addWorksheet("RFQ").addRow([description, 3, "pcs"]);
    content = Buffer.from(await workbook.xlsx.writeBuffer());
  });
  const fixture = (governor: boolean) => {
    vi.clearAllMocks();
    mock.governor.mockReturnValue(governor);
    mock.cancelRecipient.mockResolvedValue(true);
    mock.claimRfq.mockResolvedValue("recording-only-claim");
    mock.review.mockImplementation(async ({ evidence }) => evidence ? { ok: true } :
      { ok: false, reason: "Missing current evidence in fixture", retryable: false });
    mock.read.mockResolvedValue(content);
    mock.transport.mockResolvedValue({ outcome: "SENT", simulated: true, providerMessageId: "fixture-recorded" });
    mock.db.sourcingEvent.create.mockResolvedValue({});
    mock.db.sourcingMessage.updateMany.mockResolvedValue({ count: 1 });
    mock.rawDb.$queryRaw.mockResolvedValue([{ id: "outbound" }]);
    mock.rawDb.$executeRaw.mockResolvedValue(1);
    mock.db.sourcingPolicy.findFirst.mockResolvedValue({ outreachEnabled: true, pausedAt: null, sourcingMode: "COMPANY_ROUNDS",
      commercialWorkflow: "OWNER_APPROVAL", version: 1 });
    mock.db.sourcingBatch.findFirst.mockResolvedValue({ supplierId: "vendor", supplierEmail: "rfq@vendor.example",
      correlationToken: "fixture", status: "QUEUED", lines: [{ lineNo: 1, lineRef: "L1", description, quantity: 3, unit: "pcs" }] });
    mock.db.supplier.findFirst.mockResolvedValue(baseSupplier);
    mock.db.excludedContact.findMany.mockResolvedValue([]);
    mock.db.sourcingBatchLineAllocation.findMany.mockResolvedValue([{ enquiryItemId: "item", enquiryId: "enquiry",
      demand: { enquiryId: "enquiry", enquiryItemId: "item", organizationId: "tenant", status: "BATCHED", description, quantity: 3 },
      batchLine: { id: "line", description, specsJson: "{}" } }]);
    // The brief authored source has no special supplier terms, but must be read from its own tenant.
    const authoredBody = "Please quote the listed valve.";
    mock.db.enquiry.findMany.mockResolvedValue([{ id: "enquiry", organizationId: "tenant", channel: "EMAIL",
      rawText: authoredBody, Message: { organizationId: "tenant", channel: "EMAIL", direction: "INBOUND",
        body: authoredBody, bodyRetained: true, subject: "RFQ", rawMeta: JSON.stringify({ authoredRfqTermsVersion: 1 }) } }]);
    // Prisma always returns the selected parent enquiry; this legacy line has no body-catalogue evidence.
    mock.db.enquiryItem.findMany.mockResolvedValue([{ id: "item", enquiryId: "enquiry", lineNo: 1, description,
      quantity: 3, unit: "pcs", sourceRef: null, extractedJson: null, enquiry: { extractedJson: null } }]);
    const message = { id: "message", organizationId: "tenant", enquiryId: "enquiry", batchId: "batch", threadId: null,
      status: "QUEUED", error: null, outboundMessageId: "outbound", mailboxRole: "PROCUREMENT", senderAddress: "procurement@buyer.example",
      kind: "RFQ_INITIAL", operationKey: "operation", subject: "Consolidated RFQ", body, recipient: "rfq@vendor.example", round: 1,
      decisionJson: "{}", createdAt: new Date("2026-01-01"), updatedAt: new Date("2026-01-01"),
      attachmentsJson: JSON.stringify([{ filename, contentType, size: content.length }]),
      attachmentStorageJson: JSON.stringify([{ filename, contentType, sizeBytes: content.length, storagePath: "fixture/workbook",
        sha256: createHash("sha256").update(content).digest("hex") }]) };
    mock.db.sourcingMessage.findMany.mockResolvedValue([message]);
    mock.db.sourcingMessage.findFirst.mockResolvedValue(message);
    return message;
  };
  it.each([false, true])("passes unchanged exact bytes to recording transport when Governor is %s", async (enabled) => {
    fixture(enabled);
    await expect(dispatchPendingForEnquiry("enquiry")).resolves.toMatchObject({ attempted: 1, sent: 1 });
    expect(mock.transport).toHaveBeenCalledTimes(1);
    expect(mock.transport).toHaveBeenCalledWith(expect.objectContaining({
      to: "rfq@vendor.example", attachments: [{ filename, contentType, content }],
    }));
    expect(mock.db.enquiry.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { organizationId: "tenant", id: { in: ["enquiry"] } },
    }));
    expect(mock.db.enquiryItem.findMany).toHaveBeenCalledWith(expect.objectContaining({
      select: expect.objectContaining({ sourceRef: true, extractedJson: true, enquiry: { select: { extractedJson: true } } }),
    }));
    expect(mock.review).toHaveBeenCalledTimes(enabled ? 1 : 0);
  });
  it.each([false, true])("blocks a stale supplier or a missing/changed workbook even when Governor is %s", async (enabled) => {
    for (const fail of ["dnc", "disabled", "new-contact", "excluded", "missing", "changed", "erased-manifest"]) {
      const message = fixture(enabled);
      if (fail === "dnc") mock.db.supplier.findFirst.mockResolvedValue({ ...baseSupplier, doNotContact: true });
      if (fail === "disabled") mock.db.supplier.findFirst.mockResolvedValue({ ...baseSupplier, status: "BLOCKED" });
      if (fail === "new-contact") mock.db.supplier.findFirst.mockResolvedValue({ ...baseSupplier, email: "new@vendor.example", contacts: [{ email: "rfq@vendor.example" }] });
      if (fail === "excluded") mock.db.excludedContact.findMany.mockResolvedValue([{ identifier: "RFQ@vendor.example" }]);
      if (fail === "missing") mock.read.mockRejectedValue(new Error("fixture unreadable"));
      if (fail === "changed") mock.read.mockResolvedValue(Buffer.alloc(content.length));
      if (fail === "erased-manifest") { message.attachmentsJson = "[]"; message.attachmentStorageJson = "[]"; }
      await expect(dispatchPendingForEnquiry("enquiry"), fail).resolves.toMatchObject({ attempted: 0, sent: 0, blocked: 1 });
      expect(mock.cancelRecipient, fail).toHaveBeenCalledTimes(["dnc", "disabled", "new-contact", "excluded"].includes(fail) ? 1 : 0);
      expect(mock.claimRfq, fail).not.toHaveBeenCalled();
      expect(mock.transport, fail).not.toHaveBeenCalled();
    }
  });
  it("checks again after successful model review and stops a supplier newly marked do-not-contact", async () => {
    fixture(true);
    mock.db.supplier.findFirst.mockResolvedValueOnce(baseSupplier).mockResolvedValueOnce(baseSupplier).mockResolvedValueOnce(baseSupplier)
      .mockResolvedValue({ ...baseSupplier, doNotContact: true });
    await expect(dispatchPendingForEnquiry("enquiry")).resolves.toMatchObject({ attempted: 0, sent: 0, blocked: 1 });
    expect(mock.review).toHaveBeenCalledTimes(1);
    expect(mock.db.supplier.findFirst).toHaveBeenCalledTimes(4);
    expect(mock.cancelRecipient).toHaveBeenCalledTimes(1);
    expect(mock.claimRfq).not.toHaveBeenCalled();
    expect(mock.transport).not.toHaveBeenCalled();
  });

  it("cancels the exact persisted RFQ if recipient revocation defeats Governor's evidence re-read", async () => {
    const message = fixture(true);
    mock.db.sourcingMessage.updateMany.mockImplementation(async ({ data }) => {
      // This is the latest stored decision after Governor rejected stale evidence.
      mock.db.sourcingMessage.findFirst.mockResolvedValue({ ...message, ...data });
      return { count: 1 };
    });
    mock.review.mockImplementation(async ({ evidence }) => {
      expect(evidence).not.toBeNull();
      mock.db.supplier.findFirst.mockResolvedValue({ ...baseSupplier, doNotContact: true });
      return { ok: true };
    });
    await expect(dispatchPendingForEnquiry("enquiry")).resolves.toMatchObject({ attempted: 0, sent: 0, blocked: 1 });
    expect(mock.cancelRecipient).toHaveBeenCalledOnce();
    const reviewed = mock.cancelRecipient.mock.calls[0][0];
    expect(JSON.parse(reviewed.decisionJson).outboundGovernor.result).toMatchObject({
      ok: false, reason: "The product or supplier changed during the Governor check. Nothing was sent.",
    });
    expect(mock.claimRfq).not.toHaveBeenCalled();
    expect(mock.transport).not.toHaveBeenCalled();
  });

  it("retains an unrelated Governor hold for a still-eligible company recipient", async () => {
    fixture(true);
    mock.review.mockResolvedValue({ ok: false, reason: "Manual review needed for specifications.", retryable: true });
    await expect(dispatchPendingForEnquiry("enquiry")).resolves.toMatchObject({ attempted: 0, sent: 0, blocked: 1 });
    expect(mock.review).toHaveBeenCalledOnce();
    expect(mock.cancelRecipient).not.toHaveBeenCalled();
    expect(mock.claimRfq).not.toHaveBeenCalled();
    expect(mock.transport).not.toHaveBeenCalled();
  });
});
