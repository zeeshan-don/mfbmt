import { db } from "@/lib/db";

import {

  markLearningEventProcessed,

  markLearningEventFailed,

  markLearningEventSkipped,

  markLearningEventQuarantined,

} from "./events";

import { MAX_LEARNING_ATTEMPTS } from "./constants";

import { upsertKnowledgeRecord } from "./knowledge";

import { runWithTenant } from "@/lib/tenant";

import { KNOWLEDGE_SCOPE as KNOWLEDGE_SCOPES } from "./types";

import type { KnowledgeKind, KnowledgeScope, KnowledgeStatus } from "./types";

import {

  PermanentEventError,

  isPermanentEventError,

  validateLearningEvent,

  type ValidatedEvent,

} from "./validation";

/**

 * Materialise learning from one recorded event. This is the deterministic core

 * of the learning engine. It must never promote an AI guess into a verified

 * business fact, and it must never overwrite historical evidence — conflicts

 * create a new, versioned record instead.

 *

 * Lifecycle is explicit and truthful:

 *

 *   processed    knowledge or evidence was materialised

 *   noop         valid event, intentionally no learning rule (SKIPPED)

 *   quarantined  permanent failure: malformed, unsupported or retries exhausted

 *   failed       transient failure, will be retried with backoff

 *   skipped      terminal already (replay is a no-op)

 *

 * A payload the consumer cannot interpret is never reported as processed.

 */

export type LearningOutcome = "processed" | "noop" | "quarantined" | "failed" | "skipped";

/** Event types in a terminal state must never be re-materialised. */

const TERMINAL_STATUSES = new Set(["PROCESSED", "SKIPPED", "QUARANTINED"]);

export async function processLearningEvent(

  eventId: string,

  opts: {

    organizationId: string;

    tenantId: string;

  },

): Promise<LearningOutcome> {

  return runWithTenant({ organizationId: opts.organizationId, source: "internal" }, async () => {

    const existing = await db.learningEvent.findUnique({ where: { id: eventId } });

    if (!existing) return "skipped";

    if (TERMINAL_STATUSES.has(existing.status)) {

      // Idempotent: a replay after processing does not re-materialise anything.

      return "skipped";

    }

    let validated: ValidatedEvent;

    try {

      validated = validateLearningEvent(existing);

    } catch (err) {

      // Structural problems are permanent: quarantine instead of burning

      // retries on a payload that can never succeed.

      const reason = err instanceof Error ? err.message : String(err);

      await markLearningEventQuarantined(eventId, reason);

      return "quarantined";

    }

    if (validated.eventOnly) {

      // A valid event that is intentionally only an audit signal. This is a

      // success, not a failure, and it is visible as SKIPPED with a reason.

      await markLearningEventSkipped(eventId, "No learning rule: intentionally event-only");

      return "noop";

    }

    try {
      const materialised = await runRules({
        ...existing,
        payloadJson: validated.payload,
      });
      if (!materialised) {
        await markLearningEventSkipped(eventId, "No learnable change in this event");
        return "noop";
      }
      await markLearningEventProcessed(eventId);
      return "processed";
    } catch (err) {

      // A learning failure must never break the commercial flow that produced

      // the event; it is recorded on the event row for later inspection.

      const reason = err instanceof Error ? err.message : String(err);

      if (isPermanentEventError(err)) {

        await markLearningEventQuarantined(eventId, reason);

        return "quarantined";

      }

      if (existing.attempts + 1 >= MAX_LEARNING_ATTEMPTS) {

        await markLearningEventQuarantined(

          eventId,

          `Retries exhausted after ${existing.attempts + 1} attempts: ${reason}`,

        );

        return "quarantined";

      }

      await markLearningEventFailed(eventId, reason);

      return "failed";

    }

  });

}

/** One event as the rules see it: persisted fields plus the validated payload. */

type RuleEvent = {

  id: string;

  type: string;

  organizationId: string;

  enquiryId: string | null;

  enquiryItemId: string | null;

  supplierId: string | null;

  actorLabel: string;

  payloadJson: Record<string, unknown>;

};

/** Runs the deterministic rule for one event. False means "valid but nothing learned". */

