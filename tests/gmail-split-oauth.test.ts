import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getMailboxConnection: vi.fn(),
  isSplitMailboxMode: vi.fn(),
  readMailboxSecrets: vi.fn(),
  saveMailboxConnection: vi.fn(),
  saveIntegration: vi.fn(),
}));
vi.mock("../src/lib/email/mailboxes", () => ({
  getMailboxConnection: mocks.getMailboxConnection,
  isSplitMailboxMode: mocks.isSplitMailboxMode,
  readMailboxSecrets: mocks.readMailboxSecrets,
  saveGmailOAuthMailboxConnection: mocks.saveMailboxConnection,
}));
vi.mock("../src/lib/integrations/store", () => ({
  getIntegration: vi.fn(),
  readSecrets: vi.fn(),
  readSecretsDetailed: vi.fn(),
  saveIntegration: mocks.saveIntegration,
}));
vi.mock("../src/lib/email/graph", () => ({
  graphErrorDetail: vi.fn(), graphFetch: vi.fn(), graphMailboxProfile: vi.fn(),
}));
vi.mock("../src/lib/env", () => ({ env: {
  APP_URL: "http://localhost:3000",
  AUTH_SECRET: "test-signing-key-never-for-production",
  GMAIL_CLIENT_ID: "fake-client",
  GMAIL_CLIENT_SECRET: "fake-secret",
} }));

import {
  GMAIL_READ_SCOPE, GMAIL_SEND_SCOPE, createGmailOAuthState, exchangeGmailCode,
  gmailAuthorizeUrl, gmailMailboxBinding, verifyGmailOAuthState,
} from "../src/lib/email/oauth";

const base = { code: "fake-code", codeVerifier: "fake-pkce" };
const salesEmail = "sales@example.test";
const procurementEmail = "procurement@example.test";
const initial = (mailboxRole: "SALES" | "PROCUREMENT", expectedEmail: string) => ({
  ...base, intent: "read" as const, mailboxRole, expectedEmail,
});
function stored(address: string, subject: string, send = false, status = "CONNECTED") {
  return {
    id: "role-row", provider: "GMAIL", status, address,
    configJson: JSON.stringify({
      accountEmail: address, googleSubject: subject, sendingEnabled: send,
      grantedScopes: send ? [GMAIL_READ_SCOPE, GMAIL_SEND_SCOPE] : [GMAIL_READ_SCOPE],
    }),
  };
}

