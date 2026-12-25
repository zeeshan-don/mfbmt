import { db } from "../db";
import { stringifyJson, parseJson } from "../json";
import { finalizeItems } from "../ai/extract";
import { inferCategoryFromDescription } from "../catalog/categories";
import { recordLearningEvent, productCorrectionEventPayload } from "../learning";
import { procurementQuantity, procurementUnit } from "../catalog/procurementUnits";
import { procurementSummary, activeProcurementLines } from "./procurementReadiness";
import {
  industrialClarificationQuestion,
  industrialSpecFromFields,
  parseIndustrialSpecJson,
} from "../catalog/industrialSpec";
import {
  isFastenerCategory,
  normalizeFinishValue,
  normalizeThreadSeriesValue,
  parseFastenerSpec,
  parseFastenerSpecJson,
  type FastenerSpec,
} from "../fasteners/spec";

import type { Prisma } from "@prisma/client";
import { passiveProductReadyReason, passiveProductReviewReason, passiveWhatsAppFirstContactReason } from "./passiveProductRouting";

const editedProductReviewReason = "Product lines were edited after Argus read the original request. The earlier automatic review status no longer applies.";

// Keep the original extraction snapshot for audit. The marker is only current
// while both its matching status and the engine-issued reason still apply.
// Change only that reason, never an independently raised fault or approval.
async function invalidateEditedProductRouting(tx: Prisma.TransactionClient, enquiryId: string) {
  await tx.enquiry.updateMany({
    where: { id: enquiryId, reviewReason: { in: [passiveProductReviewReason, passiveProductReadyReason, passiveWhatsAppFirstContactReason] } },
    data: { reviewReason: editedProductReviewReason },
  });
}

/** Atomic companion for manual fastener field edits from the product screens. */
export async function updateManualItemFields(args: { where: { id: string }; data: Prisma.EnquiryItemUpdateInput }) {
  return db.$transaction(async (tx) => {
    const updated = await tx.enquiryItem.update(args);
    await invalidateEditedProductRouting(tx, updated.enquiryId);
    return updated;
  });
}

/**
 * Applies an owner correction to a product line and recomputes what is still
 * missing. The original extraction snapshot is never overwritten.
 */
