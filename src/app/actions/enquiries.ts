"use server";

import { revalidateOrgPath } from "@/lib/revalidate";
import { redirect } from "next/navigation";
import { db } from "@/lib/db";
import { authorize, authorizeOwner } from "@/lib/auth";
import { writeAudit } from "@/lib/audit";
import { queueSupplierSearch } from "@/lib/workflow/queueSupplierSearch";
import { activeProcurementLines } from "@/lib/workflow/procurementReadiness";
import { updateEnquiryItemValues, updateManualItemFields, parseQuantityInput } from "@/lib/workflow/itemEdit";
import { applyInventoryCheck } from "@/lib/inventory/check";
import { extractEnquiryById } from "@/lib/workflow/enquiry";
import { createQuotationDraft } from "@/lib/workflow/quotations";
import { markAttachmentPageUnreadable } from "@/lib/intake/documentReview";
import { stringifyJson } from "@/lib/json";
import {
  evaluateFastenerReadiness,
  confirmedFieldsFromInput,
  suggestFastenerValues,
  withConfirmedFields,
  type SpecFieldKey,
} from "@/lib/fasteners/requirements";
import {
  parseFastenerSpec,
  parseFastenerSpecJson,
  type FastenerType,
  type FastenerSpec,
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

// --- Existing actions (updateItemAction, confirmFastenerAction, etc.) ---

export async function updateItemAction(formData: FormData) {
  const user = await authorize("enquiries.review");
  if (!user) redirect("/login");

  const itemId = String(formData.get("itemId") ?? "");
  const enquiryId = String(formData.get("enquiryId") ?? "");
  if (!itemId || !enquiryId) redirect(`/enquiries/${enquiryId}?tab=products&error=Missing+product+line`);

  const rawQuantity = String(formData.get("quantity") ?? "");
  const parsed = parseQuantityInput(rawQuantity);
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
        unit: formData.has("unit") ? String(formData.get("unit") ?? "") : parsed.unit ?? undefined,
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
    redirect(`/enquiries/${enquiryId}?tab=products&error=${encodeURIComponent(error instanceof Error ? error.message : "Could not save")}`);
  }

  revalidateOrgPath(user.organizationId, `/enquiries/${enquiryId}`);
  redirect(`/enquiries/${enquiryId}?tab=products&saved=1`);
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

export async function confirmFastenerAction(formData: FormData) {
  const user = await authorize("enquiries.review");
  if (!user) redirect("/login");
  const itemId = String(formData.get("itemId") ?? "");
  const enquiryId = String(formData.get("enquiryId") ?? "");
  if (!itemId || !enquiryId) redirect(`/enquiries/${enquiryId}?tab=products&error=Missing+product+line`);

  const item = await db.enquiryItem.findUnique({ where: { id: itemId } });
  if (!item) redirect(`/enquiries/${enquiryId}?tab=products&error=Product+line+not+found`);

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

  const customerConfirmed =
    String(formData.get("customerConfirmed") ?? "") === "1";
  if (Object.keys(fields).length === 0) {
    redirect(`/enquiries/${enquiryId}?tab=products&error=Nothing+was+confirmed`);
  }
  if (!customerConfirmed && acceptedSuggestions.length === 0) {
    redirect(
      `/enquiries/${enquiryId}?tab=products&error=${encodeURIComponent("Tick the confirmation box to record a customer confirmation, or use a suggestion.")}`,
    );
  }

  const source: "CUSTOMER" | "OWNER" = customerConfirmed ? "CUSTOMER" : "OWNER";

  const next = withConfirmedFields({
    spec: base,
    fields,
    actor: { id: user.id, name: user.name },
    source,
    acceptedSuggestions,
  });
  const readiness = evaluateFastenerReadiness(next);
  // Only quote-blocking fields change the review status. Material, property class
  // and finish stay clarification items and never block a provisional quotation.
  const missing = readiness.quoteMissing.map((field) => field.label);
  const confirmedAt = new Date();

  await updateManualItemFields({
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
      reviewStatus: missing.length > 0 ? "NEEDS_CLARIFICATION" : "CONFIRMED",
      specSource: customerConfirmed ? "MANUAL" : "OWNER",
      specConfirmedAt: confirmedAt,
    },
  });

  // Record per-field confirmation history for audit.
  for (const key of CONFIRMABLE_FIELDS) {
    const value = next[key as keyof FastenerSpec];
    if (value == null || String(value).trim() === "") continue;
    const previous = parseFastenerSpecJson(item.fastenerSpecJson);
    const prevValue = previous ? String(previous[key as keyof FastenerSpec] ?? "") : "";
    await db.specFieldHistory.create({
      data: {
        organizationId: item.organizationId,
        enquiryItemId: item.id,
        field: key,
        value: String(value),
        previousValue: prevValue,
        source,
        actorId: user.id,
        actorName: user.name,
        note: acceptedSuggestions.includes(key) ? "Accepted an MFBMT suggestion." : null,
      },
    });
  }

  await writeAudit({
    actorId: user.id,
    actorLabel: user.name,
    action: "enquiry_item.fastener_confirmed",
    entityType: "EnquiryItem",
    entityId: itemId,
    meta: { enquiryId, acceptedSuggestions, source },
  });

  revalidateOrgPath(user.organizationId, `/enquiries/${enquiryId}`);
  redirect(`/enquiries/${enquiryId}?tab=products&saved=1`);
}

