import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { db, rawDb } from "@/lib/db";
import { runWithTenant } from "@/lib/tenant";
import { updateEnquiryItemValues } from "@/lib/workflow/itemEdit";
import { recordLearningEvent } from "@/lib/learning/events";
import {
  approveKnowledgeRecord,
  deactivateKnowledgeRecord,
  findActiveKnowledge,
  findConflictingKnowledge,
  knowledgeCounts,
} from "@/lib/learning/knowledge";
import {
  drainLearningEvents,
  learningEventStats,
  MAX_LEARNING_ATTEMPTS,
  RETRY_BACKOFF_MS,
} from "@/lib/learning/processor";
import { markLearningEventFailed } from "@/lib/learning/events";
import { retrieveBusinessContext } from "@/lib/learning/retrieval";
import { processLearningEvent } from "@/lib/learning";

const ORG = "org_mfbmt";
const OTHER = "org_ogs";

async function createEnquiry(organizationId = ORG, rawText = "request") {
  return db.enquiry.create({
    data: {
      organizationId,
      publicRef: `E2E-${randomUUID().slice(0, 8)}`,
      channel: "MANUAL",
      status: "DRAFT",
      rawText,
    },
  });
}

async function createItem(
  enquiryId: string,
  data: { description: string; category?: string | null; material?: string | null; extractedJson?: string },
) {
  // Re-create a missing parent if a previous run cleaned the table; the event
  // references must resolve to real rows.
  let owner = await db.enquiry.findUnique({ where: { id: enquiryId } });
  if (!owner) {
    owner = await db.enquiry.create({
      data: {
        id: enquiryId,
        organizationId: ORG,
        publicRef: `E2E-${randomUUID().slice(0, 8)}`,
        channel: "MANUAL",
        status: "DRAFT",
        rawText: data.description,
      },
    });
  }
  return db.enquiryItem.create({
    data: {
      enquiryId,
      description: data.description,
      category: data.category ?? null,
      material: data.material ?? null,
      quantity: 10,
      unit: "pcs",
      extractedJson: data.extractedJson ?? null,
    },
  });
}

