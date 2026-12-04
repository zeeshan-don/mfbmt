import { db } from "@/lib/db";
import {
  markLearningEventProcessed,
  markLearningEventFailed,
} from "./events";
import { upsertKnowledgeRecord } from "./knowledge";
import { runWithTenant } from "@/lib/tenant";
import { KNOWLEDGE_SCOPE as KNOWLEDGE_SCOPES } from "./types";
import type { KnowledgeKind, KnowledgeScope, KnowledgeStatus } from "./types";
import type { LearningEvent } from "@prisma/client";

/**
 * Materialise learning from one recorded event. This is the deterministic core
 * of the learning engine. It must never promote an AI guess into a verified
 * business fact, and it must never overwrite historical evidence — confusions
 * create a new, versioned record instead.
 *
 * It is intentionally narrow: each rule only ever reads the single event and
 * existing structural records (enquiry items, supplier offers, orders). No
 * large retrieval, no LLM.
 */
export async function processLearningEvent(
  eventId: string,
  opts: {
    organizationId: string;
    tenantId: string;
  },
): Promise<"processed" | "skipped" | "failed"> {
  return runWithTenant({ organizationId: opts.organizationId, source: "internal" }, async () => {
    const existing = await db.learningEvent.findUnique({ where: { id: eventId } });
    if (!existing) return "skipped";
    if (existing.status !== "RECORDED") {
      // Idempotent: a retry after processing does not re-materialise.
      return "skipped";
    }

    try {
      // The payload is stored as JSON text; rules work on the parsed object.
      await runRules({ ...existing, payloadJson: parsePayloadJson(existing.payloadJson) });
      await markLearningEventProcessed(eventId);
      return "processed";
    } catch (err) {
      // A learning failure must never break the commercial flow that produced
      // the event; it is recorded on the event row for later inspection.
      await markLearningEventFailed(eventId, err instanceof Error ? err.message : String(err));
      return "failed";
    }
  });
}

/** One event as the rules see it: persisted fields plus the parsed payload. */
type RuleEvent = Omit<LearningEvent, "payloadJson"> & {
  payloadJson: Record<string, unknown>;
};

function parsePayloadJson(raw: string | null): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

async function runRules(event: RuleEvent) {
  switch (event.type) {
    case "PRODUCT_CORRECTED":
      await applyProductCorrection(event);
      break;
    case "SUPPLIER_DISCOVERED":
      await applySupplierDiscovered(event);
      break;
    case "SUPPLIER_QUOTED":
      await applySupplierQuoted(event);
      break;
    case "SUPPLIER_SELECTED":
      await applySupplierSelected(event);
      break;
    case "SUPPLIER_REJECTED":
      await applySupplierRejected(event);
      break;
    case "DELIVERY_PROVED":
      await applyDeliveryProved(event);
      break;
    case "BUSINESS_PREFERENCE_UPDATED":
      await applyPreferenceUpdated(event);
      break;
    default:
      // Most event types are recorded for audit and the learning dashboard,
      // but do not yet have a deterministic rule. Future enquiries still
      // benefit from the durable event record and from retrieval of the
      // categories that already have rules.
      break;
  }
}

// ─── Product correction ───────────────────────────────────────────────────────

async function applyProductCorrection(event: RuleEvent) {
  const itemId = event.enquiryItemId;
  if (!itemId) return;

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
  if (!item) return;

  const payload = event.payloadJson ?? {};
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
  }

  // Specification correction: the value the owner supplied replaces the value
  // that was recognised earlier. The earlier value is kept as the original.
  //
  // Because the event is written in the same transaction as the corrected row,
  // the stored item already holds the *new* value. The before-state therefore
  // comes from the payload (`oldMaterial`, `oldGrade`, …) and only falls back to
  // the stored value when the caller did not supply one.
  const fields = ["material", "grade", "standard", "size", "brand"] as const;
  for (const field of fields) {
    const corrected = payload[field];
    if (typeof corrected !== "string" || corrected.trim() === "") continue;

    const previous = payload[`old${capitalise(field)}`];
    const before: string | null =
      typeof previous === "string" ? previous : ((item[field] as string | null) ?? null);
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
  }
}

function capitalise(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

// ─── Supplier discovery ───────────────────────────────────────────────────────

async function applySupplierDiscovered(event: RuleEvent) {
  if (!event.supplierId) return;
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
}

// ─── Supplier quoted ──────────────────────────────────────────────────────────

async function applySupplierQuoted(event: RuleEvent) {
  if (!event.supplierId) return;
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
}

// ─── Supplier selected / rejected ─────────────────────────────────────────────

async function applySupplierSelected(event: RuleEvent) {
  if (!event.supplierId) return;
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
}

async function applySupplierRejected(event: RuleEvent) {
  if (!event.supplierId) return;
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
}

// ─── Delivery proved ──────────────────────────────────────────────────────────

async function applyDeliveryProved(event: RuleEvent) {
  if (!event.supplierId) return;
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
}

// ─── Business preference updated ──────────────────────────────────────────────

function asText(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value : null;
}

function preferenceScope(value: unknown): KnowledgeScope {
  return KNOWLEDGE_SCOPES.includes(value as KnowledgeScope) ? (value as KnowledgeScope) : "TENANT";
}

async function applyPreferenceUpdated(event: RuleEvent) {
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
}
