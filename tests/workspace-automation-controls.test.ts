import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { rawDb } from "../src/lib/db";
import { runWithTenant } from "../src/lib/tenant";
import {
  applyAutomationPreset,
  canManageWorkspaceAutomation,
  deriveAutomationPillStatus,
  deriveAutomationPreset,
  evaluateWorkspaceDispatchMode,
  evaluateWorkspaceSourcingMode,
  getQueuedAutomationCounts,
  getWorkspaceAutomationConfig,
  hasNegotiationMailDependencyWarning,
  pauseWorkspaceAutomation,
  resumeWorkspaceAutomation,
  saveWorkspaceAutomationConfig,
} from "../src/lib/automation/workspaceControls";
import {
  followUpPermission,
  getSourcingPolicy,
  negotiationPermission,
  outreachPermission,
} from "../src/lib/unattended/policy";
import { assertIsolatedTestEnvironment } from "./acceptance/isolated-environment";

async function makeOrg(status = "ACTIVE") {
  assertIsolatedTestEnvironment();
  const org = await rawDb.organization.create({
    data: { slug: "autoctrl-" + randomUUID().slice(0, 10), name: "Automation controls test", status },
  });
  return org.id;
}

async function makeUser(organizationId: string, role: "OWNER" | "STAFF", name: string) {
  return rawDb.user.create({
    data: {
      organizationId,
      email: role.toLowerCase() + "-" + randomUUID().slice(0, 8) + "@example.test",
      name,
      passwordHash: "test-hash",
      role,
    },
  });
}

it("derives presets, custom state, pill status, and dependency warnings accurately", () => {
  expect(deriveAutomationPreset({ sourcing: "off", mail: "off", negotiation: "off" })).toBe("manual");
  expect(deriveAutomationPreset({ sourcing: "auto", mail: "approval", negotiation: "approval" })).toBe("approval");
  expect(deriveAutomationPreset({ sourcing: "auto", mail: "auto", negotiation: "auto" })).toBe("full");
  expect(deriveAutomationPreset({ sourcing: "auto", mail: "auto", negotiation: "approval" })).toBe("custom");
  expect(deriveAutomationPreset({ sourcing: "auto", mail: "off", negotiation: "auto" })).toBe("custom");
  expect(deriveAutomationPreset({ sourcing: "off", mail: "approval", negotiation: "off" })).toBe("custom");

  // Full autonomy preset clears globalPaused if currently paused.
  expect(applyAutomationPreset("full", true)).toEqual({
    globalPaused: false,
    sourcing: "auto",
    mail: "auto",
    negotiation: "auto",
  });
  // Manual and Approval presets preserve globalPaused state.
  expect(applyAutomationPreset("manual", true).globalPaused).toBe(true);
  expect(applyAutomationPreset("approval", false)).toEqual({
    globalPaused: false,
    sourcing: "auto",
    mail: "approval",
    negotiation: "approval",
  });

  // Pill status labels match the spec.
  expect(
    deriveAutomationPillStatus({
      globalPaused: true,
      sourcing: "auto",
      mail: "auto",
      negotiation: "auto",
      updatedBy: null,
      updatedAt: null,
    }),
  ).toEqual({ status: "paused", label: "Automation: Paused" });
  expect(
    deriveAutomationPillStatus({
      globalPaused: false,
      sourcing: "off",
      mail: "off",
      negotiation: "off",
      updatedBy: null,
      updatedAt: null,
    }),
  ).toEqual({ status: "paused", label: "Automation: Paused" });
  expect(
    deriveAutomationPillStatus({
      globalPaused: false,
      sourcing: "auto",
      mail: "approval",
      negotiation: "approval",
      updatedBy: null,
      updatedAt: null,
    }),
  ).toEqual({ status: "approval", label: "Automation: Approval only" });
  expect(
    deriveAutomationPillStatus({
      globalPaused: false,
      sourcing: "auto",
      mail: "auto",
      negotiation: "approval",
      updatedBy: null,
      updatedAt: null,
    }),
  ).toEqual({ status: "configured", label: "Automation: Configured" });
  const full = {globalPaused:false,sourcing:"auto",mail:"auto",negotiation:"auto",updatedAt:null,updatedBy:null} as const;
  const ready={supplierOutreach:true,supplierNegotiation:true,supplierReminder:true,commercialDrafts:true};
  expect(deriveAutomationPillStatus(full,{...ready,supplierOutreach:false})).toEqual({status:"setup",label:"Automation: Setup required"});
  expect(deriveAutomationPillStatus(full,{...ready,supplierNegotiation:false})).toMatchObject({status:"setup"});
  expect(deriveAutomationPillStatus(full,{...ready,commercialDrafts:false})).toMatchObject({status:"setup"});
  expect(deriveAutomationPillStatus(full,ready)).toEqual({status:"configured",label:"Automation: Configured"});
  expect(deriveAutomationPillStatus(full,{...ready,modelConfigured:false})).toMatchObject({status:"setup"});
  expect(deriveAutomationPillStatus(full,{...ready,reading:false})).toMatchObject({status:"setup"});
  expect(deriveAutomationPillStatus({...full,globalPaused:true},ready)).toMatchObject({status:"paused"});

  // Dependency warning fires only when Negotiation is Auto while Mail is Off.
  expect(hasNegotiationMailDependencyWarning({ mail: "off", negotiation: "auto" })).toBe(true);
  expect(hasNegotiationMailDependencyWarning({ mail: "approval", negotiation: "auto" })).toBe(false);
  expect(hasNegotiationMailDependencyWarning({ mail: "auto", negotiation: "auto" })).toBe(false);
  expect(hasNegotiationMailDependencyWarning({ mail: "off", negotiation: "approval" })).toBe(false);
});

