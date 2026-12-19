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
  ingestInboundMessage: vi.fn(),
  ingestSupplierReply: vi.fn(),
}));

vi.mock("../src/lib/email/mailboxes", () => ({
  listMailboxConnections: mocks.listMailboxConnections,
  getMailboxAccessToken: mocks.getMailboxAccessToken,
  updateMailboxPollState: mocks.updateMailboxPollState,
}));
vi.mock("../src/lib/email/send", () => ({ activeEmailProvider: mocks.activeEmailProvider }));
vi.mock("../src/lib/tenant", () => ({ requireTenantId: mocks.requireTenantId }));
vi.mock("../src/lib/concurrency/mutex", () => ({ withMutex: mocks.withMutex }));
vi.mock("../src/lib/email/graph", async (original) => ({
  ...await original<typeof import("../src/lib/email/graph")>(), graphFetch:mocks.graphFetch,
}));
vi.mock("../src/lib/workflow/enquiry", () => ({
  isSenderExcluded: async () => ({excluded:false}),
  ingestInboundMessage: mocks.ingestInboundMessage,
}));
vi.mock("../src/lib/workflow/supplierReply", () => ({
  ingestSupplierReply: mocks.ingestSupplierReply,
}));
vi.mock("../src/lib/orders/customerAcceptance", () => ({
  ingestCustomerAcceptanceReply: async () => ({handled:false}),
}));
vi.mock("../src/lib/orders/customerCounteroffer", () => ({
  ingestCustomerCounterofferReply: async () => ({handled:false}),
}));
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
    mocks.ingestSupplierReply.mockResolvedValue({ handled: false });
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

  it.each(["2025-10-10T02:00:00.0000000Z", "2099-10-10T02:00:00Z", undefined, "invalid"] as const)("propagates only a native Graph receipt time to the exact supplier reply (%s)", async receivedDateTime => {
    mocks.listMailboxConnections.mockResolvedValue([makeMailbox("PROCUREMENT", "CONNECTED")]);
    mocks.ingestSupplierReply.mockResolvedValue({ handled: true, duplicate: false });
    mocks.graphFetch.mockResolvedValueOnce(Response.json({ value: [{ id: "receipt-proof", internetMessageId: "<proof@fixture.example>",
      from: { emailAddress: { address: "vendor@fixture.example" } }, subject: "Quote", receivedDateTime,
      internetMessageHeaders: [{ name: "Date", value: "Mon, 21 Dec 2037 02:00:00 GMT" }],
      body: { contentType: "TEXT", content: "Synthetic offer" } }], "@odata.deltaLink": "https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?token=new" }));
    expect((await syncEmailIntake({ trigger: "poll" })).ok).toBe(true);
    expect(mocks.ingestSupplierReply).toHaveBeenCalledWith(expect.objectContaining({
      externalMessageId: "<proof@fixture.example>", mailboxRole: "PROCUREMENT",
      ...(receivedDateTime?.startsWith("2099") ? { receivedAt: new Date(receivedDateTime) } : {}),
      providerReceivedAt: receivedDateTime?.startsWith("2025") ? new Date("2025-10-10T02:00:00Z") : undefined,
    }));
  });

  it.each([false,true])("reads inline-only Outlook attachments and flags an incomplete CID set (%s)", async (missing) => {
    const scan = "inline-scan@example.test";
    const filename = "scan.png";
    const contentBytes = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a4HIASUVORK5CYII=";
    const sales = makeMailbox("SALES", "CONNECTED");
    mocks.listMailboxConnections.mockResolvedValue([sales]);
    mocks.ingestInboundMessage.mockResolvedValue({messageId:"inline-message",ignored:false,duplicate:false});
    mocks.graphFetch.mockResolvedValueOnce(Response.json({
      value:[{id:"inline-message",from:{emailAddress:{address:"buyer@example.test"}},subject:"RFQ",
        hasAttachments:false,body:{contentType:"HTML",content:'<p>Please quote.</p><img src="cid:' + scan + '">'}}],
      "@odata.deltaLink":"https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?token=new",
    }));
    const mockAttachmentFetch = vi.fn().mockResolvedValueOnce(Response.json({value:missing ? [] : [
      {"@odata.type":"#microsoft.graph.fileAttachment",name:filename,isInline:true,contentType:"image/png",contentId:scan,contentBytes},
    ]}));
    vi.stubGlobal("fetch", mockAttachmentFetch);

    const result = await syncEmailIntake({trigger:"poll"});

    expect(result,result.detail).toMatchObject({ok:true,processed:1});
    expect(mockAttachmentFetch).toHaveBeenCalledTimes(1);
    expect(mockAttachmentFetch.mock.calls[0][0]).toMatch(/^https:\/\/graph\.microsoft\.com\/v1\.0\/me\/messages\/inline-message\/attachments\?/);
    expect(mocks.ingestInboundMessage).toHaveBeenCalledWith(expect.objectContaining({
      attachmentFetchIncomplete:missing,
      attachments:missing ? [] : [expect.objectContaining({filename,buffer:Buffer.from(contentBytes,"base64")})],
    }));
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
