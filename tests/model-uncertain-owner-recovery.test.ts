import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { db, rawDb } from "../src/lib/db";
import { runWithTenant } from "../src/lib/tenant";
import { recoverModelUncertainCase } from "../src/lib/procurement/caseOwnerRecovery";

const tag = () => randomUUID().slice(0, 8);

async function makeOrg() {
  const s = tag();
  return rawDb.organization.create({ data: { name: "Recovery Org " + s, slug: "recovery-" + s } });
}

async function makeHeldCase(orgId: string, opts: { messageStatus?: string; outboundStatus?: string; hold?: string; providerId?: string | null } = {}) {
  return runWithTenant({ organizationId: orgId, source: "test" }, async () => {
    const enquiry = await db.enquiry.create({ data: { publicRef: "REC-" + tag(), channel: "EMAIL", rawText: "TEST ONLY recovery fixture" } });
    const opKey = "negotiation:" + enquiry.id + ":thread:round:1";
    const outbound = await db.outboundMessage.create({
      data: { operationKey: opKey, kind: "SUPPLIER_NEGOTIATION", channel: "EMAIL", recipient: "supplier@example.test", body: "negotiation", status: opts.outboundStatus ?? "UNKNOWN", attempts: 1, providerMessageId: opts.providerId ?? null, relatedType: "Enquiry", relatedId: enquiry.id },
    });
    const message = await db.sourcingMessage.create({
      data: { enquiryId: enquiry.id, kind: "NEGOTIATION", round: 1, operationKey: opKey, status: opts.messageStatus ?? "UNCERTAIN", recipient: "supplier@example.test", body: "negotiation", outboundMessageId: outbound.id, error: "STAGE_EGRESS_HELD" },
    });
    const memory = { version: "v1", revision: 13, calls: 13, charge: 0.2, last: opts.hold ?? "MODEL_UNCERTAIN", held: true, history: [], claim: "claim-1", pending: { job: "job-1", attempt: 1, stage: "MODEL_PENDING", proof: "p" } };
    await db.appSetting.create({ data: { key: "procurement.case.v2:" + enquiry.id, value: JSON.stringify(memory) } });
    return { enquiry, outbound, message };
  });
}

const owner = (id = "owner-1") => ({ id, label: "Owner " + id, role: "OWNER" });

async function caseMemory(orgId: string, enquiryId: string) {
  const row = await rawDb.appSetting.findUnique({ where: { organizationId_key: { organizationId: orgId, key: "procurement.case.v2:" + enquiryId } } });
  return JSON.parse(row!.value);
}

