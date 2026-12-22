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

  it("uses the isolated route at the actual sync entry; no unrelated full-body fetch or fallback",async()=>{
   const org="argus-mailtrial-entry", marker="ab".repeat(16),r={mode:"stage",tenant:org,marker,sharedTestCorrespondent:true,sales:"sales@trial.test",procurement:"proc@trial.test",buyer:"owner@trial.test",supplier:"owner@trial.test",gmailLabel:"Label_33",graphFolder:"AAMkIsolatedFolder123",graphUser:"p1",since:new Date(Date.now()-60000).toISOString(),until:new Date(Date.now()+3600000).toISOString()};
   vi.stubEnv("DATABASE_URL","postgres://fixture@127.0.0.1/argus_mailtrial_entry");vi.stubEnv("AUTH_SECRET","isolated-fixture-secret-only-123");vi.stubEnv("ARGUS_CONTROLLED_MAIL_ROUTE",JSON.stringify(r));mocks.requireTenantId.mockResolvedValue(org);
   const box=(role:"SALES"|"PROCUREMENT",address:string,provider:string)=>({...makeMailbox(role,"CONNECTED"),organizationId:org,configJson:"{}",provider,address});
   mocks.listMailboxConnections.mockResolvedValue([box("SALES",r.sales,"GMAIL"),box("PROCUREMENT",r.procurement,"MICROSOFT365")]);
   mocks.ingestInboundMessage.mockResolvedValue({messageId:"synthetic",duplicate:false,ignored:false});const tags="[ARGUS-TRIAL:"+marker+"] [ARGUS-ROLE:BUYER]";
   const reqs:string[]=[];vi.stubGlobal("fetch",vi.fn(async(v:any)=>{const u=new URL(v);reqs.push(u.toString());const path=decodeURIComponent(u.pathname);
    if(path.endsWith("/labels/"+r.gmailLabel))return Response.json({id:r.gmailLabel,name:"Argus Trial "+marker,type:"user"});if(path.endsWith("/profile"))return Response.json({emailAddress:r.sales,historyId:"42"});
    if(path.endsWith("/messages")&&u.hostname==="gmail.googleapis.com"){expect(u.searchParams.get("labelIds")).toBe(r.gmailLabel);return Response.json({messages:[{id:"ok"},{id:"wrong"},{id:"ok"}]});}
    if(path.endsWith("/wrong")||path.endsWith("/ok")){const good=path.endsWith("/ok"),id=good?"ok":"wrong";if(!good)expect(u.searchParams.get("format")).toBe("metadata");return Response.json({id,threadId:"t-"+id,internalDate:String(Date.now()-1500),labelIds:[r.gmailLabel],payload:{mimeType:"text/plain",headers:[{name:"From",value:r.buyer},{name:"To",value:r.sales},{name:"Subject",value:good?tags:"ordinary mail"}],body:{data:Buffer.from("Please quote 7 synthetic washers.").toString("base64url")}}})}
    if(path.endsWith("/me"))return Response.json({id:r.graphUser,mail:r.procurement});if(path.endsWith("/inbox")||path.endsWith("/sentitems"))return Response.json({id:"system"});if(path.endsWith(r.graphFolder))return Response.json({id:r.graphFolder,displayName:"Argus Trial "+marker});
    if(path.endsWith("/delta")&&path.includes(r.graphFolder))return Response.json({value:[],"@odata.deltaLink":u.origin+u.pathname+"?$deltatoken=synth"});throw Error("Unexpected fixture URL");}));
   const got=await syncEmailIntake();expect(got,JSON.stringify(got)).toMatchObject({ok:true,processed:1,skipped:1,failed:0});expect(mocks.ingestInboundMessage).toHaveBeenCalledTimes(1);expect(reqs.filter(u=>u.includes("format=full"))).toHaveLength(1);expect(mocks.graphFetch).not.toHaveBeenCalled();expect(mocks.activeEmailProvider).not.toHaveBeenCalled();expect(mocks.updateMailboxPollState).toHaveBeenCalledTimes(2);
   mocks.requireTenantId.mockResolvedValue("normal-business");const before=reqs.length;await expect(syncEmailIntake()).rejects.toThrow(/tenant/);expect(reqs).toHaveLength(before);
  });

  it("protected production ingress excludes the marked control but preserves ordinary buyer mail",async()=>{
   const p={mode:"exclude",tenant:"tenant",marker:"ef".repeat(16),sharedTestCorrespondent:true,sales:"sales@trial.test",procurement:"proc@trial.test",buyer:"owner@trial.test",supplier:"owner@trial.test",gmailLabel:"Label_33",graphFolder:"AAMkIsolatedFolder123",graphUser:"p1",since:new Date(Date.now()-60000).toISOString(),until:new Date(Date.now()+3600000).toISOString()};
   vi.stubEnv("ARGUS_CONTROLLED_MAIL_ROUTE",JSON.stringify(p));const sales={...makeMailbox("SALES","CONNECTED"),provider:"GMAIL",address:p.sales,configJson:"{}"},proc={...makeMailbox("PROCUREMENT","CONNECTED"),address:p.procurement,configJson:"{}"};mocks.listMailboxConnections.mockResolvedValue([sales,proc]);mocks.ingestInboundMessage.mockResolvedValue({messageId:"normal-case",duplicate:false,ignored:false});
   const sub="[ARGUS-TRIAL:"+p.marker+"]",common={id:"x",from:{emailAddress:{address:p.supplier}},toRecipients:[{emailAddress:{address:p.procurement}}],subject:sub,receivedDateTime:new Date().toISOString()};mocks.graphFetch.mockResolvedValue(Response.json({value:[common],"@odata.deltaLink":"https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?token=end"}));
   vi.stubGlobal("fetch",vi.fn(async(v:any)=>{const u=new URL(v);if(u.pathname.endsWith("/profile"))return Response.json({emailAddress:p.sales,historyId:"1"});if(u.pathname.endsWith("/messages")){expect(u.searchParams.get("labelIds")).toBe("INBOX");return Response.json({messages:[{id:"synthetic"},{id:"ordinary"}]})}const id=u.pathname.split("/").at(-1)!;return Response.json({id,threadId:id,labelIds:["INBOX"],internalDate:String(Date.now()-1000),payload:{mimeType:"text/plain",headers:[{name:"From",value:p.buyer},{name:"To",value:p.sales},{name:"Subject",value:id==="ordinary"?"Normal enquiry":sub}],body:{data:Buffer.from("Please quote 7 washers.").toString("base64url")}}})}));
   const result=await syncEmailIntake();expect(result,JSON.stringify(result)).toMatchObject({ok:true,processed:1,skipped:2});expect(mocks.ingestInboundMessage).toHaveBeenCalledTimes(1);expect(JSON.stringify(mocks.ingestInboundMessage.mock.calls)).toContain("Normal enquiry");expect(JSON.stringify(mocks.ingestSupplierReply.mock.calls)).not.toContain(sub);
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
