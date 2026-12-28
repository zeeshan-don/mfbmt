import { beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "../src/lib/db";
import type { Prisma } from "@prisma/client";
import { commercialProposalBlock } from "../src/lib/commercial/proposalDispatchEvidence";
import { provisionalOfferReason } from "../src/lib/unattended/nativeProposalScope";
import { sendPurchaseOrderById, sendQuotationById } from "../src/lib/commercial/sendFlow";
import { dispatchPendingForEnquiry } from "../src/lib/unattended/planning";
const m = vi.hoisted(() => ({
  policy: vi.fn(), mode: vi.fn(), messages: vi.fn(), source: vi.fn(), update: vi.fn(), quote: vi.fn(), po: vi.fn(),
  event: vi.fn(), approve: vi.fn(), transport: vi.fn(), pdf: vi.fn(), tx: vi.fn(), claim: vi.fn(),
  tenantOffers: vi.fn(), tenantVersions: vi.fn(), enquiryItems: vi.fn(), order: vi.fn(), org: vi.fn(), outbox: vi.fn(),
}));
vi.mock("../src/lib/db", () => ({
  db: {
    appSetting:{findFirst:async (arg:{where:{organizationId:string}})=>{expect(arg.where.organizationId).toBe("org");return null;}},customerQuotationItem:{count:async (arg:{where:{organizationId:string;quotationId:string}})=>{expect(arg.where).toMatchObject({organizationId:"org",quotationId:"doc",stockUnitCost:{not:null}});return 0;}},
    sourcingPolicy: { findFirst: m.policy }, sourcingMessage: { findMany: m.messages, update: m.update },
    customerQuotation: { findUnique: m.quote }, purchaseOrder: { findUnique: m.po },
    supplierOffer: { findMany: m.tenantOffers }, sourcingOfferVersion: { findMany: m.tenantVersions },
    enquiryItem: { findMany: m.enquiryItems }, salesOrder: { findUnique: m.order }, organization: { findUnique: m.org },
    sourcingEvent: { create: m.event }, $transaction: m.tx,
  }, rawDb: {},
}));
vi.mock("../src/lib/email/mailboxes", async (original) => ({
  ...await original<typeof import("../src/lib/email/mailboxes")>(),
  mailboxAddressForRole: async () => "from@example.test",
}));
vi.mock("../src/lib/commercial/approvalBinding", async (original) => ({
  ...await original<typeof import("../src/lib/commercial/approvalBinding")>(),
  assertCommercialSendAllowed: m.approve, commercialWorkflowMode: m.mode,
}));
vi.mock("../src/lib/storage", () => ({ readBuffer: m.pdf }));
vi.mock("../src/lib/commercial/enquiryLock", () => ({ lockCommercialEnquiry: async () => undefined }));
vi.mock("../src/lib/ai/governor", () => ({ governorEnabled: () => false, reviewWithGovernor: vi.fn() }));
vi.mock("../src/lib/supervisor", () => ({ supervise: async () => undefined }));
vi.mock("../src/lib/unattended/transport", () => ({ deliverThroughTransport: m.transport }));
const to = "recipient@example.test";
const base = { id: "doc", organizationId: "org", enquiryId: "enq", currency: "AED", subtotal: 110, taxAmount: 0, total: 110,
  pdfPath: "test.pdf", status: "APPROVED", version: 1 };
const quoteLine = { supplierOfferId: "offer", procureQuantity: 10, quantity: 10, unit: "pcs", unitPrice: 11, lineTotal: 110 };
const quote = { ...base, quoteNumber: "Q-1", customerName: "Buyer", customerEmail: to,
  enquiry: { publicRef: "ENQ" }, items: [quoteLine] };
const po = { ...base, poNumber: "PO-1", supplier: { email: to }, supplierId: "supplier", salesOrderId: "order",
  salesOrder: { enquiryId: "enq" }, lines: [{ ...quoteLine, lineNo: 1, taxRatePct: 0 }] };
const queue = (kind: "CUSTOMER_QUOTE" | "CUSTOMER_PO") => ({
  id: "queued-"+kind, enquiryId: "enq", organizationId: "org", status: "QUEUED", kind,
  operationKey: "operation-"+kind, threadId: null, batchId: null, recipient: to, subject: "Approved document",
  body: "Attached.", outboundMessageId: "ledger", decisionJson: JSON.stringify({ relatedId: "doc" }),
});
const source = (threadId: string, itemId = "item") => ({
  threadId, decisionJson: JSON.stringify({ rfqLineSnapshot: [{ enquiryItemId: itemId, provisionalQuoteFields: ["material"] }] }),
});
beforeEach(() => {
  vi.resetAllMocks();
  m.policy.mockResolvedValue({ commercialWorkflow: "OWNER_APPROVAL", pausedAt: null });
  m.mode.mockResolvedValue("OWNER_APPROVAL");
  m.tenantOffers.mockResolvedValue([{ enquiryItemId: "item", sourcingOfferVersionId: "version" }]);
  m.tenantVersions.mockResolvedValue([{ id: "version", enquiryItemId: "item", threadId: "thread" }]);
  m.enquiryItems.mockResolvedValue([]);
  m.event.mockResolvedValue(undefined);
  m.order.mockResolvedValue({ enquiryId: "enq" });
  m.quote.mockResolvedValue(quote);
  m.po.mockResolvedValue(po);
  m.org.mockResolvedValue({ email: "from@example.test", name: "Test" });
  m.pdf.mockResolvedValue(Buffer.from("%PDF local"));
  m.approve.mockResolvedValue({ ok: true, approvalId: "a" });
  m.claim.mockResolvedValue([]); // Probe past approval without sending or fabricating a provider result.
});
function mockDispatch(kind: "CUSTOMER_QUOTE" | "CUSTOMER_PO", sources: ReturnType<typeof source>[]) {
  const msg = queue(kind);
  m.messages.mockImplementation(async (args) => args.select?.decisionJson ? [] : [msg]);
  m.source.mockResolvedValue(sources);
  let hash: string | undefined;
  m.approve.mockImplementation(async (input) => { hash = input.currentHash; return { ok: true, approvalId: "a" }; });
  m.tx.mockImplementation(async (cb) => cb({
    // Native legacy documents in this fixture have no registered partner/stock proof markers or stock valuation.
    appSetting:{findFirst:async (arg:{where:{organizationId:string}})=>{expect(arg.where.organizationId).toBe("org");return null;}},customerQuotationItem:{count:async (arg:{where:{organizationId:string;quotationId:string}})=>{expect(arg.where).toMatchObject({organizationId:"org",quotationId:"doc",stockUnitCost:{not:null}});return 0;}},
    sourcingMessage: { findUnique: async () => msg, findMany: m.source, update: m.update },
    customerQuotation: { findUnique: m.quote }, purchaseOrder: { findUnique: m.po },
    supplierOffer: { findMany: m.tenantOffers }, sourcingOfferVersion: { findMany: m.tenantVersions },
    enquiryItem: { findMany: m.enquiryItems }, outboundMessage: { updateMany: m.outbox },
    approval: { findFirst: async () => ({ id: "a", status: "APPROVED", contentHash: hash }) }, $queryRaw: m.claim,
  }));
}
describe("a previously materialized owner-approved draft rechecks its recorded native supplier source", () => {
  it.each([sendQuotationById, sendPurchaseOrderById])("rejects a historical linked proposal before building or enqueueing a new send", async (send) => {
    m.messages.mockResolvedValue([source("thread")]);
    await expect(send("doc")).resolves.toMatchObject({ ok: false, status: "BLOCKED", reason: /non-binding proposal/i });
    expect(m.tx).not.toHaveBeenCalled(); expect(m.approve).not.toHaveBeenCalled(); expect(m.transport).not.toHaveBeenCalled();
    expect(m.tenantVersions).toHaveBeenCalledWith(expect.objectContaining({ where: {
      organizationId: "org", enquiryId: "enq", id: { in: ["version"] }, batchId: null,
    }}));
  });
  it.each(["CUSTOMER_QUOTE", "CUSTOMER_PO"] as const)("an already queued %s is cancelled at claim even with matching owner approval", async (kind) => {
    mockDispatch(kind, [source("thread")]);
    await expect(dispatchPendingForEnquiry("enq")).resolves.toMatchObject({ blocked: 1, attempted: 0, sent: 0 });
    expect(m.approve).toHaveBeenCalled();
    expect(m.update).toHaveBeenCalledWith(expect.objectContaining({ data: { status: "CANCELLED", error: expect.stringMatching(/non-binding proposal/i) }}));
    expect(m.outbox).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "ledger", status: { in: ["PENDING", "FAILED_SAFE"] }}}));
    expect(m.claim).not.toHaveBeenCalled(); expect(m.transport).not.toHaveBeenCalled();
  });
  it("does not waive a retained options request by switching to legacy standing mode", async () => {
    m.mode.mockResolvedValue("LEGACY_STANDING");
    m.messages.mockResolvedValue([source("thread")]);
    await expect(sendQuotationById("doc")).resolves.toMatchObject({ ok: false, status: "BLOCKED", reason: /non-binding proposal/i });
    expect(m.enquiryItems).not.toHaveBeenCalled(); expect(m.transport).not.toHaveBeenCalled();
  });
  it("rechecks a currently still-provisional fastener even when an older native RFQ lacks a snapshot", async () => {
    // Exercise the real source-bound commercial gate, not the historical
    // generic outbox claim path which can no longer release a document.
    const spec={type:"HEX_BOLT",diameter:"M24",threadSeries:"METRIC_COARSE",lengthMm:150};
    m.messages.mockResolvedValue([]);
    // The production global client uses a read-only workbook evidence transaction.
    // Invoke its real callback with the same tenant-local delegate mocks.
    const readOnly = {supplierOffer:{findMany:m.tenantOffers},sourcingOfferVersion:{findMany:m.tenantVersions},sourcingMessage:{findMany:m.messages},enquiryItem:{findMany:m.enquiryItems}} as unknown as Prisma.TransactionClient;
    m.tx.mockImplementation(async (cb:(tx:Prisma.TransactionClient)=>Promise<unknown>) => cb(readOnly));
    m.tenantVersions.mockResolvedValue([{id:"version",enquiryItemId:"item",threadId:"thread",evidenceJson:"{}"}]);
    m.enquiryItems.mockResolvedValue([{id:"item",fastenerSpecJson:JSON.stringify(spec)}]);
    const input={organizationId:"org",enquiryId:"enq",ownerWorkflow:true,offerIds:["offer"],quoteId:"doc"};
    await expect(commercialProposalBlock(db,input)).resolves.toBe(provisionalOfferReason);
    expect(m.tenantOffers).toHaveBeenCalledWith(expect.objectContaining({where:{organizationId:"org",id:{in:["offer"]},sourcingOfferVersionId:{not:null}}}));
    expect(m.tenantVersions).toHaveBeenCalledWith(expect.objectContaining({where:{organizationId:"org",enquiryId:"enq",id:{in:["version"]},batchId:null}}));
    expect(m.messages).toHaveBeenCalledWith(expect.objectContaining({where:expect.objectContaining({enquiryId:"enq"})}));
    expect(m.enquiryItems).toHaveBeenCalledWith(expect.objectContaining({where:{enquiryId:"enq",retiredAt:null}}));
    // An unrelated provisional row does not poison the independently bound
    // offer's own line; nor does a fully specified fastener become a proposal.
    m.enquiryItems.mockResolvedValue([{id:"other-item",fastenerSpecJson:JSON.stringify(spec)}]);
    await expect(commercialProposalBlock(db,input)).resolves.toBeNull();
    m.enquiryItems.mockResolvedValue([{id:"item",fastenerSpecJson:JSON.stringify({...spec,material:"CARBON_STEEL",propertyClass:"8.8",finish:"ZINC_PLATED"})}]);
    await expect(commercialProposalBlock(db,input)).resolves.toBeNull();
    expect(m.claim).not.toHaveBeenCalled();expect(m.transport).not.toHaveBeenCalled();expect(m.tx).toHaveBeenCalledTimes(3);expect(m.tx).toHaveBeenCalledWith(expect.any(Function),{timeout:30000});
  });
  it.each(["stock only", "manual supplier offer", "company-batch offer", "different thread", "different line"] as const)(
    "leaves the ordinary approval/claim gate intact for %s", async (variant) => {
    mockDispatch("CUSTOMER_QUOTE", [source("thread")]);
    if (variant === "stock only") m.quote.mockResolvedValue({ ...quote, items: [{ ...quoteLine, procureQuantity: 0 }] });
    if (variant === "manual supplier offer") m.tenantOffers.mockResolvedValue([]);
    if (variant === "company-batch offer") m.tenantVersions.mockResolvedValue([]);
    if (variant === "different thread") m.source.mockResolvedValue([source("other-thread")]);
    if (variant === "different line") m.source.mockResolvedValue([source("thread", "other-item")]);
    await expect(dispatchPendingForEnquiry("enq")).resolves.toMatchObject({ blocked: 0, attempted: 0, skipped: 1 });
    expect(m.approve).toHaveBeenCalled(); expect(m.claim).toHaveBeenCalledOnce(); expect(m.transport).not.toHaveBeenCalled();
    if (variant === "stock only") expect(m.tenantOffers).not.toHaveBeenCalled();
  });
});
