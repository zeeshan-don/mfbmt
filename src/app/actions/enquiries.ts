"use server";

import { revalidateOrgPath } from "@/lib/revalidate";
import { redirect } from "next/navigation";
import { db } from "@/lib/db";
import { authorize, authorizeOwner } from "@/lib/auth";
import { writeAudit } from "@/lib/audit";
import { updateEnquiryItemValues, parseQuantityInput } from "@/lib/workflow/itemEdit";
import { applyInventoryCheck } from "@/lib/inventory/check";
import { enqueueJob } from "@/lib/workflow/jobs";
import { JOB_TYPES } from "@/lib/constants";
import { extractEnquiryById } from "@/lib/workflow/enquiry";
import { createQuotationDraft } from "@/lib/workflow/quotations";
import { markAttachmentPageUnreadable } from "@/lib/intake/documentReview";
import { stringifyJson } from "@/lib/json";
import {
  evaluateFastenerReadiness,
  confirmedFieldsFromInput,
  suggestFastenerValues,
  canQuoteFastener,
  withConfirmedFields,
  type SpecFieldKey,
} from "@/lib/fasteners/requirements";
import {
  missingFastenerFields,
  parseFastenerSpec,
  parseFastenerSpecJson,
  type FastenerType,
} from "@/lib/fasteners/spec";

function str(value: FormDataEntryValue | null): string | null {
  const text = String(value ?? "").trim();
  return text.length > 0 ? text : null;
}

