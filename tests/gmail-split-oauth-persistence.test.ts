import { beforeEach, describe, expect, it, vi } from "vitest";

const harness = vi.hoisted(() => {
  const tx = {
    $executeRaw: vi.fn(),
    mailboxConnection: { findFirst: vi.fn(), create: vi.fn(), updateMany: vi.fn() },
  };
  return { tx, transaction: vi.fn(), requireTenantId: vi.fn() };
});
vi.mock("../src/lib/db", () => ({ db: { $transaction: harness.transaction } }));
vi.mock("../src/lib/tenant", () => ({ requireTenantId: harness.requireTenantId }));
vi.mock("../src/lib/integrations/store", () => ({ getIntegration: vi.fn() }));
import { saveGmailOAuthMailboxConnection, type MailboxRow } from "../src/lib/email/mailboxes";

const base = {
  role: "SALES" as const, address: "sales@example.test", googleSubject: "subject-sales",
  status: "CONNECTED", config: { googleSubject: "subject-sales", accountEmail: "sales@example.test" },
};
const initial: MailboxRow = {
  id: "sales-row", organizationId: "org-1", role: "SALES", provider: "GMAIL", address: base.address,
  status: "CONNECTED", displayName: null, configJson: JSON.stringify(base.config), secretsJson: "{}",
  lastError: null, lastSyncAt: null, lastSuccessAt: null, updatedAt: new Date("2026-12-01T00:00:00Z"),
};

beforeEach(() => {
  vi.resetAllMocks();
  harness.transaction.mockImplementation(async (callback) => callback(harness.tx));
  harness.requireTenantId.mockResolvedValue("org-1");
  harness.tx.$executeRaw.mockResolvedValue(1);
  harness.tx.mailboxConnection.updateMany.mockResolvedValue({ count: 1 });
  harness.tx.mailboxConnection.findFirst.mockResolvedValue(null);
});

describe("Gmail role OAuth commit fence", () => {
  it("locks each tenant before reading either role and returns a duplicate for a newly bound opposite role", async () => {
    harness.tx.mailboxConnection.findFirst.mockImplementation(async ({ where }) =>
      where.role === "PROCUREMENT"
        ? { ...initial, id: "other", role: "PROCUREMENT", address: "renamed@example.test" }
        : null);
    await expect(saveGmailOAuthMailboxConnection({ ...base, previous: null })).resolves.toBe("duplicate");
    expect(harness.tx.$executeRaw.mock.calls[0][1]).toBe("argus:gmail-oauth:org-1");
    expect(harness.tx.$executeRaw.mock.invocationCallOrder[0])
      .toBeLessThan(harness.tx.mailboxConnection.findFirst.mock.invocationCallOrder[0]);
    expect(harness.tx.mailboxConnection.create).not.toHaveBeenCalled();
    expect(harness.tx.mailboxConnection.updateMany).not.toHaveBeenCalled();
  });

  it("does not replace a disconnected or otherwise revised role", async () => {
    harness.tx.mailboxConnection.findFirst.mockImplementation(async ({ where }) =>
      where.role === "SALES" ? { ...initial, status: "DISCONNECTED" } : null);
    await expect(saveGmailOAuthMailboxConnection({ ...base, previous: initial })).resolves.toBe("changed");
    expect(harness.tx.mailboxConnection.updateMany).not.toHaveBeenCalled();
  });

  it("uses compare-and-swap and preserves a cursor that advanced after the OAuth read", async () => {
    const current = {
      ...initial,
      updatedAt: new Date("2026-12-02T00:00:00Z"),
      configJson: JSON.stringify({ ...base.config, historyId: "next-private-cursor" }),
    };
    harness.tx.mailboxConnection.findFirst.mockImplementation(async ({ where }) => where.role === "SALES" ? current : null);
    await expect(saveGmailOAuthMailboxConnection({ ...base, previous: initial })).resolves.toBe("saved");
    const update = harness.tx.mailboxConnection.updateMany.mock.calls[0][0];
    expect(update.where).toMatchObject({
      id: "sales-row", organizationId: "org-1", updatedAt: current.updatedAt,
      configJson: current.configJson, secretsJson: current.secretsJson, status: current.status,
    });
    expect(JSON.parse(update.data.configJson).historyId).toBe("next-private-cursor");
    harness.tx.mailboxConnection.updateMany.mockResolvedValue({ count: 0 });
    await expect(saveGmailOAuthMailboxConnection({ ...base, previous: initial })).resolves.toBe("changed");
  });
});