// --- New: bulk acceptance of suggestions ---

/**
 * Accepts MFBMT's own suggestions for several selected lines at once. These are
 * proposals, never customer-confirmed facts, so every applied field is recorded
 * with its source and per-field history exactly like the single-line
 * "Use this value" action.
 */
export async function acceptSuggestionsAction(formData: FormData) {
  const user = await authorize("enquiries.review");
  if (!user) redirect("/login");

  const enquiryId = String(formData.get("enquiryId") ?? "");
  if (!enquiryId) redirect("/enquiries?error=Missing+enquiry");

  const itemIds = formData.getAll("itemId").map(String).filter(Boolean);
  if (itemIds.length === 0) redirect(`/enquiries/${enquiryId}?tab=products&error=No+lines+selected`);

  const enquiry = await db.enquiry.findUnique({
    where: { id: enquiryId },
    include: { items: { where: { id: { in: itemIds } } } },
  });
  if (!enquiry || enquiry.organizationId !== user.organizationId) {
    redirect(`/enquiries/${enquiryId}?tab=products&error=Not+found`);
  }

  let acceptedLines = 0;
  let appliedFields = 0;

  for (const item of enquiry.items) {
    const existing = parseFastenerSpecJson(item.fastenerSpecJson);
    const base = existing ?? parseFastenerSpec({ description: item.description });
    const type = base.type ?? (item.fastenerType as FastenerType | null);
    if (!type) continue;

    const suggestions = suggestFastenerValues({ ...base, type });
    if (suggestions.length === 0) continue;

    const fields: Partial<FastenerSpec> = {};
    for (const suggestion of suggestions) {
      (fields as Record<string, string | number>)[suggestion.field] =
        suggestion.field === "pitchMm" || suggestion.field === "lengthMm"
          ? Number(suggestion.value.replace(/[^\d.]/g, ""))
          : suggestion.value;
    }

    const next = withConfirmedFields({
      spec: base,
      fields,
      actor: { id: user.id, name: user.name },
      source: "OWNER",
      acceptedSuggestions: suggestions.map((suggestion) => suggestion.field),
    });
    const readiness = evaluateFastenerReadiness(next);

    await updateManualItemFields({
      where: { id: item.id },
      data: {
        material: next.material ?? null,
        grade: next.propertyClass ?? null,
        fastenerSpecJson: stringifyJson(next),
        fastenerType: next.type ?? null,
        diameter: next.diameter ?? null,
        threadSeries: next.threadSeries ?? null,
        pitchMm: next.pitchMm ?? null,
        lengthMm: next.lengthMm ?? null,
        reviewStatus: readiness.quoteMissing.length > 0 ? "NEEDS_CLARIFICATION" : "CONFIRMED",
        specSource: "OWNER",
        specConfirmedAt: new Date(),
      },
    });

    for (const suggestion of suggestions) {
      const value = next[suggestion.field as keyof FastenerSpec];
      if (value == null || String(value).trim() === "") continue;
      await db.specFieldHistory.create({
        data: {
          organizationId: item.organizationId,
          enquiryItemId: item.id,
          field: suggestion.field,
          value: String(value),
          previousValue: "",
          source: "OWNER",
          actorId: user.id,
          actorName: user.name,
          note: "Accepted an MFBMT suggestion in the bulk review grid.",
        },
      });
      appliedFields += 1;
    }

    acceptedLines += 1;
  }

  await writeAudit({
    actorId: user.id,
    actorLabel: user.name,
    action: "enquiry_item.bulk_suggestion_accepted",
    entityType: "Enquiry",
    entityId: enquiryId,
    meta: { enquiryId, selected: itemIds.length, acceptedLines, appliedFields },
  });

  revalidateOrgPath(user.organizationId, `/enquiries/${enquiryId}`);
  if (acceptedLines === 0) {
    redirect(
      `/enquiries/${enquiryId}?tab=products&error=${encodeURIComponent("No suggestions were available for the selected lines.")}`,
    );
  }
  redirect(`/enquiries/${enquiryId}?tab=products&saved=1`);
}

