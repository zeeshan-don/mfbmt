import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  listMailboxConnections: vi.fn(),
  getMailboxAccessToken: vi.fn(),
  updateMailboxPollState: vi.fn(),
  activeEmailProvider: vi.fn(),
  requireTenantId: vi.fn(),
  withMutex: vi.fn(),
  graphFetch: vi.fn(),
  writeAudit: vi.fn(),
}));

vi.mock("../src/lib/email/mailboxes", () => ({
  listMailboxConnections: mocks.listMailboxConnections,
  getMailboxAccessToken: mocks.getMailboxAccessToken,
  updateMailboxPollState: mocks.updateMailboxPollState,
}));
vi.mock("../src/lib/email/send", () => ({ activeEmailProvider: mocks.activeEmailProvider }));
vi.mock("../src/lib/tenant", () => ({ requireTenantId: mocks.requireTenantId }));
vi.mock("../src/lib/concurrency/mutex", () => ({ withMutex: mocks.withMutex }));
vi.mock("../src/lib/email/graph", () => ({ graphFetch: mocks.graphFetch }));
vi.mock("../src/lib/audit", () => ({ writeAudit: mocks.writeAudit }));

import { syncEmailIntake } from "../src/lib/email/sync";

const makeMailbox = (role: string, status: string) => {
  const address = role.toLowerCase() + "@example.test";
  return {
    id: role,
    organizationId: "tenant",
    role,
    status,
    address,
    provider: "MICROSOFT365",
    configJson: JSON.stringify({
      accountEmail: address,
      deltaLink: "https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?token=old",
    }),
  };
};

describe("split mailbox sync", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("Unmocked network is disabled")));
    vi.stubEnv("OUTLOOK_SENT_ITEMS_SYNC", "false");
    mocks.requireTenantId.mockResolvedValue("tenant");
    mocks.withMutex.mockImplementation(async (_key, fn) => ({ acquired: true, value: await fn() }));
    mocks.getMailboxAccessToken.mockResolvedValue("recoverable-token");
    mocks.updateMailboxPollState.mockResolvedValue(true);
    mocks.graphFetch.mockImplementation(async () => new Response(JSON.stringify({
      value: [],
      "@odata.deltaLink": "https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?token=new",
    })));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("never fetches a disconnected role's token, while NEEDS_ATTENTION can recover", async () => {
    const sales = makeMailbox("SALES", "DISCONNECTED");
    const procurement = makeMailbox("PROCUREMENT", "NEEDS_ATTENTION");
    mocks.listMailboxConnections.mockResolvedValue([sales, procurement]);

    const result = await syncEmailIntake({ trigger: "poll" });

    expect(result.ok).toBe(true);
    expect(result.mailboxes?.map((entry) => entry.role)).toEqual(["PROCUREMENT"]);
    expect(mocks.getMailboxAccessToken).toHaveBeenCalledTimes(1);
    expect(mocks.getMailboxAccessToken).toHaveBeenCalledWith(procurement);
    expect(mocks.graphFetch).toHaveBeenCalledTimes(1);
    expect(mocks.updateMailboxPollState).toHaveBeenCalledTimes(1);
    expect(mocks.updateMailboxPollState).toHaveBeenCalledWith(expect.objectContaining({
      row: procurement,
      status: "CONNECTED",
      markSuccess: true,
      config: expect.objectContaining({
        deltaLink: "https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?token=new",
      }),
    }));
    expect(mocks.activeEmailProvider).not.toHaveBeenCalled();
    expect(mocks.writeAudit).not.toHaveBeenCalled();
  });

  it.each(["poll", "push", "manual", "initial"] as const)(
    "does not fall back to legacy if both split mailboxes are disconnected (%s)",
    async (trigger) => {
      mocks.listMailboxConnections.mockResolvedValue([
        makeMailbox("SALES", "DISCONNECTED"),
        makeMailbox("PROCUREMENT", "DISCONNECTED"),
      ]);

      const result = await syncEmailIntake({ trigger });

      expect(result).toMatchObject({
        ok: false,
        processed: 0,
        failed: 0,
        mailboxes: [],
        detail: expect.stringMatching(/no split mailbox/i),
      });
      expect(mocks.activeEmailProvider).not.toHaveBeenCalled();
      expect(mocks.getMailboxAccessToken).not.toHaveBeenCalled();
      expect(mocks.graphFetch).not.toHaveBeenCalled();
      expect(mocks.updateMailboxPollState).not.toHaveBeenCalled();
      expect(mocks.writeAudit).not.toHaveBeenCalled();
    },
  );
});
