import { afterEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { db } from "../src/lib/db";
import { sha256 } from "../src/lib/crypto";
import { ingestInboundMessage, extractEnquiryById } from "../src/lib/workflow/enquiry";
import { runNextJob } from "../src/lib/workflow/process";
import { EXACT_BODY_REPLAY_ACTION, previewExactBodyReplay } from "../src/lib/workflow/exactBodyReplay";

const org = "org_mfbmt";
const body = [
  "Please quote the following items.",
  "Number Description Unit of Measure Quantity ExternalNote",
  "1 BOLT;HEX,M24,80MM,CLASS 8.8 each 16 ;Item text:",
  "Overall length: 80 mm; thread length: 35 mm; BOLT,HEXAGONAL M24*70MM",
  "2 M8 flat washer DIN 125 Number 105 ;Item Text: Pack on supplier standard",
  "",
  "Thanks",
].join("\n");
afterEach(() => vi.unstubAllEnvs());

async function workerFixture(sourceBody = body) {
  const suffix = randomUUID();
  const policy = await db.sourcingPolicy.findFirst();
  if (!policy) await db.sourcingPolicy.create({ data: { organizationId: org, pausedAt: new Date(), outreachEnabled: true } });
  else await db.sourcingPolicy.update({ where: { id: policy.id }, data: { pausedAt: new Date() } });
  const { messageId } = await ingestInboundMessage({ channel: "EMAIL", externalMessageId: suffix,
    from: suffix + "@example.invalid", subject: "Request for quotation", body: sourceBody });
  expect((await runNextJob("fixture", { organizationId: org, types: ["INGEST_MESSAGE"] })).outcome).toBe("completed");
  expect((await runNextJob("fixture", { organizationId: org, types: ["EXTRACT_ENQUIRY"] })).outcome).toBe("completed");
  expect((await runNextJob("fixture", { organizationId: org, types: ["CHECK_INVENTORY_BATCH"] })).outcome).toBe("completed");
  const message = await db.message.findUniqueOrThrow({ where: { id: messageId } });
  const enquiryId = message.enquiryId!;
  const rows = await db.enquiryItem.findMany({ where: { enquiryId, retiredAt: null }, orderBy: { lineNo: "asc" } });
  expect(rows).toHaveLength(2);
  const owner = await db.user.create({ data: {
    email: suffix + "@owner.example.invalid", name: "Local test owner", role: "OWNER", passwordHash: "not-a-live-credential",
  } });
  const scope = { organizationId: org, enquiryId, messageId, bodySha256: sha256(message.body!),
    expectedRows: 2, expiresAt: new Date(Date.now() + 60_000).toISOString() };
  return { enquiryId, message, rows, owner, scope };
}
type Fixture = Awaited<ReturnType<typeof workerFixture>>;
function arm(fixture: Fixture, extra: Partial<Fixture["scope"]> = {}) {
  vi.stubEnv("ARGUS_EXACT_ENQUIRY_REPLAY", JSON.stringify({ ...fixture.scope, ...extra }));
}
async function counters() {
  return Promise.all([db.backgroundJob.count(), db.notification.count(), db.outboundMessage.count(),
    db.sourcingMessage.count(), db.sourcingOutreachPlan.count(), db.customerPriceReply.count()]);
}
async function preview(f: Fixture) {
  const out = await previewExactBodyReplay(org, f.enquiryId, f.owner.id);
  expect(out?.expectedRows).toBe(2);
  return { ownerId: f.owner.id, snapshot: out!.snapshot };
}

describe("explicit exact stored body re-read after the real inbox worker", () => {

  it("clears a stale assembly pitch in every persisted form and keeps a stated sibling pitch", async () => {
    const f = await workerFixture([
      "Please quote the following items.",
      "Number Description Unit of Measure Quantity ExternalNote",
      "1 HEX BOLT M16X40-1N+2W ASTM A325 set 12 ;Item text:",
      "Bolt: ASTM A325-8.8, Nut: A563, Washer: F436.",
      "2 HEX BOLT M20X65 ASTM A325 thread pitch: 2.5 mm each 13 ;Item text: Keep labels.",
      "Thanks",
    ].join("\n"));
    expect(f.rows.map(row => [row.lengthMm, row.pitchMm])).toEqual([[40, null], [65, 2.5]]);
    const old = JSON.parse(f.rows[0].extractedJson!);
    const oldSpec = JSON.parse(f.rows[0].fastenerSpecJson!);
    const goodPitch = JSON.parse(f.rows[1].fastenerSpecJson!).provenance.pitchMm;
    const bogus = { ...oldSpec, pitchMm: 40, threadSeries: "METRIC_FINE",
      provenance: { ...oldSpec.provenance, pitchMm: { ...goodPitch, originalValue: "40" } } };
    await db.enquiryItem.update({ where: { id: f.rows[0].id }, data: {
      pitchMm: 40, threadSeries: "METRIC_FINE", fastenerSpecJson: JSON.stringify(bogus),
      extractedJson: JSON.stringify({ ...old, fastenerSpec: bogus }),
    } });

    arm(f);
    const exactOwnerReplay = await preview(f);
    const before = await counters();
    expect(await extractEnquiryById(f.enquiryId, { exactOwnerReplay }))
      .toEqual({ items: 2, requiresReview: true });
    const saved = await db.enquiryItem.findMany({ where: { enquiryId: f.enquiryId }, orderBy: { lineNo: "asc" } });
    expect(saved.map(row => [row.id, row.sourceKey, row.quantity, row.unit, row.inventoryStatus, row.retiredAt]))
      .toEqual(f.rows.map(row => [row.id, row.sourceKey, row.quantity, row.unit, row.inventoryStatus, row.retiredAt]));
    expect(saved.map(row => [row.lengthMm, row.pitchMm])).toEqual([[40, null], [65, 2.5]]);
    const newBody = JSON.parse(saved[0].extractedJson!);
    for (const savedSpec of [JSON.parse(saved[0].fastenerSpecJson!), newBody.fastenerSpec]) {
      expect(savedSpec).toMatchObject({ lengthMm: 40, pitchMm: null });
      expect(savedSpec.provenance?.pitchMm?.originalValue ?? null).toBeNull();
      expect(savedSpec.threadSeries).not.toBe("METRIC_FINE");
    }
    expect(newBody.rowReview.flags).toContain("structural_fastener_assembly_verification");
    expect(JSON.parse(saved[1].fastenerSpecJson!).pitchMm).toBe(2.5);
    expect(JSON.parse(saved[1].extractedJson!).fastenerSpec.pitchMm).toBe(2.5);
    expect(await counters()).toEqual(before);
    expect(await db.auditLog.count({ where: { action: EXACT_BODY_REPLAY_ACTION, entityId: f.enquiryId } })).toBe(1);
    await expect(extractEnquiryById(f.enquiryId, { exactOwnerReplay })).rejects.toThrow(/not armed|already used/i);
  });

  it("refreshes the two old machine rows in place, consumes once, and creates no follow-up records", async () => {
    const f = await workerFixture();
    const old = JSON.parse(f.rows[0].extractedJson!);
    // Simulate a prior code version's wrong machine normalization, not an owner edit.
    old.fastenerSpec = { ...old.fastenerSpec, lengthMm: 80 };
    await db.enquiryItem.update({ where: { id: f.rows[0].id }, data: { lengthMm: 80, extractedJson: JSON.stringify(old) } });
    arm(f);
    const exactOwnerReplay = await preview(f);
    const before = await counters();
    const attempts = await Promise.allSettled([
      extractEnquiryById(f.enquiryId, { exactOwnerReplay }),
      extractEnquiryById(f.enquiryId, { exactOwnerReplay }),
    ]);
    const completed = attempts.filter(attempt => attempt.status === "fulfilled");
    expect(completed).toHaveLength(1);
    expect(completed[0].value).toEqual({ items: 2, requiresReview: true });
    const saved = await db.enquiryItem.findMany({ where: { enquiryId: f.enquiryId, retiredAt: null }, orderBy: { lineNo: "asc" } });
    expect(saved.map(row => [row.id, row.quantity, row.unit])).toEqual(f.rows.map(row => [row.id, row.quantity, row.unit]));
    expect(saved[0]).toMatchObject({ lengthMm: null, reviewStatus: "NEEDS_REVIEW" });
    expect(JSON.parse(saved[0].extractedJson!).rowReview.reasons)
      .toContainEqual(expect.stringContaining("70 mm and 80 mm"));
    expect(saved.map(row => row.inventoryStatus)).toEqual(f.rows.map(row => row.inventoryStatus));
    expect(await db.message.findUniqueOrThrow({ where: { id: f.message.id } })).toMatchObject({
      body: f.message.body, bodyHash: f.message.bodyHash, rawMeta: f.message.rawMeta, processingStatus: "NEEDS_REVIEW",
    });
    expect(await counters()).toEqual(before);
    expect(await db.auditLog.count({ where: { action: EXACT_BODY_REPLAY_ACTION, entityId: f.enquiryId } })).toBe(1);
    await expect(extractEnquiryById(f.enquiryId, { exactOwnerReplay })).rejects.toThrow(/not armed|already used/i);
    expect(await previewExactBodyReplay(org, f.enquiryId, f.owner.id)).toBeNull();
  });

  it("is absent when unarmed, mismatched, cross-tenant, expired, or the current actor is not an owner", async () => {
    const f = await workerFixture();
    vi.stubEnv("ARGUS_EXACT_ENQUIRY_REPLAY", "");
    expect(await previewExactBodyReplay(org, f.enquiryId, f.owner.id)).toBeNull();
    arm(f, { organizationId: "org_ogs" });
    expect(await previewExactBodyReplay(org, f.enquiryId, f.owner.id)).toBeNull();
    arm(f, { messageId: randomUUID() });
    expect(await previewExactBodyReplay(org, f.enquiryId, f.owner.id)).toBeNull();
    arm(f, { expiresAt: new Date(0).toISOString() });
    expect(await previewExactBodyReplay(org, f.enquiryId, f.owner.id)).toBeNull();
    arm(f);
    await db.user.update({ where: { id: f.owner.id }, data: { role: "STAFF" } });
    expect(await previewExactBodyReplay(org, f.enquiryId, f.owner.id)).toBeNull();
  });

  it("rejects a stale preview of a changed source or manually edited item without writes", async () => {
    const f = await workerFixture();
    arm(f);
    const exactOwnerReplay = await preview(f);
    const before = await counters();
    await db.message.update({ where: { id: f.message.id }, data: { subject: "Changed subject after preview" } });
    await expect(extractEnquiryById(f.enquiryId, { exactOwnerReplay })).rejects.toThrow(/changed/i);
    await db.enquiryItem.update({ where: { id: f.rows[0].id }, data: { specSource: "MANUAL", lengthMm: 77 } });
    expect(await previewExactBodyReplay(org, f.enquiryId, f.owner.id)).toBeNull();
    expect((await db.enquiryItem.findUniqueOrThrow({ where: { id: f.rows[0].id } })).lengthMm).toBe(77);
    expect(await counters()).toEqual(before);
    expect(await db.auditLog.count({ where: { action: EXACT_BODY_REPLAY_ACTION, entityId: f.enquiryId } })).toBe(0);
  });

  it("rejects a previously used enrichment, or loss of the supplier-outreach pause", async () => {
    const f = await workerFixture();
    arm(f);
    const exactOwnerReplay = await preview(f);
    const policy = await db.sourcingPolicy.findFirstOrThrow();
    await db.sourcingPolicy.update({ where: { id: policy.id }, data: { pausedAt: null } });
    await expect(extractEnquiryById(f.enquiryId, { exactOwnerReplay })).rejects.toThrow(/not armed/i);
    await db.sourcingPolicy.update({ where: { id: policy.id }, data: { pausedAt: new Date() } });
    await db.approval.create({ data: { entityType: "Enquiry", entityId: f.enquiryId, enquiryId: f.enquiryId, type: "SOURCING" } });
    expect(await previewExactBodyReplay(org, f.enquiryId, f.owner.id)).toBeNull();
    await expect(extractEnquiryById(f.enquiryId, { exactOwnerReplay })).rejects.toThrow(/not armed/i);
  });
});
