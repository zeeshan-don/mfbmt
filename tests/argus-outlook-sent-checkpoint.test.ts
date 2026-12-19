import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mock = vi.hoisted(() => ({
  mailboxes: vi.fn(), token: vi.fn(), save: vi.fn(),
  tenant: vi.fn(), lock: vi.fn(), graph: vi.fn(), audit: vi.fn(),
}));
vi.mock("../src/lib/email/mailboxes", () => ({
  listMailboxConnections: mock.mailboxes,
  getMailboxAccessToken: mock.token,
  updateMailboxPollState: mock.save,
}));
vi.mock("../src/lib/tenant", () => ({ requireTenantId: mock.tenant }));
vi.mock("../src/lib/concurrency/mutex", () => ({ withMutex: mock.lock }));
vi.mock("../src/lib/email/graph", () => ({ graphFetch: mock.graph }));
vi.mock("../src/lib/audit", () => ({ writeAudit: mock.audit }));

import { env } from "../src/lib/env";
import { syncEmailIntake } from "../src/lib/email/sync";

const accountEmail = "procurement@example.test";
const graphUserId = "synthetic-procurement";
const optInAt = "2026-01-01T00:00:00.000Z";
const graph = "https://graph.microsoft.com/v1.0/me/mailFolders";
const inbox = `${graph}/inbox/messages/delta?$deltatoken=inbox`;
const sent = `${graph}/sentitems/messages/delta`;
const sentOld = sent + "?$deltatoken=previous";
const sentPage = sent + "?$skiptoken=second";
const sentDone = sent + "?$deltatoken=complete";
const folder = "sentitems";
const defaultLimit = env.EMAIL_MAX_MESSAGES_PER_RUN;
let config: Record<string, unknown>;

function checkpoint(overrides: Record<string, unknown> = {}) {
  return { url: sentPage, folder, accountEmail, graphUserId, optInAt, baseDeltaLink: sentOld, ...overrides };
}

beforeEach(() => {
  vi.resetAllMocks();
  config = { accountEmail, graphUserId, folder: "inbox", deltaLink: inbox, sentFolder: folder,
    sentItemsSyncEnabled: true, sentItemsSyncEnabledAt: optInAt, sentDeltaLink: sentOld };
  mock.mailboxes.mockImplementation(async () => [{
    id: "mailbox", organizationId: "tenant", role: "PROCUREMENT", provider: "MICROSOFT365",
    address: accountEmail, status: "CONNECTED", configJson: JSON.stringify(config),
  }]);
  mock.tenant.mockResolvedValue("tenant");
  mock.lock.mockImplementation(async (_key, fn) => ({ acquired: true, value: await fn() }));
  mock.token.mockResolvedValue("fake-test-token");
  mock.save.mockImplementation(async ({ config: patch }) => { config = { ...config, ...patch }; return true; });
});

afterEach(() => { env.EMAIL_MAX_MESSAGES_PER_RUN = defaultLimit; });

describe("Outlook Sent Items checkpoint", () => {
  it("resumes a capped first poll and promotes only the completed Sent Items delta", async () => {
    env.EMAIL_MAX_MESSAGES_PER_RUN = 1;
    mock.graph.mockImplementation(async (url: string) => {
      if (url === inbox) return Response.json({ value: [], "@odata.deltaLink": inbox });
      if (url === sentOld) return Response.json({ value: [], "@odata.nextLink": sentPage });
      if (url === sentPage) return Response.json({ value: [], "@odata.deltaLink": sentDone });
      throw Error("Unexpected synthetic URL");
    });
    await expect(syncEmailIntake()).resolves.toMatchObject({ ok: true });
    expect(config).toMatchObject({ deltaLink: inbox, sentDeltaLink: sentOld, graphSentContinuation: checkpoint() });
    await expect(syncEmailIntake()).resolves.toMatchObject({ ok: true });
    expect(mock.graph.mock.calls.map(([url]) => url)).toEqual([inbox, sentOld, inbox, sentPage]);
    expect(config).toMatchObject({ deltaLink: inbox, sentDeltaLink: sentDone, graphSentContinuation: null });
  });

  it("reports a Sent Items provider failure even when the inbox and every message succeeded", async () => {
    config.graphSentContinuation = checkpoint();
    mock.graph.mockImplementation(async (url: string) => url === inbox
      ? Response.json({ value: [], "@odata.deltaLink": inbox })
      : new Response(null, { status: 503 }));
    await expect(syncEmailIntake()).resolves.toMatchObject({
      ok: false, failed: 1, detail: expect.stringContaining("Outlook Sent Items request failed (HTTP 503)"),
    });
    expect(config).toMatchObject({ deltaLink: inbox, sentDeltaLink: sentOld, graphSentContinuation: checkpoint() });
    expect(mock.save).toHaveBeenCalledWith(expect.objectContaining({ status: "NEEDS_ATTENTION" }));
  });

  it.each([{ accountEmail: "previous@example.test" }, { graphUserId: "previous-user" }, { folder: "archive" },
    { optInAt: "2025-12-31T00:00:00.000Z" }])("ignores a checkpoint from a different mailbox, folder or opt-in: %j", async (change) => {
    config.graphSentContinuation = checkpoint(change);
    mock.graph.mockImplementation(async (url: string) => Response.json({ value: [], "@odata.deltaLink": url === inbox ? inbox : sentDone }));
    await expect(syncEmailIntake()).resolves.toMatchObject({ ok: true });
    expect(mock.graph.mock.calls.map(([url]) => url)).toEqual([inbox, sentOld]);
  });

  it("never follows a stale cursor from an old alias after an explicit reset", async () => {
    config.sentDeltaLink = null;
    config.sentItemsDeltaLink = sentOld;
    mock.graph.mockImplementation(async (url: string) => Response.json({ value: [], "@odata.deltaLink": url === inbox ? inbox : sentDone }));
    await expect(syncEmailIntake()).resolves.toMatchObject({ ok: true });
    const sentRequest = mock.graph.mock.calls[1][0] as string;
    expect(new URL(sentRequest).pathname).toBe(new URL(sent).pathname);
    expect(sentRequest).not.toBe(sentOld);
  });

  it("does not promote a malformed repeating continuation", async () => {
    config.graphSentContinuation = checkpoint();
    mock.graph.mockImplementation(async (url: string) => url === inbox
      ? Response.json({ value: [], "@odata.deltaLink": inbox })
      : Response.json({ value: [], "@odata.nextLink": sentPage }));
    await expect(syncEmailIntake()).resolves.toMatchObject({ ok: false });
    expect(config).toMatchObject({ deltaLink: inbox, sentDeltaLink: sentOld, graphSentContinuation: checkpoint() });
  });
});
