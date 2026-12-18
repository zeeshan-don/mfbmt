import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  updateMany: vi.fn(),
  fetch: vi.fn(),
  requireTenantId: vi.fn(),
}));

vi.mock("../src/lib/db", () => ({ db: { mailboxConnection: { updateMany: mocks.updateMany } } }));
vi.mock("../src/lib/tenant", () => ({ requireTenantId: mocks.requireTenantId }));
vi.mock("../src/lib/integrations/store", () => ({ getIntegration: vi.fn() }));
vi.mock("../src/lib/env", () => ({
  env: {
    MICROSOFT_CLIENT_ID: "mock-outlook-id",
    MICROSOFT_CLIENT_SECRET: "mock-outlook-secret",
    GMAIL_CLIENT_ID: "mock-gmail-id",
    GMAIL_CLIENT_SECRET: "mock-gmail-secret",
  },
}));
vi.mock("../src/lib/crypto", () => ({
  tryDecryptSecret: (value: string) => ({ ok: true, value }),
  encryptSecret: (value: string) => value,
}));

import { getMailboxAccessToken, updateMailboxPollState, type MailboxRow } from "../src/lib/email/mailboxes";

const fixture = (): MailboxRow => ({
  id: "mailbox-row",
  organizationId: "tenant",
  role: "SALES",
  provider: "MICROSOFT365",
  address: "sales@example.test",
  displayName: null,
  status: "CONNECTED",
  configJson: JSON.stringify({ deltaLink: "cursor-before" }),
  secretsJson: JSON.stringify({
    ACCESS_TOKEN: "old-token",
    EXPIRES_AT: "0",
    REFRESH_TOKEN: "old-refresh",
  }),
  lastError: null,
  lastSyncAt: null,
  lastSuccessAt: null,
  updatedAt: new Date("2026-12-18T00:00:00Z"),
});

const tokenResponse = () => new Response(JSON.stringify({
  access_token: "fake-new-access",
  refresh_token: "fake-new-refresh",
  expires_in: 3600,
}));

describe("background mailbox compare-and-swap", () => {
  let stored: MailboxRow;
  beforeEach(() => {
    vi.resetAllMocks();
    stored = fixture();
    mocks.requireTenantId.mockResolvedValue("tenant");
    vi.stubGlobal("fetch", mocks.fetch.mockRejectedValue(new Error("Unmocked provider I/O disabled")));
    // Emulate a single atomic database write against the current row, not
    // against the worker-held snapshot captured before the network response.
    mocks.updateMany.mockImplementation(async ({ where, data }) => {
      const matches = Object.entries(where).every(([key, expected]) => {
        const actual = stored[key as keyof MailboxRow];
        return actual instanceof Date && expected instanceof Date
          ? actual.getTime() === expected.getTime()
          : actual === expected;
      });
      if (!matches) return { count: 0 };
      stored = { ...stored, ...data };
      return { count: 1 };
    });
  });

  afterEach(() => vi.unstubAllGlobals());

  it.each(["MICROSOFT365", "GMAIL"])(
    "discards a fresh %s token if the role was disconnected during the request",
    async (provider) => {
      stored = { ...stored, provider };
      const loaded = { ...stored };
      mocks.fetch.mockImplementationOnce(async () => {
        stored = { ...stored, status: "DISCONNECTED", secretsJson: "{}", lastError: "Disconnected by owner" };
        return tokenResponse();
      });

      await expect(getMailboxAccessToken(loaded, { force: true })).resolves.toBeNull();
      expect(loaded.status).toBe("CONNECTED");
      expect(stored).toMatchObject({
        status: "DISCONNECTED",
        secretsJson: "{}",
        lastError: "Disconnected by owner",
      });
      expect(mocks.updateMany).toHaveBeenCalledTimes(1);
    },
  );

  it("cannot mark a replacement account unhealthy after an old refresh fails", async () => {
    const loaded = { ...stored };
    mocks.fetch.mockImplementationOnce(async () => {
      stored = { ...stored, address: "replacement@example.test", secretsJson: '{"ACCESS_TOKEN":"replacement"}' };
      return new Response("{}", { status: 401 });
    });

    await expect(getMailboxAccessToken(loaded, { force: true })).resolves.toBeNull();
    expect(stored).toMatchObject({
      address: "replacement@example.test",
      status: "CONNECTED",
      lastError: null,
      secretsJson: '{"ACCESS_TOKEN":"replacement"}',
    });
  });

  it.each(["DISCONNECTED", "RECONNECTED"] as const)(
    "cannot save an old poll cursor over a role that was %s mid-poll",
    async (change) => {
      const loaded = { ...stored };
      // Also cover a reconnect to the same address and in the same timestamp
      // granularity, where only the credential and configuration changed.
      stored = change === "DISCONNECTED"
        ? { ...stored, status: "DISCONNECTED", secretsJson: "{}", configJson: "{}" }
        : { ...stored, secretsJson: '{"ACCESS_TOKEN":"new-owner-grant"}', configJson: '{"deltaLink":"new-grant-cursor"}' };
      const current = { ...stored };

      await expect(updateMailboxPollState({
        row: loaded,
        status: "CONNECTED",
        config: { deltaLink: "stale-worker-cursor" },
        markSuccess: true,
      })).resolves.toBe(false);
      expect(stored).toEqual(current);
      expect(loaded.configJson).toContain("cursor-before");
    },
  );

  it("carries forward a worker's own successful refresh so its poll can save", async () => {
    stored = { ...stored, status: "NEEDS_ATTENTION" };
    const loaded = { ...stored };
    mocks.fetch.mockImplementationOnce(async () => tokenResponse());

    await expect(getMailboxAccessToken(loaded, { force: true })).resolves.toBe("fake-new-access");
    expect(loaded.status).toBe("CONNECTED");
    expect(loaded.updatedAt.getTime()).toBeGreaterThan(fixture().updatedAt.getTime());
    expect(stored.secretsJson).toContain("fake-new-refresh");
    await expect(updateMailboxPollState({
      row: loaded,
      status: "CONNECTED",
      config: { deltaLink: "cursor-after" },
      markSuccess: true,
    })).resolves.toBe(true);

    expect(stored.configJson).toContain("cursor-after");
    expect(stored.lastSuccessAt).toBeInstanceOf(Date);
    expect(mocks.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ organizationId: "tenant", role: "SALES", id: "mailbox-row" }),
    }));
  });

  it("does not update a row outside the active tenant", async () => {
    await expect(updateMailboxPollState({
      row: { ...stored, organizationId: "different-tenant" },
      status: "CONNECTED",
      config: { deltaLink: "skip" },
    })).resolves.toBe(false);
    expect(mocks.updateMany).not.toHaveBeenCalled();
  });
});