function providers(input: { address?: string; subject?: string; scopes?: string[]; refreshToken?: string; identityAddress?: string; verified?: boolean } = {}) {
  const address = input.address ?? salesEmail;
  const fetchMock = vi.fn(async (url: string, _options: RequestInit) => {
    if (url === "https://oauth2.googleapis.com/token") return new Response(JSON.stringify({
      access_token: "fake-access",
      refresh_token: input.refreshToken,
      scope: (input.scopes ?? [GMAIL_READ_SCOPE]).join(" "),
    }));
    if (url === "https://gmail.googleapis.com/gmail/v1/users/me/profile") return new Response(JSON.stringify({
      emailAddress: address, historyId: "must-not-skip-initial-inbox",
    }));
    if (url === "https://openidconnect.googleapis.com/v1/userinfo") return new Response(JSON.stringify({
      email: input.identityAddress ?? address,
      sub: input.subject ?? "subject-sales",
      email_verified: input.verified ?? true,
    }));
    throw new Error("Unexpected test fetch");
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.getMailboxConnection.mockResolvedValue(null);
  mocks.isSplitMailboxMode.mockResolvedValue(false);
  mocks.readMailboxSecrets.mockResolvedValue({});
  mocks.saveMailboxConnection.mockResolvedValue("saved");
});
afterEach(() => vi.unstubAllGlobals());

describe("Gmail role OAuth state", () => {
  it("preserves the fixed onboarding destination only inside authenticated state",()=>{
    const input={organizationId:"org-1",userId:"owner-1",intent:"read" as const,mailboxRole:"SALES" as const,expectedEmail:salesEmail,returnTo:"onboarding" as const};
    const cookie=createGmailOAuthState(input);
    expect(verifyGmailOAuthState({...input,cookieValue:cookie.cookieValue,returnedState:cookie.state})).toMatchObject({ok:true,data:{returnTo:"onboarding",mailboxRole:"SALES"}});
    expect(verifyGmailOAuthState({...input,cookieValue:cookie.cookieValue,returnedState:cookie.state,userId:"owner-2"}).ok).toBe(false);
  });
  it("ties role/address, owner, tenant and PKCE to a signed state", () => {
    const request = { organizationId: "org-1", userId: "owner-1" };
    const cookie = createGmailOAuthState({
      ...request, intent: "read", mailboxRole: "SALES", expectedEmail: salesEmail,
    });
    const callback = { ...request, returnedState: cookie.state, cookieValue: cookie.cookieValue };
    expect(verifyGmailOAuthState(callback)).toMatchObject({
      ok: true, data: { mailboxRole: "SALES", expectedEmail: salesEmail, verifier: expect.any(String) },
    });
    expect(verifyGmailOAuthState({ ...callback, organizationId: "org-2" }).ok).toBe(false);
    expect(verifyGmailOAuthState({ ...callback, userId: "owner-2" }).ok).toBe(false);
    expect(verifyGmailOAuthState({ ...callback, returnedState: "wrong-state" }).ok).toBe(false);
  });

  it("requests Gmail send only for explicit role send consent", () => {
    const params = { state: "state", codeChallenge: "pkce", mailboxRole: "SALES" as const, loginHint: salesEmail };
    const read = new URL(gmailAuthorizeUrl({ ...params, intent: "read" })).searchParams;
    const send = new URL(gmailAuthorizeUrl({ ...params, intent: "send" })).searchParams;
    expect(read.get("scope")?.split(" ")).toContain(GMAIL_READ_SCOPE);
    expect(read.get("scope")?.split(" ")).not.toContain(GMAIL_SEND_SCOPE);
    expect(read.get("access_type")).toBe("offline");
    expect(read.get("code_challenge_method")).toBe("S256");
    expect(read.get("login_hint")).toBe(salesEmail);
    expect(send.get("scope")?.split(" ")).toContain(GMAIL_SEND_SCOPE);
  });
});

describe("Gmail split OAuth recorded profiles", () => {
  it("persists each verified, different Gmail account to its intended role only", async () => {
    const fetch = providers({ address: salesEmail, refreshToken: "fake-sales-refresh" });
    await expect(exchangeGmailCode(initial("SALES", salesEmail)))
      .resolves.toMatchObject({ ok: true, accountEmail: salesEmail, sendingEnabled: false });
    expect((fetch.mock.calls[0][1].body as URLSearchParams).get("code_verifier")).toBe("fake-pkce");
    expect(mocks.saveMailboxConnection).toHaveBeenLastCalledWith(expect.objectContaining({
      role: "SALES", address: salesEmail,
      config: expect.objectContaining({ googleSubject: "subject-sales", historyId: null, sendingEnabled: false }),
      secrets: expect.objectContaining({ REFRESH_TOKEN: "fake-sales-refresh" }),
    }));

    mocks.getMailboxConnection.mockImplementation(async (role) => role === "SALES" ? stored(salesEmail, "subject-sales") : null);
    providers({ address: procurementEmail, subject: "subject-procurement", refreshToken: "fake-procurement-refresh" });
    await expect(exchangeGmailCode(initial("PROCUREMENT", procurementEmail)))
      .resolves.toMatchObject({ ok: true, accountEmail: procurementEmail, sendingEnabled: false });
    expect(mocks.saveMailboxConnection).toHaveBeenLastCalledWith(expect.objectContaining({
      role: "PROCUREMENT", address: procurementEmail,
      secrets: expect.objectContaining({ REFRESH_TOKEN: "fake-procurement-refresh" }),
    }));
    expect(mocks.saveIntegration).not.toHaveBeenCalled();
  });

  it("does not trust the expected address or a mismatched/unverified Google identity", async () => {
    providers({ address: procurementEmail, refreshToken: "token" });
    await expect(exchangeGmailCode(initial("SALES", salesEmail))).resolves.toMatchObject({
      ok: false, error: expect.stringMatching(/does not match the address/),
    });
    providers({ identityAddress: procurementEmail, refreshToken: "token" });
    await expect(exchangeGmailCode(initial("SALES", salesEmail))).resolves.toMatchObject({
      ok: false, error: expect.stringMatching(/did not verify/),
    });
    providers({ verified: false, refreshToken: "token" });
    await expect(exchangeGmailCode(initial("SALES", salesEmail))).resolves.toMatchObject({ ok: false });
    expect(mocks.saveMailboxConnection).not.toHaveBeenCalled();
  });

  it("rejects the same account in another role by either address or stable subject", async () => {
    mocks.getMailboxConnection.mockImplementation(async (role) => role === "SALES" ? stored(salesEmail, "subject-sales") : null);
    providers({ address: salesEmail, refreshToken: "token" });
    await expect(exchangeGmailCode(initial("PROCUREMENT", salesEmail)))
      .resolves.toMatchObject({ ok: false, error: expect.stringMatching(/other mailbox role/) });
    providers({ address: procurementEmail, subject: "subject-sales", refreshToken: "token" });
    await expect(exchangeGmailCode(initial("PROCUREMENT", procurementEmail)))
      .resolves.toMatchObject({ ok: false, error: expect.stringMatching(/other mailbox role/) });
    expect(mocks.saveMailboxConnection).not.toHaveBeenCalled();
  });

  it("requires explicit send scope, the already bound identity, and a new offline send grant", async () => {
    const row = stored(salesEmail, "subject-sales");
    mocks.getMailboxConnection.mockImplementation(async (role) => role === "SALES" ? row : null);
    mocks.readMailboxSecrets.mockResolvedValue({ REFRESH_TOKEN: "old-read-only-token" });
    const grant = { ...initial("SALES", salesEmail), intent: "send" as const };
    providers({ refreshToken: "a-token" });
    await expect(exchangeGmailCode(grant)).resolves.toMatchObject({ ok: false, error: expect.stringMatching(/sending access/) });
    providers({ subject: "wrong-account", scopes: [GMAIL_READ_SCOPE, GMAIL_SEND_SCOPE], refreshToken: "send-token" });
    await expect(exchangeGmailCode(grant)).resolves.toMatchObject({ ok: false, error: expect.stringMatching(/different account/) });
    providers({ scopes: [GMAIL_READ_SCOPE, GMAIL_SEND_SCOPE] });
    await expect(exchangeGmailCode(grant)).resolves.toMatchObject({ ok: false, error: expect.stringMatching(/offline access/) });
    expect(mocks.saveMailboxConnection).not.toHaveBeenCalled();
    providers({ scopes: [GMAIL_READ_SCOPE, GMAIL_SEND_SCOPE], refreshToken: "send-token" });
    await expect(exchangeGmailCode(grant)).resolves.toMatchObject({ ok: true, sendingEnabled: true });
    expect(mocks.saveMailboxConnection).toHaveBeenCalledWith(expect.objectContaining({
      role: "SALES", config: expect.objectContaining({ sendingEnabled: true }),
      secrets: expect.objectContaining({ REFRESH_TOKEN: "send-token" }),
    }));
  });

  it("keeps separate-role send consent off on initial read and preserves only a same-role older send grant", async () => {
    providers({ scopes: [GMAIL_READ_SCOPE, GMAIL_SEND_SCOPE], refreshToken: "token" });
    await expect(exchangeGmailCode(initial("SALES", salesEmail))).resolves.toMatchObject({ ok: true, sendingEnabled: false });
    expect(mocks.saveMailboxConnection).toHaveBeenLastCalledWith(expect.objectContaining({
      config: expect.objectContaining({ sendingEnabled: false, grantedScopes: [GMAIL_READ_SCOPE] }),
    }));
    mocks.getMailboxConnection.mockImplementation(async (role) => role === "SALES" ? stored(salesEmail, "subject-sales", true) : null);
    mocks.readMailboxSecrets.mockResolvedValue({ REFRESH_TOKEN: "old-send-token" });
    providers({ refreshToken: "new-read-token" });
    await expect(exchangeGmailCode(initial("SALES", salesEmail))).resolves.toMatchObject({ ok: true, sendingEnabled: true });
    expect(mocks.saveMailboxConnection).toHaveBeenLastCalledWith(expect.objectContaining({
      secrets: expect.objectContaining({ EXPIRES_AT: "0", REFRESH_TOKEN: "old-send-token" }),
    }));
  });

  it("does not replace an active disconnect decision with a send-consent callback", async () => {
    mocks.getMailboxConnection.mockImplementation(async (role) => role === "SALES" ? stored(salesEmail, "subject-sales", true, "DISCONNECTED") : null);
    providers({ scopes: [GMAIL_READ_SCOPE, GMAIL_SEND_SCOPE], refreshToken: "token" });
    await expect(exchangeGmailCode({ ...initial("SALES", salesEmail), intent: "send" }))
      .resolves.toMatchObject({ ok: false, error: expect.stringMatching(/before enabling sending/) });
    expect(mocks.saveMailboxConnection).not.toHaveBeenCalled();
  });

  it("rejects an in-flight reconnect callback after the owner disconnects its role", async () => {
    const expectedBinding = gmailMailboxBinding(stored(salesEmail, "subject-sales"));
    mocks.getMailboxConnection.mockImplementation(async (role) => role === "SALES" ? stored(salesEmail, "subject-sales", true, "DISCONNECTED") : null);
    providers({ refreshToken: "token" });
    await expect(exchangeGmailCode({ ...initial("SALES", salesEmail), expectedBinding }))
      .resolves.toMatchObject({ ok: false, error: expect.stringMatching(/changed after Gmail sign-in started/) });
    expect(mocks.saveMailboxConnection).not.toHaveBeenCalled();
  });

  it("keeps legacy OAuth isolated from both split mailbox roles", async () => {
    const args = { ...base, mailboxRole: null, intent: "read" as const, expectedEmail: null };
    const fetch = providers({ refreshToken: "legacy-refresh" });
    mocks.isSplitMailboxMode.mockResolvedValue(true);
    await expect(exchangeGmailCode(args)).resolves.toMatchObject({ ok: false, error: expect.stringMatching(/separate mailboxes/) });
    expect(fetch).not.toHaveBeenCalled();
    mocks.isSplitMailboxMode.mockResolvedValue(false);
    await expect(exchangeGmailCode(args)).resolves.toMatchObject({ ok: true });
    expect(mocks.saveMailboxConnection).not.toHaveBeenCalled();
    expect(mocks.saveIntegration).toHaveBeenCalledWith(expect.objectContaining({ key: "GMAIL" }));
  });
});