function optionalNumber(value: FormDataEntryValue | null): number | null {
  const text = str(value);
  if (!text) return null;
  const parsed = Number(text.replace(/,/g, ""));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

export async function updateItemAction(formData: FormData) {
  const user = await authorize("enquiries.review");
  if (!user) redirect("/login");

  const itemId = String(formData.get("itemId") ?? "");
  const enquiryId = String(formData.get("enquiryId") ?? "");
  if (!itemId || !enquiryId) redirect(`/enquiries/${enquiryId}?error=Missing+product+line`);

  const rawQuantity = String(formData.get("quantity") ?? "");
  const parsed = parseQuantityInput(rawQuantity);
  // Category-specific OGS attributes are submitted as industrial_<attribute>.
  const industrialAttributes = Object.fromEntries(
    [...formData.entries()]
      .filter(([key, value]) => key.startsWith("industrial_") && typeof value === "string")
      .map(([key, value]) => [key.slice("industrial_".length), String(value).trim() || null]),
  );

  try {
    await updateEnquiryItemValues({
      itemId,
      values: {
        description: str(formData.get("description")) ?? undefined,
        quantity: parsed.quantity,
        unit: str(formData.get("unit")) ?? undefined,
        category: str(formData.get("category")),
        brand: str(formData.get("brand")),
        size: str(formData.get("size")),
        material: str(formData.get("material")),
        grade: str(formData.get("grade")),
        pressureRating: str(formData.get("pressureRating")),
        schedule: str(formData.get("schedule")),
        standard: str(formData.get("standard")),
        fastenerSpec: str(formData.get("fastenerType")) || optionalNumber(formData.get("pitchMm")) || optionalNumber(formData.get("lengthMm"))
          ? {
              type: (str(formData.get("fastenerType")) as never) ?? undefined,
              diameter: str(formData.get("fastenerDiameter")) ?? undefined,
              threadSeries: (str(formData.get("threadSeries")) as never) ?? undefined,
              pitchMm: optionalNumber(formData.get("pitchMm")) ?? undefined,
              lengthMm: optionalNumber(formData.get("lengthMm")) ?? undefined,
              propertyClass: str(formData.get("propertyClass")) ?? undefined,
              finish: (str(formData.get("finish")) as never) ?? undefined,
            }
          : undefined,
        industrialAttributes: Object.keys(industrialAttributes).length > 0 ? industrialAttributes : undefined,
      },
      confirm: str(formData.get("confirm")) === "1",
    });
    await applyInventoryCheck(itemId);
    await writeAudit({
      actorId: user.id,
      actorLabel: user.name,
      action: "enquiry_item.updated",
      entityType: "EnquiryItem",
      entityId: itemId,
      meta: { enquiryId },
    });
  } catch (error) {
    redirect(`/enquiries/${enquiryId}?error=${encodeURIComponent(error instanceof Error ? error.message : "Could not save")}`);
  }
  revalidateOrgPath(user.organizationId, `/enquiries/${enquiryId}`);
  redirect(`/enquiries/${enquiryId}?saved=1`);
}

const CONFIRMABLE_FIELDS: SpecFieldKey[] = [
  "type",
  "diameter",
  "threadSeries",
  "lengthMm",
  "pitchMm",
  "material",
  "propertyClass",
  "finish",
  "standard",
];

/**
 * Records an explicit customer confirmation (taken by our team) or a correction
 * of a fastener line. A suggestion only becomes a value when a person accepts it
 * here, and the original extracted value is preserved in the provenance history.
 */
export async function confirmFastenerAction(formData: FormData) {
  const user = await authorize("enquiries.review");
  if (!user) redirect("/login");
  const itemId = String(formData.get("itemId") ?? "");
  const enquiryId = String(formData.get("enquiryId") ?? "");
  if (!itemId || !enquiryId) redirect(`/enquiries/${enquiryId}?error=Missing+product+line`);

  const item = await db.enquiryItem.findUnique({ where: { id: itemId } });
  if (!item) redirect(`/enquiries/${enquiryId}?error=Product+line+not+found`);

  const existing = parseFastenerSpecJson(item.fastenerSpecJson);
  const base =
    existing ??
    parseFastenerSpec({
      description: item.description,
      size: item.size,
      material: item.material,
      grade: item.grade,
      standard: item.standard,
    });

  const rawType = str(formData.get("fastenerType"));
  const type = (rawType as FastenerType | null) ?? base.type;
  const fields = confirmedFieldsFromInput(
    {
      type,
      diameter: formData.get("fastenerDiameter"),
      threadSeries: formData.get("threadSeries"),
      pitchMm: formData.get("pitchMm"),
      lengthMm: formData.get("lengthMm"),
      material: formData.get("material"),
      propertyClass: formData.get("propertyClass"),
      finish: formData.get("finish"),
      standard: formData.get("standard"),
    },
    type,
  );

  // An accepted suggestion is re-derived on the server. A posted value is never
  // trusted, so a suggestion cannot be smuggled in as a confirmed value.
  const acceptFields = formData
    .getAll("acceptField")
    .map((value) => String(value))
    .filter((value): value is SpecFieldKey => CONFIRMABLE_FIELDS.includes(value as SpecFieldKey));
  const acceptedSuggestions: SpecFieldKey[] = [];
  if (acceptFields.length > 0) {
    const suggestions = suggestFastenerValues({ ...base, ...fields, type });
    for (const field of acceptFields) {
      const suggestion = suggestions.find((entry) => entry.field === field);
      if (!suggestion) continue;
      const key = suggestion.field;
      if (key === "pitchMm") {
        (fields as Record<string, unknown>)[key] = Number(suggestion.value.replace(/[^\d.]/g, ""));
      } else {
        (fields as Record<string, unknown>)[key] = suggestion.value;
      }
      acceptedSuggestions.push(key);
    }
  }

  const explicitConfirmation =
    String(formData.get("customerConfirmed") ?? "") === "1" || acceptedSuggestions.length > 0;
  if (Object.keys(fields).length === 0) {
    redirect(`/enquiries/${enquiryId}?error=Nothing+was+confirmed`);
  }
  // A confirmation box is never pre-ticked. This refuses a silent confirmation
  // submitted without the customer's or owner's explicit action.
  if (!explicitConfirmation) {
    redirect(
      `/enquiries/${enquiryId}?error=${encodeURIComponent("Tick the confirmation box to record a customer confirmation, or use a suggestion.")}`,
    );
  }

  const next = withConfirmedFields({
    spec: base,
    fields,
    actor: { id: user.id, name: user.name },
    source: "CUSTOMER",
    acceptedSuggestions,
  });
  const readiness = evaluateFastenerReadiness(next);
  const missing = missingFastenerFields(next);
  const confirmedAt = new Date();

  await db.enquiryItem.update({
    where: { id: item.id },
    data: {
      description: str(formData.get("description")) ?? item.description,
      quantity: optionalNumber(formData.get("quantity")) ?? item.quantity,
      material: next.material ?? null,
      grade: next.propertyClass ?? null,
      fastenerSpecJson: stringifyJson(next),
      fastenerType: next.type ?? null,
      diameter: next.diameter ?? null,
      threadSeries: next.threadSeries ?? null,
      pitchMm: next.pitchMm ?? null,
      lengthMm: next.lengthMm ?? null,
      propertyClass: next.propertyClass ?? null,
      finish: next.finish ?? null,
      missingFields: stringifyJson(missing),
      clarificationQuestion:
        readiness.level === "READY_FOR_RFQ"
          ? null
          : readiness.quoteMissing.length > 0
            ? `Before a comparable quotation: please confirm ${readiness.quoteMissing.map((field) => field.label.toLowerCase()).join(", ")}.`
            : `The supplier can quote provisionally. Please confirm ${readiness.purchaseMissing.map((field) => field.label.toLowerCase()).join(", ")} before an order is placed.`,
      reviewStatus: readiness.level === "READY_FOR_RFQ" ? "CONFIRMED" : "NEEDS_CLARIFICATION",
      specSource: "MANUAL",
      specConfirmedAt: confirmedAt,
    },
  });
  await applyInventoryCheck(item.id);
  await writeAudit({
    actorId: user.id,
    actorLabel: user.name,
    action: "enquiry_item.spec_confirmed",
    entityType: "EnquiryItem",
    entityId: item.id,
    meta: {
      enquiryId,
      level: readiness.level,
      confirmedFields: Object.keys(fields),
      acceptedSuggestions,
      stillMissing: missing,
    },
  });
  revalidateOrgPath(user.organizationId, `/enquiries/${enquiryId}`);
  redirect(`/enquiries/${enquiryId}?spec=confirmed`);
}

export async function recheckStockAction(formData: FormData) {
  const user = await authorize("enquiries.review");
  if (!user) redirect("/login");
  const enquiryId = String(formData.get("enquiryId") ?? "");
  const items = await db.enquiryItem.findMany({ where: { enquiryId } });
  for (const item of items) await applyInventoryCheck(item.id);
  await writeAudit({
    actorId: user.id,
    actorLabel: user.name,
    action: "inventory.recheck",
    entityType: "Enquiry",
    entityId: enquiryId,
  });
  revalidateOrgPath(user.organizationId, `/enquiries/${enquiryId}`);
  redirect(`/enquiries/${enquiryId}?stock=checked`);
}

export async function runSourcingAction(formData: FormData) {
  const user = await authorize("enquiries.review");
  if (!user) redirect("/login");
  const itemId = String(formData.get("itemId") ?? "");
  const enquiryId = String(formData.get("enquiryId") ?? "");
  const item = await db.enquiryItem.findUnique({ where: { id: itemId } });
  if (!item) redirect(`/enquiries/${enquiryId}?error=Product+line+not+found`);
  if (item.quantityToSource <= 0) {
    redirect(`/enquiries/${enquiryId}?error=This+product+is+covered+by+stock`);
  }
  const requestedSpec = parseFastenerSpecJson(item.fastenerSpecJson);
  if (requestedSpec && !canQuoteFastener(requestedSpec)) {
    redirect(
      `/enquiries/${enquiryId}?error=${encodeURIComponent("Confirm the size and thread before a supplier can quote a comparable part.")}`,
    );
  }
  await enqueueJob({
    type: JOB_TYPES.RUN_SOURCING,
    payload: { enquiryItemId: itemId },
    idempotencyKey: `sourcing:${itemId}:manual:${Date.now()}`,
  });
  await db.enquiryItem.update({ where: { id: itemId }, data: { sourcingStatus: "QUEUED" } });
  await writeAudit({
    actorId: user.id,
    actorLabel: user.name,
    action: "sourcing.requested",
    entityType: "EnquiryItem",
    entityId: itemId,
  });
  revalidateOrgPath(user.organizationId, `/enquiries/${enquiryId}`);
  redirect(`/enquiries/${enquiryId}?queued=1`);
}

export async function retryExtractionAction(formData: FormData) {
  const user = await authorize("enquiries.review");
  if (!user) redirect("/login");
  const enquiryId = String(formData.get("enquiryId") ?? "");
  await db.enquiry.update({
    where: { id: enquiryId },
    data: { status: "EXTRACTING", requiresReview: false, reviewReason: null },
  });
  await extractEnquiryById(enquiryId, { forceDocumentProcessing: true });
  revalidateOrgPath(user.organizationId, `/enquiries/${enquiryId}`);
  redirect(`/enquiries/${enquiryId}?saved=1`);
}

export async function reprocessEnquiryDocumentsAction(formData: FormData) {
  const user = await authorize("enquiries.review");
  if (!user) redirect("/login");
  const enquiryId = String(formData.get("enquiryId") ?? "");
  if (!enquiryId) redirect("/enquiries?error=Missing+request");
  const mode = String(formData.get("mode") ?? "retry") === "vision" ? "vision" : "retry";
  await enqueueJob({
    type: JOB_TYPES.REPROCESS_DOCUMENTS,
    payload: { enquiryId, mode },
    idempotencyKey: `reprocess-documents:${enquiryId}:${Date.now()}`,
  });
  await writeAudit({
    actorId: user.id,
    actorLabel: user.name,
    action: "documents.reprocess_requested",
    entityType: "Enquiry",
    entityId: enquiryId,
    meta: { mode },
  });
  revalidateOrgPath(user.organizationId, `/enquiries/${enquiryId}`);
  redirect(`/enquiries/${enquiryId}?saved=1`);
}

export async function markDocumentPageUnreadableAction(formData: FormData) {
  const user = await authorize("enquiries.review");
  if (!user) redirect("/login");
  const enquiryId = String(formData.get("enquiryId") ?? "");
  const attachmentId = String(formData.get("attachmentId") ?? "");
  const page = Number(formData.get("page") ?? 0);
  try {
    await markAttachmentPageUnreadable({ attachmentId, page, actorId: user.id, actorLabel: user.name });
  } catch (error) {
    redirect(`/enquiries/${enquiryId}?error=${encodeURIComponent(error instanceof Error ? error.message : "Could not mark the page")}`);
  }
  revalidateOrgPath(user.organizationId, `/enquiries/${enquiryId}`);
  redirect(`/enquiries/${enquiryId}?saved=1`);
}

export async function markAsRfqAction(formData: FormData) {
  const user = await authorize("enquiries.review");
  if (!user) redirect("/login");
  const enquiryId = String(formData.get("enquiryId") ?? "");
  await db.enquiry.update({
    where: { id: enquiryId },
    data: {
      classification: "RFQ",
      classificationConfidence: 1,
      status: "EXTRACTING",
      requiresReview: false,
      reviewReason: null,
    },
  });
  const message = await db.message.findUnique({ where: { enquiryId } });
  if (message) {
    await db.message.update({
      where: { id: message.id },
      data: { processingStatus: "PROCESSING", classification: "RFQ", classificationConfidence: 1 },
    });
  }
  await extractEnquiryById(enquiryId);
  await writeAudit({
    actorId: user.id,
    actorLabel: user.name,
    action: "enquiry.marked_rfq",
    entityType: "Enquiry",
    entityId: enquiryId,
  });
  revalidateOrgPath(user.organizationId, `/enquiries/${enquiryId}`);
  redirect(`/enquiries/${enquiryId}?saved=1`);
}

export async function closeEnquiryAction(formData: FormData) {
  const user = await authorizeOwner();
  if (!user) redirect("/login");
  const enquiryId = String(formData.get("enquiryId") ?? "");
  const status = String(formData.get("status") ?? "CLOSED");
  await db.enquiry.update({
    where: { id: enquiryId },
    data: { status, requiresReview: false },
  });
  await writeAudit({
    actorId: user.id,
    actorLabel: user.name,
    action: "enquiry.status_changed",
    entityType: "Enquiry",
    entityId: enquiryId,
    meta: { status },
  });
  revalidateOrgPath(user.organizationId, `/enquiries/${enquiryId}`);
  redirect(`/enquiries/${enquiryId}?saved=1`);
}

export async function buildQuotationAction(formData: FormData) {
  const user = await authorizeOwner();
  if (!user) redirect("/login");
  const enquiryId = String(formData.get("enquiryId") ?? "");
  const result = await createQuotationDraft({ enquiryId, userId: user.id, actorLabel: user.name });
  revalidateOrgPath(user.organizationId, `/enquiries/${enquiryId}`);
  if (!result.ok) redirect(`/enquiries/${enquiryId}?error=${encodeURIComponent(result.error)}`);
  redirect(`/quotations/${result.quotationId}`);
}
