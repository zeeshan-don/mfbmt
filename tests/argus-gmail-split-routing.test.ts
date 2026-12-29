import { afterEach, beforeEach, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  inbound: vi.fn(), supplier: vi.fn(), acceptance: vi.fn(), counteroffer: vi.fn(), clarification: vi.fn(), audit: vi.fn(),
  rows: vi.fn(), token: vi.fn(), persist: vi.fn(), active: vi.fn(), isolatedRead:vi.fn(),
}));
vi.mock("../src/lib/workflow/enquiry", () => ({ ingestInboundMessage: m.inbound, isSenderExcluded: vi.fn() }));
vi.mock("../src/lib/email/terminalResetRouting",()=>({routeTerminalResetPacket:async()=>"none"}));
vi.mock("../src/lib/procurement/nativeBuyerClarificationReply",()=>({captureNativeBuyerClarificationReply:m.clarification}));
vi.mock("../src/lib/workflow/supplierReply", () => ({ ingestSupplierReply: m.supplier }));
vi.mock("../src/lib/orders/customerAcceptance", () => ({ ingestCustomerAcceptanceReply: m.acceptance }));
vi.mock("../src/lib/orders/customerCounteroffer", () => ({ ingestCustomerCounterofferReply: m.counteroffer }));
vi.mock("../src/lib/audit", () => ({ writeAudit: m.audit }));
vi.mock("../src/lib/email/unmatchedProcurementReading",()=>({readUnmatchedProcurementMail:m.isolatedRead}));
vi.mock("../src/lib/email/mailboxes", () => ({
  listMailboxConnections: m.rows, getMailboxAccessToken: m.token, updateMailboxPollState: m.persist,
}));
vi.mock("../src/lib/email/send", () => ({ activeEmailProvider: m.active }));
vi.mock("../src/lib/tenant", () => ({ requireTenantId: async () => "tenant" }));
vi.mock("../src/lib/concurrency/mutex", () => ({ withMutex: async (_key: string, fn: () => Promise<unknown>) => ({ acquired: true, value: await fn() }) }));

import { syncEmailIntake } from "../src/lib/email/sync";

const sales = "sales@example.test";
const procurement = "procurement@example.test";
type Role = "SALES" | "PROCUREMENT";
const row = (role: Role, address: string, config: object = {}) => ({
  id: role, organizationId: "tenant", role, address, status: "CONNECTED", provider: "GMAIL",
  configJson: JSON.stringify({ accountEmail: address, ...config }),
});
const tables = {
  SALES: [row("SALES", sales), [
    { id: "customer1", from: "buyer@example.test", subject: "Need one valve" },
  ]],
  PROCUREMENT: [row("PROCUREMENT", procurement), [
    { id: "supplier1", from: "vendor@example.test", subject: "Re: RFQ [ARGUS-RFQ:synthetic]" },
    { id: "wrong1", from: "buyer@example.test", subject: "Misrouted customer mail" },
  ]],
} as const;

beforeEach(() => {
  vi.resetAllMocks();
  m.audit.mockResolvedValue(undefined);
  m.isolatedRead.mockResolvedValue("HELD"); // mail routing is independent of a separate local-only read grant
  m.persist.mockResolvedValue(true);
  m.inbound.mockResolvedValue({ duplicate: false });
  m.acceptance.mockResolvedValue({ handled: false });
  m.counteroffer.mockResolvedValue({ handled: false });
  // These are unrelated ordinary messages, not a reply to a bound clarification.
  m.clarification.mockResolvedValue(null);
  m.supplier.mockImplementation(async (value) => ({ handled: value.from === "vendor@example.test", duplicate: false }));
  m.token.mockImplementation(async (v) => v.role);
  m.rows.mockResolvedValue([tables.SALES[0], tables.PROCUREMENT[0]]);
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = new URL(input);
    const role = ((init?.headers as Record<string, string>).Authorization?.split(" ").at(-1)) as Role;
    expect(url.origin).toBe("https://gmail.googleapis.com");
    const table = tables[role];
    if (url.pathname.endsWith("/profile")) return Response.json({ emailAddress: table[0].address, historyId: role === "SALES" ? "100" : "200" });
    if (url.pathname.endsWith("/messages")) return Response.json({ messages: table[1].map(({ id }) => ({ id })) });
    const payload = table[1].find(({ id }) => url.pathname.endsWith("/" + id));
    if (!payload) throw new Error("Unexpected synthetic request");
    return Response.json({
      id: payload.id, threadId: "thread-" + payload.id, labelIds: ["INBOX"],
      internalDate: payload.id === "supplier1" ? String(Date.parse("2025-10-10T02:00:00Z")) : undefined,
      payload: {
        mimeType: "text/plain",
        headers: [
          { name: "Date", value: "Mon, 21 Dec 2037 02:00:00 GMT" },
          { name: "From", value: payload.from }, { name: "Subject", value: payload.subject },
          { name: "Message-ID", value: "<" + payload.id + "@example.test>" },
          { name: "In-Reply-To", value: "<original-quote@example.test>" },
        ],
        body: { data: Buffer.from("Synthetic item and offer evidence.").toString("base64url") },
      },
    });
  }));
});
afterEach(() => vi.unstubAllGlobals());

