import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { env } from "../src/lib/env";
import { createMailboxDeliveryCheckPreview, isOwnMailboxDeliveryCheck, sendMailboxDeliveryCheck } from "../src/lib/email/mailboxDeliveryCheck";
import { MAILBOX_CHECK_BODY, MAILBOX_CHECK_SUBJECT } from "../src/lib/email/mailboxCheckContent";
import { sendMailboxDeliveryCheckAction } from "../src/app/actions/settings";

const m = vi.hoisted(() => ({
  owner: vi.fn(), lookup: vi.fn(), previous: vi.fn(), receipt: vi.fn(), reserve: vi.fn(), send: vi.fn(),
  ledger: vi.fn(), audit: vi.fn(), lock: vi.fn(),
}));
vi.mock("../src/lib/auth", () => ({ authorizeOwner: m.owner }));
vi.mock("next/navigation", () => ({ redirect: (url: string) => { throw new Error(url); } }));
vi.mock("../src/lib/revalidate", () => ({ revalidateOrgPath: vi.fn() }));
vi.mock("../src/lib/tenant", () => ({
  requireTenantId: async () => "org",
  runWithTenant: async (_: unknown, run: () => Promise<unknown>) => run(),
}));
vi.mock("../src/lib/db", () => ({
  db: {
    mailboxConnection: { findFirst: m.lookup },
    outboundMessage: { findFirst: m.receipt },
    $transaction: async (run: (tx: unknown) => unknown) => run({
      $queryRaw: m.lock, mailboxConnection: { findFirst: m.lookup },
      outboundMessage: { findFirst: m.previous, create: m.reserve },
    }),
  },
  rawDb: {},
}));
vi.mock("../src/lib/audit", () => ({ writeAudit: m.audit }));
vi.mock("../src/lib/outbound/messages", async (original) => ({
  ...await original<typeof import("../src/lib/outbound/messages")>(), sendOutboundOnce: m.ledger,
}));
vi.mock("../src/lib/email/send", () => ({ sendEmail: m.send }));

const actor = { id: "owner", name: "Owner" };
const address = "self@example.test";
const mailbox = {
  id: "sales", organizationId: "org", role: "SALES", provider: "GMAIL", address, status: "CONNECTED",
  configJson: JSON.stringify({ accountEmail: address, googleSubject: "verified-google", sendingEnabled: true,
    grantedScopes: ["https://www.googleapis.com/auth/gmail.send"] }),
};
const originalOutbound = { E2E_OUTBOUND_MODE: env.E2E_OUTBOUND_MODE, E2E_OUTBOUND_ALLOWLIST: env.E2E_OUTBOUND_ALLOWLIST };
beforeEach(() => {
  vi.resetAllMocks();
  Object.assign(env, { E2E_OUTBOUND_MODE: "off", E2E_OUTBOUND_ALLOWLIST: "" });
  m.owner.mockResolvedValue({ ...actor, organizationId: "org" });
  m.lookup.mockResolvedValue(mailbox);
  m.send.mockResolvedValue({ ok: true, providerIds: { messageId: "fake-id" } });
  m.ledger.mockImplementation(async (_outbound, send) => {
    const result = await send();
    return { status: result.outcome === "UNKNOWN" ? "UNCERTAIN" : result.outcome };
  });
});
afterEach(() => { Object.assign(env, originalOutbound); });

function intent(row = mailbox) {
  return { role: row.role as "SALES" | "PROCUREMENT", actor, previewToken: createMailboxDeliveryCheckPreview(row, actor.id)!.token };
}
function form() {
  const data = new FormData();
  data.set("role", "SALES");
  data.set("previewToken", intent().previewToken);
  data.set("to", "outside@example.test");
  data.set("from", "outside@example.test");
  data.set("body", "unexpected payload");
  return data;
}

it("owner action ignores spoofed recipient, sender and body and reports accepted, not delivered", async () => {
  await expect(sendMailboxDeliveryCheckAction(form())).rejects.toThrow(/accepted%20one%20check.*Confirm%20delivery/i);
  expect(m.reserve).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({
    recipient: address, subject: MAILBOX_CHECK_SUBJECT, body: MAILBOX_CHECK_BODY, maxAttempts: 1,
  }) }));
  expect(m.send).toHaveBeenCalledWith(expect.objectContaining({
    to: address, expectedSplitSender: address, mailboxRole: "SALES", expectedMailboxCheckProvider: "gmail",
    mailboxCheckId: m.reserve.mock.calls[0][0].data.id, subject: MAILBOX_CHECK_SUBJECT, text: MAILBOX_CHECK_BODY,
  }));
  expect(m.audit).toHaveBeenCalledWith(expect.objectContaining({ action: "integration.mailbox_delivery_check", meta: expect.objectContaining({ status: "SENT" }) }));
});

