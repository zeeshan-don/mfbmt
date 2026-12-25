import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useExactMockOutboundRecipients } from "./exact-mocked-outbound-fixture";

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
const buyer = "buyer@example.test";
const supplier = "supplier@example.test";
const quote = {
  kind: "CUSTOMER_QUOTE",
  mailboxRole: "SALES",
  from: address,
  to: buyer,
  subject: "Quote",
  text: "Approved quote",
} as const;

describe("send-time split mailbox identity", () => {
  useExactMockOutboundRecipients(buyer, supplier);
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

  it("fails before provider lookup for an unmarked or wrong-lane trial send", async()=>{
    const {sendEmail}=await import("../src/lib/email/send"), org="argus-mailtrial-sendguard",marker="a".repeat(32);
    const route={mode:"stage",tenant:org,marker,sharedTestCorrespondent:true,sales:address,procurement:"proc@fixture.test",buyer,supplier:buyer,gmailLabel:"Label_33",graphFolder:"AAMkIsolatedFolder123",graphUser:"p1",since:new Date(Date.now()-50000).toISOString(),until:new Date(Date.now()+300000).toISOString()};
    vi.stubEnv("DATABASE_URL","postgres://fixture@127.0.0.1/argus_mailtrial_sendguard");vi.stubEnv("ARGUS_CONTROLLED_MAIL_ROUTE",JSON.stringify(route));
    mocks.resolveSendMailbox.mockReset().mockResolvedValue({...mailbox(address),provider:"gmail",row:{organizationId:org}});
    for(const [to,sub] of [[buyer,"ordinary"],[buyer,"[ARGUS-TRIAL:"+marker+"] [ARGUS-ROLE:SUPPLIER]"],[supplier,"[ARGUS-TRIAL:"+marker+"] [ARGUS-ROLE:BUYER]"]]){
      const result=await sendEmail({mailboxRole:"SALES",to,subject:sub,text:"Synthetic guard."});expect(result).toMatchObject({ok:false});}
    expect(mocks.fetch).not.toHaveBeenCalled();expect(mocks.getIntegration).not.toHaveBeenCalled();
  });

  function dualStage() {
    const org="argus-mailtrial-dual-sendguard",marker="c".repeat(32),procurement="procurement@example.test";
    const route={mode:"stage",tenant:org,marker,sharedTestCorrespondent:true,exactIdTrial:true,procurementProvider:"GMAIL",sales:address,procurement,buyer,supplier:buyer,gmailLabel:"EXACT_RECEIPTS_ONLY",graphFolder:"EXACT_RECEIPTS_ONLY",graphUser:"EXACT_RECEIPTS_ONLY",since:new Date(Date.now()-50000).toISOString(),until:new Date(Date.now()+300000).toISOString()};
    vi.stubEnv("DATABASE_URL","postgres://fixture@127.0.0.1/argus_mailtrial_dual_sendguard");
    vi.stubEnv("ARGUS_CONTROLLED_MAIL_ROUTE",JSON.stringify(route));
    const roleSubject=(role:"SALES"|"PROCUREMENT")=>"[ARGUS-TRIAL:"+marker+"] [ARGUS-ROLE:"+(role==="SALES"?"BUYER":"SUPPLIER")+"] Synthetic";
    const roleMailbox=(role:"SALES"|"PROCUREMENT")=>({...mailbox(role==="SALES"?address:procurement),role,provider:"gmail",token:"mock-"+role,row:{organizationId:org}});
    return {route,roleSubject,roleMailbox,procurement};
  }

  it("allows exactly the two authorized native Gmail stage roles on their own verified principal and marked lane",async()=>{
    const {sendEmail}=await import("../src/lib/email/send"),{roleSubject,roleMailbox}=dualStage();
    for(const role of ["SALES","PROCUREMENT"] as const){
      const resolved=roleMailbox(role);
      mocks.resolveSendMailbox.mockReset().mockResolvedValue(resolved);
      mocks.fetch.mockReset().mockResolvedValueOnce(Response.json({emailAddress:resolved.address})).mockResolvedValueOnce(Response.json({id:"native_"+role,threadId:"thread_"+role}));
      await expect(sendEmail({mailboxRole:role,expectedSplitSender:resolved.address,to:buyer,subject:roleSubject(role),text:"Synthetic stage message."})).resolves.toEqual({ok:true,providerIds:{messageId:"native_"+role,threadId:"thread_"+role}});
      expect(mocks.fetch).toHaveBeenCalledTimes(2);
      expect(mocks.fetch.mock.calls[0][0]).toBe("https://gmail.googleapis.com/gmail/v1/users/me/profile");
      const [url,req]=mocks.fetch.mock.calls[1];
      expect(url).toBe("https://gmail.googleapis.com/gmail/v1/users/me/messages/send");
      expect(req.headers.Authorization).toBe("Bearer mock-"+role);
      const mime=Buffer.from(JSON.parse(req.body).raw,"base64url").toString("utf8");
      expect(mime).toContain("From: "+resolved.address);
      expect(mime).toContain("To: "+buyer);
      expect(mime).toContain("Subject: "+roleSubject(role));
    }
    expect(mocks.getIntegration).not.toHaveBeenCalled();
  });

  it("rejects wrong dual-stage provider, role, sender, recipient, route or marker before any transport call",async()=>{
    const {sendEmail}=await import("../src/lib/email/send"),{roleSubject,roleMailbox}=dualStage(),base=roleMailbox("PROCUREMENT");
    const variations=[
      {resolved:{...base,provider:"microsoft365"},to:buyer,subject:roleSubject("PROCUREMENT")},
      {resolved:{...base,role:"SALES"},to:buyer,subject:roleSubject("PROCUREMENT")},
      {resolved:{...base,address:"wrong@example.test"},to:buyer,subject:roleSubject("PROCUREMENT")},
      {resolved:base,to:supplier,subject:roleSubject("PROCUREMENT")},
      {resolved:base,to:buyer,subject:roleSubject("SALES")},
      {resolved:base,to:buyer,subject:"Unmarked message"},
      {resolved:base,to:buyer,subject:roleSubject("PROCUREMENT").replace("c".repeat(32),"d".repeat(32))},
      {resolved:{...base,row:{organizationId:"argus-mailtrial-wrong"}},to:buyer,subject:roleSubject("PROCUREMENT")},
      {resolved:{mode:"LEGACY"},to:buyer,subject:roleSubject("PROCUREMENT")},
    ];
    for(const row of variations){
      mocks.resolveSendMailbox.mockReset().mockResolvedValue(row.resolved);
      mocks.fetch.mockReset();
      await expect(sendEmail({mailboxRole:"PROCUREMENT",to:row.to,subject:row.subject,text:"Synthetic guard."})).resolves.toMatchObject({ok:false});
      expect(mocks.fetch).not.toHaveBeenCalled();
    }
    expect(mocks.getIntegration).not.toHaveBeenCalled();
  });

  it("checks the native Procurement Gmail profile again and never sends when the reported principal differs",async()=>{
    const {sendEmail}=await import("../src/lib/email/send"),{roleSubject,roleMailbox}=dualStage();
    mocks.resolveSendMailbox.mockReset().mockResolvedValue(roleMailbox("PROCUREMENT"));
    mocks.fetch.mockReset().mockResolvedValueOnce(Response.json({emailAddress:address}));
    await expect(sendEmail({mailboxRole:"PROCUREMENT",to:buyer,subject:roleSubject("PROCUREMENT"),text:"Synthetic guard."})).resolves.toMatchObject({ok:false,error:expect.stringMatching(/different sender/)});
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    expect(mocks.fetch.mock.calls[0][0]).toBe("https://gmail.googleapis.com/gmail/v1/users/me/profile");
  });

  it.each([
    ["empty 2xx",()=>new Response(null,{status:200})],
    ["missing thread",()=>Response.json({id:"native-id"})],
    ["missing message",()=>Response.json({threadId:"native-thread"})],
    ["invalid message",()=>Response.json({id:"bad id",threadId:"native-thread"})],
    ["invalid thread",()=>Response.json({id:"native-id",threadId:42})],
    ["null body",()=>Response.json(null)],
    ["provider 503",()=>Response.json({error:{message:"Temporary failure"}},{status:503})],
    ["provider 408",()=>Response.json({error:{message:"Request timeout"}},{status:408})],
  ] as const)("never acknowledges or immediately resends an unproven dual-stage Gmail result: %s",async(_name,makeResponse)=>{
    const {roleSubject,roleMailbox,procurement}=dualStage();
    mocks.resolveSendMailbox.mockReset().mockResolvedValue(roleMailbox("PROCUREMENT"));
    mocks.fetch.mockReset().mockResolvedValueOnce(Response.json({emailAddress:procurement})).mockResolvedValueOnce(makeResponse());
    await expect(deliverThroughTransport({kind:"RFQ_INITIAL",mailboxRole:"PROCUREMENT",from:procurement,to:buyer,subject:roleSubject("PROCUREMENT"),text:"Synthetic stage message."})).resolves.toMatchObject({outcome:"UNKNOWN"});
    expect(mocks.fetch).toHaveBeenCalledTimes(2);
    expect(mocks.fetch.mock.calls.filter(([url])=>String(url).endsWith("/messages/send"))).toHaveLength(1);
    expect(mocks.getIntegration).not.toHaveBeenCalled();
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

  it("validates a Gmail profile before sending and threads only with RFC reply evidence", async () => {
    mocks.resolveSendMailbox.mockReset().mockResolvedValue({
      ...mailbox(address), provider: "gmail",
    });
    mocks.fetch.mockImplementation(async (url: string) => url.endsWith("/profile")
      ? Response.json({ emailAddress: address })
      : Response.json({ id: "new-outbound", threadId: "gmail-thread" }));
    await expect(deliverThroughTransport({
      ...quote, threadId: "gmail-thread", inReplyTo: "<quoted@example.test>",
      references: "<first@example.test> fake-provider-id",
    })).resolves.toMatchObject({ outcome: "SENT", simulated: false });
    const [, request] = mocks.fetch.mock.calls[1];
    const body = JSON.parse(request.body);
    const mime = Buffer.from(body.raw, "base64url").toString("utf8");
    expect(body.threadId).toBe("gmail-thread");
    expect(mime).toContain("From: sales@example.test");
    expect(mime).toContain("In-Reply-To: <quoted@example.test>");
    expect(mime).toContain("References: <first@example.test> <quoted@example.test>");
    expect(mime).not.toContain("fake-provider-id");
  });

  it("never sends from a wrong Gmail profile and treats a failed read check as a safe failure", async () => {
    mocks.resolveSendMailbox.mockReset().mockResolvedValue({ ...mailbox(address), provider: "gmail" });
    mocks.fetch.mockResolvedValueOnce(Response.json({ emailAddress: "other@example.test" }));
    await expect(deliverThroughTransport(quote)).resolves.toMatchObject({
      outcome: "FAILED_SAFE",
      error: expect.stringMatching(/different sender/),
    });
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    mocks.fetch.mockReset().mockRejectedValueOnce(new Error("Profile endpoint unavailable"));
    await expect(deliverThroughTransport(quote)).resolves.toMatchObject({
      outcome: "FAILED_SAFE",
      error: expect.stringMatching(/no email was sent/),
    });
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    [429, "FAILED_SAFE", "Daily Message/Recipient limit exceeded"],
    [403, "FAILED_SAFE", "SmtpSubmissionPermanent5XXException RefuseQuota"],
    [503, "UNKNOWN", "Outlook service temporarily unavailable"],
    [408, "UNKNOWN", "Outlook request timed out"],
  ] as const)("does not count Outlook %i as sent or fall back to Sales", async (status, outcome, message) => {
    const procurement = "procurement@example.test";
    mocks.resolveSendMailbox.mockReset().mockResolvedValue({
      ...mailbox(procurement), role:"PROCUREMENT", token:"synthetic-procurement-token",
    });
    mocks.fetch.mockReset().mockResolvedValueOnce(Response.json({error:{message}},{status}));

    await expect(deliverThroughTransport({
      kind:"RFQ_INITIAL",mailboxRole:"PROCUREMENT",from:procurement,to:supplier,
      subject:"Synthetic grouped RFQ",text:"M10 bolt, 12 pcs; M12 nut, 4 pcs. Quote delivered price and lead time.",
    })).resolves.toMatchObject({outcome,error:message});
    expect(mocks.resolveSendMailbox.mock.calls).toEqual([["PROCUREMENT"],["PROCUREMENT"]]);
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    const [url, req] = mocks.fetch.mock.calls[0];
    expect(url).toBe("https://graph.microsoft.com/v1.0/me/sendMail");
    expect(req.headers.Authorization).toBe("Bearer synthetic-procurement-token");
    const mime = Buffer.from(req.body,"base64").toString("utf8");
    expect(mime).toContain("From: " + procurement);
    expect(mime).toContain("To: supplier@example.test");
  });

  it("keeps a generic Graph 429 retryable with bounded backoff, unlike daily quota", async () => {
    mocks.resolveSendMailbox.mockResolvedValueOnce(mailbox(address));
    mocks.fetch.mockResolvedValueOnce(Response.json({error:{message:"Microsoft Graph is throttling requests."}},{
      status:429,headers:{"Retry-After":"45"},
    }));
    await expect(deliverThroughTransport(quote)).resolves.toMatchObject({
      outcome:"FAILED_SAFE",retryAfterMs:45_000,
    });
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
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
