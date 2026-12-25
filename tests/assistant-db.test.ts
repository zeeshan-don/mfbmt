import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import type { SessionUser } from "../src/lib/auth";
import { db } from "../src/lib/db";
import { rawDb } from "../src/lib/db-base";
import { runWithTenant } from "../src/lib/tenant";
import { confirmAssistantPendingAction, runAssistantTurn } from "../src/lib/assistant/engine";
import { RETIRED_ASSISTANT_OPERATION } from "../src/lib/assistant/retiredOperations";
import * as gateway from "../src/lib/ai/gateway";
import { assistantTool } from "../src/lib/assistant/tools";
import { notifyAssistantJobWatchers } from "../src/lib/assistant/notify";
import { enqueueJob } from "../src/lib/workflow/jobs";

const MFBMT = "org_mfbmt";
const OGS = "org_ogs";
const RUN = randomUUID().slice(0, 8);
const EMAIL = `assistant-db-${RUN}@example.test`;
const OGS_EMAIL = `assistant-db-ogs-${RUN}@example.test`;
const SKU = `ASSIST-DB-${RUN}`;
const JOB_KEY = `assistant-db-${RUN}`;

let owner: SessionUser;
let otherOwner: SessionUser;
let conversationId = "";
let otherConversationId = "";

async function cleanup() {
  const users = await rawDb.user.findMany({
    where: { email: { startsWith: "assistant-db-" } },
    select: { id: true },
  });
  const ids = users.map((user) => user.id);
  if (ids.length > 0) {
    await rawDb.assistantConversation.deleteMany({ where: { userId: { in: ids } } });
    await rawDb.notification.deleteMany({ where: { userId: { in: ids } } });
    await rawDb.auditLog.deleteMany({ where: { actorId: { in: ids } } });
  }
  const productPrefixes = ["ASSIST-DB-", "CONF-"];
  await rawDb.inventoryMovement.deleteMany({
    where: { product: { sku: { startsWith: "ASSIST-DB-" } } },
  });
  await rawDb.inventoryMovement.deleteMany({
    where: { product: { sku: { startsWith: "CONF-" } } },
  });
  await rawDb.inventoryStock.deleteMany({
    where: { product: { sku: { startsWith: "ASSIST-DB-" } } },
  });
  await rawDb.inventoryStock.deleteMany({
    where: { product: { sku: { startsWith: "CONF-" } } },
  });
  for (const prefix of productPrefixes) {
    await rawDb.product.deleteMany({ where: { sku: { startsWith: prefix } } });
  }
  await rawDb.inventoryLocation.deleteMany({ where: { code: { startsWith: "SRC-" } } });
  await rawDb.inventoryLocation.deleteMany({ where: { code: { startsWith: "DST-" } } });
  await rawDb.inventoryLocation.deleteMany({ where: { code: { startsWith: "CSRC-" } } });
  await rawDb.inventoryLocation.deleteMany({ where: { code: { startsWith: "CDST-" } } });
  await rawDb.backgroundJob.deleteMany({ where: { idempotencyKey: JOB_KEY } });
  if (ids.length > 0) await rawDb.user.deleteMany({ where: { id: { in: ids } } });
}

function session(
  user: { id: string; email: string; name: string; organizationId: string },
  organizationSlug: string,
): SessionUser {
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    role: "OWNER",
    permissions: [],
    organizationId: user.organizationId,
    organizationSlug,
    organizationName: organizationSlug.toUpperCase(),
    organizationStatus: "ACTIVE",
    organizationTimezone: "Asia/Dubai",
  };
}

beforeAll(async () => {
  await cleanup();
  const mfbmtUser = await runWithTenant({ organizationId: MFBMT, source: "test" }, () =>
    db.user.create({
      data: { email: EMAIL, name: "Assistant DB Owner", passwordHash: "x", role: "OWNER" },
    }),
  );
  const ogsUser = await runWithTenant({ organizationId: OGS, source: "test" }, () =>
    db.user.create({
      data: { email: OGS_EMAIL, name: "Other Assistant Owner", passwordHash: "x", role: "OWNER" },
    }),
  );
  owner = session(mfbmtUser, "mfbmt");
  otherOwner = session(ogsUser, "ogs");
  conversationId = (
    await runWithTenant({ organizationId: MFBMT, source: "test" }, () =>
      db.assistantConversation.create({
        data: { userId: owner.id, title: "Assistant DB test" },
      }),
    )
  ).id;
  otherConversationId = (
    await runWithTenant({ organizationId: OGS, source: "test" }, () =>
      db.assistantConversation.create({
        data: { userId: otherOwner.id, title: "OGS assistant DB test" },
      }),
    )
  ).id;
});

