import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocked = vi.hoisted(() => ({
  getIntegration: vi.fn(),
  readSecrets: vi.fn(),
  saveIntegration: vi.fn(),
  getMailboxConnection: vi.fn(),
  isSplitMailboxMode: vi.fn(),
  readMailboxSecrets: vi.fn(),
  saveMailboxConnection: vi.fn(),
  graphMailboxProfile: vi.fn(),
  graphFetch: vi.fn(),
}));
vi.mock("../src/lib/integrations/store", () => ({
  getIntegration: mocked.getIntegration,
  readSecrets: mocked.readSecrets,
  readSecretsDetailed: vi.fn(),
  saveIntegration: mocked.saveIntegration,
}));
vi.mock("../src/lib/email/mailboxes", () => ({
  getMailboxConnection: mocked.getMailboxConnection,
  isSplitMailboxMode: mocked.isSplitMailboxMode,
  readMailboxSecrets: mocked.readMailboxSecrets,
  saveMailboxConnection: mocked.saveMailboxConnection,
}));
vi.mock("../src/lib/email/graph", () => ({
  graphMailboxProfile: mocked.graphMailboxProfile,
  graphFetch: mocked.graphFetch,
  graphErrorDetail: vi.fn(),
}));
vi.mock("../src/lib/env", () => ({ env: {
  APP_URL: "http://localhost:3100",
  MICROSOFT_CLIENT_ID: "fake-id",
  MICROSOFT_CLIENT_SECRET: "fake-secret",
  EMAIL_FOLDER: "inbox",
} }));
import { exchangeMicrosoftCode } from "../src/lib/email/oauth";

function row(id: string, sendingEnabled = false, status = "CONNECTED", folder = "inbox") {
  return {
    id,
    status,
    provider: "MICROSOFT365",
    address: `${id}@example.test`,
    configJson: JSON.stringify({
      graphUserId: id, folder, grantedScopes: sendingEnabled ? ["Mail.Read", "Mail.Send"] : ["Mail.Read"],
    }),
  };
}

function microsoft(id: string, tokens: Record<string, unknown>) {
  const requestToken = vi.fn().mockResolvedValue({
    json: async () => ({ access_token: `${id}-access`, ...tokens }),
  });
  vi.stubGlobal("fetch", requestToken);
  mocked.graphMailboxProfile.mockResolvedValue({
    id, mailboxEmail: `${id}@example.test`, displayName: id, userPrincipalName: `${id}@example.test`,
  });
  mocked.graphFetch.mockResolvedValue({ ok: true });
  return requestToken;
}

const request = { code: "fake-code", codeVerifier: "fake-pkce" };
beforeEach(() => {
  vi.resetAllMocks();
  mocked.getIntegration.mockResolvedValue(null);
  mocked.readSecrets.mockResolvedValue({});
  mocked.getMailboxConnection.mockResolvedValue(null);
  mocked.isSplitMailboxMode.mockResolvedValue(false);
  mocked.readMailboxSecrets.mockResolvedValue({});
});
afterEach(() => vi.unstubAllGlobals());

function noLegacyWriteOrCredentialRead() {
  expect(mocked.getIntegration).not.toHaveBeenCalled();
  expect(mocked.readSecrets).not.toHaveBeenCalled();
  expect(mocked.saveIntegration).not.toHaveBeenCalled();
}