// --- New: bulk field update action ---

export async function bulkApplyAction(formData: FormData) {
  const user = await authorize("enquiries.review");
  if (!user) redirect("/login");

  const enquiryId = String(formData.get("enquiryId") ?? "");
  if (!enquiryId) redirect("/enquiries?error=Missing+enquiry");

  const itemIds = formData.getAll("itemId").map(String).filter(Boolean);
  if (itemIds.length === 0) redirect(`/enquiries/${enquiryId}?tab=products&error=No+lines+selected`);

  const field = String(formData.get("field") ?? "");
  if (!CONFIRMABLE_FIELDS.includes(field as SpecFieldKey)) {
    redirect(`/enquiries/${enquiryId}?tab=products&error=Invalid+field`);
  }

  const rawValue = String(formData.get("value") ?? "");
  if (!rawValue) redirect(`/enquiries/${enquiryId}?tab=products&error=No+value`);

  // Resolve the typed value.
  let value: string | number;
  if (field === "pitchMm" || field === "lengthMm") {
    const num = Number(rawValue.replace(/,/g, ""));
    if (!Number.isFinite(num)) redirect(`/enquiries/${enquiryId}?tab=products&error=Invalid+number`);
    value = num;
  } else {
    value = rawValue;
  }

  // Validate the enquiry belongs to the user's organization.
  const enquiry = await db.enquiry.findUnique({
    where: { id: enquiryId },
    include: { items: { where: { id: { in: itemIds } } } },
  });
  if (!enquiry || enquiry.organizationId !== user.organizationId) {
    redirect(`/enquiries/${enquiryId}?tab=products&error=Not+found`);
  }

  // Only the selected line IDs that belong to this enquiry.
  const validIds = new Set(enquiry.items.map((i) => i.id));

  const updated: string[] = [];
  const skipped: Array<{ id: string; reason: string }> = [];

  for (const itemId of itemIds) {
    if (!validIds.has(itemId)) {
      skipped.push({ id: itemId, reason: "Not part of this enquiry." });
      continue;
    }
    const item = await db.enquiryItem.findUnique({ where: { id: itemId } });
    if (!item) {
      skipped.push({ id: itemId, reason: "Line not found." });
      continue;
    }

    const existing = parseFastenerSpecJson(item.fastenerSpecJson);
    const base = existing ?? parseFastenerSpec({ description: item.description });

    // Check compatibility: the field must be relevant to the product type.
    const type = base.type ?? (item.fastenerType as FastenerType | null);
    const applicableFields = type ? ["material", "propertyClass", "finish", "threadSeries", "pitchMm", "lengthMm", "standard"] : [];
    if (!applicableFields.includes(field)) {
      skipped.push({ id: itemId, reason: `Field "${field}" is not applicable to this product type.` });
      continue;
    }

    // Never overwrite an existing confirmed value.
    const currentValue = base[field as keyof FastenerSpec];
    if (currentValue != null && String(currentValue).trim() !== "") {
      skipped.push({ id: itemId, reason: "Already has a confirmed value; not overwritten." });
      continue;
    }

    // Apply the value and record history.
    const fields: Partial<FastenerSpec> = {};
    (fields as Record<string, string | number>)[field] = value;
    const next = withConfirmedFields({
      spec: base,
      fields,
      actor: { id: user.id, name: user.name },
      source: "OWNER",
    });

    await updateManualItemFields({
      where: { id: item.id },
      data: {
        fastenerSpecJson: stringifyJson(next),
        material: next.material ?? null,
        grade: next.propertyClass ?? null,
        fastenerType: next.type ?? null,
        diameter: next.diameter ?? null,
        threadSeries: next.threadSeries ?? null,
        pitchMm: next.pitchMm ?? null,
        lengthMm: next.lengthMm ?? null,
        reviewStatus: "PENDING",
        specSource: "OWNER",
        specConfirmedAt: new Date(),
      },
    });

    await db.specFieldHistory.create({
      data: {
        organizationId: item.organizationId,
        enquiryItemId: item.id,
        field,
        value: String(value),
        previousValue: currentValue != null ? String(currentValue) : "",
        source: "OWNER",
        actorId: user.id,
        actorName: user.name,
        note: `Applied in bulk review from ${updated.length} line${updated.length !== 1 ? "s" : ""}.`,
      },
    });

    updated.push(itemId);
  }

  await writeAudit({
    actorId: user.id,
    actorLabel: user.name,
    action: "enquiry_item.bulk_apply",
    entityType: "EnquiryItem",
    entityId: itemIds[0],
    meta: { enquiryId, field, value: String(value), updatedCount: updated.length, skippedCount: skipped.length },
  });

  revalidateOrgPath(user.organizationId, `/enquiries/${enquiryId}`);
  redirect(`/enquiries/${enquiryId}?tab=products&bulk=applied`);
}

