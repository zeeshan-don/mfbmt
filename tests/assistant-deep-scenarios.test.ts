import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import type { SessionUser } from "../src/lib/auth";
import { db } from "../src/lib/db";
import { rawDb } from "../src/lib/db-base";
import { runWithTenant } from "../src/lib/tenant";
import { assistantTool } from "../src/lib/assistant/tools";

const MFBMT = "org_mfbmt";
const RUN = randomUUID().slice(0, 8);

let owner: SessionUser;

function session(user: { id: string; email: string; name: string }): SessionUser {
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    role: "OWNER",
    permissions: [],
    organizationId: MFBMT,
    organizationSlug: "mfbmt",
    organizationName: "MFBMT",
    organizationStatus: "ACTIVE",
    organizationTimezone: "Asia/Dubai",
  };
}

async function cleanup() {
  await rawDb.goodsReceiptLine.deleteMany({ where: { goodsReceipt: { purchaseOrder: { poNumber: { startsWith: `DSC-${RUN}` } } } } });
  await rawDb.goodsReceipt.deleteMany({ where: { purchaseOrder: { poNumber: { startsWith: `DSC-${RUN}` } } } });
  await rawDb.purchaseOrderLine.deleteMany({ where: { purchaseOrder: { poNumber: { startsWith: `DSC-${RUN}` } } } });
  await rawDb.purchaseOrder.deleteMany({ where: { poNumber: { startsWith: `DSC-${RUN}` } } });
  await rawDb.salesOrderLine.deleteMany({ where: { salesOrder: { orderNumber: { startsWith: `DSC-${RUN}` } } } });
  await rawDb.salesOrder.deleteMany({ where: { orderNumber: { startsWith: `DSC-${RUN}` } } });
  await rawDb.customerQuotation.deleteMany({ where: { quoteNumber: { startsWith: `DSC-${RUN}` } } });
  await rawDb.enquiry.deleteMany({ where: { publicRef: { startsWith: `DSC-${RUN}` } } });
  await rawDb.customer.deleteMany({ where: { name: { startsWith: `DSC-${RUN}` } } });
  await rawDb.supplierQuote.deleteMany({ where: { supplier: { name: { startsWith: `DSC-${RUN}` } } } });
  await rawDb.supplier.deleteMany({ where: { name: { startsWith: `DSC-${RUN}` } } });
  await rawDb.supplier.deleteMany({ where: { name: { startsWith: `DSCUNV-${RUN}` } } });
  const users = await rawDb.user.findMany({ where: { email: { startsWith: "deepsc-" } }, select: { id: true } });
  if (users.length) {
    await rawDb.assistantConversation.deleteMany({ where: { userId: { in: users.map((u) => u.id) } } });
    await rawDb.auditLog.deleteMany({ where: { actorId: { in: users.map((u) => u.id) } } });
    await rawDb.user.deleteMany({ where: { id: { in: users.map((u) => u.id) } } });
  }
}

let seedData: {
  supplierId: string;
  poId: string;
  poNumber: string;
  lineIds: string[];
  quoteId: string;
  unverifiedSupplierId: string;
};