it("uses distinct Gmail tokens, routes Sales intake and Procurement replies, and persists separate cursors", async () => {
  const result = await syncEmailIntake({ trigger: "poll" });
  expect(result,JSON.stringify(result)).toMatchObject({ ok: true, processed: 2, skipped: 1 });
  expect(m.clarification).toHaveBeenCalledTimes(1);
  expect(m.clarification).toHaveBeenCalledWith(expect.objectContaining({mailboxRole:"SALES",mailboxAddress:sales,providerNativeReplyId:"customer1",from:"buyer@example.test"}));
  expect(m.inbound).toHaveBeenCalledTimes(1);
  expect(m.inbound).toHaveBeenCalledWith(expect.objectContaining({ externalMessageId: "<customer1@example.test>" }));
  expect(m.supplier).toHaveBeenCalledWith(expect.objectContaining({
    mailboxRole: "PROCUREMENT", mailboxAddress: procurement, from: "vendor@example.test",
    inReplyTo: "<original-quote@example.test>", providerThreadId: "thread-supplier1",
    providerReceivedAt: new Date("2025-10-10T02:00:00Z"),
  }));
  expect(m.supplier).toHaveBeenCalledWith(expect.objectContaining({ providerThreadId: "thread-wrong1", providerReceivedAt: undefined }));
  expect(m.isolatedRead).toHaveBeenCalledTimes(1);
  expect(m.isolatedRead).toHaveBeenCalledWith(expect.objectContaining({provider:"GMAIL",connectionId:"PROCUREMENT",address:procurement,nativeId:"wrong1",from:"buyer@example.test"}));
  expect(m.audit).toHaveBeenCalledWith(expect.objectContaining({ action: "email.wrong_inbox_quarantined" }));
  expect(m.persist).toHaveBeenCalledWith(expect.objectContaining({
    row: expect.objectContaining({ role: "SALES" }), config: expect.objectContaining({ historyId: "100" }),
  }));
  expect(m.persist).toHaveBeenCalledWith(expect.objectContaining({
    row: expect.objectContaining({ role: "PROCUREMENT" }), config: expect.objectContaining({ historyId: "200" }),
  }));
  expect(m.active).not.toHaveBeenCalled();
});

it("ingests new Sales history through the real sync entry point while old pages are unavailable", async () => {
  m.rows.mockResolvedValue([row("SALES", sales, {
    initialSyncCompleted: false,
    gmailSplitContinuation: {
      account: sales, subject: null, query: "", base: null, upper: "90", mode: "list",
      token: "old-page", pending: [], next: null, loaded: false, seenTokens: ["old-page"],
    },
  })]);
  const fetchMock = vi.mocked(fetch);
  const original = fetchMock.getMockImplementation()!;
  fetchMock.mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/history")) {
      expect(url.searchParams.get("startHistoryId")).toBe("90");
      return Response.json({ history: [{ messagesAdded: [{ message: { id: "customer1" } }] }] });
    }
    if (url.pathname.endsWith("/messages")) {
      expect(url.searchParams.get("pageToken")).toBe("old-page");
      return new Response("", { status: 503 });
    }
    return original(input, init);
  });
  const result=await syncEmailIntake({ trigger: "poll" });expect(result,JSON.stringify(result)).toMatchObject({ ok: false, processed: 1 });
  expect(m.inbound).toHaveBeenCalledWith(expect.objectContaining({ externalMessageId: "<customer1@example.test>" }));
  expect(m.persist).toHaveBeenCalledWith(expect.objectContaining({
    config: expect.objectContaining({ initialSyncCompleted: false, gmailSplitContinuation: expect.objectContaining({
      token: "old-page", upper: "90", live: { cursor: "100", page: null, backfillNext: false },
    }) }),
  }));
});

it.each([503,401,404])("preserves exact pending history on HTTP %i without definitive NOT_FOUND", async status => {
  m.rows.mockResolvedValue([row("SALES",sales,{historyId:"90",initialSyncCompleted:true})]);
  const fetchMock=vi.mocked(fetch),original=fetchMock.getMockImplementation()!;
  fetchMock.mockImplementation(async(input,init)=>{
    const url=new URL(String(input));
    if(url.pathname.endsWith("/history"))return Response.json({history:[{messagesAdded:[{message:{id:"uncertain"}},{message:{id:"customer1"}}]}]});
    if(url.pathname.endsWith("/uncertain"))return new Response("unstructured gateway response",{status});
    return original(input,init);
  });
  const result=await syncEmailIntake({trigger:"poll"});
  expect(result).toMatchObject({ok:false,processed:0,failed:1});
  expect(m.inbound).not.toHaveBeenCalled();
  expect(m.persist).toHaveBeenCalledWith(expect.objectContaining({config:expect.objectContaining({historyId:"90",gmailSplitContinuation:expect.objectContaining({pending:["uncertain","customer1"]})})}));
});