afterAll(async () => {
  await cleanup();
  await db.$disconnect();
});

describe("assistant pending actions", () => {
  it("parks persisted retired confirmation aliases and direct instructions without procurement effects", async () => {
    await runWithTenant({ organizationId: MFBMT, source: "test" }, async () => {
      const before = { jobs: await db.backgroundJob.count(), approvals: await db.approval.count(), usage: await db.aiUsage.count(), quotes: await db.customerQuotation.count(), rfqs: await db.supplierQuote.count() };
      const payload = JSON.stringify({ quoteId: "untrusted-old-id", decision: "APPROVED" });
      for (const toolName of ["supplierRfqs.sendReminder", "quotations.release", "purchaseOrders.send", "approvals.approveAll", "permissions.approve"]) {
        const action = await db.assistantPendingAction.create({ data: { userId: owner.id, conversationId, title: toolName, toolName, argsJson: payload, preview: "Old cached instruction", status: "PENDING" } });
        const res = await confirmAssistantPendingAction({ id: action.id, user: owner });
        expect(res).toMatchObject({ ok: false, error: RETIRED_ASSISTANT_OPERATION });
        expect(await db.assistantPendingAction.findUnique({ where: { id: action.id }, select: { status: true, argsJson: true } })).toEqual({ status: "FAILED", argsJson: payload });
      }
      for (const instruction of ["Process all pending enquiries", "Approve all pending approvals", "Send quotation QT-0001", "Research suppliers", "Reprocess enquiry ENQ-0001"]) {
        expect(await runAssistantTurn({ conversationId, user: owner, instruction })).toMatchObject({ ok: false, error: RETIRED_ASSISTANT_OPERATION });
      }
      expect({ jobs: await db.backgroundJob.count(), approvals: await db.approval.count(), usage: await db.aiUsage.count(), quotes: await db.customerQuotation.count(), rfqs: await db.supplierQuote.count() }).toEqual(before);
    });
  });

  it("rejects an entire scripted model plan that proposes a retired procurement tool", async () => {
    const planned = vi.spyOn(gateway, "completeForCapability").mockResolvedValue({
      ok: true, data: { message: null, actions: [
        { tool: "customers.create", args: { name: "MUST-NOT-BE-CREATED" } },
        { tool: "approvals.bulkApprove", args: { decision: "APPROVED" } },
      ], done: false },
    } as never);
    try {
      await runWithTenant({ organizationId: MFBMT, source: "test" }, async () => {
        const before = { customers: await db.customer.count(), approvals: await db.approval.count(), jobs: await db.backgroundJob.count() };
        const result = await runAssistantTurn({ conversationId, user: owner, instruction: "Act on my saved instructions." });
        expect(planned).toHaveBeenCalledTimes(1);
        expect(result.ok).toBe(true);
        const msg = await db.assistantMessage.findUniqueOrThrow({ where: { id: result.messageId } });
        expect(msg.content).toBe(RETIRED_ASSISTANT_OPERATION);
        expect({ customers: await db.customer.count(), approvals: await db.approval.count(), jobs: await db.backgroundJob.count() }).toEqual(before);
      });
    } finally { planned.mockRestore(); }
  });
  it("executes a confirmed action exactly once under simultaneous confirmation", async () => {
    const setup = await runWithTenant({ organizationId: MFBMT, source: "test" }, async () => {
      const product = await db.product.create({
        data: {
          sku: `CONF-${RUN}`,
          name: "Concurrent confirmation product",
          category: "Fasteners",
          unit: "pcs",
        },
      });
      const source = await db.inventoryLocation.create({
        data: { code: `CSRC-${RUN}`, name: "Confirmation source" },
      });
      const destination = await db.inventoryLocation.create({
        data: { code: `CDST-${RUN}`, name: "Confirmation destination" },
      });
      await db.inventoryStock.create({
        data: { productId: product.id, locationId: source.id, quantityOnHand: 10 },
      });
      return { product, source, destination };
    });
    const action = await runWithTenant({ organizationId: MFBMT, source: "test" }, () =>
      db.assistantPendingAction.create({
        data: {
          conversationId,
          userId: owner.id,
          toolName: "inventory.transfer",
          title: "Transfer stock",
          argsJson: JSON.stringify({
            sku: setup.product.sku,
            fromCode: setup.source.code,
            toCode: setup.destination.code,
            quantity: 3,
            reason: "concurrent confirmation",
          }),
          preview: "Transfer 3 pieces between warehouses",
          status: "PENDING",
        },
      }),
    );

    const results = await Promise.all([
      confirmAssistantPendingAction({ id: action.id, user: owner }),
      confirmAssistantPendingAction({ id: action.id, user: owner }),
    ]);
    expect(results.filter((result) => result.ok)).toHaveLength(1);
    expect(results.filter((result) => !result.ok)).toHaveLength(1);

    const stored = await runWithTenant({ organizationId: MFBMT, source: "test" }, () =>
      db.assistantPendingAction.findUnique({ where: { id: action.id } }),
    );
    expect(stored?.status).toBe("COMPLETED");
    const stock = await runWithTenant({ organizationId: MFBMT, source: "test" }, () =>
      db.inventoryStock.findMany({ where: { productId: setup.product.id } }),
    );
    const byLocation = new Map(stock.map((row) => [row.locationId, row.quantityOnHand]));
    expect(byLocation.get(setup.source.id)).toBe(7);
    expect(byLocation.get(setup.destination.id)).toBe(3);
    const movements = await runWithTenant({ organizationId: MFBMT, source: "test" }, () =>
      db.inventoryMovement.count({ where: { productId: setup.product.id } }),
    );
    expect(movements).toBe(2);
    const messages = await runWithTenant({ organizationId: MFBMT, source: "test" }, () =>
      db.assistantMessage.count({
        where: {
          conversationId,
          role: "ASSISTANT",
          content: { contains: "Confirmed" },
        },
      }),
    );
    expect(messages).toBe(1);
  });

  it("expires an old pending action and executes nothing", async () => {
    const enquiry = await runWithTenant({ organizationId: MFBMT, source: "test" }, () =>
      db.enquiry.create({
        data: { publicRef: `ADB-EXP-${RUN}`, channel: "MANUAL", rawText: "expired action" },
      }),
    );
    const action = await runWithTenant({ organizationId: MFBMT, source: "test" }, () =>
      db.assistantPendingAction.create({
        data: {
          conversationId,
          userId: owner.id,
          toolName: "enquiries.addNote",
          title: "Add an internal note",
          argsJson: JSON.stringify({ reference: enquiry.publicRef, note: "Expired note" }),
          preview: "Add the note",
          status: "PENDING",
          createdAt: new Date(Date.now() - 25 * 60 * 60 * 1000),
        },
      }),
    );

    const result = await confirmAssistantPendingAction({ id: action.id, user: owner });
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/expired/i);
    const stored = await runWithTenant({ organizationId: MFBMT, source: "test" }, () =>
      db.assistantPendingAction.findUnique({ where: { id: action.id } }),
    );
    expect(stored?.status).toBe("EXPIRED");
    const unchanged = await runWithTenant({ organizationId: MFBMT, source: "test" }, () =>
      db.enquiry.findUnique({ where: { id: enquiry.id } }),
    );
    expect(unchanged?.internalNotes ?? "").not.toContain("Expired note");
  });

  it("does not let another company's owner confirm the action", async () => {
    const action = await runWithTenant({ organizationId: MFBMT, source: "test" }, () =>
      db.assistantPendingAction.create({
        data: {
          conversationId,
          userId: owner.id,
          toolName: "enquiries.addNote",
          title: "Add an internal note",
          argsJson: JSON.stringify({ reference: "missing", note: "cross tenant" }),
          preview: "Add the note",
          status: "PENDING",
        },
      }),
    );
    const hidden = await runWithTenant({ organizationId: OGS, source: "test" }, () =>
      db.assistantPendingAction.findUnique({ where: { id: action.id } }),
    );
    expect(hidden).toBeNull();
    const result = await confirmAssistantPendingAction({ id: action.id, user: otherOwner });
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/not found/i);
    const stored = await runWithTenant({ organizationId: MFBMT, source: "test" }, () =>
      db.assistantPendingAction.findUnique({ where: { id: action.id } }),
    );
    expect(stored?.status).toBe("PENDING");
  });
});