function selectedCountLabel(itemIds: string[]): string {
  return `${itemIds.length} selected line${itemIds.length !== 1 ? "s" : ""}`;
}

// --- New: apply saved profile action ---

export async function applyProfileAction(formData: FormData) {
  const user = await authorize("enquiries.review");
  if (!user) redirect("/login");

  const enquiryId = String(formData.get("enquiryId") ?? "");
  if (!enquiryId) redirect("/enquiries?error=Missing+enquiry");

  const profileId = String(formData.get("profileId") ?? "");
  if (!profileId) redirect(`/enquiries/${enquiryId}?tab=products&error=No+profile`);

  const itemIds = formData.getAll("itemId").map(String).filter(Boolean);
  if (itemIds.length === 0) redirect(`/enquiries/${enquiryId}?tab=products&error=No+lines+selected`);

  const profile = await db.savedProfile.findUnique({
    where: { id: profileId },
    include: { customer: true },
  });
  if (!profile || profile.organizationId !== user.organizationId) {
    redirect(`/enquiries/${enquiryId}?tab=products&error=Profile+not+found`);
  }

  // Customer-specific profiles only apply to lines belonging to that customer.
  if (profile.customerId) {
    const enquiry = await db.enquiry.findUnique({ where: { id: enquiryId } });
    if (enquiry?.customerId !== profile.customerId) {
      redirect(`/enquiries/${enquiryId}?tab=products&error=Profile+not+for+this+customer`);
    }
  }

  const enquiry = await db.enquiry.findUnique({
    where: { id: enquiryId },
    include: { items: { where: { id: { in: itemIds } } } },
  });
  if (!enquiry || enquiry.organizationId !== user.organizationId) {
    redirect(`/enquiries/${enquiryId}?tab=products&error=Not+found`);
  }

  const validIds = new Set(enquiry.items.map((i) => i.id));
  const values = JSON.parse(profile.valuesJson) as Partial<FastenerSpec>;

  const updated: string[] = [];
  const skipped: Array<{ id: string; reason: string }> = [];

  for (const itemId of itemIds) {
    if (!validIds.has(itemId)) {
      skipped.push({ id: itemId, reason: "Not part of this enquiry." });
      continue;
    }
    const item = await db.enquiryItem.findUnique({ where: { id: itemId } });
    if (!item) {
      skipped.push({ id: itemId, reason: "Line not found." });
      continue;
    }

    const existing = parseFastenerSpecJson(item.fastenerSpecJson);
    const base = existing ?? parseFastenerSpec({ description: item.description });

    // Only apply fields the profile actually defines.
    const fieldsToApply: Partial<FastenerSpec> = {};
    for (const key of Object.keys(values) as SpecFieldKey[]) {
      if (values[key] == null) continue;
      const currentValue = base[key];
      if (currentValue != null && String(currentValue).trim() !== "") {
        skipped.push({ id: itemId, reason: `Field "${key}" already confirmed; not overwritten.` });
        continue;
      }
      const v = values[key];
      if (v != null) {
        if (key === "lengthMm" || key === "pitchMm") {
          fieldsToApply[key] = Number(v) as never;
        } else {
          fieldsToApply[key] = String(v) as never;
        }
      }
    }

    if (Object.keys(fieldsToApply).length === 0) {
      skipped.push({ id: itemId, reason: "No applicable fields to apply." });
      continue;
    }

    const next = withConfirmedFields({
      spec: base,
      fields: fieldsToApply,
      actor: { id: user.id, name: user.name },
      source: "OWNER",
    });

    await updateManualItemFields({
      where: { id: item.id },
      data: {
        fastenerSpecJson: stringifyJson(next),
        material: next.material ?? null,
        grade: next.propertyClass ?? null,
        fastenerType: next.type ?? null,
        diameter: next.diameter ?? null,
        threadSeries: next.threadSeries ?? null,
        pitchMm: next.pitchMm ?? null,
        lengthMm: next.lengthMm ?? null,
        reviewStatus: "PENDING",
        specSource: "OWNER",
        specConfirmedAt: new Date(),
      },
    });

    // Record per-field history for each applied field.
    for (const key of Object.keys(fieldsToApply) as SpecFieldKey[]) {
      const prevValue = base[key] != null ? String(base[key]) : "";
      await db.specFieldHistory.create({
        data: {
          organizationId: item.organizationId,
          enquiryItemId: item.id,
          field: key,
          value: String(fieldsToApply[key]!),
          previousValue: prevValue,
          source: "OWNER",
          actorId: user.id,
          actorName: user.name,
          note: `Applied from saved profile "${profile.name}".`,
        },
      });
    }

    updated.push(itemId);
  }

  await writeAudit({
    actorId: user.id,
    actorLabel: user.name,
    action: "enquiry_item.profile_apply",
    entityType: "EnquiryItem",
    entityId: itemIds[0],
    meta: { enquiryId, profileId: profile.id, profileName: profile.name, updatedCount: updated.length, skippedCount: skipped.length },
  });

  revalidateOrgPath(user.organizationId, `/enquiries/${enquiryId}`);
  redirect(`/enquiries/${enquiryId}?tab=products&profile=applied`);
}