it("enforces role checks: OWNER can edit, STAFF is read-only", async () => {
  expect(canManageWorkspaceAutomation({ role: "OWNER" })).toBe(true);
  expect(canManageWorkspaceAutomation({ role: "STAFF" })).toBe(false);
  expect(canManageWorkspaceAutomation(null)).toBe(false);

  const org = await makeOrg("ACTIVE");
  await runWithTenant({ organizationId: org, source: "test" }, async () => {
    await expect(
      saveWorkspaceAutomationConfig({ mail: "off" }, { id: null, label: "Buyer", role: "STAFF" }, org),
    ).rejects.toThrow(/Only workspace owners/i);

    const saved = await saveWorkspaceAutomationConfig(
      { sourcing: "auto", mail: "approval", negotiation: "approval" },
      { id: (await makeUser(org, "OWNER", "Zeeshan")).id, label: "Zeeshan", role: "OWNER" },
      org,
    );
    expect(saved.config.mail).toBe("approval");
    expect(saved.config.negotiation).toBe("approval");
    expect(saved.config.updatedBy).toBe("Zeeshan");
    expect(saved.config.updatedAt).toBeTruthy();
    expect(saved.preset).toBe("approval");
  });
});

it("maps workspace controls onto SourcingPolicy while preserving OWNER_APPROVAL commercial safety gates", async () => {
  const org = await makeOrg("ACTIVE");
  await runWithTenant({ organizationId: org, source: "test" }, async () => {
    // 1. Approval mode: outreach/followUp/negotiation standing auto-send disabled, commercial gates intact.
    await saveWorkspaceAutomationConfig(
      { globalPaused: false, sourcing: "auto", mail: "approval", negotiation: "approval" },
      { id: null, label: "Zeeshan", role: "OWNER" },
      org,
    );
    let policy = await getSourcingPolicy();
    expect(policy!.outreachEnabled).toBe(false);
    expect(policy!.followUpEnabled).toBe(false);
    expect(policy!.negotiationEnabled).toBe(false);
    expect(policy!.commercialWorkflow).toBe("OWNER_APPROVAL");
    expect(policy!.customerQuotingEnabled).toBe(false);
    expect(policy!.purchasingEnabled).toBe(false);
    expect(outreachPermission(policy).allowed).toBe(false);
    expect(negotiationPermission(policy).allowed).toBe(false);

    // 2. Full autonomy: supplier outreach/follow-up/negotiation enabled; Customer Quote & Supplier PO still manual!
    await saveWorkspaceAutomationConfig(
      { globalPaused: false, sourcing: "auto", mail: "auto", negotiation: "auto" },
      { id: null, label: "Zeeshan", role: "OWNER" },
      org,
    );
    policy = await getSourcingPolicy();
    expect(policy!.outreachEnabled).toBe(true);
    expect(policy!.followUpEnabled).toBe(true);
    expect(policy!.negotiationEnabled).toBe(true);
    expect(policy!.commercialWorkflow).toBe("OWNER_APPROVAL");
    expect(policy!.customerQuotingEnabled).toBe(false);
    expect(policy!.purchasingEnabled).toBe(false);
    expect(outreachPermission(policy).allowed).toBe(true);
    expect(followUpPermission(policy).allowed).toBe(true);
    expect(negotiationPermission(policy).allowed).toBe(true);

    // 3. Read-back matches exact shape.
    const cfg = await getWorkspaceAutomationConfig(org);
    expect(cfg.globalPaused).toBe(false);
    expect(cfg.sourcing).toBe("auto");
    expect(cfg.mail).toBe("auto");
    expect(cfg.negotiation).toBe("auto");
    expect(cfg.updatedBy).toBe("Zeeshan");
    expect(cfg.updatedAt).toBeTruthy();
  });
});