export async function updateEnquiryItemValues(input: {
  itemId: string;
  values: {
    description?: string;
    quantity?: number | null;
    unit?: string;
    category?: string | null;
    brand?: string | null;
    size?: string | null;
    material?: string | null;
    grade?: string | null;
    pressureRating?: string | null;
    schedule?: string | null;
    standard?: string | null;
    /** Explicit structured fastener values entered/corrected by the owner. */
    fastenerSpec?: Partial<FastenerSpec> | null;
    /** Owner-entered OGS industrial attributes, keyed by schema attribute. */
    industrialAttributes?: Record<string, string | null> | null;
  };
  /** Set when the owner has reviewed and confirmed the line. */
  confirm?: boolean;
}) {
  const existing = await db.enquiryItem.findUnique({ where: { id: input.itemId } });
  if (!existing || existing.retiredAt || existing.reviewStatus === "REJECTED") throw new Error("Product line not found");

  const merged = {
    description: (input.values.description ?? existing.description).trim(),
    quantity: input.values.quantity !== undefined ? input.values.quantity : existing.quantity,
    unit: procurementUnit(input.values.unit ?? existing.unit),
    category:
      input.values.category ?? existing.category ?? inferCategoryFromDescription(existing.description)?.name ?? null,
    brand: input.values.brand !== undefined ? input.values.brand : existing.brand,
    size: input.values.size !== undefined ? input.values.size : existing.size,
    material: input.values.material !== undefined ? input.values.material : existing.material,
    grade: input.values.grade !== undefined ? input.values.grade : existing.grade,
    pressureRating:
      input.values.pressureRating !== undefined ? input.values.pressureRating : existing.pressureRating,
    schedule: input.values.schedule !== undefined ? input.values.schedule : existing.schedule,
    standard: input.values.standard !== undefined ? input.values.standard : existing.standard,
    missingFields: [] as string[],
    confidence: parseJson<Record<string, number>>(existing.confidence, {}),
    sourceRef: existing.sourceRef,
    fastenerSpec:
      parseFastenerSpecJson(existing.fastenerSpecJson) ??
      (isFastenerCategory(existing.category)
        ? parseFastenerSpec({
            description: (input.values.description ?? existing.description).trim(),
            size: input.values.size !== undefined ? input.values.size : existing.size,
            material: input.values.material !== undefined ? input.values.material : existing.material,
            grade: input.values.grade !== undefined ? input.values.grade : existing.grade,
            standard: input.values.standard !== undefined ? input.values.standard : existing.standard,
          })
        : null),
  };

  // An owner correction is authoritative for the fields supplied; unfilled fields
  // keep the structured values the line already had.

  if (input.values.fastenerSpec) {
    const parsed = parseFastenerSpec({
      description: merged.description,
      size: merged.size,
      material: merged.material,
      grade: merged.grade,
      standard: merged.standard,
    });
    const supplied = Object.fromEntries(
      Object.entries(input.values.fastenerSpec).filter(([, value]) => value != null && value !== ""),
    ) as Partial<FastenerSpec>;
    if (supplied.finish) supplied.finish = normalizeFinishValue(supplied.finish) as never;
    if (supplied.threadSeries) supplied.threadSeries = normalizeThreadSeriesValue(supplied.threadSeries) as never;
    merged.fastenerSpec = { ...(merged.fastenerSpec ?? parsed), ...supplied, version: parsed.version };
  } else if (merged.fastenerSpec && !existing.fastenerSpecJson) {
    // A correction to description/size/material can complete a fastener line.
    merged.fastenerSpec = parseFastenerSpec({
      description: merged.description,
      size: merged.size,
      material: merged.material,
      grade: merged.grade,
      standard: merged.standard,
    });
  }

  const [finalized] = finalizeItems([{ ...merged, fastenerSpec: merged.fastenerSpec ?? undefined }], { strictUnits: true, industrial: Boolean(existing.industrialSpecJson) });
  const missing = [...(finalized?.missingFields ?? [])];
  const spec = finalized?.fastenerSpec ?? merged.fastenerSpec ?? null;

  // OGS lines keep their versioned industrial specification through owner
  // corrections. Only stated values are recorded; clearing a field makes it
  // missing again instead of silently retaining a stale value.
  const existingIndustrial = parseIndustrialSpecJson(existing.industrialSpecJson);
  let industrialSpec = existingIndustrial;
  if (existingIndustrial) {
    // Distinguish "not supplied" from "explicitly cleared". A form field that
    // is present but blank is an intentional deletion, never an omission.
    const suppliedIndustrial = input.values.industrialAttributes ?? {};
    const clearedIndustrial = new Set<string>();
    for (const [key, value] of Object.entries(suppliedIndustrial)) {
      if (value == null || (typeof value === "string" && value.trim() === "")) {
        clearedIndustrial.add(key);
      }
    }
    // Generic fields that were explicitly cleared must also drop their
    // industrial counterparts instead of being re-derived from the description.
    if (input.values.size === null) {
      clearedIndustrial.add("size");
      clearedIndustrial.add("nominalSize");
    }
    if (input.values.material === null) {
      clearedIndustrial.add("material");
      clearedIndustrial.add("bodyMaterial");
    }
    if (input.values.grade === null) clearedIndustrial.add("grade");
    if (input.values.pressureRating === null) {
      clearedIndustrial.add("pressureRating");
      clearedIndustrial.add("pressureClass");
    }
    if (input.values.schedule === null) clearedIndustrial.add("schedule");
    if (input.values.standard === null) clearedIndustrial.add("standard");
    if (input.values.brand === null) {
      clearedIndustrial.add("brand");
      clearedIndustrial.add("manufacturer");
    }

    const mergedIndustrialAttrs: Record<string, string> = { ...existingIndustrial.attributes };
    for (const [key, value] of Object.entries(suppliedIndustrial)) {
      if (value == null || (typeof value === "string" && value.trim() === "")) {
        delete mergedIndustrialAttrs[key];
      } else {
        mergedIndustrialAttrs[key] = String(value).trim();
      }
    }
    for (const key of clearedIndustrial) delete mergedIndustrialAttrs[key];

    industrialSpec = industrialSpecFromFields(
      existingIndustrial.category,
      {
        description: merged.description,
        size: merged.size,
        material: merged.material,
        grade: merged.grade,
        pressureRating: merged.pressureRating,
        schedule: merged.schedule,
        standard: merged.standard,
        brand: merged.brand,
        quantity: merged.quantity,
        unit: merged.unit,
        otherSpecs: mergedIndustrialAttrs,
        explicitlyCleared: clearedIndustrial,
      },
      { source: "MANUAL" },
    );
    for (const label of industrialSpec?.missingRequired ?? []) {
      if (!missing.some((entry) => entry.toLowerCase() === label.toLowerCase())) missing.push(label);
    }
  }

  // A row-level approval clears the human-review flag but keeps the original
  // flag history in extractedJson as evidence of what was checked.
  const extracted = parseJson<Record<string, unknown>>(existing.extractedJson ?? "{}", {});
  const existingRowReview = extracted.rowReview as Record<string, unknown> | undefined;
  // Only rows that carry a review flag need their snapshot touched; ordinary
  // line corrections must leave the original extraction exactly as it was.
  const nextExtractedJson =
    input.confirm && existingRowReview
      ? stringifyJson({ ...extracted, rowReview: { ...existingRowReview, reviewed: true } })
      : null;

  const { updated } = await db.$transaction(async (tx) => {
    const updated = await tx.enquiryItem.update({
    where: { id: existing.id },
    data: {
      ...(nextExtractedJson ? { extractedJson: nextExtractedJson } : {}),
      description: merged.description,
      quantity: merged.quantity,
      unit: merged.unit,
      category: merged.category,
      brand: merged.brand,
      size: finalized?.size ?? merged.size,
      material: finalized?.material ?? merged.material,
      grade: finalized?.grade ?? merged.grade,
      pressureRating: finalized?.pressureRating ?? merged.pressureRating,
      schedule: finalized?.schedule ?? merged.schedule,
      standard: finalized?.standard ?? merged.standard,
      missingFields: stringifyJson(missing),
      clarificationQuestion:
        industrialSpec && missing.length > 0
          ? industrialClarificationQuestion(industrialSpec, merged.description) ?? finalized?.clarificationQuestion ?? null
          : finalized?.clarificationQuestion ?? null,
      reviewStatus: missing.length > 0 ? "NEEDS_CLARIFICATION" : "CONFIRMED",
      industrialSpecJson: industrialSpec ? stringifyJson(industrialSpec) : null,
      fastenerSpecJson: spec ? stringifyJson(spec) : null,
      fastenerType: spec?.type ?? null,
      diameter: spec?.diameter ?? null,
      threadSeries: spec?.threadSeries ?? null,
      pitchMm: spec?.pitchMm ?? null,
      lengthMm: spec?.lengthMm ?? null,
      propertyClass: spec?.propertyClass ?? null,
      finish: spec?.finish ?? null,
      specSource:
        input.values.fastenerSpec || input.values.industrialAttributes || input.confirm
          ? "MANUAL"
          : existing.specSource,
      specConfirmedAt: input.confirm ? new Date() : existing.specConfirmedAt,
    },
    });

    // Durable outbox: the learning event is written in the *same transaction* as
    // the corrected line. A crash after commit can no longer lose the event, and
    // a learning failure can never roll the owner's correction back.
    const correctionPayload = productCorrectionEventPayload(
      {
        description: existing.description,
        material: existing.material,
        grade: existing.grade,
        standard: existing.standard,
        size: existing.size,
        brand: existing.brand,
      },
      {
        description: updated.description,
        material: updated.material,
        grade: updated.grade,
        standard: updated.standard,
        size: updated.size,
        brand: updated.brand,
      },
    );
    // Written in the same transaction, without a swallowed error: if the event
    // cannot be persisted, the correction does not commit. The consumer runs
    // asynchronously, so a worker outage still never blocks the owner.
    await recordLearningEvent(
      {
        type: "PRODUCT_CORRECTED",
        organizationId: existing.organizationId,
        sourceEnquiryId: existing.enquiryId,
        sourceEnquiryItemId: existing.id,
        actorLabel: "owner",
        // Different corrections to the same line are distinct events; an exact
        // replay of the same correction is deduplicated.
        refs: [JSON.stringify(correctionPayload)],
        payloadJson: correctionPayload,
      },
      tx,
    );

    const lines = await tx.enquiryItem.findMany({ where: { enquiryId: existing.enquiryId, ...activeProcurementLines } });
    const enquiry = await tx.enquiry.findUnique({ where: { id: existing.enquiryId } });
    const packet = parseJson<{ procurement?: { issues?: unknown[]; verification?: unknown[] } }>(enquiry?.extractedJson, {}).procurement;
    if (enquiry && packet && ["READY", "NEEDS_REVIEW"].includes(enquiry.status)) {
      const summary = procurementSummary(lines);
      const externalReview = Boolean(packet.issues?.length || packet.verification?.length || (enquiry.responseDeadline && enquiry.responseDeadline.getTime() + 86_400_000 < Date.now()));
      const needsReview = externalReview || !summary.total || summary.needsClarification > 0 || summary.needsReview > 0;
      await tx.enquiry.update({ where: { id: existing.enquiryId }, data: { status: needsReview ? "NEEDS_REVIEW" : "READY", requiresReview: needsReview,
        reviewReason: needsReview ? enquiry.reviewReason ?? "One or more product lines need clarification or source review." : null } });
    }
    await invalidateEditedProductRouting(tx, existing.enquiryId);
    return { updated };
  });

  return { item: updated, missing };
}

/** Converts a stored "quantity" field from the form, accepting "10 pcs" too. */
export function parseQuantityInput(raw: string): { quantity: number | null; unit: string | null } {
  return procurementQuantity(raw);
}
