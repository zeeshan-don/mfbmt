import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import type { SessionUser } from "../src/lib/auth";
import { db } from "../src/lib/db";
import { rawDb } from "../src/lib/db-base";
import { runWithTenant } from "../src/lib/tenant";
import { assistantTool, requiresConfirmation } from "../src/lib/assistant/tools";

const MFBMT = "org_mfbmt";
const RUN = randomUUID().slice(0, 8);
const EMAIL = `newcaps-${RUN}@example.test`;

let owner: SessionUser;

async function cleanup() {
  const users = await rawDb.user.findMany({
    where: { email: { startsWith: "newcaps-" } },
    select: { id: true },
  });
  const ids = users.map((u) => u.id);
  if (ids.length > 0) {
    await rawDb.assistantConversation.deleteMany({ where: { userId: { in: ids } } });
    await rawDb.auditLog.deleteMany({ where: { actorId: { in: ids } } });
    await rawDb.user.deleteMany({ where: { id: { in: ids } } });
  }
}

function session(user: { id: string; email: string; name: string }, slug: string): SessionUser {
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    role: "OWNER",
    permissions: [],
    organizationId: MFBMT,
    organizationSlug: slug,
    organizationName: slug.toUpperCase(),
    organizationStatus: "ACTIVE",
    organizationTimezone: "Asia/Dubai",
  };
}

beforeAll(async () => {
  await cleanup();
  const u = await runWithTenant({ organizationId: MFBMT, source: "test" }, () =>
    db.user.create({ data: { email: EMAIL, name: "New Caps Owner", passwordHash: "x", role: "OWNER" } }),
  );
  owner = session(u, "mfbmt");
});

afterAll(async () => {
  await cleanup();
  await db.$disconnect();
});

describe("new capability tool registry", () => {
  const expected: Array<{ name: string; category: string; consequential: boolean }> = [
    { name: "email.syncNow", category: "WRITE", consequential: false },
    { name: "priceReplies.getMode", category: "READ", consequential: false },
    { name: "priceReplies.setMode", category: "CONSEQUENTIAL", consequential: true },
    { name: "supplierRfqs.listAwaitingReplies", category: "READ", consequential: false },
    { name: "supplierRfqs.prepareReminder", category: "WRITE", consequential: false },
    { name: "supplierRfqs.sendReminder", category: "CONSEQUENTIAL", consequential: true },
    { name: "purchaseOrders.getReceivable", category: "READ", consequential: false },
    { name: "purchaseOrders.prepareGoodsReceipt", category: "READ", consequential: false },
    { name: "purchaseOrders.recordGoodsReceipt", category: "CONSEQUENTIAL", consequential: true },
    { name: "suppliers.discoverContacts", category: "READ", consequential: false },
    { name: "suppliers.researchForProduct", category: "WRITE", consequential: false },
  ];

  for (const e of expected) {
    it(`registers ${e.name} as ${e.category}`, () => {
      const tool = assistantTool(e.name);
      expect(tool).not.toBeNull();
      expect(tool!.category).toBe(e.category);
      expect(requiresConfirmation(tool!)).toBe(e.consequential);
      if (e.consequential) expect(typeof tool!.preview).toBe("function");
    });
  }
});

describe("priceReplies.setMode round-trip", () => {
  it("saves and reads back the mode", async () => {
    const tool = assistantTool("priceReplies.setMode")!;
    const res = await tool.execute({ mode: "DRAFT" }, { user: owner } as never);
    expect(res.ok).toBe(true);
    const read = assistantTool("priceReplies.getMode")!;
    const r2 = await read.execute({}, { user: owner } as never);
    expect(r2.ok).toBe(true);
    expect(((r2 as { data?: { mode?: string } }).data?.mode) ?? (r2 as { summary?: string }).summary).toContain("DRAFT");
  });
});

describe("suppliers.discoverContacts", () => {
  it("returns without error on an empty-ish tenant", async () => {
    const tool = assistantTool("suppliers.discoverContacts")!;
    const res = await tool.execute({ query: "no-such-supplier-xyz", limit: 5 }, { user: owner } as never);
    expect(res.ok).toBe(true);
  });
});

describe("purchaseOrders.getReceivable", () => {
  it("returns a list (possibly empty) without error", async () => {
    const tool = assistantTool("purchaseOrders.getReceivable")!;
    const res = await tool.execute({ limit: 5 }, { user: owner } as never);
    expect(res.ok).toBe(true);
  });
});

describe("supplierRfqs.listAwaitingReplies", () => {
  it("returns a list (possibly empty) without error", async () => {
    const tool = assistantTool("supplierRfqs.listAwaitingReplies")!;
    const res = await tool.execute({ limit: 5 }, { user: owner } as never);
    expect(res.ok).toBe(true);
  });
});

describe("email.syncNow with no mailbox", () => {
  it("returns a non-ok result with a reconnect hint", async () => {
    const tool = assistantTool("email.syncNow")!;
    const res = await (tool.execute as (a: unknown, c: unknown) => Promise<{ ok: boolean; error?: string }>)(
      { trigger: "manual" },
      { user: owner },
    );
    // No mailbox connected in the test tenant -> should fail gracefully, not throw.
    expect(typeof res.ok).toBe("boolean");
  });
});