// --- New: save profile action ---

export async function saveProfileAction(formData: FormData) {
  const user = await authorize("enquiries.review");
  if (!user) redirect("/login");

  const profileId = String(formData.get("profileId") ?? "");
  const name = String(formData.get("name") ?? "").trim();
  const family = String(formData.get("family") ?? "");
  const customerId = String(formData.get("customerId") ?? "");
  const valuesJson = String(formData.get("valuesJson") ?? "{}");

  if (!name) redirect("/enquiries?error=Profile+name+required");
  if (!family) redirect("/enquiries?error=Profile+family+required");

  // Validate the values JSON is a partial fastener spec.
  try {
    const values = JSON.parse(valuesJson) as Partial<FastenerSpec>;
    const validKeys = ["type", "diameter", "threadSeries", "lengthMm", "pitchMm", "material", "propertyClass", "finish", "standard"];
    for (const key of Object.keys(values)) {
      if (!validKeys.includes(key)) {
        redirect("/enquiries?error=Invalid+field+in+profile");
      }
    }
  } catch {
    redirect("/enquiries?error=Invalid+profile+values");
  }

  if (profileId) {
    // Update existing profile.
    const existing = await db.savedProfile.findUnique({ where: { id: profileId } });
    if (!existing || existing.organizationId !== user.organizationId) {
      redirect("/enquiries?error=Profile+not+found");
    }
    await db.savedProfile.update({
      where: { id: profileId },
      data: {
        name,
        family,
        customerId: customerId || null,
        valuesJson,
      },
    });
  } else {
    // Create new profile.
    await db.savedProfile.create({
      data: {
        organizationId: user.organizationId,
        customerId: customerId || null,
        name,
        family,
        valuesJson,
        createdById: user.id,
      },
    });
  }

  await writeAudit({
    actorId: user.id,
    actorLabel: user.name,
    action: "saved_profile.updated",
    entityType: "SavedProfile",
    entityId: profileId || "new",
    meta: { name, family, customerId: customerId || null },
  });

  revalidateOrgPath(user.organizationId, "/settings/profiles");
  redirect("/settings/profiles?saved=1");
}

// --- New: delete profile action ---

export async function deleteProfileAction(formData: FormData) {
  const user = await authorize("enquiries.review");
  if (!user) redirect("/login");

  const profileId = String(formData.get("profileId") ?? "");
  if (!profileId) redirect("/settings/profiles?error=No+profile");

  const profile = await db.savedProfile.findUnique({ where: { id: profileId } });
  if (!profile || profile.organizationId !== user.organizationId) {
    redirect("/settings/profiles?error=Profile+not+found");
  }

  await db.savedProfile.delete({ where: { id: profileId } });

  await writeAudit({
    actorId: user.id,
    actorLabel: user.name,
    action: "saved_profile.deleted",
    entityType: "SavedProfile",
    entityId: profileId,
    meta: { name: profile.name, family: profile.family },
  });

  revalidateOrgPath(user.organizationId, "/settings/profiles");
  redirect("/settings/profiles?deleted=1");
}

// --- New: save field updates action (for the bulk grid) ---