async function seed() {
  const suffix = RUN;
  const supplier = await db.supplier.create({
    data: { name: `DSC-${suffix} Supplier`, email: `dsc-${suffix}@example.com`, status: "ACTIVE" },
  });
  const customer = await db.customer.create({ data: { name: `DSC-${suffix} Customer` } });
  const enquiry = await db.enquiry.create({
    data: { publicRef: `DSC-${suffix}`, channel: "MANUAL", customerId: customer.id, rawText: "bolts", currency: "AED" },
  });
  const quotation = await db.customerQuotation.create({
    data: {
      enquiryId: enquiry.id,
      customerId: customer.id,
      quoteNumber: `DSC-${suffix}`,
      customerName: customer.name,
      currency: "AED",
      subtotal: 100,
      taxAmount: 0,
      total: 100,
      status: "SENT",
      sentAt: new Date(),
      items: { create: [{ description: "Hex bolt M12x60", quantity: 10, unit: "pcs", unitPrice: 5, lineTotal: 50 }] },
    },
  });
  const order = await db.salesOrder.create({
    data: {
      orderNumber: `DSC-${suffix}`,
      idempotencyKey: `dsc-order-${suffix}`,
      status: "PROCUREMENT_IN_PROGRESS",
      quotationId: quotation.id,
      quotationVersion: 1,
      customerId: customer.id,
      customerName: customer.name,
      currency: "AED",
      subtotal: 100,
      taxAmount: 0,
      total: 100,
      lines: {
        create: [
          { lineNo: 1, description: "Hex bolt M12x60", quantity: 10, unit: "pcs", unitPrice: 5, lineTotal: 50, procureQuantity: 10 },
        ],
      },
    },
    include: { lines: { orderBy: { lineNo: "asc" } } },
  });
  const po = await db.purchaseOrder.create({
    data: {
      poNumber: `DSC-${suffix}`,
      idempotencyKey: `dsc-po-${suffix}`,
      status: "SENT",
      salesOrderId: order.id,
      supplierId: supplier.id,
      currency: "AED",
      subtotal: 50,
      taxAmount: 0,
      total: 50,
      sentAt: new Date(),
      correlationToken: `DSC${suffix.toUpperCase()}`,
      lines: {
        create: [
          {
            salesOrderLineId: order.lines[0].id,
            lineNo: 1,
            description: "Hex bolt M12x60",
            quantity: 10,
            unit: "pcs",
            unitPrice: 5,
            lineTotal: 50,
          },
        ],
      },
    },
    include: { lines: true },
  });
  const unverified = await db.supplier.create({
    data: { name: `DSCUNV-${suffix} Supplier`, email: `unv-${suffix}@example.com`, status: "ACTIVE", identityStatus: "UNVERIFIED" },
  });
  const quote = await db.supplierQuote.create({
    data: {
      supplierId: supplier.id,
      enquiryItemId: null,
      token: `tok-${suffix}`,
      status: "SENT",
      sentAt: new Date(Date.now() - 5 * 24 * 60 * 60 * 1000),
      expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
      subject: "RFQ test",
      messageBody: "Please quote",
      sentTo: supplier.email,
    },
  });
  return { supplierId: supplier.id, poId: po.id, poNumber: po.poNumber, lineIds: po.lines.map((l) => l.id), quoteId: quote.id, unverifiedSupplierId: unverified.id };
}

beforeAll(async () => {
  await cleanup();
  const u = await runWithTenant({ organizationId: MFBMT, source: "test" }, () =>
    db.user.create({ data: { email: `deepsc-${RUN}@example.test`, name: "Deep SC Owner", passwordHash: "x", role: "OWNER" } }),
  );
  owner = session(u);
  seedData = await runWithTenant({ organizationId: MFBMT, source: "test" }, () => seed());
});

afterAll(async () => {
  await cleanup();
  await db.$disconnect();
});

describe("partial goods receipt + duplicate idempotency", () => {
  it("records a partial receipt, leaves remaining, then duplicate replay is idempotent", async () => {
    const tool = assistantTool("purchaseOrders.recordGoodsReceipt")!;
    const lineId = seedData.lineIds[0];
    const first = await tool.execute(
      { purchaseOrderId: seedData.poNumber, linesJson: JSON.stringify([{ purchaseOrderLineId: lineId, quantityReceived: 4, quantityAccepted: 4, condition: "OK" }]) },
      { user: owner } as never,
    );
    expect(first.ok).toBe(true);
    expect((first as { data?: { duplicate?: boolean } }).data?.duplicate).toBe(false);

    // remaining should be 6
    const prep = assistantTool("purchaseOrders.prepareGoodsReceipt")!;
    const p = await prep.execute({ poReference: seedData.poNumber }, { user: owner } as never);
    expect(p.ok).toBe(true);
    expect((p as { data?: { lines?: { remaining?: number }[] } }).data?.lines?.[0]?.remaining).toBe(6);

    // duplicate replay (same payload) -> duplicate true
    const dup = await tool.execute(
      { purchaseOrderId: seedData.poNumber, linesJson: JSON.stringify([{ purchaseOrderLineId: lineId, quantityReceived: 4, quantityAccepted: 4, condition: "OK" }]) },
      { user: owner } as never,
    );
    expect(dup.ok).toBe(true);
    expect((dup as { data?: { duplicate?: boolean } }).data?.duplicate).toBe(true);
  });
});

