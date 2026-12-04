import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi, afterAll } from "vitest";
import { db } from "@/lib/db";

// Deterministic fault injection for the two failure classes the consumer must
// distinguish: transient dependency errors and event-persistence errors.
const faults = vi.hoisted(() => ({ failKnowledgeWrites: 0, failEventWrites: 0 }));

vi.mock("@/lib/learning/knowledge", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/learning/knowledge")>();
  return {
    ...actual,
    upsertKnowledgeRecord: async (...args: Parameters<typeof actual.upsertKnowledgeRecord>) => {
      if (faults.failKnowledgeWrites > 0) {
        faults.failKnowledgeWrites -= 1;
        throw new Error("connection reset by peer");
      }
      return actual.upsertKnowledgeRecord(...args);
    },
  };
});

vi.mock("@/lib/learning/events", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/learning/events")>();
  return {
    ...actual,
    recordLearningEvent: async (...args: Parameters<typeof actual.recordLearningEvent>) => {
      if (faults.failEventWrites > 0) {
        faults.failEventWrites -= 1;
        throw new Error("learning event insert failed");
      }
      return actual.recordLearningEvent(...args);
    },
  };
});

const { recordLearningEvent } = await import("@/lib/learning/events");
const { claimLearningEvent, markLearningEventQuarantined } = await import(
  "@/lib/learning/events"
);
const { processLearningEvent } = await import("@/lib/learning/rules");
const {
  drainLearningEvents,
  learningEventStats,
  retryLearningEvent,
  MAX_LEARNING_ATTEMPTS,
  RETRY_BACKOFF_MS,
} = await import("@/lib/learning/processor");
const { updateEnquiryItemValues } = await import("@/lib/workflow/itemEdit");

afterAll(async () => {
  await db.$disconnect();
});

const ORG = "org_mfbmt";

async function createItem(description = "lifecycle bolt") {
  // A correction is recorded against a line that exists. Item ids are unique
  // per call, and the owning enquiry is created so the referential foreign key
  // is satisfied (this DB is not seeded).
  const enquiry = await db.enquiry.create({
    data: {
      organizationId: ORG,
      publicRef: `LC-${randomUUID().slice(0, 8)}`,
      channel: "MANUAL",
      status: "DRAFT",
      rawText: description,
    },
  });
  return db.enquiryItem.create({
    data: {
      enquiryId: enquiry.id,
      description,
      category: "fasteners",
      quantity: 1,
      unit: "pcs",
    },
  });
}

