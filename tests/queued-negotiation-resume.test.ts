import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";

const dispatch = vi.hoisted(() => ({ fn: vi.fn() }));
vi.mock("../src/lib/procurement/responsesNegotiation", () => ({ dispatchProposalFollowup: dispatch.fn }));

import { db, rawDb } from "../src/lib/db";
import { runWithTenant } from "../src/lib/tenant";
import { resumeQueuedNegotiation, negotiationSentAfterCommercialGap } from "../src/lib/procurement/caseQueuedNegotiation";

const tag = () => randomUUID().slice(0, 8);
const gap = { last: "GOVERNOR_INSUFFICIENT_EVIDENCE", history: [{ action: "calculate_commercial_plan", code: "COMMERCIAL_INPUTS_INCOMPLETE", ok: false }] };

async function makeOrg() {
  const s = tag();
  return rawDb.organization.create({ data: { name: "Queued Neg Org " + s, slug: "queued-neg-" + s } });
}

async function fixture(orgId: string, opts: { messageStatus?: string; outboundStatus?: string; providerId?: string | null; receiptNegotiationId?: string; agentEvent?: boolean } = {}) {
  return runWithTenant({ organizationId: orgId, source: "test" }, async () => {
    const enquiry = await db.enquiry.create({ data: { publicRef: "QN-" + tag(), channel: "EMAIL", rawText: "TEST ONLY queued negotiation fixture" } });
    const event = await db.sourcingMessage.create({ data: { enquiryId: enquiry.id, kind: "PROCUREMENT_AGENT_REPLY", status: "RECEIVED", recipient: "supplier@example.test", body: "preliminary", operationKey: "reply:" + enquiry.id } });
    const opKey = "negotiation:" + enquiry.id + ":thread:round:1";
    const outbound = await db.outboundMessage.create({ data: { operationKey: opKey, kind: "SUPPLIER_NEGOTIATION", channel: "EMAIL", recipient: "supplier@example.test", body: "negotiation", status: opts.outboundStatus ?? "PENDING", attempts: 0, providerMessageId: opts.providerId ?? null, relatedType: "Enquiry", relatedId: enquiry.id } });
    const negotiation = await db.sourcingMessage.create({ data: { enquiryId: enquiry.id, kind: "NEGOTIATION", round: 1, operationKey: opKey, status: opts.messageStatus ?? "QUEUED", recipient: "supplier@example.test", body: "negotiation", outboundMessageId: outbound.id, decisionJson: JSON.stringify(opts.agentEvent === false ? {} : { agentEventId: event.id }), providerMessageId: opts.messageStatus === "SENT" ? opts.providerId ?? null : null } });
    const receiptKey = "procurement.reply.result:" + event.id;
    await db.appSetting.create({ data: { key: receiptKey, value: JSON.stringify({ sourceVersion: "v", phase: "OFFERS_RECORDED", recordIds: ["offer-1"], unansweredLineIds: [], ...(opts.receiptNegotiationId ? { negotiationId: opts.receiptNegotiationId } : {}) }) } });
    return { enquiry, event, outbound, negotiation, receiptKey };
  });
}

async function receipt(orgId: string, key: string) {
  const row = await rawDb.appSetting.findUnique({ where: { organizationId_key: { organizationId: orgId, key } } });
  return JSON.parse(row!.value);
}

describe("queued negotiation auto-resume after a send that provably never happened", () => {
  it("dispatches the same queued negotiation through the guarded dispatch path and records it on the supplier receipt", async () => {
    const org = await makeOrg();
    const f = await fixture(org.id);
    dispatch.fn.mockReset().mockImplementation(async (_enquiryId: string, id: string) => {
      await rawDb.sourcingMessage.update({ where: { id }, data: { status: "SENT", providerMessageId: "prov-" + tag(), sentAt: new Date() } });
      await rawDb.outboundMessage.update({ where: { id: f.outbound.id }, data: { status: "SENT" } });
      return true;
    });
    const r = await runWithTenant({ organizationId: org.id, source: "test" }, () => resumeQueuedNegotiation(org.id, f.enquiry.id));
    expect(r).toEqual({ id: f.negotiation.id, sent: true });
    expect(dispatch.fn).toHaveBeenCalledTimes(1);
    expect(dispatch.fn).toHaveBeenCalledWith(f.enquiry.id, f.negotiation.id);
    expect((await receipt(org.id, f.receiptKey)).negotiationId).toBe(f.negotiation.id);
    expect(await rawDb.sourcingMessage.count({ where: { enquiryId: f.enquiry.id, kind: "NEGOTIATION" } })).toBe(1);
    expect(await rawDb.sourcingEvent.count({ where: { enquiryId: f.enquiry.id, type: "PROC_CASE_QUEUED_NEGOTIATION_RESUMED" } })).toBe(1);
    // Once sent, a later wake finds nothing to resume and never sends again.
    const again = await runWithTenant({ organizationId: org.id, source: "test" }, () => resumeQueuedNegotiation(org.id, f.enquiry.id));
    expect(again).toBeNull();
    expect(dispatch.fn).toHaveBeenCalledTimes(1);
  });

  it("reports a dispatch that did not send without recording the negotiation as sent", async () => {
    const org = await makeOrg();
    const f = await fixture(org.id);
    dispatch.fn.mockReset().mockResolvedValue(false);
    const r = await runWithTenant({ organizationId: org.id, source: "test" }, () => resumeQueuedNegotiation(org.id, f.enquiry.id));
    expect(r).toEqual({ id: f.negotiation.id, sent: false });
    expect((await receipt(org.id, f.receiptKey)).negotiationId).toBeUndefined();
  });

  it.each([
    ["uncertain outbound", { outboundStatus: "UNKNOWN" }],
    ["sending outbound", { outboundStatus: "SENDING" }],
    ["outbound with provider id", { providerId: "already-sent" }],
    ["uncertain message", { messageStatus: "UNCERTAIN" }],
    ["cancelled message", { messageStatus: "CANCELLED" }],
    ["receipt already bound to a negotiation", { receiptNegotiationId: "neg-existing" }],
    ["negotiation not created by the agent", { agentEvent: false }],
  ])("does not resume: %s", async (_name, opts) => {
    const org = await makeOrg();
    const f = await fixture(org.id, opts);
    dispatch.fn.mockReset().mockResolvedValue(true);
    const r = await runWithTenant({ organizationId: org.id, source: "test" }, () => resumeQueuedNegotiation(org.id, f.enquiry.id));
    expect(r).toBeNull();
    expect(dispatch.fn).not.toHaveBeenCalled();
  });

  it("never resumes another tenant's queued negotiation", async () => {
    const owner = await makeOrg();
    const other = await makeOrg();
    const f = await fixture(owner.id);
    dispatch.fn.mockReset().mockResolvedValue(true);
    const r = await runWithTenant({ organizationId: other.id, source: "test" }, () => resumeQueuedNegotiation(other.id, f.enquiry.id));
    expect(r).toBeNull();
    expect(dispatch.fn).not.toHaveBeenCalled();
  });

  it("case runtime resumes queued negotiations at the start of a wake", () => {
    const src = readFileSync("src/lib/procurement/caseRuntime.ts", "utf8");
    expect(src).toContain("await resumeQueuedNegotiation(tenant,j.enquiryId)");
  });
});