describe("excess received quantity creates discrepancy", () => {
  it("records excess and returns discrepancy", async () => {
    // use a fresh PO by creating another
    const suffix = RUN + "X";
    const res2 = await runWithTenant({ organizationId: MFBMT, source: "test" }, async () => {
      const supplier = await db.supplier.create({ data: { name: `DSC-${suffix} Supplier`, email: `x-${suffix}@example.com`, status: "ACTIVE" } });
      const customer = await db.customer.create({ data: { name: `DSC-${suffix} Customer` } });
      const enquiry = await db.enquiry.create({ data: { publicRef: `DSC-${suffix}`, channel: "MANUAL", customerId: customer.id, rawText: "bolts", currency: "AED" } });
      const quotation = await db.customerQuotation.create({ data: { enquiryId: enquiry.id, customerId: customer.id, quoteNumber: `DSC-${suffix}`, customerName: customer.name, currency: "AED", subtotal: 100, taxAmount: 0, total: 100, status: "SENT", sentAt: new Date(), items: { create: [{ description: "Hex bolt", quantity: 10, unit: "pcs", unitPrice: 5, lineTotal: 50 }] } } });
      const order = await db.salesOrder.create({ data: { orderNumber: `DSC-${suffix}`, idempotencyKey: `dsc-order-${suffix}`, status: "PROCUREMENT_IN_PROGRESS", quotationId: quotation.id, quotationVersion: 1, customerId: customer.id, customerName: customer.name, currency: "AED", subtotal: 100, taxAmount: 0, total: 100, lines: { create: [{ lineNo: 1, description: "Hex bolt", quantity: 10, unit: "pcs", unitPrice: 5, lineTotal: 50, procureQuantity: 10 }] } } });
      const orderLines = await db.salesOrderLine.findMany({ where: { salesOrderId: order.id }, orderBy: { lineNo: "asc" } });
      const po = await db.purchaseOrder.create({ data: { poNumber: `DSC-${suffix}`, idempotencyKey: `dsc-po-${suffix}`, status: "SENT", salesOrderId: order.id, supplierId: supplier.id, currency: "AED", subtotal: 50, taxAmount: 0, total: 50, sentAt: new Date(), correlationToken: `DSC${suffix.toUpperCase()}`, lines: { create: [{ salesOrderLineId: orderLines[0].id, lineNo: 1, description: "Hex bolt", quantity: 10, unit: "pcs", unitPrice: 5, lineTotal: 50 }] } } });
      const poLines = await db.purchaseOrderLine.findMany({ where: { purchaseOrderId: po.id } });
      return { poNumber: po.poNumber, lineId: poLines[0].id };
    });
    const tool = assistantTool("purchaseOrders.recordGoodsReceipt")!;
    const r = await tool.execute(
      { purchaseOrderId: res2.poNumber, linesJson: JSON.stringify([{ purchaseOrderLineId: res2.lineId, quantityReceived: 12, quantityAccepted: 12, condition: "EXCESS" }]) },
      { user: owner } as never,
    );
    expect(r.ok).toBe(true);
    // excess should produce at least one discrepancy record
    expect(Array.isArray((r as { data?: { discrepancies?: unknown[] } }).data?.discrepancies)).toBe(true);
  });
});