describe("Learning event lifecycle", () => {
  beforeEach(async () => {
    // Clean the whole tenant, including records left by previous runs: the
    // newest events are used as fixtures, so stale rows must not interfere.
    await db.learningEvent.deleteMany({ where: { organizationId: ORG } });
    await db.knowledgeRecord.deleteMany({ where: { organizationId: ORG } });
    faults.failKnowledgeWrites = 0;
    faults.failEventWrites = 0;
  });

  it("processes a valid product correction into knowledge", async () => {
    const item = await createItem();
    const event = await recordLearningEvent({
      type: "PRODUCT_CORRECTED",
      organizationId: ORG,
      sourceEnquiryId: item.enquiryId,
      sourceEnquiryItemId: item.id,
      payloadJson: { oldDescription: "lifecycle bolt", description: "lifecycle bolt SS", material: "SS316", oldMaterial: null },
    });

    const outcome = await processLearningEvent(event.id, { organizationId: ORG, tenantId: ORG });
    expect(outcome).toBe("processed");
    const stored = await db.learningEvent.findUniqueOrThrow({ where: { id: event.id } });
    expect(stored.status).toBe("PROCESSED");
    expect(stored.statusReason).toBeNull();
    expect(await db.knowledgeRecord.count({ where: { organizationId: ORG, kind: "PRODUCT_SPEC" } })).toBe(1);
  });

  it("treats a valid event-only event as an explicit successful no-op", async () => {
    const event = await recordLearningEvent({
      type: "ENQUIRY_RECEIVED",
      organizationId: ORG,
      payloadJson: { source: "email" },
    });

    const outcome = await processLearningEvent(event.id, { organizationId: ORG, tenantId: ORG });
    expect(outcome).toBe("noop");

    const stored = await db.learningEvent.findUniqueOrThrow({ where: { id: event.id } });
    expect(stored.status).toBe("SKIPPED");
    expect(stored.statusReason).toContain("intentionally event-only");
    // An event-only outcome never creates business facts.
    expect(await db.knowledgeRecord.count({ where: { organizationId: ORG } })).toBe(0);
  });

  it("quarantines a malformed payload and preserves the original bytes", async () => {
    const item = await createItem();
    const event = await recordLearningEvent({
      type: "PRODUCT_CORRECTED",
      organizationId: ORG,
      sourceEnquiryItemId: item.id,
      payloadJson: { oldDescription: "x" },
    });
    await db.learningEvent.update({ where: { id: event.id }, data: { payloadJson: "{not json" } });

    const outcome = await processLearningEvent(event.id, { organizationId: ORG, tenantId: ORG });
    expect(outcome).toBe("quarantined");

    const stored = await db.learningEvent.findUniqueOrThrow({ where: { id: event.id } });
    expect(stored.status).toBe("QUARANTINED");
    expect(stored.payloadJson).toBe("{not json");
    expect(stored.statusReason).toContain("Malformed payload");
    expect(await db.knowledgeRecord.count({ where: { organizationId: ORG } })).toBe(0);
  });

  it("quarantines missing provenance without retrying", async () => {
    // A supplier event with no supplier reference cannot ever be processed.
    const event = await recordLearningEvent({
      type: "SUPPLIER_SELECTED",
      organizationId: ORG,
      sourceEnquiryId: "enq-x",
      payloadJson: {},
    });

    const outcome = await processLearningEvent(event.id, { organizationId: ORG, tenantId: ORG });
    expect(outcome).toBe("quarantined");
    const stored = await db.learningEvent.findUniqueOrThrow({ where: { id: event.id } });
    expect(stored.status).toBe("QUARANTINED");
    expect(stored.statusReason).toContain("Missing required supplier reference");
    // The drain does not touch it: permanent failures do not consume retries.
    const drain = await drainLearningEvents({ organizationId: ORG });
    expect(drain.processed).toBe(0);
    expect(drain.quarantined).toBe(0);
    expect(drain.remaining).toBe(0);
  });

  it("distinguishes an unsupported schema version from an ordinary no-op", async () => {
    const unsupported = await recordLearningEvent({
      type: "SUPPLIER_DISCOVERED",
      organizationId: ORG,
      supplierId: "sup-version",
      payloadJson: { schemaVersion: 99 },
    });
    const noop = await recordLearningEvent({
      type: "ORDER_CREATED",
      organizationId: ORG,
      payloadJson: { schemaVersion: 1 },
    });

    expect(await processLearningEvent(unsupported.id, { organizationId: ORG, tenantId: ORG })).toBe(
      "quarantined",
    );
    expect(await processLearningEvent(noop.id, { organizationId: ORG, tenantId: ORG })).toBe("noop");

    const unsupportedRow = await db.learningEvent.findUniqueOrThrow({ where: { id: unsupported.id } });
    const noopRow = await db.learningEvent.findUniqueOrThrow({ where: { id: noop.id } });
    expect(unsupportedRow.status).toBe("QUARANTINED");
    expect(unsupportedRow.statusReason).toContain("Unsupported event schema version: 99");
    expect(noopRow.status).toBe("SKIPPED");
  });

  it("quarantines an unrecognised event type", async () => {
    const event = await recordLearningEvent({
      type: "NOT_A_REAL_EVENT" as never,
      organizationId: ORG,
      payloadJson: {},
    });
    expect(await processLearningEvent(event.id, { organizationId: ORG, tenantId: ORG })).toBe(
      "quarantined",
    );
    const stored = await db.learningEvent.findUniqueOrThrow({ where: { id: event.id } });
    expect(stored.statusReason).toContain("Unsupported event type");
  });

  it("retries a transient failure and then succeeds", async () => {
    const event = await recordLearningEvent({
      type: "SUPPLIER_DISCOVERED",
      organizationId: ORG,
      supplierId: "sup-transient",
      payloadJson: {},
    });

    faults.failKnowledgeWrites = 1;
    const first = await processLearningEvent(event.id, { organizationId: ORG, tenantId: ORG });
    expect(first).toBe("failed");
    let stored = await db.learningEvent.findUniqueOrThrow({ where: { id: event.id } });
    expect(stored.status).toBe("FAILED");
    expect(stored.attempts).toBe(1);

    // Past the backoff, the drain retries and succeeds.
    await db.learningEvent.update({
      where: { id: event.id },
      data: { processedAt: new Date(Date.now() - RETRY_BACKOFF_MS * 2) },
    });
    const drain = await drainLearningEvents({ organizationId: ORG });
    expect(drain.processed).toBe(1);
    stored = await db.learningEvent.findUniqueOrThrow({ where: { id: event.id } });
    expect(stored.status).toBe("PROCESSED");
    expect(await db.knowledgeRecord.count({ where: { organizationId: ORG, subjectKey: "sup-transient" } })).toBe(1);
  });

  it("quarantines after the retry cap instead of looping forever", async () => {
    const event = await recordLearningEvent({
      type: "SUPPLIER_DISCOVERED",
      organizationId: ORG,
      supplierId: "sup-exhausted",
      payloadJson: {},
    });
    await db.learningEvent.update({
      where: { id: event.id },
      data: { attempts: MAX_LEARNING_ATTEMPTS - 1, status: "FAILED", processedAt: null },
    });

    faults.failKnowledgeWrites = 1;
    const outcome = await processLearningEvent(event.id, { organizationId: ORG, tenantId: ORG });
    expect(outcome).toBe("quarantined");

    const stored = await db.learningEvent.findUniqueOrThrow({ where: { id: event.id } });
    expect(stored.status).toBe("QUARANTINED");
    expect(stored.statusReason).toContain("Retries exhausted");
    // One attempt is consumed by the failure that exhausted the budget.
    expect(stored.attempts).toBe(MAX_LEARNING_ATTEMPTS - 1);

    const drain = await drainLearningEvents({ organizationId: ORG });
    expect(drain.remaining).toBe(0);
  });

  it("reprocesses a repaired event idempotently", async () => {
    const event = await recordLearningEvent({
      type: "SUPPLIER_DISCOVERED",
      organizationId: ORG,
      supplierId: "sup-repair",
      payloadJson: {},
    });
    await db.learningEvent.update({ where: { id: event.id }, data: { payloadJson: "broken" } });
    await processLearningEvent(event.id, { organizationId: ORG, tenantId: ORG });

    // Operator repairs the payload, then re-queues it.
    await db.learningEvent.update({ where: { id: event.id }, data: { payloadJson: "{}" } });
    expect(
      await retryLearningEvent({ organizationId: ORG, eventId: event.id, actorLabel: "owner" }),
    ).toBe(true);
    expect(await drainLearningEvents({ organizationId: ORG })).toMatchObject({ processed: 1 });

    const knowledgeAfterRepair = await db.knowledgeRecord.count({
      where: { organizationId: ORG, subjectKey: "sup-repair" },
    });
    expect(knowledgeAfterRepair).toBe(1);

    // A second re-queue attempt is refused, and a replay adds nothing.
    expect(
      await retryLearningEvent({ organizationId: ORG, eventId: event.id, actorLabel: "owner" }),
    ).toBe(false);
    await drainLearningEvents({ organizationId: ORG });
    expect(
      await db.knowledgeRecord.count({ where: { organizationId: ORG, subjectKey: "sup-repair" } }),
    ).toBe(1);
  });

  it("never re-materialises an already processed event", async () => {
    const event = await recordLearningEvent({
      type: "SUPPLIER_DISCOVERED",
      organizationId: ORG,
      supplierId: "sup-replay",
      payloadJson: {},
    });
    await processLearningEvent(event.id, { organizationId: ORG, tenantId: ORG });

    expect(await processLearningEvent(event.id, { organizationId: ORG, tenantId: ORG })).toBe("skipped");
    expect(await db.knowledgeRecord.count({ where: { organizationId: ORG, subjectKey: "sup-replay" } })).toBe(1);
    const stored = await db.learningEvent.findUniqueOrThrow({ where: { id: event.id } });
    expect(stored.status).toBe("PROCESSED");
  });

  it("lets exactly one worker claim an event, and reclaims after the lease expires", async () => {
    const event = await recordLearningEvent({
      type: "SUPPLIER_DISCOVERED",
      organizationId: ORG,
      supplierId: "sup-lease",
      payloadJson: {},
    });

    expect(await claimLearningEvent(event.id, 60_000)).toBe(true);
    expect(await claimLearningEvent(event.id, 60_000)).toBe(false);

    // Another worker's drain must not process an event it does not hold.
    const busy = await drainLearningEvents({ organizationId: ORG });
    expect(busy.processed).toBe(0);
    expect((await db.learningEvent.findUniqueOrThrow({ where: { id: event.id } })).lockedUntil).not.toBeNull();

    // A crashed worker's lease expires and the event is claimable again.
    await db.learningEvent.update({
      where: { id: event.id },
      data: { lockedUntil: new Date(Date.now() - 1000) },
    });
    const recovered = await drainLearningEvents({ organizationId: ORG });
    expect(recovered.processed).toBe(1);
    expect((await db.learningEvent.findUniqueOrThrow({ where: { id: event.id } })).lockedUntil).toBeNull();
  });

  it("materialises a correction that only changes the material", async () => {
    // Regression: a correction with an unchanged description used to be
    // classified as a no-op, because the rule only looked at the description
    // alias. The spec value must still be learned from the payload.
    const item = await createItem("offline bolt");

    await updateEnquiryItemValues({ itemId: item.id, values: { material: "SS316" } });

    const events = await db.learningEvent.findMany({ where: { organizationId: ORG } });
    expect(events).toHaveLength(1);
    const drain = await drainLearningEvents({ organizationId: ORG });
    expect(drain.processed).toBe(1);

    const spec = await db.knowledgeRecord.findFirst({
      where: { organizationId: ORG, attribute: "material" },
    });
    // valueJson is persisted as a JSON string on the record.
    expect(JSON.parse(spec!.valueJson as string)).toMatchObject({
      field: "material",
      value: "SS316",
    });
    expect((await db.enquiryItem.findUniqueOrThrow({ where: { id: item.id } })).material).toBe(
      "SS316",
    );
  });

  it("does not commit a business change when its event cannot be persisted", async () => {
    const item = await createItem("atomic bolt");

    faults.failEventWrites = 1;
    await expect(
      updateEnquiryItemValues({ itemId: item.id, values: { material: "SS316" } }),
    ).rejects.toThrow("learning event insert failed");

    const unchanged = await db.enquiryItem.findUniqueOrThrow({ where: { id: item.id } });
    expect(unchanged.material).toBeNull();
    expect(await db.learningEvent.count({ where: { organizationId: ORG } })).toBe(0);
  });

  it("commits the business change with a pending event while the consumer is offline", async () => {
    const item = await createItem("offline bolt");

    await updateEnquiryItemValues({ itemId: item.id, values: { material: "SS316" } });

    const corrected = await db.enquiryItem.findUniqueOrThrow({ where: { id: item.id } });
    expect(corrected.material).toBe("SS316");

    const events = await db.learningEvent.findMany({ where: { organizationId: ORG } });
    // Whatever the durable log holds: exactly one correction event, unprocessed.
    expect(events).toHaveLength(1);
    expect(events[0].status).toBe("RECORDED");
    expect(events[0].type).toBe("PRODUCT_CORRECTED");
    // Nothing was materialised: the consumer has not run.
    expect(await db.knowledgeRecord.count({ where: { organizationId: ORG } })).toBe(0);

    const stats = await learningEventStats(ORG);
    expect(stats.pending).toBe(1);
    expect(stats.lastProcessedAt).toBeNull();

    // A correction whose item changed is materialised; a correction that only
    // repeats the extracted text has no learnable change and is a no-op.
    const drain = await drainLearningEvents({ organizationId: ORG });
    expect(drain.processed).toBe(1);
    expect((await learningEventStats(ORG)).pending).toBe(0);
    // The correction itself still exists: draining can never lose business state.
    expect(
      (await db.enquiryItem.findUniqueOrThrow({ where: { id: item.id } })).material,
    ).toBe("SS316");
  });

  it("keeps quarantined events visible with their reason", async () => {
    const event = await recordLearningEvent({
      type: "SUPPLIER_DISCOVERED",
      organizationId: ORG,
      supplierId: "sup-visible",
      payloadJson: {},
    });
    await markLearningEventQuarantined(event.id, "operator needs to look at this");

    const stats = await learningEventStats(ORG);
    expect(stats.quarantined).toBe(1);
    expect(stats.byStatus.QUARANTINED).toBe(1);
    const stored = await db.learningEvent.findUniqueOrThrow({ where: { id: event.id } });
    expect(stored.statusReason).toBe("operator needs to look at this");
  });
});