it("global pause preserves saved modes, halts unsent queued items immediately without deleting history, and audit logs updatedBy/updatedAt", async () => {
  const org = await makeOrg("ACTIVE");
  await runWithTenant({ organizationId: org, source: "test" }, async () => {
    await saveWorkspaceAutomationConfig(
      { globalPaused: false, sourcing: "auto", mail: "auto", negotiation: "auto" },
      { id: null, label: "Zeeshan", role: "OWNER" },
      org,
    );

    const enquiryId = "enq-" + randomUUID().slice(0, 8);
    // Seed 1 queued RFQ email, 1 sent RFQ email (history), 1 queued negotiation, 1 unlinked pending outbound email, 1 queued sourcing job.
    await rawDb.sourcingMessage.createMany({
      data: [
        {
          organizationId: org,
          enquiryId,
          kind: "RFQ_INITIAL",
          operationKey: "op-rfq-q-" + randomUUID(),
          status: "QUEUED",
          recipient: "supplier1@example.test",
        },
        {
          organizationId: org,
          enquiryId,
          kind: "RFQ_INITIAL",
          operationKey: "op-rfq-s-" + randomUUID(),
          status: "SENT",
          recipient: "supplier-sent@example.test",
        },
        {
          organizationId: org,
          enquiryId,
          kind: "NEGOTIATION",
          operationKey: "op-neg-q-" + randomUUID(),
          status: "QUEUED",
          recipient: "supplier2@example.test",
        },
      ],
    });
    await rawDb.outboundMessage.create({
      data: {
        organizationId: org,
        operationKey: "ob-pending-" + randomUUID(),
        kind: "SUPPLIER_RFQ",
        channel: "EMAIL",
        recipient: "supplier3@example.test",
        body: "RFQ body",
        status: "PENDING",
      },
    });
    await rawDb.backgroundJob.create({
      data: {
        organizationId: org,
        type: "RUN_SOURCING",
        status: "QUEUED",
        idempotencyKey: "job-src-" + randomUUID(),
      },
    });

    const beforeCounts = await getQueuedAutomationCounts(org);
    expect(beforeCounts).toEqual({
      queuedEmails: 2,
      queuedNegotiations: 1,
      queuedSourcingJobs: 1,
      totalQueued: 4,
    });

    const paused = await pauseWorkspaceAutomation({ id: null, label: "Zeeshan", role: "OWNER" }, org);
    // Saved modes preserved under global pause!
    expect(paused.config.globalPaused).toBe(true);
    expect(paused.config.sourcing).toBe("auto");
    expect(paused.config.mail).toBe("auto");
    expect(paused.config.negotiation).toBe("auto");
    expect(paused.halted).toEqual({
      haltedEmails: 2,
      haltedNegotiations: 1,
      haltedSourcingJobs: 1,
      totalHalted: 4,
    });
    expect(paused.queued.totalQueued).toBe(0);

    // History untouched (SENT row still SENT; cancelled rows kept as CANCELLED).
    expect(await rawDb.sourcingMessage.count({ where: { organizationId: org, status: "SENT" } })).toBe(1);
    expect(await rawDb.sourcingMessage.count({ where: { organizationId: org, status: "CANCELLED" } })).toBe(2);
    expect(await rawDb.outboundMessage.count({ where: { organizationId: org, status: "CANCELLED" } })).toBe(1);
    expect(await rawDb.backgroundJob.count({ where: { organizationId: org, status: "CANCELLED" } })).toBe(1);

    // Audit log recorded updatedBy + updatedAt.
    const audit = await rawDb.auditLog.findFirst({
      where: { organizationId: org, action: "workspace.automation_paused" },
      orderBy: { createdAt: "desc" },
    });
    expect(audit).not.toBeNull();
    expect(audit!.actorLabel).toBe("Zeeshan");
    const meta = JSON.parse(audit!.metaJson);
    expect(meta.updatedBy).toBe("Zeeshan");
    expect(meta.updatedAt).toBe(paused.config.updatedAt);
    expect(meta.halted.totalHalted).toBe(4);

    // Resume restores saved modes cleanly.
    const resumed = await resumeWorkspaceAutomation({ id: null, label: "Zeeshan", role: "OWNER" }, org);
    expect(resumed.config.globalPaused).toBe(false);
    expect(resumed.config.sourcing).toBe("auto");
    expect(resumed.config.mail).toBe("auto");
    expect(resumed.config.negotiation).toBe("auto");
  });
});

