import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  listMailboxConnections: vi.fn(),
  getMailboxAccessToken: vi.fn(),
  updateMailboxPollState: vi.fn(),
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
vi.mock("../src/lib/tenant", () => ({ requireTenantId: mocks.requireTenantId }));
vi.mock("../src/lib/concurrency/mutex", () => ({ withMutex: mocks.withMutex }));
vi.mock("../src/lib/email/graph", () => ({ graphFetch: mocks.graphFetch }));
vi.mock("../src/lib/audit", () => ({ writeAudit: mocks.writeAudit }));

import { syncEmailIntake } from "../src/lib/email/sync";

const address = "sales@example.test";
const base = "https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta";
const next = base + "?$skiptoken=next";
const delta = base + "?$deltatoken=old";
const terminal = base + "?$deltatoken=new";
const fixture = (patch: Record<string, unknown> = {}) => ({
  id: "sales", organizationId: "tenant", role: "SALES", status: "CONNECTED", address, provider: "MICROSOFT365",
  configJson: JSON.stringify({
    folder: "inbox", graphUserId: "current-user", deltaLink: delta, accountEmail: address,
    graphInboxContinuation: {
      url: next, folder: "inbox", accountEmail: address,
      graphUserId: "current-user", baseDeltaLink: delta, initialCutoffMs: null, ...patch,
    },
  }),
});

beforeEach(() => {
  vi.resetAllMocks();
  mocks.requireTenantId.mockResolvedValue("tenant");
  mocks.withMutex.mockImplementation(async (_key, fn) => ({ acquired: true, value: await fn() }));
  mocks.getMailboxAccessToken.mockResolvedValue("fake-test-token");
  mocks.updateMailboxPollState.mockResolvedValue(true);
  mocks.graphFetch.mockImplementation(async () => Response.json({ value: [], "@odata.deltaLink": terminal }));
});

describe("Graph inbox continuation belongs to the original sync", () => {
  it("resumes only the matching checkpoint and clears it at terminal delta", async () => {
    mocks.listMailboxConnections.mockResolvedValue([fixture()]);
    await expect(syncEmailIntake()).resolves.toMatchObject({ ok: true });
    expect(mocks.graphFetch.mock.calls.map(([url]) => url)).toEqual([next]);
    expect(mocks.updateMailboxPollState).toHaveBeenCalledWith(expect.objectContaining({
      config: expect.objectContaining({ deltaLink: terminal, graphInboxContinuation: null }),
    }));
  });

  it.each([
    { folder: "archive" },
    { accountEmail: "old@example.test" },
    { graphUserId: "old-user" },
    { baseDeltaLink: base + "?$deltatoken=unrelated" },
    { url: "https://example.invalid/not-graph" },
  ])("discards a checkpoint that does not match the current mailbox: %j", async (change) => {
    mocks.listMailboxConnections.mockResolvedValue([fixture(change)]);
    await expect(syncEmailIntake()).resolves.toMatchObject({ ok: true });
    expect(mocks.graphFetch.mock.calls.map(([url]) => url)).toEqual([delta]);
  });

  it("rejects recurring next links without advancing the completed delta", async () => {
    mocks.listMailboxConnections.mockResolvedValue([fixture()]);
    mocks.graphFetch.mockImplementationOnce(async () => Response.json({ value: [], "@odata.nextLink": next }));
    await expect(syncEmailIntake()).resolves.toMatchObject({ ok: false });
    expect(mocks.graphFetch.mock.calls.map(([url]) => url)).toEqual([next]);
    expect(mocks.updateMailboxPollState).toHaveBeenCalledWith(expect.objectContaining({
      config: expect.objectContaining({ deltaLink: delta }),
    }));
  });
});
