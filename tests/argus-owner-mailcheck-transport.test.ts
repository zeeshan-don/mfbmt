import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { sendEmail } from "../src/lib/email/send";
import { useExactMockOutboundRecipients as setupExactMockOutboundRecipients } from "./exact-mocked-outbound-fixture";
import { MAILBOX_CHECK_BODY, MAILBOX_CHECK_SUBJECT } from "../src/lib/email/mailboxCheckContent";

const m = vi.hoisted(() => ({ resolve: vi.fn(), fetch: vi.fn(), save: vi.fn() }));
vi.mock("../src/lib/email/mailboxes", () => ({ resolveSendMailbox: m.resolve }));
vi.mock("../src/lib/integrations/store", () => ({ getIntegration: vi.fn(), saveIntegration: m.save }));
vi.mock("../src/lib/organization", () => ({ getCurrentOrganization: async () => null }));
const address = "self@example.test";
setupExactMockOutboundRecipients(address);
const id = "00ff0000-0000-4000-8000-00000000ffee";
const base = {
  to: address, subject: MAILBOX_CHECK_SUBJECT, text: MAILBOX_CHECK_BODY,
  mailboxRole: "SALES" as const, expectedSplitSender: address, mailboxCheckId: id,
};
const providerMailbox = (provider: "gmail" | "microsoft365") => ({
  mode: "SPLIT", ok: true, role: "SALES", address, provider, token: "fake", sendingEnabled: true,
});
beforeEach(() => { vi.resetAllMocks(); vi.stubGlobal("fetch", m.fetch); });
afterEach(() => vi.unstubAllGlobals());

it.each(["gmail", "microsoft365"] as const)("uses %s verified identity and exactly one self-addressed MIME message", async (provider) => {
  m.resolve.mockResolvedValue(providerMailbox(provider));
  m.fetch.mockResolvedValueOnce(Response.json({ emailAddress: address, mail: address }))
    .mockResolvedValueOnce(provider === "gmail" ? Response.json({ id: "fake-id" }) : new Response(null, { status: 202 }));
  await expect(sendEmail({ ...base, expectedMailboxCheckProvider: provider })).resolves.toMatchObject({ ok: true });
  expect(m.fetch).toHaveBeenCalledTimes(2);
  const [url, request] = m.fetch.mock.calls[1];
  expect(url).toMatch(/messages\/send$|sendMail$/);
  const mime = provider === "gmail" ? Buffer.from(JSON.parse(request.body).raw, "base64url").toString()
    : Buffer.from(request.body, "base64").toString();
  expect(mime).toContain("From: " + address);
  expect(mime).toContain("To: " + address);
  expect(mime).toContain("X-Argus-Mail-Check: " + id);
  expect(mime).toContain("Subject: " + MAILBOX_CHECK_SUBJECT);
  expect(mime).not.toMatch(/In-Reply-To|multipart/);
});

it("refuses a wrong or changed role/provider/recipient and Outlook identity mismatch before sendMail", async () => {
  m.resolve.mockResolvedValue(providerMailbox("microsoft365"));
  for (const change of [{ to: "stranger@example.test" }, { expectedMailboxCheckProvider: "gmail" as const }, { threadId: "unexpected" }]) {
    await expect(sendEmail({ ...base, expectedMailboxCheckProvider: "microsoft365", ...change })).resolves.toMatchObject({ ok: false });
  }
  expect(m.fetch).not.toHaveBeenCalled();
  m.fetch.mockResolvedValueOnce(Response.json({ mail: "other@example.test" }));
  await expect(sendEmail({ ...base, expectedMailboxCheckProvider: "microsoft365" })).resolves.toMatchObject({ ok: false, error: /no email was sent/i });
  expect(m.fetch).toHaveBeenCalledTimes(1);
  expect(m.save).not.toHaveBeenCalled();
});