it("enforces mail/negotiation off vs approval vs auto and sourcing off vs auto in backend dispatch/planning helpers", () => {
  const base = { updatedBy: "Zeeshan", updatedAt: "2026-12-26T10:00:00.000Z" };

  // Global pause blocks everything.
  const paused = { ...base, globalPaused: true, sourcing: "auto" as const, mail: "auto" as const, negotiation: "auto" as const };
  expect(evaluateWorkspaceSourcingMode(paused).allowed).toBe(false);
  expect(evaluateWorkspaceDispatchMode(paused, "RFQ_INITIAL").allowed).toBe(false);
  expect(evaluateWorkspaceDispatchMode(paused, "NEGOTIATION").allowed).toBe(false);

  // Sourcing off blocks sourcing.
  const srcOff = { ...base, globalPaused: false, sourcing: "off" as const, mail: "auto" as const, negotiation: "auto" as const };
  expect(evaluateWorkspaceSourcingMode(srcOff).allowed).toBe(false);

  // Mail approval blocks automatic RFQ_INITIAL / REMINDER with approval reason.
  const mailApproval = { ...base, globalPaused: false, sourcing: "auto" as const, mail: "approval" as const, negotiation: "approval" as const };
  expect(evaluateWorkspaceSourcingMode(mailApproval).allowed).toBe(true);
  const rfqApproval = evaluateWorkspaceDispatchMode(mailApproval, "RFQ_INITIAL");
  expect(rfqApproval.allowed).toBe(false);
  expect(rfqApproval.reason).toMatch(/approval/i);
  const negApproval = evaluateWorkspaceDispatchMode(mailApproval, "NEGOTIATION");
  expect(negApproval.allowed).toBe(false);
  expect(negApproval.reason).toMatch(/approval/i);

  // Negotiation Auto with Mail Off is blocked by dependency rule.
  const depBlocked = { ...base, globalPaused: false, sourcing: "auto" as const, mail: "off" as const, negotiation: "auto" as const };
  const negDep = evaluateWorkspaceDispatchMode(depBlocked, "NEGOTIATION");
  expect(negDep.allowed).toBe(false);
  expect(negDep.reason).toMatch(/requires Mail automation/i);

  // Full auto permits supplier RFQ, reminder, and negotiation.
  const full = { ...base, globalPaused: false, sourcing: "auto" as const, mail: "auto" as const, negotiation: "auto" as const };
  expect(evaluateWorkspaceSourcingMode(full).allowed).toBe(true);
  expect(evaluateWorkspaceDispatchMode(full, "RFQ_INITIAL").allowed).toBe(true);
  expect(evaluateWorkspaceDispatchMode(full, "REMINDER").allowed).toBe(true);
  expect(evaluateWorkspaceDispatchMode(full, "NEGOTIATION").allowed).toBe(true);
});

