import { expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { useExactMockOutboundRecipients as setupExactMockOutboundRecipients } from "./exact-mocked-outbound-fixture";
import { db, rawDb } from "../src/lib/db";
import { runWithTenant } from "../src/lib/tenant";
import { createMailboxDeliveryCheckPreview, sendMailboxDeliveryCheck } from "../src/lib/email/mailboxDeliveryCheck";

const send = vi.hoisted(() => vi.fn());
vi.mock("../src/lib/email/send", () => ({ sendEmail: send }));

const address = "check-only@example.test";
setupExactMockOutboundRecipients(address);

it("reserves one durable check for concurrent distinct previews, without attempting the replay", async () => {
  const suffix = randomUUID().slice(0, 8);
  const org = await rawDb.organization.create({ data: {
    slug: "mailcheck-" + suffix, name: "Mailbox check fixture", country: "AE", timezone: "Asia/Dubai", defaultCurrency: "AED", status: "ACTIVE",
  } });
  await runWithTenant({ organizationId: org.id, source: "test" }, async () => {
    const actor = await db.user.create({ data: {
      email: "owner-" + suffix + "@example.test", name: "Check Owner", role: "OWNER", passwordHash: "not-used",
    } });
    const row = await db.mailboxConnection.create({ data: {
      role: "SALES", provider: "GMAIL", address, status: "CONNECTED",
      configJson: JSON.stringify({ accountEmail: address, googleSubject: "mock", sendingEnabled: true,
        grantedScopes: ["https://www.googleapis.com/auth/gmail.send"] }),
    } });
    const input = () => ({
      role: "SALES" as const, actor,
      previewToken: createMailboxDeliveryCheckPreview(row, actor.id)!.token,
    });
    const original = input();
    send.mockResolvedValueOnce({ ok: false, error: "synthetic timeout", uncertain: true });
    const results = await Promise.all([sendMailboxDeliveryCheck(original), sendMailboxDeliveryCheck(input())]);
    expect(results.map((r) => r.status).sort()).toEqual(["BLOCKED", "UNCERTAIN"]);
    await expect(sendMailboxDeliveryCheck(original)).resolves.toMatchObject({ status: "BLOCKED" });
    const outbound = await db.outboundMessage.findMany({ where: { kind: "MAILBOX_DELIVERY_CHECK" } });
    expect(outbound).toHaveLength(1);
    expect(outbound[0]).toMatchObject({ recipient: address, attempts: 1, maxAttempts: 1, status: "UNKNOWN" });
    expect(send).toHaveBeenCalledOnce();
    expect(await db.enquiry.count()).toBe(0);
    expect(await db.sourcingMessage.count()).toBe(0);
  });
});