it("blocks non-owner actions, an invented role, altered authority, and missing send consent", async () => {
  m.owner.mockResolvedValueOnce(null);
  await expect(sendMailboxDeliveryCheckAction(form())).rejects.toThrow("/login");
  const missing = form(); missing.set("role", "OTHER");
  await expect(sendMailboxDeliveryCheckAction(missing)).rejects.toThrow(/Choose%20one/i);
  await expect(sendMailboxDeliveryCheck({ ...intent(), role: "PROCUREMENT" })).resolves.toMatchObject({ status: "BLOCKED" });
  await expect(sendMailboxDeliveryCheck({ ...intent(), actor: { id: "different", name: "Different" } })).resolves.toMatchObject({ status: "BLOCKED" });
  m.lookup.mockResolvedValueOnce({ ...mailbox, address: "replacement@example.test" });
  await expect(sendMailboxDeliveryCheck(intent())).resolves.toMatchObject({ status: "BLOCKED", detail: /changed/i });
  expect(createMailboxDeliveryCheckPreview({ ...mailbox, configJson: "{}" }, actor.id)).toBeNull();
  expect(m.reserve).not.toHaveBeenCalled();
});

it("blocks the test if settings deny outbound, or the review became stale after reservation", async () => {
  Object.assign(env, { E2E_OUTBOUND_MODE: "deny", E2E_OUTBOUND_ALLOWLIST: address });
  await expect(sendMailboxDeliveryCheck(intent())).resolves.toMatchObject({ status: "BLOCKED", detail: /restricted/i });
  Object.assign(env, { E2E_OUTBOUND_MODE: "off" });
  m.lookup.mockResolvedValueOnce(mailbox).mockResolvedValueOnce({ ...mailbox, status: "DISCONNECTED" });
  await expect(sendMailboxDeliveryCheck(intent())).resolves.toMatchObject({ status: "FAILED_SAFE" });
  expect(m.send).not.toHaveBeenCalled();
});

it("an unconfirmed attempt and a recent completed check do not trigger any replay", async () => {
  const approved = intent();
  m.send.mockResolvedValueOnce({ ok: false, uncertain: true, error: "synthetic timeout" });
  await expect(sendMailboxDeliveryCheck(approved)).resolves.toMatchObject({ status: "UNCERTAIN", detail: /unconfirmed/i });
  m.previous.mockResolvedValueOnce({ status: "UNKNOWN" }).mockResolvedValueOnce({ status: "SENT" });
  await expect(sendMailboxDeliveryCheck(approved)).resolves.toMatchObject({ status: "BLOCKED", detail: /unconfirmed/i });
  await expect(sendMailboxDeliveryCheck(intent())).resolves.toMatchObject({ status: "BLOCKED", detail: /24 hours/i });
  expect(m.send).toHaveBeenCalledTimes(1);
  expect(m.reserve).toHaveBeenCalledTimes(1);
});

it("ignores only an exact authentic self-check and never an ordinary or forged message", async () => {
  const probe = {
    mailbox: { address, role: "SALES" as const }, provider: "gmail" as const, from: address, to: address,
    subject: MAILBOX_CHECK_SUBJECT, body: MAILBOX_CHECK_BODY, checkId: "00ff0000-0000-4000-8000-00000000ffee", hasOtherContent: false,
  };
  for (const variant of [{ from: "stranger@example.test" }, { to: null }, { hasOtherContent: true }, { checkId: null }, { body: probe.body + " Real order" }]) {
    await expect(isOwnMailboxDeliveryCheck({ ...probe, ...variant })).resolves.toBe(false);
  }
  expect(m.receipt).not.toHaveBeenCalled();
  m.receipt.mockResolvedValueOnce(null).mockResolvedValueOnce({ metadataJson: '{"provider":"gmail"}' });
  await expect(isOwnMailboxDeliveryCheck(probe)).resolves.toBe(false);
  await expect(isOwnMailboxDeliveryCheck(probe)).resolves.toBe(true);
  expect(m.receipt).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({
    organizationId: "org", relatedId: "SALES", attempts: 1, recipient: address, status: { in: ["SENDING", "SENT", "UNKNOWN"] },
  }) }));
});