it("maintains strict tenant isolation and prevents suspended organizations from resuming automation", async () => {
  const orgA = await makeOrg("ACTIVE");
  const orgB = await makeOrg("ACTIVE");
  const suspended = await makeOrg("SUSPENDED");

  await saveWorkspaceAutomationConfig(
    { globalPaused: false, sourcing: "auto", mail: "auto", negotiation: "auto" },
    { id: null, label: "Owner A", role: "OWNER" },
    orgA,
  );
  await saveWorkspaceAutomationConfig(
    { globalPaused: false, sourcing: "auto", mail: "auto", negotiation: "auto" },
    { id: null, label: "Owner B", role: "OWNER" },
    orgB,
  );
  await rawDb.sourcingMessage.create({
    data: {
      organizationId: orgB,
      enquiryId: "enq-b",
      kind: "RFQ_INITIAL",
      operationKey: "op-b-" + randomUUID(),
      status: "QUEUED",
      recipient: "b@example.test",
    },
  });

  // Pausing Org A must not pause Org B or cancel Org B's queued messages.
  await pauseWorkspaceAutomation({ id: null, label: "Owner A", role: "OWNER" }, orgA);
  const cfgB = await getWorkspaceAutomationConfig(orgB);
  expect(cfgB.globalPaused).toBe(false);
  expect(cfgB.mail).toBe("auto");
  expect(await rawDb.sourcingMessage.count({ where: { organizationId: orgB, status: "QUEUED" } })).toBe(1);

  // Suspended org cannot resume automation.
  await expect(
    resumeWorkspaceAutomation({ id: null, label: "Owner S", role: "OWNER" }, suspended),
  ).rejects.toThrow(/Suspended or archived/i);
});

it("downgrading an individual workflow halts only that workflow's queued items immediately", async () => {
  const org = await makeOrg("ACTIVE");
  const owner = await makeUser(org, "OWNER", "Zeeshan");
  await runWithTenant({ organizationId: org, source: "test" }, async () => {
    await saveWorkspaceAutomationConfig(
      { globalPaused: false, sourcing: "auto", mail: "auto", negotiation: "auto" },
      { id: owner.id, label: owner.name, role: owner.role },
      org,
    );
    await rawDb.sourcingMessage.createMany({
      data: [
        { organizationId: org, enquiryId: "e1", kind: "RFQ_INITIAL", operationKey: "op-m-" + randomUUID(), status: "QUEUED", recipient: "m@example.test" },
        { organizationId: org, enquiryId: "e1", kind: "NEGOTIATION", operationKey: "op-n-" + randomUUID(), status: "QUEUED", recipient: "n@example.test" },
      ],
    });
    await rawDb.backgroundJob.create({
      data: { organizationId: org, type: "RUN_SOURCING", status: "QUEUED", idempotencyKey: "job-s-" + randomUUID() },
    });

    // Downgrade mail to approval -> halts queued email only; negotiation & sourcing remain queued.
    const res1 = await saveWorkspaceAutomationConfig(
      { mail: "approval" },
      { id: owner.id, label: owner.name, role: owner.role },
      org,
    );
    expect(res1.halted).toEqual({ haltedEmails: 1, haltedNegotiations: 0, haltedSourcingJobs: 0, totalHalted: 1 });
    expect(res1.preset).toBe("custom");
    expect(res1.queued).toEqual({ queuedEmails: 0, queuedNegotiations: 1, queuedSourcingJobs: 1, totalQueued: 2 });

    // Downgrade negotiation to off -> halts queued negotiation only.
    const res2 = await saveWorkspaceAutomationConfig(
      { negotiation: "off" },
      { id: owner.id, label: owner.name, role: owner.role },
      org,
    );
    expect(res2.halted).toEqual({ haltedEmails: 0, haltedNegotiations: 1, haltedSourcingJobs: 0, totalHalted: 1 });
    expect(res2.queued).toEqual({ queuedEmails: 0, queuedNegotiations: 0, queuedSourcingJobs: 1, totalQueued: 1 });

    // Turn sourcing off -> halts queued sourcing job.
    const res3 = await saveWorkspaceAutomationConfig(
      { sourcing: "off" },
      { id: owner.id, label: owner.name, role: owner.role },
      org,
    );
    expect(res3.halted).toEqual({ haltedEmails: 0, haltedNegotiations: 0, haltedSourcingJobs: 1, totalHalted: 1 });
    expect(res3.queued.totalQueued).toBe(0);
  });
});