describe("assistant background-job notifications", () => {
  it("notifies a watched job once and scopes the watch to its company", async () => {
    const job = await runWithTenant({ organizationId: MFBMT, source: "test" }, () =>
      enqueueJob({ type: "PURGE_EXPIRED", payload: {}, idempotencyKey: JOB_KEY }),
    );
    const watch = await runWithTenant({ organizationId: MFBMT, source: "test" }, () =>
      db.assistantJobWatch.create({
        data: { conversationId, jobId: job.id, userId: owner.id, status: "WATCHING" },
      }),
    );
    const hidden = await runWithTenant({ organizationId: OGS, source: "test" }, () =>
      db.assistantJobWatch.findUnique({ where: { id: watch.id } }),
    );
    expect(hidden).toBeNull();

    const first = await runWithTenant({ organizationId: MFBMT, source: "test" }, () =>
      notifyAssistantJobWatchers({
        jobId: job.id,
        status: "COMPLETED",
        message: "The purge completed",
      }),
    );
    const second = await runWithTenant({ organizationId: MFBMT, source: "test" }, () =>
      notifyAssistantJobWatchers({
        jobId: job.id,
        status: "COMPLETED",
        message: "The purge completed",
      }),
    );
    expect(first).toBe(1);
    expect(second).toBe(0);

    const watchAfter = await runWithTenant({ organizationId: MFBMT, source: "test" }, () =>
      db.assistantJobWatch.findUnique({ where: { id: watch.id } }),
    );
    expect(watchAfter?.status).toBe("NOTIFIED");
    const notifications = await runWithTenant({ organizationId: MFBMT, source: "test" }, () =>
      db.notification.count({
        where: { userId: owner.id, type: "ASSISTANT_JOB", link: `/assistant?c=${conversationId}` },
      }),
    );
    expect(notifications).toBe(1);
  });
});