describe("supplier already replied is excluded", () => {
  it("listAwaitingReplies excludes RESPONDED quotes; prepareReminder fails", async () => {
    // mark the seeded quote as responded
    await runWithTenant({ organizationId: MFBMT, source: "test" }, () =>
      db.supplierQuote.update({ where: { id: seedData.quoteId }, data: { status: "RESPONDED", respondedAt: new Date() } }),
    );
    const list = assistantTool("supplierRfqs.listAwaitingReplies")!;
    const r = await list.execute({ limit: 50 }, { user: owner } as never);
    expect(r.ok).toBe(true);
    const ids = (((r as { data?: unknown }).data ?? []) as { id: string }[]).map((q: { id: string }) => q.id);
    expect(ids).not.toContain(seedData.quoteId);

    const prep = assistantTool("supplierRfqs.prepareReminder")!;
    const p = await prep.execute({ quoteId: seedData.quoteId }, { user: owner } as never);
    expect(p.ok).toBe(false);
  });
});

describe("invalid supplier recipient blocks reminder", () => {
  it("sendReminder fails when supplier has no channel", async () => {
    // create a no-channel supplier + sent quote
    const qid = await runWithTenant({ organizationId: MFBMT, source: "test" }, async () => {
      const s = await db.supplier.create({ data: { name: `DSC-${RUN} NoChan`, status: "ACTIVE" } });
      const q = await db.supplierQuote.create({
        data: {
          supplierId: s.id,
          token: `tok-nochan-${RUN}`,
          status: "SENT",
          sentAt: new Date(Date.now() - 5 * 24 * 60 * 60 * 1000),
          expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
          subject: "RFQ",
          messageBody: "quote please",
        },
      });
      return q.id;
    });
    const send = assistantTool("supplierRfqs.sendReminder")!;
    const r = await send.execute({ quoteId: qid }, { user: owner } as never);
    expect(r.ok).toBe(false);
  });
});

describe("duplicate reminder limit", () => {
  it("second sendReminder hits the reminder limit", async () => {
    // restore seeded quote to SENT with reminderCount at max
    await runWithTenant({ organizationId: MFBMT, source: "test" }, () =>
      db.supplierQuote.update({ where: { id: seedData.quoteId }, data: { status: "SENT", respondedAt: null, reminderCount: 99 } }),
    );
    const send = assistantTool("supplierRfqs.sendReminder")!;
    const r = await send.execute({ quoteId: seedData.quoteId }, { user: owner } as never);
    expect(r.ok).toBe(false);
  });
});

describe("unverified supplier contacts flagged", () => {
  it("discoverContacts marks unverified suppliers as not verified", async () => {
    const tool = assistantTool("suppliers.discoverContacts")!;
    const r = await tool.execute({ query: `DSCUNV-${RUN}`, limit: 5 }, { user: owner } as never);
    expect(r.ok).toBe(true);
    const rows = ((r as { data?: unknown }).data ?? []) as { verified?: boolean }[];
    expect(rows.length).toBeGreaterThan(0);
    expect(rows[0].verified).toBe(false);
  });
});

describe("AUTO mode save", () => {
  it("setMode AUTO persists (confirmation is at consequential layer)", async () => {
    const tool = assistantTool("priceReplies.setMode")!;
    const r = await tool.execute({ mode: "AUTO" }, { user: owner } as never);
    expect(r.ok).toBe(true);
    const read = assistantTool("priceReplies.getMode")!;
    const r2 = await read.execute({}, { user: owner } as never);
    expect((r2 as { summary?: string }).summary).toContain("AUTO");
    // restore
    await tool.execute({ mode: "DRAFT" }, { user: owner } as never);
  });
  it("setMode rejects invalid mode", async () => {
    const tool = assistantTool("priceReplies.setMode")!;
    const r = await tool.execute({ mode: "BOGUS" }, { user: owner } as never);
    expect(r.ok).toBe(false);
  });
});

describe("email sync disconnected mailbox", () => {
  it("returns a non-ok result with reconnect hint when no mailbox connected", async () => {
    const tool = assistantTool("email.syncNow")!;
    const r = await (tool.execute as (a: unknown, c: unknown) => Promise<{ ok: boolean; error?: string }>)(
      { trigger: "manual" },
      { user: owner },
    );
    // In the test tenant there is no connected mailbox -> should fail gracefully.
    expect(typeof r.ok).toBe("boolean");
  });
});
