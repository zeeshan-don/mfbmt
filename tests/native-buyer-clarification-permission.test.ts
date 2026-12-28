import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { db, rawDb } from "../src/lib/db";
import { runWithTenant } from "../src/lib/tenant";
import { encryptSecret } from "../src/lib/crypto";
import { saveSourcingPolicy } from "../src/lib/unattended/policy";
import { nativeReadingPreview, provisionNativeReading } from "../src/lib/procurement/existingTenantIntakePolicy";
import { BUYER_CLARIFICATION_PERMISSION_KEY, buyerClarificationPreview, readBuyerClarificationPermission, setBuyerClarificationPermission } from "../src/lib/procurement/buyerClarificationPermission";

const tenant = <T>(organizationId: string, fn: () => Promise<T>) => runWithTenant({ organizationId, source: "test" }, fn);
function authorize(scope: string, confirm = "yes") {
  const f = new FormData(); f.set("mode", "enable"); f.set("confirm", confirm); f.set("scope", scope); return f;
}
async function owner() {
  const organizationId = (await rawDb.organization.create({ data: { slug: "buyer-clarification-" + randomUUID(), name: "Isolated clarification fixture", address: "Fixture address", defaultCurrency: "AED" } })).id;
  const u = await tenant(organizationId, () => db.user.create({ data: { organizationId, role: "OWNER", isActive: true, name: "Fixture owner", email: randomUUID() + "@test.invalid", passwordHash: "fixture" } }));
  return { id: u.id, organizationId, role: "OWNER" };
}
async function mailbox(organizationId: string, role: "SALES" | "PROCUREMENT") {
  const address = role.toLowerCase() + "@clarification-fixture.invalid";
  return tenant(organizationId, () => db.mailboxConnection.create({ data: { organizationId, role, provider: "GMAIL", address, status: "CONNECTED", configJson: JSON.stringify({ accountEmail: address, googleSubject: role.toLowerCase() + "-fixture", grantedScopes: ["https://www.googleapis.com/auth/gmail.readonly", "https://www.googleapis.com/auth/gmail.send"], sendingEnabled: true }), secretsJson: JSON.stringify({ REFRESH_TOKEN: encryptSecret("fixture-only") }) } }));
}
it("requires explicit separate buyer consent and exact audited owner, tenant and Sales scope; rejects revoked/stale permission", async () => {
  expect(new URL(process.env.DATABASE_URL!).hostname).toBe("127.0.0.1");
  expect(process.env.ARGUS_TRANSPORT).toBe("recording");
  expect(process.env.NODE_OPTIONS).toContain("integration-net-fence");
  const actor = await owner(), foreign = await owner(), org = actor.organizationId;
  const read = () => tenant(org, () => readBuyerClarificationPermission(db, org));
  const sales = await mailbox(org, "SALES"); await mailbox(org, "PROCUREMENT");
  await tenant(org, () => saveSourcingPolicy({ outreachEnabled: false, paused: false }, { id: actor.id, label: "Fixture" }));
  expect(await read()).toBeNull();
  expect((await buyerClarificationPreview(actor))?.canAuthorize).toBe(false);
  const reading = await nativeReadingPreview(actor);
  expect(reading?.status).toBe("AUTHORIZE");
  expect(await provisionNativeReading(actor, reading!.stamp, true)).toBe("READY");
  const preview = await buyerClarificationPreview(actor);
  expect(preview).toMatchObject({ active: false, canAuthorize: true, sender: sales.address });
  expect(await read()).toBeNull();
  const before = await tenant(org, () => db.appSetting.findMany({ where: { key: { not: BUYER_CLARIFICATION_PERMISSION_KEY } }, orderBy: { key: "asc" } }));
  expect(await setBuyerClarificationPermission(actor, authorize(preview!.stamp!, "no"))).toMatchObject({ ok: false });
  expect(await setBuyerClarificationPermission({ ...actor, id: foreign.id }, authorize(preview!.stamp!))).toMatchObject({ ok: false });
  expect(await setBuyerClarificationPermission(actor, authorize(preview!.stamp!))).toEqual({ ok: true, enabled: true });
  const first = await read();
  expect(first).toMatchObject({ mailboxConnectionId: sales.id, mailboxAddress: sales.address, provider: "GMAIL", maxRequestsPerEnquiry: 1, replyDeadlineHours: 72, approvedBy: actor.id });
  expect(await tenant(foreign.organizationId, () => readBuyerClarificationPermission(db, org))).toBeNull();
  expect(await tenant(org, () => db.appSetting.findMany({ where: { key: { not: BUYER_CLARIFICATION_PERMISSION_KEY } }, orderBy: { key: "asc" } }))).toEqual(before);
  expect(await setBuyerClarificationPermission(actor, authorize(preview!.stamp!))).toMatchObject({ ok: false });
  const grant = await tenant(org, () => db.appSetting.findFirstOrThrow({ where: { key: BUYER_CLARIFICATION_PERMISSION_KEY } }));
  await tenant(org, () => db.appSetting.update({ where: { organizationId_key: { organizationId: org, key: BUYER_CLARIFICATION_PERMISSION_KEY } }, data: { value: JSON.stringify({ ...JSON.parse(grant.value), generation: randomUUID() }) } }));
  expect(await read()).toBeNull();
  await tenant(org, () => db.appSetting.update({ where: { organizationId_key: { organizationId: org, key: BUYER_CLARIFICATION_PERMISSION_KEY } }, data: { value: grant.value } }));
  expect(await read()).toEqual(first);
  await tenant(org, () => db.sourcingPolicy.updateMany({ where: { organizationId: org }, data: { pausedAt: new Date() } }));
  expect(await read()).toBeNull();
  expect((await buyerClarificationPreview(actor))?.canAuthorize).toBe(false);
  await tenant(org, () => db.sourcingPolicy.updateMany({ where: { organizationId: org }, data: { pausedAt: null } }));
  expect(await read()).toEqual(first);
  const f = new FormData(); f.set("mode", "revoke");
  expect(await setBuyerClarificationPermission(actor, f)).toEqual({ ok: true, enabled: false });
  expect(await read()).toBeNull();
  await tenant(org, () => db.appSetting.update({ where: { organizationId_key: { organizationId: org, key: BUYER_CLARIFICATION_PERMISSION_KEY } }, data: { value: grant.value } }));
  expect(await read()).toBeNull();
  const renewal = await buyerClarificationPreview(actor);
  expect(await setBuyerClarificationPermission(actor, authorize(renewal!.stamp!))).toEqual({ ok: true, enabled: true });
  expect((await read())?.generation).not.toBe(first?.generation);
  await tenant(org, () => db.mailboxConnection.update({ where: { id: sales.id }, data: { configJson: JSON.stringify({ ...JSON.parse(sales.configJson), googleSubject: "changed-identity" }) } }));
  expect(await read()).toBeNull();
  expect(await tenant(org, () => db.outboundMessage.count())).toBe(0);
}, 60000);
