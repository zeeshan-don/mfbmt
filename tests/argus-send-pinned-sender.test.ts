import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  resolveSendMailbox: vi.fn(),
  getIntegration: vi.fn(),
  getCurrentOrganization: vi.fn(),
  fetch: vi.fn(),
}));

vi.mock("../src/lib/email/mailboxes", () => ({ resolveSendMailbox: mocks.resolveSendMailbox }));
vi.mock("../src/lib/integrations/store", () => ({
  getIntegration: mocks.getIntegration,
  saveIntegration: vi.fn(),
}));
vi.mock("../src/lib/organization", () => ({ getCurrentOrganization: mocks.getCurrentOrganization }));
vi.mock("../src/lib/email/oauth", () => ({ getAccessToken: vi.fn(), microsoftSendingEnabled: vi.fn() }));
vi.mock("../src/lib/email/zoho", () => ({
  getZohoAccessToken: vi.fn(),
  zohoSendEmail: vi.fn(),
  zohoMailboxProfile: vi.fn(),
  testZohoConnection: vi.fn(),
}));

import { deliverThroughTransport } from "../src/lib/unattended/transport";

const mailbox = (address: string) => ({
  mode: "SPLIT",
  ok: true,
  role: "SALES",
  provider: "microsoft365",
  address,
  token: "mock-token",
  sendingEnabled: true,
});

const address = "sales@example.test";
const quote = {
  kind: "CUSTOMER_QUOTE",
  mailboxRole: "SALES",
  from: address,
  to: "buyer@example.test",
  subject: "Quote",
  text: "Approved quote",
} as const;

describe("send-time split mailbox identity", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("ARGUS_TRANSPORT", "live");
    vi.stubGlobal("fetch", mocks.fetch.mockResolvedValue(new Response(null, { status: 202 })));
    mocks.getCurrentOrganization.mockResolvedValue(null);
    mocks.resolveSendMailbox.mockResolvedValueOnce(mailbox(address));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it.each([
    ["the role was rebound", mailbox("sales-new@example.test")],
    ["split routing was removed", { mode: "LEGACY" }],
  ])("fails before provider or legacy lookup if %s between the two checks", async (_label, secondResolution) => {
    mocks.resolveSendMailbox.mockResolvedValueOnce(secondResolution);

    await expect(deliverThroughTransport(quote)).resolves.toMatchObject({
      outcome: "FAILED_SAFE",
      error: expect.stringMatching(/sender changed/i),
    });
    expect(mocks.resolveSendMailbox).toHaveBeenCalledTimes(2);
    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(mocks.getIntegration).not.toHaveBeenCalled();
    expect(mocks.getCurrentOrganization).not.toHaveBeenCalled();
  });

  it("builds the provider request with the unchanged split address and token", async () => {
    mocks.resolveSendMailbox.mockResolvedValueOnce(mailbox(address));

    await expect(deliverThroughTransport(quote)).resolves.toMatchObject({ outcome: "SENT", simulated: false });
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    const [url, req] = mocks.fetch.mock.calls[0];
    expect(url).toBe("https://graph.microsoft.com/v1.0/me/sendMail");
    expect(req.headers.Authorization).toBe("Bearer mock-token");
    expect(Buffer.from(req.body, "base64").toString("utf8")).toContain("From: " + address);
  });
});