describe("Business learning end-to-end", () => {
  beforeEach(async () => {
    await db.learningEvent.deleteMany();
    await db.knowledgeRecord.deleteMany();
    // The second tenant is outside this suite's default context.
    await rawDb.learningEvent.deleteMany({ where: { organizationId: OTHER } });
    await rawDb.knowledgeRecord.deleteMany({ where: { organizationId: OTHER } });
  });

  it("Scenario A: an owner correction teaches enquiry #2 while the original extraction stays auditable", async () => {
    // 1–2. Enquiry #1 with an extracted line that specifies the wrong material.
    const enquiry1 = await createEnquiry(ORG, "Hex bolt M10, steel");
    const originalExtraction = { description: "Hex bolt M10", material: "steel", extractedBy: "ai" };
    const item = await createItem(enquiry1.id, {
      description: "Hex bolt M10",
      category: "fasteners",
      material: "steel",
      extractedJson: JSON.stringify(originalExtraction),
    });

    // 3. Authorised owner correction through the real item-edit path.
    await updateEnquiryItemValues({
      itemId: item.id,
      values: { description: "Hex bolt M10 stainless", material: "SS316" },
    });

    // 4. The event is recorded atomically with the correction.
    const events = await db.learningEvent.findMany({
      where: { organizationId: ORG, type: "PRODUCT_CORRECTED" },
    });
    expect(events).toHaveLength(1);
    expect(events[0].status).toBe("RECORDED");
    expect(events[0].enquiryItemId).toBe(item.id);

    // Nothing is materialised until the durable consumer runs.
    expect(await db.knowledgeRecord.count({ where: { organizationId: ORG } })).toBe(0);
    const drain = await drainLearningEvents({ organizationId: ORG });
    expect(drain.processed).toBe(1);
    expect(drain.remaining).toBe(0);

    // 5. Corrected knowledge with provenance.
    const spec = await findActiveKnowledge(ORG, "PRODUCT_SPEC", "PRODUCT", "hex bolt m10 stainless", "material");
    expect(spec).not.toBeNull();
    expect(JSON.parse(spec!.valueJson)).toMatchObject({ field: "material", value: "SS316" });
    expect(JSON.parse(spec!.originalValueJson!)).toMatchObject({ value: "steel" });
    expect(spec!.status).toBe("HUMAN_CORRECTED");
    expect(spec!.sourceEnquiryId).toBe(enquiry1.id);
    expect(JSON.parse(spec!.evidenceJson)[0].source).toBe("owner_correction");

    // 6–8. A later enquiry with the same wording retrieves the learned correction.
    const enquiry2 = await createEnquiry(ORG, "another hex bolt request");
    await createItem(enquiry2.id, { description: "Hex bolt M10 stainless", category: "fasteners" });

    const context = await retrieveBusinessContext({
      tenantId: ORG,
      enquiryId: enquiry2.id,
      itemDescriptions: ["Hex bolt M10 stainless"],
      itemCategories: ["fasteners"],
    });
    expect(context.products[0].specCorrection.material).toBe("SS316");

    // The earlier wording still resolves to the corrected one (alias learning).
    const aliasContext = await retrieveBusinessContext({
      tenantId: ORG,
      itemDescriptions: ["Hex bolt M10"],
      itemCategories: [null],
    });
    expect(aliasContext.products[0].alias).toMatchObject({
      from: "Hex bolt M10",
      to: "Hex bolt M10 stainless",
    });

    // 9. The original extraction snapshot was never rewritten.
    const after = await db.enquiryItem.findUniqueOrThrow({ where: { id: item.id } });
    expect(after.description).toBe("Hex bolt M10 stainless");
    expect(JSON.parse(after.extractedJson!)).toEqual(originalExtraction);
  });

  it("Scenario B: discovery and selection never become delivery performance", async () => {
    const supplierA = await db.supplier.create({
      data: { organizationId: ORG, name: "Supplier A", domain: `a-${randomUUID().slice(0, 6)}.example`, status: "ACTIVE" },
    });
    const supplierB = await db.supplier.create({
      data: { organizationId: ORG, name: "Supplier B", domain: `b-${randomUUID().slice(0, 6)}.example`, status: "ACTIVE" },
    });

    // 1–2. Discovered, not verified.
    await recordLearningEvent({
      type: "SUPPLIER_DISCOVERED",
      organizationId: ORG,
      supplierId: supplierA.id,
      actorLabel: "system",
      payloadJson: { source: "directory" },
    });
    await drainLearningEvents({ organizationId: ORG });

    let context = await retrieveBusinessContext({
      tenantId: ORG,
      itemDescriptions: [],
      itemCategories: [],
      supplierIds: [supplierA.id, supplierB.id],
    });
    expect(context.suppliers.discoveredIds.has(supplierA.id)).toBe(true);
    expect(context.suppliers.selectedIds.has(supplierA.id)).toBe(false);
    expect(context.suppliers.deliveredIds.has(supplierA.id)).toBe(false);

    // 3–4. The owner selects Supplier B; selection is not delivery.
    await recordLearningEvent({
      type: "SUPPLIER_SELECTED",
      organizationId: ORG,
      supplierId: supplierB.id,
      sourceEnquiryId: (await createEnquiry(ORG)).id,
      actorLabel: "owner",
      payloadJson: { reason: "best landed cost" },
    });
    await drainLearningEvents({ organizationId: ORG });

    context = await retrieveBusinessContext({
      tenantId: ORG,
      itemDescriptions: [],
      itemCategories: [],
      supplierIds: [supplierA.id, supplierB.id],
    });
    expect(context.suppliers.selectedIds.has(supplierB.id)).toBe(true);
    expect(context.suppliers.deliveredIds.has(supplierB.id)).toBe(false);

    // 5–6. Only the recorded delivery outcome changes performance knowledge.
    const deliveredEvent = await recordLearningEvent({
      type: "DELIVERY_PROVED",
      organizationId: ORG,
      supplierId: supplierB.id,
      actorLabel: "owner",
      refs: ["delivery-e2e-1"],
      payloadJson: { deliveryId: "delivery-e2e-1", deliveredAt: new Date().toISOString() },
    });
    await drainLearningEvents({ organizationId: ORG });

    const delivered = await db.knowledgeRecord.findFirst({
      where: {
        organizationId: ORG,
        kind: "SUPPLIER_OBSERVATION",
        subjectKey: supplierB.id,
        attribute: "delivered",
      },
    });
    expect(delivered?.status).toBe("CONFIRMED_OUTCOME");
    expect(JSON.parse(delivered!.evidenceJson)[0].source).toBe("delivery_proved");

    context = await retrieveBusinessContext({
      tenantId: ORG,
      itemDescriptions: [],
      itemCategories: [],
      supplierIds: [supplierA.id, supplierB.id],
    });
    expect(context.suppliers.deliveredIds.has(supplierB.id)).toBe(true);
    // Supplier A is still merely discovered.
    expect(context.suppliers.deliveredIds.has(supplierA.id)).toBe(false);

    // The selection observation remains a separate, weaker record.
    const selected = await db.knowledgeRecord.findFirst({
      where: {
        organizationId: ORG,
        kind: "SUPPLIER_OBSERVATION",
        subjectKey: supplierB.id,
        attribute: "selected",
      },
    });
    expect(selected?.status).toBe("HUMAN_CORRECTED");
    expect(selected?.id).not.toBe(delivered?.id);

    const processed = await db.learningEvent.findUniqueOrThrow({ where: { id: deliveredEvent.id } });
    expect(processed.status).toBe("PROCESSED");
  });

  it("Scenario C: contradictory evidence versions instead of overwriting", async () => {
    const { upsertKnowledgeRecord } = await import("@/lib/learning/knowledge");
    const first = await upsertKnowledgeRecord({
      organizationId: ORG,
      kind: "PRODUCT_SPEC",
      status: "VERIFIED",
      scope: "PRODUCT",
      scopeRef: "valve",
      subjectKey: "gate valve",
      attribute: "pressureRating",
      valueJson: { field: "pressureRating", value: "PN16" },
      evidenceJson: [{ source: "supplier_datasheet" }],
      createdByLabel: "owner",
    });

    // A new piece of evidence disagrees.
    const conflict = await findConflictingKnowledge(
      {
        kind: "PRODUCT_SPEC",
        scope: "PRODUCT",
        scopeRef: "valve",
        subjectKey: "gate valve",
        attribute: "pressureRating",
        valueJson: { field: "pressureRating", value: "PN40" },
      },
      ORG,
    );
    expect(conflict?.id).toBe(first.id);

    const second = await upsertKnowledgeRecord({
      organizationId: ORG,
      kind: "PRODUCT_SPEC",
      status: "HUMAN_CORRECTED",
      scope: "PRODUCT",
      scopeRef: "valve",
      subjectKey: "gate valve",
      attribute: "pressureRating",
      valueJson: { field: "pressureRating", value: "PN40" },
      evidenceJson: [{ source: "owner_correction" }],
      createdByLabel: "owner",
    });

    // The old row still exists, untouched, and points at its successor.
    const archived = await db.knowledgeRecord.findUniqueOrThrow({ where: { id: first.id } });
    expect(archived.supersededById).toBe(second.id);
    expect(JSON.parse(archived.valueJson).value).toBe("PN16");
    expect(archived.status).toBe("VERIFIED");

    // Only the newest version is active for retrieval.
    const active = await findActiveKnowledge(ORG, "PRODUCT_SPEC", "PRODUCT", "gate valve", "pressureRating");
    expect(active?.id).toBe(second.id);
    expect(active?.version).toBe(2);
    // A conflicting correction is not auto-verified: it needs a human decision.
    expect(active?.status).toBe("HUMAN_CORRECTED");
    expect(active?.approvedAt).toBeNull();

    const approved = await approveKnowledgeRecord(second.id, "user-owner", "owner");
    expect(approved?.status).toBe("VERIFIED");
    expect(approved?.approvedById).toBe("user-owner");

    // Exact restatement creates no third version.
    const restated = await upsertKnowledgeRecord({
      organizationId: ORG,
      kind: "PRODUCT_SPEC",
      status: "VERIFIED",
      scope: "PRODUCT",
      scopeRef: "valve",
      subjectKey: "gate valve",
      attribute: "pressureRating",
      valueJson: { field: "pressureRating", value: "PN40" },
      createdByLabel: "owner",
    });
    expect(restated.id).toBe(second.id);
    expect(await db.knowledgeRecord.count({ where: { organizationId: ORG, subjectKey: "gate valve" } })).toBe(2);
  });

  it("Scenario D: one tenant can neither read nor mutate another tenant's knowledge", async () => {
    const { upsertKnowledgeRecord } = await import("@/lib/learning/knowledge");
    const bOnly = await upsertKnowledgeRecord({
      organizationId: OTHER,
      kind: "PRODUCT_ALIAS",
      status: "HUMAN_CORRECTED",
      scope: "TENANT",
      subjectKey: "secret-alias",
      attribute: "alias",
      valueJson: { from: "secret wording", to: "secret corrected" },
      createdByLabel: "owner",
    });

    // Retrieval in tenant A cannot see it.
    const contextA = await retrieveBusinessContext({
      tenantId: ORG,
      itemDescriptions: ["secret wording"],
      itemCategories: [null],
    });
    expect(contextA.products[0].alias).toBeNull();

    // Retrieval in tenant B can.
    const contextB = await retrieveBusinessContext({
      tenantId: OTHER,
      itemDescriptions: ["secret wording"],
      itemCategories: [null],
    });
    expect(contextB.products[0].alias?.to).toBe("secret corrected");

    // Mutation attempts from tenant A are refused (the record is invisible).
    const approveAttempt = await runWithTenant({ organizationId: ORG, source: "test" }, () =>
      approveKnowledgeRecord(bOnly.id, "intruder", "intruder"),
    );
    expect(approveAttempt).toBeNull();

    const deactivateAttempt = await runWithTenant({ organizationId: ORG, source: "test" }, () =>
      deactivateKnowledgeRecord(bOnly.id, "intruder"),
    );
    expect(deactivateAttempt).toBeNull();

    const untouched = await rawDb.knowledgeRecord.findUniqueOrThrow({ where: { id: bOnly.id } });
    expect(untouched.status).toBe("HUMAN_CORRECTED");

    // Counts are per tenant.
    expect((await knowledgeCounts(ORG)).total).toBe(0);
    expect((await knowledgeCounts(OTHER)).total).toBe(1);
  });

  it("outbox: a rolled-back business transaction cannot leave an orphan learning event", async () => {
    const enquiry = await createEnquiry(ORG);
    const item = await createItem(enquiry.id, { description: "orphan check" });

    await expect(
      db.$transaction(async (tx) => {
        await tx.enquiryItem.update({ where: { id: item.id }, data: { material: "would-be-lost" } });
        await recordLearningEvent(
          {
            type: "PRODUCT_CORRECTED",
            organizationId: ORG,
            sourceEnquiryId: enquiry.id,
            sourceEnquiryItemId: item.id,
            payloadJson: { oldDescription: "x", description: "y" },
          },
          tx,
        );
        throw new Error("business write failed");
      }),
    ).rejects.toThrow("business write failed");

    expect(await db.learningEvent.count({ where: { organizationId: ORG } })).toBe(0);
    const unchanged = await db.enquiryItem.findUniqueOrThrow({ where: { id: item.id } });
    expect(unchanged.material).toBeNull();
  });

  it("outbox: replay is idempotent and a processed event is never reset", async () => {
    const supplier = await db.supplier.create({
      data: { organizationId: ORG, name: "Replay Co", domain: `r-${randomUUID().slice(0, 6)}.example`, status: "ACTIVE" },
    });
    const event = await recordLearningEvent({
      type: "SUPPLIER_DISCOVERED",
      organizationId: ORG,
      supplierId: supplier.id,
      payloadJson: { source: "directory" },
    });

    const first = await drainLearningEvents({ organizationId: ORG });
    expect(first.processed).toBe(1);

    // A replay records nothing new and does not reprocess.
    const replay = await recordLearningEvent({
      type: "SUPPLIER_DISCOVERED",
      organizationId: ORG,
      supplierId: supplier.id,
      payloadJson: { source: "directory" },
    });
    expect(replay.id).toBe(event.id);

    const stored = await db.learningEvent.findUniqueOrThrow({ where: { id: event.id } });
    expect(stored.status).toBe("PROCESSED");

    const second = await drainLearningEvents({ organizationId: ORG });
    expect(second.processed).toBe(0);
    expect(second.remaining).toBe(0);

    const knowledge = await db.knowledgeRecord.findMany({
      where: { organizationId: ORG, subjectKey: supplier.id },
    });
    expect(knowledge).toHaveLength(1);

    const stats = await learningEventStats(ORG);
    expect(stats.pending).toBe(0);
    expect(stats.failed).toBe(0);
  });

  it("outbox: a corrupt payload is quarantined, never reported as processed", async () => {
    const enquiry = await createEnquiry(ORG);
    const item = await createItem(enquiry.id, { description: "degraded product" });
    const corruptPayload = '{"oldDescription": '; // truncated JSON
    const event = await recordLearningEvent({
      type: "PRODUCT_CORRECTED",
      organizationId: ORG,
      sourceEnquiryId: enquiry.id,
      sourceEnquiryItemId: item.id,
      payloadJson: { oldDescription: "degraded product" },
    });
    await db.learningEvent.update({ where: { id: event.id }, data: { payloadJson: corruptPayload } });

    const outcome = await processLearningEvent(event.id, { organizationId: ORG, tenantId: ORG });
    expect(outcome).toBe("quarantined");

    const stored = await db.learningEvent.findUniqueOrThrow({ where: { id: event.id } });
    expect(stored.status).toBe("QUARANTINED");
    expect(stored.statusReason).toContain("not valid JSON");
    // The original bytes are preserved for inspection and repair.
    expect(stored.payloadJson).toBe(corruptPayload);
    // No knowledge was invented from the unreadable event.
    expect(await db.knowledgeRecord.count({ where: { organizationId: ORG } })).toBe(0);

    // Quarantined events are never picked up by the automatic drain.
    const drain = await drainLearningEvents({ organizationId: ORG });
    expect(drain.processed).toBe(0);
    expect(drain.remaining).toBe(0);
    expect((await learningEventStats(ORG)).quarantined).toBe(1);
  });

  it("outbox: a transient failure retries with backoff and stops at the attempt cap", async () => {
    const event = await recordLearningEvent({
      type: "SUPPLIER_DISCOVERED",
      organizationId: ORG,
      supplierId: "missing-supplier",
      payloadJson: { source: "directory" },
    });
    await markLearningEventFailed(event.id, "simulated transient failure");
    const afterFirst = await db.learningEvent.findUniqueOrThrow({ where: { id: event.id } });
    expect(afterFirst.status).toBe("FAILED");
    expect(afterFirst.attempts).toBe(1);

    // Inside the backoff window the event is left alone (no hot retry loop),
    // but it is still reported as outstanding work.
    const immediate = await drainLearningEvents({ organizationId: ORG });
    expect(immediate.processed).toBe(0);
    expect(immediate.remaining).toBe(1);
    expect((await learningEventStats(ORG)).failed).toBe(1);

    // At the cap it is no longer automatically retried.
    await db.learningEvent.update({
      where: { id: event.id },
      data: { attempts: MAX_LEARNING_ATTEMPTS, processedAt: new Date(Date.now() - RETRY_BACKOFF_MS * 2) },
    });
    const capped = await drainLearningEvents({ organizationId: ORG });
    expect(capped.processed).toBe(0);
    expect(capped.remaining).toBe(0);
    expect((await db.learningEvent.findUniqueOrThrow({ where: { id: event.id } })).status).toBe("FAILED");
  });
});
