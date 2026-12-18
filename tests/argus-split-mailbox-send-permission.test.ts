import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  count: vi.fn(),
  findFirst: vi.fn(),
  decrypt: vi.fn(),
  sendEmail: vi.fn(),
  fetch: vi.fn(),
}));

vi.mock("../src/lib/db", () => ({
  db: { mailboxConnection: { count: mocks.count, findFirst: mocks.findFirst } },
}));
vi.mock("../src/lib/crypto", () => ({
  tryDecryptSecret: mocks.decrypt,
  encryptSecret: vi.fn(),
}));
vi.mock("../src/lib/email/send", () => ({ sendEmail: mocks.sendEmail }));

import { resolveSendMailbox } from "../src/lib/email/mailboxes";
import {
  deliverThroughTransport,
  getRecordedTransportMessages,
  resetRecordedTransportMessages,
} from "../src/lib/unattended/transport";

const fixture = (config: unknown, provider = "MICROSOFT365") => ({
  id: "mailbox",
  organizationId: "tenant",
  role: "SALES",
  provider,
  status: "CONNECTED",
  address: "sales@example.test",
  configJson: JSON.stringify(config),
  secretsJson: JSON.stringify({
    ACCESS_TOKEN: "fake-access-token",
    EXPIRES_AT: String(Date.now() + 600_000),
  }),
});

describe("split mailbox send preflight", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubEnv("ARGUS_TRANSPORT", "recording");
    vi.stubGlobal("fetch", mocks.fetch.mockRejectedValue(new Error("External network disabled")));
    mocks.count.mockResolvedValue(1);
    mocks.decrypt.mockImplementation((value: string) => ({ ok: true, value }));
    resetRecordedTransportMessages();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it.each([
    ["permission metadata missing", null],
    ["scope list missing", { sendingEnabled: true }],
    ["only read scopes verified", { sendingEnabled: true, grantedScopes: ["Mail.Read"] }],
    ["sending disabled", { sendingEnabled: false, grantedScopes: ["Mail.Send"] }],
    ["sending flag invalid", { sendingEnabled: "false", grantedScopes: ["Mail.Send"] }],
  ])("fails closed before reading credentials when %s", async (_label, config) => {
    mocks.findFirst.mockResolvedValue(fixture(config));

    await expect(resolveSendMailbox("SALES")).resolves.toMatchObject({
      mode: "SPLIT",
      ok: false,
      reason: expect.stringContaining("Mail.Send"),
    });
    expect(mocks.decrypt).not.toHaveBeenCalled();
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it("never records a fake successful send without explicit role permission", async () => {
    mocks.findFirst.mockResolvedValue(fixture({ sendingEnabled: true }));
    const input = {
      kind: "CUSTOMER_QUOTE",
      mailboxRole: "SALES",
      to: "buyer@example.test",
      subject: "Quote",
      text: "Draft",
    } as const;

    await expect(deliverThroughTransport(input)).resolves.toMatchObject({ outcome: "FAILED_SAFE" });
    expect(getRecordedTransportMessages()).toHaveLength(0);
    expect(mocks.decrypt).not.toHaveBeenCalled();

    mocks.findFirst.mockResolvedValue(fixture({ sendingEnabled: true, grantedScopes: ["Mail.Read", "Mail.Send"] }));
    await expect(deliverThroughTransport(input)).resolves.toMatchObject({ outcome: "SENT", simulated: true });
    expect(getRecordedTransportMessages()).toMatchObject([{ from: "sales@example.test", mailboxRole: "SALES" }]);
    expect(mocks.sendEmail).not.toHaveBeenCalled();
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it("requires Gmail role-specific sending consent and a matching verified address", async () => {
    const scope = "https://www.googleapis.com/auth/gmail.send";
    mocks.findFirst.mockResolvedValue(fixture({ sendingEnabled: true, accountEmail: "sales@example.test", grantedScopes: [] }, "GMAIL"));
    await expect(resolveSendMailbox("SALES")).resolves.toMatchObject({ mode: "SPLIT", ok: false });
    mocks.findFirst.mockResolvedValue(fixture({ sendingEnabled: true, accountEmail: "wrong@example.test", grantedScopes: [scope] }, "GMAIL"));
    await expect(resolveSendMailbox("SALES")).resolves.toMatchObject({ mode: "SPLIT", ok: false });
    expect(mocks.decrypt).not.toHaveBeenCalled();
    mocks.findFirst.mockResolvedValue(fixture({ sendingEnabled: true, accountEmail: "Sales@example.test", grantedScopes: [scope] }, "GMAIL"));
    await expect(resolveSendMailbox("SALES")).resolves.toMatchObject({ mode: "SPLIT", ok: true, provider: "gmail" });
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it.each(["ZOHO_MAIL"])("retains %s preflight behavior without Outlook metadata", async (provider) => {
    mocks.findFirst.mockResolvedValue(fixture({}, provider));

    await expect(resolveSendMailbox("SALES")).resolves.toMatchObject({
      mode: "SPLIT",
      ok: true,
      token: "fake-access-token",
      providerKey: provider,
    });
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it("leaves the legacy single-mailbox provider unchanged", async () => {
    mocks.count.mockResolvedValue(0);
    await expect(resolveSendMailbox("SALES")).resolves.toEqual({ mode: "LEGACY" });
    expect(mocks.findFirst).not.toHaveBeenCalled();
    expect(mocks.decrypt).not.toHaveBeenCalled();
  });
});