async function runRules(event: RuleEvent): Promise<boolean> {

  switch (event.type) {

    case "PRODUCT_CORRECTED":

      return applyProductCorrection(event);

    case "SUPPLIER_DISCOVERED":

      return applySupplierDiscovered(event);

    case "SUPPLIER_QUOTED":

      return applySupplierQuoted(event);

    case "SUPPLIER_SELECTED":

      return applySupplierSelected(event);

    case "SUPPLIER_REJECTED":

      return applySupplierRejected(event);

    case "DELIVERY_PROVED":

      return applyDeliveryProved(event);

    case "BUSINESS_PREFERENCE_UPDATED":

      return applyPreferenceUpdated(event);

    default:

      // Event-only types never reach here (validation marks them eventOnly).

      return false;

  }

}

// ─── Product correction ───────────────────────────────────────────────────────

async function applyProductCorrection(event: RuleEvent): Promise<boolean> {

  const itemId = event.enquiryItemId;

  if (!itemId) {

    throw new PermanentEventError("Missing required enquiry item reference for PRODUCT_CORRECTED");

  }

  const item = await db.enquiryItem.findUnique({

    where: { id: itemId },

    select: {

      enquiryId: true,

      description: true,

      quantity: true,

      unit: true,

      category: true,

      brand: true,

      size: true,

      material: true,

      grade: true,

      standard: true,

    },

  });

  if (!item) {

    // A permanent reference failure: retrying cannot conjure the row back.

    throw new PermanentEventError(`Referenced enquiry item not found: ${itemId}`);

  }

  const payload = event.payloadJson ?? {};

  let materialised = false;

  const evidence: Record<string, unknown> = {

    correctedBy: event.actorLabel ?? "owner",

    correctedAt: new Date().toISOString(),

    sourceEnquiryId: event.enquiryId,

  };

  // The wording the owner ended up with is the canonical one; whatever wording

  // it replaced is a learnable alias. Only HUMAN_CORRECTED aliases enter the

  // alias registry — an AI interpretation is a candidate, not a fact.

  const canonical = item.description.trim();

  const canonicalKey = canonical.toLowerCase();

  const previous =

    typeof payload.oldDescription === "string" ? payload.oldDescription.trim() : "";

  const proposed = typeof payload.description === "string" ? payload.description.trim() : "";

  const replaced = previous && previous !== canonical ? previous : proposed && proposed !== canonical ? proposed : "";

  if (replaced) {

    // Keyed by the wording the owner ended up using: retrieval can explain that

    // this description replaced an earlier one.

    await upsertKnowledgeRecord({

      kind: "PRODUCT_ALIAS",

      status: "HUMAN_CORRECTED",

      scope: "PRODUCT",

      scopeRef: canonicalKey,

      subjectKey: canonicalKey,

      attribute: "alias",

      valueJson: { from: canonical, to: replaced },

      originalValueJson: { from: replaced },

      confidence: 0.7,

      evidenceJson: [{ source: "owner_correction", evidence }],

      sourceEventId: event.id,

      sourceEnquiryId: event.enquiryId,

      createdByLabel: event.actorLabel ?? "owner",

    });

    materialised = true;

    // Reverse direction: a future enquiry that still uses the old wording

    // resolves to the corrected wording.

    await upsertKnowledgeRecord({

      kind: "PRODUCT_ALIAS",

      status: "HUMAN_CORRECTED",

      scope: "PRODUCT",

      scopeRef: replaced.toLowerCase(),

      subjectKey: replaced.toLowerCase(),

      attribute: "alias",

      valueJson: { from: replaced, to: canonical },

      originalValueJson: { from: replaced },

      confidence: 0.7,

      evidenceJson: [{ source: "owner_correction", evidence }],

      sourceEventId: event.id,

      sourceEnquiryId: event.enquiryId,

      createdByLabel: event.actorLabel ?? "owner",

    });

    materialised = true;

  }

  // Specification correction: the value the owner supplied replaces the value

  // that was recognised earlier. The earlier value is kept as the original.

  //

  // The event is written in the same transaction as the corrected row, so the
  // stored item already holds the *new* value. The before-state therefore comes
  // from the payload (`oldMaterial`, `oldGrade`, …), falling back to the stored
  // row only when the caller supplied no before-value at all.

  const fields = ["material", "grade", "standard", "size", "brand"] as const;

  for (const field of fields) {

    const corrected = payload[field];

    if (typeof corrected !== "string" || corrected.trim() === "") continue;

    // The event commits with the correction, so the stored row already holds
    // the *new* value. The payload's `old<Field>` is therefore the only
    // trustworthy before-state, and a null there is explicit: the producer
    // knew this field changed and found no prior value (never the stored
    // row, which would make every learned change look like a no-op).
    const previous = payload[`old${capitalise(field)}`];
    // `previous` is the raw payload value: either the string the producer
    // recorded, or null when it knew the field changed with no prior value.
    const before: string | null = typeof previous === "string" ? previous : null;

    if (corrected === before) continue;

    await upsertKnowledgeRecord({

      kind: "PRODUCT_SPEC",

      status: "HUMAN_CORRECTED",

      scope: "PRODUCT",

      scopeRef: canonicalKey,

      subjectKey: canonicalKey,

      attribute: field,

      valueJson: { field, value: corrected },

      originalValueJson: { field, value: before },

      confidence: 0.85,

      evidenceJson: [{ source: "owner_correction", evidence }],

      sourceEventId: event.id,

      sourceEnquiryId: event.enquiryId,

      createdByLabel: event.actorLabel ?? "owner",

    });

    materialised = true;

  }

  return materialised;

}