describe("audited owner recovery of MODEL_UNCERTAIN held cases", () => {
  it("reconciles a confirmed NOT_SENT negotiation back to the same queued message, releases the hold, queues a resume wake and audits it", async () => {
    const org = await makeOrg();
    const f = await makeHeldCase(org.id);
    const result = await runWithTenant({ organizationId: org.id, source: "test" }, () =>
      recoverModelUncertainCase({ enquiryId: f.enquiry.id, actor: owner(), reason: "Checked Sent folder: negotiation never left the mailbox.", mailboxVerified: true, reconciliations: [{ outboundMessageId: f.outbound.id, resolution: "CONFIRMED_NOT_SENT" }] }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.released).toBe(true);
    expect(result.priorHold).toBe("MODEL_UNCERTAIN");
    const out = await rawDb.outboundMessage.findUniqueOrThrow({ where: { id: f.outbound.id } });
    const msg = await rawDb.sourcingMessage.findUniqueOrThrow({ where: { id: f.message.id } });
    expect(out.status).toBe("PENDING");
    expect(out.attempts).toBe(0);
    expect(msg.status).toBe("QUEUED");
    expect(msg.operationKey).toBe(out.operationKey);
    // No second negotiation row was created.
    expect(await rawDb.sourcingMessage.count({ where: { enquiryId: f.enquiry.id, kind: "NEGOTIATION" } })).toBe(1);
    const memory = await caseMemory(org.id, f.enquiry.id);
    expect(memory.held).toBeUndefined();
    expect(memory.claim).toBeUndefined();
    expect(memory.pending).toBeUndefined();
    expect(memory.last).toBe("OWNER_RECOVERED");
    expect(memory.revision).toBe(14);
    const job = await rawDb.backgroundJob.findUniqueOrThrow({ where: { id: result.jobId! } });
    expect(job.type).toBe("EXTRACT_ENQUIRY");
    expect(job.status).toBe("QUEUED");
    expect(job.organizationId).toBe(org.id);
    const audit = await rawDb.auditLog.findMany({ where: { organizationId: org.id, action: "procurement.case.owner_recovery" } });
    expect(audit).toHaveLength(1);
    const meta = JSON.parse(audit[0].metaJson);
    expect(audit[0].actorLabel).toBe("Owner owner-1");
    expect(meta.priorHold).toBe("MODEL_UNCERTAIN");
    expect(meta.newHeld).toBe(false);
    expect(meta.reason).toContain("Sent folder");
    expect(meta.reconciled).toEqual([{ outboundMessageId: f.outbound.id, sourcingMessageId: f.message.id, resolution: "CONFIRMED_NOT_SENT" }]);
  });

  it("refuses to release while an outbound is still UNCERTAIN/UNKNOWN and nothing was reconciled", async () => {
    const org = await makeOrg();
    const f = await makeHeldCase(org.id);
    const result = await runWithTenant({ organizationId: org.id, source: "test" }, () =>
      recoverModelUncertainCase({ enquiryId: f.enquiry.id, actor: owner(), reason: "release without checking", mailboxVerified: false }),
    );
    expect(result).toMatchObject({ ok: false, code: "UNRESOLVED_SENDS" });
    expect((await caseMemory(org.id, f.enquiry.id)).held).toBe(true);
    expect((await rawDb.outboundMessage.findUniqueOrThrow({ where: { id: f.outbound.id } })).status).toBe("UNKNOWN");
    expect(await rawDb.auditLog.count({ where: { organizationId: org.id, action: "procurement.case.owner_recovery" } })).toBe(0);
  });

  it("refuses reconciliation without the owner's mailbox verification", async () => {
    const org = await makeOrg();
    const f = await makeHeldCase(org.id);
    const result = await runWithTenant({ organizationId: org.id, source: "test" }, () =>
      recoverModelUncertainCase({ enquiryId: f.enquiry.id, actor: owner(), reason: "no mailbox check", mailboxVerified: false, reconciliations: [{ outboundMessageId: f.outbound.id, resolution: "CONFIRMED_NOT_SENT" }] }),
    );
    expect(result).toMatchObject({ ok: false, code: "MAILBOX_VERIFICATION_REQUIRED" });
    expect((await rawDb.sourcingMessage.findUniqueOrThrow({ where: { id: f.message.id } })).status).toBe("UNCERTAIN");
  });

  it("records a confirmed SENT negotiation as sent and never requeues it", async () => {
    const org = await makeOrg();
    const f = await makeHeldCase(org.id);
    const result = await runWithTenant({ organizationId: org.id, source: "test" }, () =>
      recoverModelUncertainCase({ enquiryId: f.enquiry.id, actor: owner(), reason: "Found in Sent folder", mailboxVerified: true, reconciliations: [{ outboundMessageId: f.outbound.id, resolution: "CONFIRMED_SENT", providerMessageId: "18f00abc", providerThreadId: "18f00abc" }] }),
    );
    expect(result.ok).toBe(true);
    const out = await rawDb.outboundMessage.findUniqueOrThrow({ where: { id: f.outbound.id } });
    const msg = await rawDb.sourcingMessage.findUniqueOrThrow({ where: { id: f.message.id } });
    expect(out.status).toBe("SENT");
    expect(msg.status).toBe("SENT");
    expect(msg.providerMessageId).toBe("18f00abc");
    // A second recovery attempt cannot touch the now-sent message.
    await rawDb.appSetting.update({ where: { organizationId_key: { organizationId: org.id, key: "procurement.case.v2:" + f.enquiry.id } }, data: { value: JSON.stringify({ version: "v1", revision: 20, calls: 1, charge: 0, last: "MODEL_UNCERTAIN", held: true, history: [] }) } });
    const again = await runWithTenant({ organizationId: org.id, source: "test" }, () =>
      recoverModelUncertainCase({ enquiryId: f.enquiry.id, actor: owner(), reason: "retry reconcile", mailboxVerified: true, reconciliations: [{ outboundMessageId: f.outbound.id, resolution: "CONFIRMED_NOT_SENT" }] }),
    );
    expect(again).toMatchObject({ ok: false, code: "NOT_UNCERTAIN" });
    expect((await rawDb.outboundMessage.findUniqueOrThrow({ where: { id: f.outbound.id } })).status).toBe("SENT");
  });

  it("refuses CONFIRMED_NOT_SENT when the ledger already holds a provider id", async () => {
    const org = await makeOrg();
    const f = await makeHeldCase(org.id, { providerId: "18f00def" });
    const result = await runWithTenant({ organizationId: org.id, source: "test" }, () =>
      recoverModelUncertainCase({ enquiryId: f.enquiry.id, actor: owner(), reason: "claims not sent", mailboxVerified: true, reconciliations: [{ outboundMessageId: f.outbound.id, resolution: "CONFIRMED_NOT_SENT" }] }),
    );
    expect(result).toMatchObject({ ok: false, code: "PROVIDER_ID_PRESENT" });
    expect((await caseMemory(org.id, f.enquiry.id)).held).toBe(true);
  });

  it("does not release holds other than MODEL_UNCERTAIN", async () => {
    const org = await makeOrg();
    const f = await makeHeldCase(org.id, { hold: "SOURCE_HELD", messageStatus: "SENT", outboundStatus: "SENT" });
    const result = await runWithTenant({ organizationId: org.id, source: "test" }, () =>
      recoverModelUncertainCase({ enquiryId: f.enquiry.id, actor: owner(), reason: "wrong hold type", mailboxVerified: true }),
    );
    expect(result).toMatchObject({ ok: false, code: "NOT_MODEL_UNCERTAIN" });
  });

  it("is owner-only", async () => {
    const org = await makeOrg();
    const f = await makeHeldCase(org.id);
    const result = await runWithTenant({ organizationId: org.id, source: "test" }, () =>
      recoverModelUncertainCase({ enquiryId: f.enquiry.id, actor: { id: "staff-1", label: "Staff", role: "STAFF" }, reason: "staff attempt", mailboxVerified: true, reconciliations: [{ outboundMessageId: f.outbound.id, resolution: "CONFIRMED_NOT_SENT" }] }),
    );
    expect(result).toMatchObject({ ok: false, code: "OWNER_REQUIRED" });
    expect((await caseMemory(org.id, f.enquiry.id)).held).toBe(true);
    expect((await rawDb.outboundMessage.findUniqueOrThrow({ where: { id: f.outbound.id } })).status).toBe("UNKNOWN");
  });

  it("is tenant-isolated: another organization's owner cannot see or change the case or its outbound", async () => {
    const orgA = await makeOrg();
    const orgB = await makeOrg();
    const f = await makeHeldCase(orgA.id);
    const foreignCase = await runWithTenant({ organizationId: orgB.id, source: "test" }, () =>
      recoverModelUncertainCase({ enquiryId: f.enquiry.id, actor: owner("owner-b"), reason: "cross tenant attempt", mailboxVerified: true, reconciliations: [{ outboundMessageId: f.outbound.id, resolution: "CONFIRMED_NOT_SENT" }] }),
    );
    expect(foreignCase).toMatchObject({ ok: false, code: "NOT_FOUND" });
    const b = await makeHeldCase(orgB.id);
    const foreignOutbound = await runWithTenant({ organizationId: orgB.id, source: "test" }, () =>
      recoverModelUncertainCase({ enquiryId: b.enquiry.id, actor: owner("owner-b"), reason: "borrow other tenant outbound", mailboxVerified: true, reconciliations: [{ outboundMessageId: f.outbound.id, resolution: "CONFIRMED_NOT_SENT" }] }),
    );
    expect(foreignOutbound).toMatchObject({ ok: false, code: "OUTBOUND_NOT_FOUND" });
    expect((await caseMemory(orgA.id, f.enquiry.id)).held).toBe(true);
    expect((await rawDb.outboundMessage.findUniqueOrThrow({ where: { id: f.outbound.id } })).status).toBe("UNKNOWN");
    expect((await caseMemory(orgB.id, b.enquiry.id)).held).toBe(true);
  });
});
