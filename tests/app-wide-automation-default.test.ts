import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { db, rawDb } from "../src/lib/db";
import { runWithTenant } from "../src/lib/tenant";
import {
  DEFAULT_ACTIVE_SOURCING_POLICY,
  ensureDefaultSourcingPolicyForActiveOrganization,
  followUpPermission,
  getSourcingPolicy,
  negotiationPermission,
  outreachPermission,
  saveSourcingPolicy,
} from "../src/lib/unattended/policy";
import { ensureRecurringJobs } from "../src/lib/workflow/recurring";
import { provisionOrganizationAndOwner } from "../src/lib/onboarding/provision";
import { assertIsolatedTestEnvironment } from "./acceptance/isolated-environment";

async function makeOrg(status: string) {
  assertIsolatedTestEnvironment();
  const org = await rawDb.organization.create({
    data: { slug: "appwide-" + randomUUID(), name: "App-wide default test", status },
  });
  return org.id;
}

function expectFullSupplierAutomation(policy: Awaited<ReturnType<typeof getSourcingPolicy>>) {
  expect(policy).not.toBeNull();
  expect(policy!.outreachEnabled).toBe(true);
  expect(policy!.followUpEnabled).toBe(true);
  expect(policy!.negotiationEnabled).toBe(true);
  expect(policy!.sourcingMode).toBe("LEGACY_ENQUIRY");
  expect(policy!.commercialWorkflow).toBe("OWNER_APPROVAL");
  expect(policy!.pausedAt).toBeNull();
  // Final owner approvals stay manual: no standing customer-quote or purchasing permission.
  expect(policy!.customerQuotingEnabled).toBe(false);
  expect(policy!.purchasingEnabled).toBe(false);
  expect(outreachPermission(policy).allowed).toBe(true);
  expect(followUpPermission(policy).allowed).toBe(true);
  expect(negotiationPermission(policy).allowed).toBe(true);
}

it("gives an active organization with no sourcing policy the full supplier automation default", async () => {
  const org = await makeOrg("ACTIVE");
  await runWithTenant({ organizationId: org, source: "test" }, async () => {
    expect(await db.sourcingPolicy.count()).toBe(0);
    expectFullSupplierAutomation(await getSourcingPolicy());
    expect(await db.sourcingPolicy.count({ where: { organizationId: org } })).toBe(1);
    expect(await db.auditLog.count({ where: { organizationId: org, action: "sourcing_policy.default_created" } })).toBe(1);
    // Idempotent: a second read does not create or change anything.
    await getSourcingPolicy();
    expect(await db.sourcingPolicy.count({ where: { organizationId: org } })).toBe(1);
  });
});

it("never creates or changes a policy for a suspended organization", async () => {
  const org = await makeOrg("SUSPENDED");
  await runWithTenant({ organizationId: org, source: "test" }, async () => {
    expect(await ensureDefaultSourcingPolicyForActiveOrganization()).toBe(false);
    expect(await getSourcingPolicy()).toBeNull();
    expect(await db.sourcingPolicy.count({ where: { organizationId: org } })).toBe(0);
  });

  const paused = await makeOrg("SUSPENDED");
  const pausedAt = new Date("2026-12-26T09:45:22.376Z");
  await rawDb.sourcingPolicy.create({
    data: { organizationId: paused, outreachEnabled: false, followUpEnabled: false, negotiationEnabled: false, pausedAt, pausedBy: "Owner suspension" },
  });
  await runWithTenant({ organizationId: paused, source: "test" }, async () => {
    const policy = await getSourcingPolicy();
    expect(policy!.outreachEnabled).toBe(false);
    expect(policy!.pausedAt?.toISOString()).toBe(pausedAt.toISOString());
    expect(outreachPermission(policy).allowed).toBe(false);
  });
});

it("never overrides an existing policy that the owner disabled or paused", async () => {
  const org = await makeOrg("ACTIVE");
  await rawDb.sourcingPolicy.create({
    data: { organizationId: org, outreachEnabled: false, followUpEnabled: false, negotiationEnabled: false, commercialWorkflow: "OWNER_APPROVAL", pausedAt: new Date() },
  });
  await runWithTenant({ organizationId: org, source: "test" }, async () => {
    const policy = await getSourcingPolicy();
    expect(policy!.outreachEnabled).toBe(false);
    expect(policy!.pausedAt).not.toBeNull();
    expect(outreachPermission(policy).allowed).toBe(false);
  });
});

it("scheduled recurring planning applies the default to active organizations only", async () => {
  const active = await makeOrg("ACTIVE");
  const suspended = await makeOrg("SUSPENDED");
  await ensureRecurringJobs(Date.now());
  const activePolicy = await rawDb.sourcingPolicy.findUnique({ where: { organizationId: active } });
  expect(activePolicy).not.toBeNull();
  expect(activePolicy!.outreachEnabled).toBe(true);
  expect(activePolicy!.followUpEnabled).toBe(true);
  expect(activePolicy!.negotiationEnabled).toBe(true);
  expect(activePolicy!.commercialWorkflow).toBe("OWNER_APPROVAL");
  expect(activePolicy!.sourcingMode).toBe("LEGACY_ENQUIRY");
  expect(activePolicy!.pausedAt).toBeNull();
  expect(await rawDb.sourcingPolicy.findUnique({ where: { organizationId: suspended } })).toBeNull();
});

it("provisions a new organization with the default policy", async () => {
  assertIsolatedTestEnvironment();
  const slug = "appwide-prov-" + randomUUID().slice(0, 8);
  const result = await provisionOrganizationAndOwner({ name: "Provisioned default", slug, ownerEmail: slug + "@example.test", ownerName: "Owner Test" });
  expect(result.ok).toBe(true);
  if (!result.ok) return;
  const policy = await rawDb.sourcingPolicy.findUnique({ where: { organizationId: result.organizationId } });
  expect(policy).not.toBeNull();
  expect(policy!.outreachEnabled).toBe(DEFAULT_ACTIVE_SOURCING_POLICY.outreachEnabled);
  expect(policy!.followUpEnabled).toBe(true);
  expect(policy!.negotiationEnabled).toBe(true);
  expect(policy!.commercialWorkflow).toBe("OWNER_APPROVAL");
  expect(policy!.sourcingMode).toBe("LEGACY_ENQUIRY");
  expect(policy!.customerQuotingEnabled).toBe(false);
  expect(policy!.purchasingEnabled).toBe(false);
});

it("keeps tenant isolation: one organization's default does not touch another", async () => {
  const a = await makeOrg("ACTIVE");
  const b = await makeOrg("ACTIVE");
  await rawDb.sourcingPolicy.create({ data: { organizationId: b, outreachEnabled: false } });
  await runWithTenant({ organizationId: a, source: "test" }, async () => {
    expectFullSupplierAutomation(await getSourcingPolicy());
  });
  const bPolicy = await rawDb.sourcingPolicy.findUnique({ where: { organizationId: b } });
  expect(bPolicy!.outreachEnabled).toBe(false);
});

it("lets an owner explicitly disable outreach on the default policy", async () => {
  const org = await makeOrg("ACTIVE");
  await runWithTenant({ organizationId: org, source: "test" }, async () => {
    const saved = await saveSourcingPolicy({ outreachEnabled: false });
    expect(saved.outreachEnabled).toBe(false);
    expect((await getSourcingPolicy())!.outreachEnabled).toBe(false);
  });
  vi.unstubAllGlobals();
});