function capitalise(value: string): string {

  return value.charAt(0).toUpperCase() + value.slice(1);

}

// ─── Supplier discovery ───────────────────────────────────────────────────────

async function applySupplierDiscovered(event: RuleEvent): Promise<boolean> {

  if (!event.supplierId) {

    throw new PermanentEventError(`Missing required supplier reference for ${event.type}`);

  }

  // Discovery is not verification. Record the supplier as a *candidate*

  // capability until there is a quotation or a confirmed outcome.

  await upsertKnowledgeRecord({

    kind: "SUPPLIER_CAPABILITY" as KnowledgeKind,

    status: "DISCOVERED" as KnowledgeStatus,

    scope: "SUPPLIER" as KnowledgeScope,

    scopeRef: event.supplierId,

    subjectKey: event.supplierId,

    attribute: "discovered",

    valueJson: { supplierId: event.supplierId, discoveredAt: new Date().toISOString() },

    confidence: 0.15,

    evidenceJson: [

      {

        source: "supplier_discovered",

        evidence: {

          supplierId: event.supplierId,

          eventId: event.id,

        },

      },

    ],

    sourceEventId: event.id,

    createdByLabel: event.actorLabel ?? "system",

  });

  return true;

}

// ─── Supplier quoted ──────────────────────────────────────────────────────────

async function applySupplierQuoted(event: RuleEvent): Promise<boolean> {

  if (!event.supplierId) {

    throw new PermanentEventError(`Missing required supplier reference for ${event.type}`);

  }

  // A quotation proves the supplier was willing to quote a relevant product;

  // it does not prove reliability, lead time or price competitiveness.

  await upsertKnowledgeRecord({

    kind: "SUPPLIER_OBSERVATION" as KnowledgeKind,

    status: "RAW_SOURCE" as KnowledgeStatus,

    scope: "SUPPLIER" as KnowledgeScope,

    scopeRef: event.supplierId,

    subjectKey: event.supplierId,

    attribute: "quoted",

    valueJson: {

      claim: "QUOTED",

      supplierId: event.supplierId,

      quotedAt: new Date().toISOString(),

      sourceEnquiryId: event.enquiryId,

    },

    confidence: 0.6,

    evidenceJson: [

      {

        source: "quotation_received",

        evidence: {

          supplierId: event.supplierId,

          sourceEnquiryId: event.enquiryId,

          eventId: event.id,

        },

      },

    ],

    sourceEventId: event.id,

    sourceEnquiryId: event.enquiryId,

    createdByLabel: event.actorLabel ?? "system",

  });

  return true;

}

// ─── Supplier selected / rejected ─────────────────────────────────────────────

async function applySupplierSelected(event: RuleEvent): Promise<boolean> {

  if (!event.supplierId) {

    throw new PermanentEventError(`Missing required supplier reference for ${event.type}`);

  }

  // Selection is an outcome worth remembering, but it is not proof of delivery

  // or of future reliability. Record it as a HUMAN_CORRECTED observation so

  // future retrieval can prioritise a supplier that was chosen before, without

  // pretending that a single selection guarantees anything.

  await upsertKnowledgeRecord({

    kind: "SUPPLIER_OBSERVATION" as KnowledgeKind,

    status: "HUMAN_CORRECTED" as KnowledgeStatus,

    scope: "SUPPLIER" as KnowledgeScope,

    scopeRef: event.supplierId,

    subjectKey: event.supplierId,

    attribute: "selected",

    valueJson: {

      claim: "SELECTED",

      supplierId: event.supplierId,

      selectedAt: new Date().toISOString(),

      sourceEnquiryId: event.enquiryId,

      reason: event.payloadJson?.reason ?? null,

    },

    confidence: 0.7,

    evidenceJson: [

      {

        source: "supplier_selected",

        evidence: {

          supplierId: event.supplierId,

          sourceEnquiryId: event.enquiryId,

          eventId: event.id,

          reason: event.payloadJson?.reason ?? null,

        },

      },

    ],

    sourceEventId: event.id,

    sourceEnquiryId: event.enquiryId,

    createdByLabel: event.actorLabel ?? "owner",

  });

  return true;

}