describe("stale COMMERCIAL_INPUTS_INCOMPLETE governor review after the negotiation was sent", () => {
  it("skips the stale review once a negotiation is SENT with a provider id", async () => {
    const org = await makeOrg();
    const f = await fixture(org.id, { messageStatus: "SENT", outboundStatus: "SENT", providerId: "prov-1" });
    expect(await runWithTenant({ organizationId: org.id, source: "test" }, () => negotiationSentAfterCommercialGap(org.id, f.enquiry.id, gap))).toBe(true);
  });

  it("does not skip the first governor review of the commercial gap before its verdict is recorded", async () => {
    const org = await makeOrg();
    const f = await fixture(org.id, { messageStatus: "SENT", outboundStatus: "SENT", providerId: "prov-1" });
    expect(await runWithTenant({ organizationId: org.id, source: "test" }, () => negotiationSentAfterCommercialGap(org.id, f.enquiry.id, { ...gap, last: "COMMERCIAL_INPUTS_INCOMPLETE" }))).toBe(false);
  });

  it("does not skip while the negotiation is still queued", async () => {
    const org = await makeOrg();
    const f = await fixture(org.id);
    expect(await runWithTenant({ organizationId: org.id, source: "test" }, () => negotiationSentAfterCommercialGap(org.id, f.enquiry.id, gap))).toBe(false);
  });

  it("does not skip when the negotiation is SENT but has no provider id", async () => {
    const org = await makeOrg();
    const f = await fixture(org.id, { messageStatus: "SENT", outboundStatus: "SENT" });
    expect(await runWithTenant({ organizationId: org.id, source: "test" }, () => negotiationSentAfterCommercialGap(org.id, f.enquiry.id, gap))).toBe(false);
  });

  it("does not skip for a different last failure", async () => {
    const org = await makeOrg();
    const f = await fixture(org.id, { messageStatus: "SENT", outboundStatus: "SENT", providerId: "prov-1" });
    const other = { history: [{ action: "record_supplier_offers", code: "SOURCE_ROWS_PARTIALLY_BOUND", ok: false }] };
    expect(await runWithTenant({ organizationId: org.id, source: "test" }, () => negotiationSentAfterCommercialGap(org.id, f.enquiry.id, other))).toBe(false);
    expect(await runWithTenant({ organizationId: org.id, source: "test" }, () => negotiationSentAfterCommercialGap(org.id, f.enquiry.id, { history: [] }))).toBe(false);
  });

  it("does not use another tenant's sent negotiation", async () => {
    const owner = await makeOrg();
    const other = await makeOrg();
    const f = await fixture(owner.id, { messageStatus: "SENT", outboundStatus: "SENT", providerId: "prov-1" });
    expect(await runWithTenant({ organizationId: other.id, source: "test" }, () => negotiationSentAfterCommercialGap(other.id, f.enquiry.id, gap))).toBe(false);
  });

  it("case runtime consults the skip before the governor investigation", () => {
    const src = readFileSync("src/lib/procurement/caseRuntime.ts", "utf8");
    const skip = src.indexOf("negotiationSentAfterCommercialGap(tenant,j.enquiryId,m)");
    const investigate = src.indexOf("return investigateCase(tx,sc,m,v.f)");
    expect(skip).toBeGreaterThan(-1);
    expect(investigate).toBeGreaterThan(skip);
  });
});