describe("Microsoft split OAuth authorization", () => {
  it("connects Sales and Procurement independently without touching a legacy integration", async () => {
    for (const [role, id] of [["SALES", "sales"], ["PROCUREMENT", "procurement"]] as const) {
      microsoft(id, { refresh_token: `${id}-refresh`, scope: "Mail.Read" });
      await expect(exchangeMicrosoftCode({ ...request, intent: "read", mailboxRole: role }))
        .resolves.toMatchObject({ ok: true, accountEmail: `${id}@example.test`, sendingEnabled: false });
      expect(mocked.saveMailboxConnection).toHaveBeenLastCalledWith(expect.objectContaining({
        role, address: `${id}@example.test`,
        secrets: expect.objectContaining({ ACCESS_TOKEN: `${id}-access`, REFRESH_TOKEN: `${id}-refresh` }),
      }));
    }
    expect(mocked.saveMailboxConnection).toHaveBeenCalledTimes(2);
    noLegacyWriteOrCredentialRead();
  });

  it("enables sending against only the already connected role and uses only its stored refresh token", async () => {
    const sales = row("sales");
    mocked.getMailboxConnection.mockImplementation(async (role) => role === "SALES" ? sales : row("procurement", true));
    mocked.readMailboxSecrets.mockResolvedValue({ REFRESH_TOKEN: "sales-old-refresh" });
    microsoft("sales", { scope: "Mail.Read Mail.Send" });
    await expect(exchangeMicrosoftCode({ ...request, intent: "send", mailboxRole: "SALES" }))
      .resolves.toMatchObject({ ok: true, sendingEnabled: true });
    expect(mocked.readMailboxSecrets).toHaveBeenCalledTimes(1);
    expect(mocked.readMailboxSecrets).toHaveBeenCalledWith(sales);
    expect(mocked.saveMailboxConnection).toHaveBeenCalledWith(expect.objectContaining({
      role: "SALES", secrets: expect.objectContaining({ REFRESH_TOKEN: "sales-old-refresh" }),
    }));
    noLegacyWriteOrCredentialRead();
  });

  it("does not copy legacy or opposite-role grants into a first connection missing an offline token", async () => {
    mocked.getMailboxConnection.mockImplementation(async (role) => role === "PROCUREMENT" ? row("procurement", true) : null);
    mocked.readSecrets.mockResolvedValue({ REFRESH_TOKEN: "legacy-refresh" });
    microsoft("sales", { scope: "Mail.Read" });
    await expect(exchangeMicrosoftCode({ ...request, intent: "read", mailboxRole: "SALES" }))
      .resolves.toMatchObject({ ok: false, error: expect.stringMatching(/offline grant/) });
    expect(mocked.readMailboxSecrets).not.toHaveBeenCalled();
    expect(mocked.saveMailboxConnection).not.toHaveBeenCalled();
    noLegacyWriteOrCredentialRead();
  });

  it("rejects the opposite mailbox identity or an unrelated identity without altering either binding", async () => {
    mocked.getMailboxConnection.mockImplementation(async (role) => role === "SALES" ? row("sales") : row("procurement"));
    microsoft("procurement", { refresh_token: "wrong-refresh", scope: "Mail.Read Mail.Send" });
    await expect(exchangeMicrosoftCode({ ...request, intent: "send", mailboxRole: "SALES" }))
      .resolves.toMatchObject({ ok: false, error: expect.stringMatching(/other mailbox role/) });
    microsoft("unrelated", { refresh_token: "wrong-refresh", scope: "Mail.Read Mail.Send" });
    await expect(exchangeMicrosoftCode({ ...request, intent: "read", mailboxRole: "SALES" }))
      .resolves.toMatchObject({ ok: false, error: expect.stringMatching(/does not match/) });
    expect(mocked.readMailboxSecrets).not.toHaveBeenCalled();
    expect(mocked.saveMailboxConnection).not.toHaveBeenCalled();
    noLegacyWriteOrCredentialRead();
  });

  it("keeps Mail.Send off when the role requested but did not receive it", async () => {
    mocked.getMailboxConnection.mockImplementation(async (role) => role === "SALES" ? row("sales") : null);
    microsoft("sales", { refresh_token: "sales-refresh", scope: "Mail.Read" });
    await expect(exchangeMicrosoftCode({ ...request, intent: "send", mailboxRole: "SALES" }))
      .resolves.toMatchObject({ ok: false, error: expect.stringMatching(/did not grant sending/) });
    expect(mocked.saveMailboxConnection).not.toHaveBeenCalled();
    noLegacyWriteOrCredentialRead();
  });

  it("preserves only same-role prior consent when a read reconnect returns a read-only access token", async () => {
    mocked.getMailboxConnection.mockImplementation(async (role) => role === "SALES" ? row("sales", true) : null);
    mocked.readMailboxSecrets.mockResolvedValue({ REFRESH_TOKEN: "sales-send-refresh" });
    microsoft("sales", { refresh_token: "sales-read-refresh", scope: "Mail.Read" });
    await expect(exchangeMicrosoftCode({ ...request, intent: "read", mailboxRole: "SALES" }))
      .resolves.toMatchObject({ ok: true, sendingEnabled: true });
    expect(mocked.saveMailboxConnection).toHaveBeenCalledWith(expect.objectContaining({
      role: "SALES", secrets: expect.objectContaining({ REFRESH_TOKEN: "sales-send-refresh", EXPIRES_AT: "0" }),
    }));
    noLegacyWriteOrCredentialRead();
  });

  it("permits a read reconnect to a different account only after disconnect and clears role cursors", async () => {
    mocked.getMailboxConnection.mockImplementation(async (role) => role === "PROCUREMENT" ? row("old", true, "DISCONNECTED") : null);
    microsoft("new", { refresh_token: "new-refresh", scope: "Mail.Read" });
    await expect(exchangeMicrosoftCode({ ...request, intent: "read", mailboxRole: "PROCUREMENT" }))
      .resolves.toMatchObject({ ok: true, sendingEnabled: false });
    expect(mocked.readMailboxSecrets).not.toHaveBeenCalled();
    expect(mocked.saveMailboxConnection).toHaveBeenCalledWith(expect.objectContaining({
      role: "PROCUREMENT",
      config: expect.objectContaining({ deltaLink: null, sentDeltaLink: null, initialSyncCompleted: false }),
      secrets: expect.objectContaining({ REFRESH_TOKEN: "new-refresh" }),
    }));
    noLegacyWriteOrCredentialRead();
  });

  it("rejects a role-less callback once a workspace is configured for split mail", async () => {
    mocked.isSplitMailboxMode.mockResolvedValue(true);
    const tokenRequest = microsoft("legacy", { refresh_token: "legacy-refresh", scope: "Mail.Read" });
    await expect(exchangeMicrosoftCode({ ...request, intent: "read" }))
      .resolves.toMatchObject({ ok: false, error: expect.stringMatching(/separate mailboxes/) });
    expect(tokenRequest).not.toHaveBeenCalled();
    expect(mocked.saveMailboxConnection).not.toHaveBeenCalled();
    noLegacyWriteOrCredentialRead();
  });

  it("keeps legacy single-mailbox read connection using its existing store", async () => {
    microsoft("legacy", { refresh_token: "legacy-refresh", scope: "Mail.Read" });
    await expect(exchangeMicrosoftCode({ ...request, intent: "read" }))
      .resolves.toMatchObject({ ok: true, accountEmail: "legacy@example.test", sendingEnabled: false });
    expect(mocked.saveIntegration).toHaveBeenCalledWith(expect.objectContaining({
      key: "MICROSOFT365", accountLabel: "legacy@example.test",
    }));
    expect(mocked.getMailboxConnection).not.toHaveBeenCalled();
    expect(mocked.saveMailboxConnection).not.toHaveBeenCalled();
  });
});