async function applySupplierRejected(event: RuleEvent): Promise<boolean> {

  if (!event.supplierId) {

    throw new PermanentEventError(`Missing required supplier reference for ${event.type}`);

  }

  // Rejection is evidence too — a supplier is excluded for a reason.

  await upsertKnowledgeRecord({

    kind: "SUPPLIER_EXCLUDED" as KnowledgeKind,

    status: "HUMAN_CORRECTED" as KnowledgeStatus,

    scope: "SUPPLIER" as KnowledgeScope,

    scopeRef: event.supplierId,

    subjectKey: event.supplierId,

    attribute: "excluded",

    valueJson: {

      claim: "EXCLUDED",

      supplierId: event.supplierId,

      excludedAt: new Date().toISOString(),

      reason: event.payloadJson?.reason ?? null,

      sourceEnquiryId: event.enquiryId,

    },

    confidence: 0.7,

    evidenceJson: [

      {

        source: "supplier_rejected",

        evidence: {

          supplierId: event.supplierId,

          sourceEnquiryId: event.enquiryId,

          eventId: event.id,

          reason: event.payloadJson?.reason ?? null,

        },

      },

    ],

    sourceEventId: event.id,

    sourceEnquiryId: event.enquiryId,

    createdByLabel: event.actorLabel ?? "owner",

  });

  return true;

}

// ─── Delivery proved ──────────────────────────────────────────────────────────

async function applyDeliveryProved(event: RuleEvent): Promise<boolean> {

  if (!event.supplierId) {

    throw new PermanentEventError(`Missing required supplier reference for ${event.type}`);

  }

  // A recorded delivery proof is the only evidence in this system that an order

  // was actually fulfilled — not a quotation, not a selection, not a POD flag

  // without a document. This is the strongest kind of supplier outcome we have.

  await upsertKnowledgeRecord({

    kind: "SUPPLIER_OBSERVATION" as KnowledgeKind,

    status: "CONFIRMED_OUTCOME" as KnowledgeStatus,

    scope: "SUPPLIER" as KnowledgeScope,

    scopeRef: event.supplierId,

    subjectKey: event.supplierId,

    attribute: "delivered",

    valueJson: {

      claim: "DELIVERED",

      supplierId: event.supplierId,

      deliveredAt: new Date().toISOString(),

      sourceEnquiryId: event.enquiryId,

    },

    confidence: 0.9,

    evidenceJson: [

      {

        source: "delivery_proved",

        evidence: {

          supplierId: event.supplierId,

          sourceEnquiryId: event.enquiryId,

          eventId: event.id,

        },

      },

    ],

    sourceEventId: event.id,

    sourceEnquiryId: event.enquiryId,

    createdByLabel: event.actorLabel ?? "system",

  });

  return true;

}

// ─── Business preference updated ──────────────────────────────────────────────

function asText(value: unknown): string | null {

  return typeof value === "string" && value.trim() !== "" ? value : null;

}

function preferenceScope(value: unknown): KnowledgeScope {

  return KNOWLEDGE_SCOPES.includes(value as KnowledgeScope) ? (value as KnowledgeScope) : "TENANT";

}

async function applyPreferenceUpdated(event: RuleEvent): Promise<boolean> {

  // A preference update is recorded as a business preference. Preferences are

  // *documented* knowledge, not a behaviour inference — the owner explicitly

  // set them, so they are authoritative within their scope.

  await upsertKnowledgeRecord({

    kind: "BUSINESS_PREFERENCE" as KnowledgeKind,

    status: "VERIFIED" as KnowledgeStatus,

    scope: preferenceScope(event.payloadJson.scope),

    scopeRef: asText(event.payloadJson.scopeRef),

    subjectKey: asText(event.payloadJson.subjectKey) ?? "preference",

    attribute: asText(event.payloadJson.attribute),

    valueJson: event.payloadJson,

    confidence: 0.9,

    evidenceJson: [

      {

        source: "preference_updated",

        evidence: {

          eventId: event.id,

          sourceEnquiryId: event.enquiryId,

        },

      },

    ],

    sourceEventId: event.id,

    sourceEnquiryId: event.enquiryId,

    createdByLabel: event.actorLabel ?? "owner",

  });

  return true;

}