export async function saveFieldUpdatesAction(formData: FormData) {
  const user = await authorize("enquiries.review");
  if (!user) redirect("/login");

  const enquiryId = String(formData.get("enquiryId") ?? "");
  if (!enquiryId) redirect("/enquiries?error=Missing+enquiry");

  const updatesJson = String(formData.get("updates") ?? "[]");
  let updates: Array<{ itemId: string; field: SpecFieldKey; value: string | number }>;
  try {
    updates = JSON.parse(updatesJson);
  } catch {
    redirect(`/enquiries/${enquiryId}?tab=products&error=Invalid+updates`);
  }

  if (updates.length === 0) redirect(`/enquiries/${enquiryId}?tab=products&error=No+updates`);

  const enquiry = await db.enquiry.findUnique({
    where: { id: enquiryId },
    include: { items: { where: activeProcurementLines } },
  });
  if (!enquiry || enquiry.organizationId !== user.organizationId) {
    redirect(`/enquiries/${enquiryId}?tab=products&error=Not+found`);
  }

  const validItemIds = new Set(enquiry.items.map((i) => i.id));

  const saved: string[] = [];
  const skipped: string[] = [];

  for (const update of updates) {
    if (!validItemIds.has(update.itemId)) {
      skipped.push(update.itemId);
      continue;
    }
    const item = await db.enquiryItem.findUnique({ where: { id: update.itemId } });
    if (!item) {
      skipped.push(update.itemId);
      continue;
    }

    const existing = parseFastenerSpecJson(item.fastenerSpecJson);
    const base = existing ?? parseFastenerSpec({ description: item.description });

    // Check compatibility.
    const type = base.type ?? (item.fastenerType as FastenerType | null);
    const applicableFields = type ? ["material", "propertyClass", "finish", "threadSeries", "pitchMm", "lengthMm", "standard"] : [];
    if (!applicableFields.includes(update.field)) {
      skipped.push(update.itemId);
      continue;
    }

    // Never overwrite confirmed values.
    const currentValue = base[update.field as keyof FastenerSpec];
    if (currentValue != null && String(currentValue).trim() !== "") {
      skipped.push(update.itemId);
      continue;
    }

    const value = update.value;
    const fields: Partial<FastenerSpec> = {};
    (fields as Record<string, string | number>)[update.field] = value;
    const next = withConfirmedFields({
      spec: base,
      fields,
      actor: { id: user.id, name: user.name },
      source: "OWNER",
    });

    await updateManualItemFields({
      where: { id: item.id },
      data: {
        fastenerSpecJson: stringifyJson(next),
        material: next.material ?? null,
        grade: next.propertyClass ?? null,
        fastenerType: next.type ?? null,
        diameter: next.diameter ?? null,
        threadSeries: next.threadSeries ?? null,
        pitchMm: next.pitchMm ?? null,
        lengthMm: next.lengthMm ?? null,
        reviewStatus: "PENDING",
        specSource: "OWNER",
        specConfirmedAt: new Date(),
      },
    });

    await db.specFieldHistory.create({
      data: {
        organizationId: item.organizationId,
        enquiryItemId: item.id,
        field: update.field,
        value: String(value),
        previousValue: currentValue != null ? String(currentValue) : "",
        source: "OWNER",
        actorId: user.id,
        actorName: user.name,
        note: "Updated in bulk review grid.",
      },
    });

    saved.push(update.itemId);
  }

  await writeAudit({
    actorId: user.id,
    actorLabel: user.name,
    action: "enquiry_item.bulk_update",
    entityType: "EnquiryItem",
    entityId: updates[0]?.itemId ?? "",
    meta: { enquiryId, savedCount: saved.length, skippedCount: skipped.length },
  });

  revalidateOrgPath(user.organizationId, `/enquiries/${enquiryId}`);
  if (saved.length === 0) {
    redirect(
      `/enquiries/${enquiryId}?tab=products&error=${encodeURIComponent("Nothing was saved: a recorded value is never overwritten from the bulk grid.")}`,
    );
  }
  redirect(`/enquiries/${enquiryId}?tab=products&saved=1`);
}

// --- Original actions follow (recheckStockAction, runSourcingAction, etc.) ---

export async function recheckStockAction(formData: FormData) {
  const user = await authorize("enquiries.review");
  if (!user) redirect("/login");

  const itemId = String(formData.get("itemId") ?? "");
  if (!itemId) redirect("/enquiries?error=Missing+product+line");

  await applyInventoryCheck(itemId);

  revalidateOrgPath(user.organizationId, `/enquiries/${itemId}`);
  redirect(`/enquiries/${itemId}?tab=products&stock=rechecked`);
}

export async function runSourcingAction(formData: FormData) {
  const user = await authorize("enquiries.review");
  if (!user) redirect("/login");

  const itemId = String(formData.get("itemId") ?? "");
  if (!itemId) redirect("/enquiries?error=Missing+product+line");

  const result = await queueSupplierSearch(itemId);
  if (!result.ok) {
    const enquiryId = String(formData.get("enquiryId") ?? "");
    redirect(`/enquiries/${enquiryId}?tab=supplier-quotes&error=${encodeURIComponent(result.error)}`);
  }
  revalidateOrgPath(user.organizationId, `/enquiries/${result.enquiryId}`);
  redirect(`/enquiries/${result.enquiryId}?tab=supplier-quotes&sourcing=queued`);

}