describe("assistant stock transfer retry", () => {
  it("does not move stock twice when the same confirmed action is retried", async () => {
    const setup = await runWithTenant({ organizationId: MFBMT, source: "test" }, async () => {
      const product = await db.product.create({
        data: { sku: SKU, name: "Assistant transfer product", category: "Fasteners", unit: "pcs" },
      });
      const source = await db.inventoryLocation.create({
        data: { code: `SRC-${RUN}`, name: "Source warehouse" },
      });
      const destination = await db.inventoryLocation.create({
        data: { code: `DST-${RUN}`, name: "Destination warehouse" },
      });
      await db.inventoryStock.create({
        data: { productId: product.id, locationId: source.id, quantityOnHand: 10 },
      });
      return { product, source, destination };
    });
    const tool = assistantTool("inventory.transfer");
    expect(tool).not.toBeNull();
    const args = {
      sku: SKU,
      fromCode: setup.source.code,
      toCode: setup.destination.code,
      quantity: 3,
      reason: "retry safety test",
    };
    const context = {
      user: owner,
      conversationId,
      actionId: `retry-${RUN}`,
    };
    const first = await tool!.execute(args, context);
    const second = await tool!.execute(args, context);
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    expect(second.ok ? second.summary : second.error).toMatch(/already applied/i);

    const stock = await runWithTenant({ organizationId: MFBMT, source: "test" }, () =>
      db.inventoryStock.findMany({ where: { productId: setup.product.id } }),
    );
    const byLocation = new Map(stock.map((row) => [row.locationId, row.quantityOnHand]));
    expect(byLocation.get(setup.source.id)).toBe(7);
    expect(byLocation.get(setup.destination.id)).toBe(3);
    const movements = await runWithTenant({ organizationId: MFBMT, source: "test" }, () =>
      db.inventoryMovement.count({ where: { productId: setup.product.id } }),
    );
    expect(movements).toBe(2);
    expect(otherConversationId).toBeTruthy();
  });
});
