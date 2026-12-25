import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  resolveSendMailbox: vi.fn(),
  getIntegration: vi.fn(),
  getCurrentOrganization: vi.fn(),
  fetch: vi.fn(),
}));

vi.mock("../src/lib/email/mailboxes", () => ({ resolveSendMailbox: mocks.resolveSendMailbox }));
vi.mock("../src/lib/integrations/store", () => ({ getIntegration: mocks.getIntegration, saveIntegration: vi.fn() }));
vi.mock("../src/lib/organization", () => ({ getCurrentOrganization: mocks.getCurrentOrganization }));
vi.mock("../src/lib/email/oauth", () => ({ getAccessToken: vi.fn(), microsoftSendingEnabled: vi.fn() }));
vi.mock("../src/lib/email/zoho", () => ({ getZohoAccessToken: vi.fn(), zohoSendEmail: vi.fn(), zohoMailboxProfile: vi.fn(), testZohoConnection: vi.fn() }));

const sender = "procurement@example.test";
const supplier = "supplier@example.test";
const mailbox = () => ({ mode: "SPLIT", ok: true, role: "PROCUREMENT", provider: "gmail", address: sender, token: "mock-token", sendingEnabled: true });
const message = { mailboxRole: "PROCUREMENT" as const, to: supplier, subject: "Negotiation RFQ TEST", text: "Synthetic negotiation." };
const SEND = "https://gmail.googleapis.com/gmail/v1/users/me/messages/send";

async function send() {
  const { sendEmail } = await import("../src/lib/email/send");
  return sendEmail(message);
}
const sendCalls = () => mocks.fetch.mock.calls.filter(([url]) => url === SEND).length;

describe("sendEmail classifies failures before the provider request as safe, not uncertain", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("ARGUS_TRANSPORT", "live");
    vi.stubEnv("E2E_OUTBOUND_MODE", "allowlist");
    vi.stubEnv("E2E_OUTBOUND_ALLOWLIST", supplier);
    vi.stubGlobal("fetch", mocks.fetch);
    mocks.getCurrentOrganization.mockResolvedValue(null);
    mocks.resolveSendMailbox.mockResolvedValue(mailbox());
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("a local failure while resolving the sender mailbox happens before any provider request and is not uncertain", async () => {
    mocks.resolveSendMailbox.mockRejectedValue(new Error("LOCAL_MAILBOX_LOOKUP_FAILED"));
    const result = await send();
    expect(result.ok).toBe(false);
    expect(result).not.toHaveProperty("uncertain", true);
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it("a local failure building the request before the Gmail send is not uncertain", async () => {
    mocks.resolveSendMailbox.mockResolvedValue({ ...mailbox(), address: sender });
    mocks.getCurrentOrganization.mockRejectedValue(new Error("unused"));
    // Profile check succeeds; the send itself is never reached because the MIME input is rejected locally.
    mocks.fetch.mockImplementation(async () => { throw new Error("should not be called"); });
    const { sendEmail } = await import("../src/lib/email/send");
    const result = await sendEmail({ ...message, attachments: [{ filename: "x.txt", get content(): Buffer { throw new Error("LOCAL_ATTACHMENT_READ_FAILED"); }, contentType: "text/plain" }] });
    expect(result).toMatchObject({ ok: false });
    expect(result).not.toHaveProperty("uncertain", true);
    expect(sendCalls()).toBe(0);
  });

  it("a local egress guard that refuses the Gmail send and marks preProviderSendFailure is not uncertain", async () => {
    mocks.fetch.mockImplementation(async (url: string) => {
      if (url === SEND) { const e = new Error("STAGE_EGRESS_DENIED") as Error & { preProviderSendFailure?: boolean }; e.preProviderSendFailure = true; throw e; }
      return Response.json({ emailAddress: sender });
    });
    const result = await send();
    expect(result).toMatchObject({ ok: false });
    expect(result).not.toHaveProperty("uncertain", true);
    expect((result as { error: string }).error).toContain("No email was sent.");
  });

  it("a 4xx rejection from Gmail is a safe failure", async () => {
    mocks.fetch.mockImplementation(async (url: string) => url === SEND ? Response.json({ error: { message: "Bad Request" } }, { status: 400 }) : Response.json({ emailAddress: sender }));
    const result = await send();
    expect(result).toMatchObject({ ok: false });
    expect(result).not.toHaveProperty("uncertain", true);
  });

  it("a network error after the Gmail send request was issued stays uncertain", async () => {
    mocks.fetch.mockImplementation(async (url: string) => {
      if (url === SEND) throw new Error("socket hang up");
      return Response.json({ emailAddress: sender });
    });
    const result = await send();
    expect(result).toMatchObject({ ok: false, uncertain: true });
  });

  it("a 5xx response from Gmail stays uncertain", async () => {
    mocks.fetch.mockImplementation(async (url: string) => url === SEND ? Response.json({ error: { message: "Backend error" } }, { status: 503 }) : Response.json({ emailAddress: sender }));
    const result = await send();
    expect(result).toMatchObject({ ok: false, uncertain: true });
  });
});