export async function cancelSourcingAction(formData: FormData) {
  const user = await authorize("enquiries.review");
  if (!user) redirect("/login");

  const itemId = String(formData.get("itemId") ?? "");
  const enquiryId = String(formData.get("enquiryId") ?? "");
  if (!itemId) redirect(`/enquiries/${enquiryId}?tab=supplier-quotes&error=Missing+product+line`);

  const item = await db.enquiryItem.findUnique({ where: { id: itemId }, select: { sourcingStatus: true, enquiryId: true } });
  if (!item) redirect(`/enquiries/${enquiryId}?tab=supplier-quotes&error=Product+line+not+found`);
  const targetEnquiryId = enquiryId || item.enquiryId;

  if (item.sourcingStatus === "QUEUED" || item.sourcingStatus === "SEARCHING") {
    await db.enquiryItem.update({ where: { id: itemId }, data: { sourcingStatus: "FAILED" } });
    await writeAudit({ actorId: user.id, actorLabel: user.name, action: "sourcing.cancelled", entityType: "EnquiryItem", entityId: itemId });
  }
  revalidateOrgPath(user.organizationId, `/enquiries/${targetEnquiryId}`);
  redirect(`/enquiries/${targetEnquiryId}?tab=supplier-quotes&sourcing=cancelled`);
}

/** Intentionally separate from Retry. Synchronous: no job and no follow-up. */
export async function exactBodyReplayAction(formData: FormData) {
  const owner = await authorizeOwner();
  if (!owner) redirect("/login");
  const enquiryId = String(formData.get("enquiryId") ?? "");
  const snapshot = String(formData.get("snapshot") ?? "");
  if (!/^[a-zA-Z0-9_-]{1,100}$/.test(enquiryId)) redirect("/enquiries");
  const link = `/enquiries/${enquiryId}?tab=products`;
  if (formData.get("confirmExactReplay") !== "yes") redirect(link + "&extraction=exact-blocked");
  try {
    await extractEnquiryById(enquiryId, { exactOwnerReplay: { ownerId: owner.id, snapshot } });
  } catch {
    redirect(link + "&extraction=exact-blocked");
  }
  // No realtime publisher, notification, worker or mailbox operation.
  redirect(link + "&extraction=exact-completed");
}

export async function retryExtractionAction(formData: FormData) {
  const user = await authorizeOwner();
  if (!user) redirect("/login");

  const enquiryId = String(formData.get("enquiryId") ?? "");
  if (!enquiryId) redirect("/enquiries?error=Missing+enquiry");

  await extractEnquiryById(enquiryId);

  revalidateOrgPath(user.organizationId, `/enquiries/${enquiryId}`);
  redirect(`/enquiries/${enquiryId}?tab=products&extraction=retried`);
}

export async function reprocessEnquiryDocumentsAction(formData: FormData) {
  const user = await authorizeOwner();
  if (!user) redirect("/login");

  const enquiryId = String(formData.get("enquiryId") ?? "");
  if (!enquiryId) redirect("/enquiries?error=Missing+enquiry");

  await extractEnquiryById(enquiryId, { forceDocumentProcessing: true });

  revalidateOrgPath(user.organizationId, `/enquiries/${enquiryId}`);
  redirect(`/enquiries/${enquiryId}?tab=products&documents=reprocessed`);
}

export async function markDocumentPageUnreadableAction(formData: FormData) {
  const user = await authorizeOwner();
  if (!user) redirect("/login");

  const enquiryId = String(formData.get("enquiryId") ?? "");
  const pageIndex = Number(formData.get("pageIndex") ?? "");
  if (!enquiryId || !pageIndex) redirect("/enquiries?error=Missing+parameters");

  // Find the first image attachment for this enquiry.
  const attachment = await db.attachment.findFirst({
    where: { enquiryId, mimeType: { startsWith: "image/" } },
    orderBy: { createdAt: "asc" },
  });
  if (!attachment) redirect(`/enquiries/${enquiryId}?tab=products&error=No+image+attachment`);
  await markAttachmentPageUnreadable({
    attachmentId: attachment.id,
    page: pageIndex,
    actorId: user.id,
    actorLabel: user.name,
  });

  revalidateOrgPath(user.organizationId, `/enquiries/${enquiryId}`);
  redirect(`/enquiries/${enquiryId}?tab=products&page=unreadable`);
}

export async function markAsRfqAction(formData: FormData) {
  const user = await authorizeOwner();
  if (!user) redirect("/login");

  const enquiryId = String(formData.get("enquiryId") ?? "");
  if (!enquiryId) redirect("/enquiries?error=Missing+enquiry");

  const enquiry = await db.enquiry.findUnique({ where: { id: enquiryId } });
  if (!enquiry || enquiry.organizationId !== user.organizationId) {
    redirect(`/enquiries/${enquiryId}?error=Not+found`);
  }

  await db.enquiry.update({
    where: { id: enquiryId },
    data: { classification: "RFQ" },
  });

  await writeAudit({
    actorId: user.id,
    actorLabel: user.name,
    action: "classification.feedback",
    entityType: "Enquiry",
    entityId: enquiryId,
    meta: { text: enquiry.rawText, correctClassification: "RFQ" },
  });

  revalidateOrgPath(user.organizationId, `/enquiries/${enquiryId}`);
  redirect(`/enquiries/${enquiryId}?status=rfq`);
}

export async function closeEnquiryAction(formData: FormData) {
  const user = await authorizeOwner();
  if (!user) redirect("/login");

  const enquiryId = String(formData.get("enquiryId") ?? "");
  if (!enquiryId) redirect("/enquiries?error=Missing+enquiry");

  const enquiry = await db.enquiry.findUnique({ where: { id: enquiryId } });
  if (!enquiry || enquiry.organizationId !== user.organizationId) {
    redirect(`/enquiries/${enquiryId}?error=Not+found`);
  }

  const requestedStatus = String(formData.get("status") ?? "CLOSED");
  const nextStatus = requestedStatus === "IGNORED" ? "IGNORED" : "CLOSED";

  await db.enquiry.update({
    where: { id: enquiryId },
    data: { status: nextStatus },
  });

  if (nextStatus === "IGNORED") {
    await writeAudit({
      actorId: user.id,
      actorLabel: user.name,
      action: "classification.feedback",
      entityType: "Enquiry",
      entityId: enquiryId,
      meta: { text: enquiry.rawText, correctClassification: "NOT_RFQ" },
    });
  }

  revalidateOrgPath(user.organizationId, `/enquiries/${enquiryId}`);
  redirect(`/enquiries/${enquiryId}?status=${nextStatus.toLowerCase()}`);
}

export async function buildQuotationAction(formData: FormData) {
  const user = await authorizeOwner();
  if (!user) redirect("/login");

  const enquiryId = String(formData.get("enquiryId") ?? "");
  if (!enquiryId) redirect("/enquiries?error=Missing+enquiry");

  await createQuotationDraft({ enquiryId, userId: user.id, actorLabel: user.name });

  revalidateOrgPath(user.organizationId, `/enquiries/${enquiryId}`);
  redirect(`/enquiries/${enquiryId}?tab=selling-price&quotation=built`);
}

export async function archiveEnquiryAction(formData: FormData) {
  const user = await authorizeOwner();
  if (!user) redirect("/login");

  const enquiryId = String(formData.get("enquiryId") ?? "");
  if (!enquiryId) redirect("/enquiries?error=Missing+enquiry");

  const enquiry = await db.enquiry.findUnique({ where: { id: enquiryId } });
  if (!enquiry || enquiry.organizationId !== user.organizationId) {
    redirect(`/enquiries?error=Not+found`);
  }

  await db.enquiry.update({
    where: { id: enquiryId },
    data: { archivedAt: new Date(), archivedBy: user.id },
  });

  await writeAudit({
    actorId: user.id,
    actorLabel: user.name,
    action: "enquiry.archived",
    entityType: "Enquiry",
    entityId: enquiryId,
    meta: { publicRef: enquiry.publicRef, customerName: enquiry.customerName },
  });

  revalidateOrgPath(user.organizationId, "/enquiries");
  redirect("/enquiries?archived=1");
}


export async function deleteEnquiryAction(formData: FormData) {
  const user = await authorizeOwner();
  if (!user) redirect("/login");

  const enquiryId = String(formData.get("enquiryId") ?? "").trim();
  if (!enquiryId) redirect("/enquiries?error=Missing+enquiry");
  if (String(formData.get("confirm") ?? "") !== "on") redirect(`/enquiries/${enquiryId}?error=Tick+the+confirmation+box+to+delete`);

  const enquiry = await db.enquiry.findUnique({ where: { id: enquiryId }, select: { id: true, publicRef: true } });
  if (!enquiry) redirect("/enquiries?error=Enquiry+not+found");

  // Unlink records that do not cascade automatically, then delete the enquiry.
  await db.message.updateMany({ where: { enquiryId }, data: { enquiryId: null } });
  await db.attachment.updateMany({ where: { enquiryId }, data: { enquiryId: null } });
  await db.approval.updateMany({ where: { enquiryId }, data: { enquiryId: null } });
  await db.salesOrder.updateMany({ where: { enquiryId }, data: { enquiryId: null } });

  await db.enquiry.delete({ where: { id: enquiryId } });

  await writeAudit({
    actorId: user.id,
    actorLabel: user.name,
    action: "enquiry.deleted",
    entityType: "Enquiry",
    entityId: enquiryId,
    meta: { publicRef: enquiry.publicRef },
  });

  revalidateOrgPath(user.organizationId, "/enquiries");
  redirect("/enquiries?deleted=1");
}
