import { createHash } from "node:crypto";
import { normalizeGrade, normalizeMaterial, normalizeSize } from "../catalog/normalize";
import { parseIndustrialSpecJson } from "../catalog/industrialSpec";
import { parseFastenerSpecJson } from "../fasteners/spec";
import { procurementUnit } from "../catalog/procurementUnits";
import type { BodyCatalogueIdentity } from "./bodyCatalogueIdentity";

/**
 * Deterministic industrial demand normalisation.
 *
 * Only genuinely compatible requirements may share one canonical key. Unknown
 * specifications never merge with known specifications, and materials with
 * different grades, pressure ratings, standards, certifications, units or
 * unapproved alternatives stay separate.
 */
export type CanonicalDemandSpec = {
  description: string;
  variantIdentity?: string;
  category: string | null;
  brand: string | null;
  manufacturer: string | null;
  partNumber: string | null;
  sku: string | null;
  material: string | null;
  grade: string | null;
  size: string | null;
  dimensions: string | null;
  pressureRating: string | null;
  schedule: string | null;
  standard: string | null;
  certifications: string[];
  unit: string;
  packSize: string | null;
  deliveryLocation: string | null;
  deliveryDeadline: string | null;
  commercialContext: string;
};

type ItemLike = {
  description: string;
  category?: string | null;
  brand?: string | null;
  size?: string | null;
  material?: string | null;
  grade?: string | null;
  pressureRating?: string | null;
  schedule?: string | null;
  standard?: string | null;
  unit?: string | null;
  industrialSpecJson?: string | null;
  verifiedBodyCatalogueIdentity?: BodyCatalogueIdentity | null;
  fastenerSpecJson?: string | null;
};

function clean(value: string | null | undefined): string | null {
  const text = (value ?? "").replace(/\s+/g, " ").trim();
  return text.length > 0 ? text : null;
}

function readSpecRecord(json: string | null | undefined): Record<string, unknown> {
  if (!json) return {};
  const industrial = parseIndustrialSpecJson(json) as unknown as Record<string, unknown> | null;
  if (industrial && typeof industrial === "object") return industrial;
  const fastener = parseFastenerSpecJson(json) as unknown as Record<string, unknown> | null;
  if (fastener && typeof fastener === "object") return fastener;
  return {};
}

function firstString(record: Record<string, unknown>, keys: string[]): string | null {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) return value.trim();
    if (Array.isArray(value) && value.length > 0) {
      const list = value.map((entry) => String(entry).trim()).filter(Boolean);
      if (list.length > 0) return list.join(",");
    }
  }
  return null;
}

function listStrings(record: Record<string, unknown>, keys: string[]): string[] {
  for (const key of keys) {
    const value = record[key];
    if (Array.isArray(value)) {
      return value.map((entry) => String(entry).trim()).filter(Boolean).sort();
    }
    if (typeof value === "string" && value.trim()) {
      return value
        .split(/[,;|]/)
        .map((entry) => entry.trim())
        .filter(Boolean)
        .sort();
    }
  }
  return [];
}

/** Preserve punctuation in original spec strings (e.g. 3/4 vs 3-4). */
export function originalDemandIdentity(description: string): string {
  return description.normalize("NFC").replace(/\s+/g, " ").trim().toLowerCase();
}

function variantIdentity(record: Record<string, unknown>): string | undefined {
  const value = record.attributes;
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const captured = Object.entries(value).flatMap(([key, attr]) =>
    typeof attr === "string" && attr.trim() ? [[key, originalDemandIdentity(attr)]] : []);
  captured.sort(([a], [b]) => a.localeCompare(b));
  return captured.length ? JSON.stringify(captured) : undefined;
}

export function normalizeDemandSpec(item: ItemLike, context?: {
  deliveryLocation?: string | null;
  deliveryDeadline?: Date | string | null;
  commercialContext?: string | null;
}): CanonicalDemandSpec {
  const spec = readSpecRecord(item.industrialSpecJson ?? item.fastenerSpecJson);
  const materialRaw = clean(item.material) ?? firstString(spec, ["material", "bodyMaterial", "moc"]);
  const gradeRaw = clean(item.grade) ?? firstString(spec, ["grade", "materialGrade"]);
  const sizeRaw = clean(item.size) ?? firstString(spec, ["size", "dn", "nps", "dimensions"]);
  const deadline = context?.deliveryDeadline
    ? new Date(context.deliveryDeadline)
    : null;
  return {
    description: item.description.replace(/\s+/g, " ").trim(),
    variantIdentity: item.verifiedBodyCatalogueIdentity
      ? JSON.stringify([variantIdentity(spec) ?? "", originalDemandIdentity(item.verifiedBodyCatalogueIdentity.makerLabel),
          originalDemandIdentity(item.verifiedBodyCatalogueIdentity.partNumber)])
      : variantIdentity(spec),
    category: clean(item.category) ?? firstString(spec, ["category", "productCategory", "type"]),
    brand: clean(item.brand) ?? firstString(spec, ["brand", "manufacturer"]),
    manufacturer: item.verifiedBodyCatalogueIdentity?.makerLabel ?? firstString(spec, ["manufacturer", "maker", "brand"]),
    partNumber: item.verifiedBodyCatalogueIdentity?.partNumber ?? firstString(spec, ["partNumber", "partNo", "mpn", "model"]),
    sku: firstString(spec, ["sku", "catalogueNo", "catalogNo", "code"]),
    material: materialRaw ? normalizeMaterial(materialRaw) : null,
    grade: gradeRaw ? normalizeGrade(gradeRaw) : null,
    size: sizeRaw ? normalizeSize(sizeRaw) : null,
    dimensions: firstString(spec, ["dimensions", "dimension"]),
    pressureRating: clean(item.pressureRating) ?? firstString(spec, ["pressureRating", "pressure", "rating", "pn"]),
    schedule: clean(item.schedule) ?? firstString(spec, ["schedule", "sch"]),
    standard: clean(item.standard) ?? firstString(spec, ["standard", "standards", "specification"]),
    certifications: listStrings(spec, ["certifications", "certification", "requiredCertifications", "certificates"]),
    unit: procurementUnit(item.unit) ?? (clean(item.unit) ?? "pcs").toLowerCase(),
    packSize: firstString(spec, ["packSize", "pack"]),
    deliveryLocation: clean(context?.deliveryLocation),
    deliveryDeadline: deadline && !Number.isNaN(deadline.getTime()) ? deadline.toISOString().slice(0, 10) : null,
    commercialContext: clean(context?.commercialContext) ?? "DELIVERED_AED",
  };
}

function normField(value: string | null | undefined): string {
  return (value ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9.]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Canonical grouping key. Delivery deadline and location do not split a
 * product line (they are collection attributes), but every product attribute
 * that affects compatibility is part of the key.
 */
export function canonicalDemandKey(spec: CanonicalDemandSpec): string {
  const parts = [
    `cat=${normField(spec.category)}`,
    `brand=${normField(spec.brand)}`,
    `mfr=${normField(spec.manufacturer)}`,
    `mpn=${normField(spec.partNumber)}`,
    `sku=${normField(spec.sku)}`,
    `mat=${normField(spec.material)}`,
    `grade=${normField(spec.grade)}`,
    `size=${normField(spec.size)}`,
    `dim=${normField(spec.dimensions)}`,
    `pressure=${normField(spec.pressureRating)}`,
    `schedule=${normField(spec.schedule)}`,
    `standard=${normField(spec.standard)}`,
    `certs=${spec.certifications.map(normField).join("+")}`,
    `pack=${normField(spec.packSize)}`,
    // Structured summaries may omit a valve type, body/trim role or end
    // connection. Different original wording must never silently consolidate.
    `desc=${JSON.stringify(originalDemandIdentity(spec.description))}`,
    `variant=${spec.variantIdentity ?? ""}`,
    `unit=${normField(spec.unit)}`,
    `ctx=${normField(spec.commercialContext)}`,
  ];
  const basis = parts.join("|");
  // A readable prefix helps operators; the hash guarantees a bounded key.
  const readable = [
    normField(spec.material) || "mat-unknown",
    normField(spec.size) || "size-unknown",
    normField(spec.pressureRating) || "pr-unknown",
    normField(spec.standard) || "std-unknown",
  ].join("-").replace(/[^a-z0-9-]/g, "").slice(0, 48);
  const digest = createHash("sha256").update(basis).digest("hex").slice(0, 24);
  return `${readable}:${digest}`;
}

export function canonicalKeyForItem(item: ItemLike, context?: {
  deliveryLocation?: string | null;
  deliveryDeadline?: Date | string | null;
  commercialContext?: string | null;
}): { key: string; spec: CanonicalDemandSpec } {
  const spec = normalizeDemandSpec(item, context);
  return { key: canonicalDemandKey(spec), spec };
}

/**
 * Two lines with different materials or grades are compatible only when an
 * explicitly approved equivalence exists for the exact pair. Unknown fields
 * never match a known field.
 */
export function areDemandSpecsCompatible(
  a: CanonicalDemandSpec,
  b: CanonicalDemandSpec,
  equivalences: Array<{
    requestedMaterial: string;
    offeredMaterial: string;
    requestedGrade?: string | null;
    offeredGrade?: string | null;
  }> = [],
): { compatible: boolean; reason?: string } {
  if (canonicalDemandKey(a) === canonicalDemandKey(b)) return { compatible: true };
  if (originalDemandIdentity(a.description) !== originalDemandIdentity(b.description) || a.variantIdentity !== b.variantIdentity) {
    return { compatible: false, reason: "The source descriptions or detailed product variants differ." };
  }
  if (normField(a.manufacturer) !== normField(b.manufacturer) || normField(a.sku) !== normField(b.sku) ||
      normField(a.commercialContext) !== normField(b.commercialContext)) {
    return { compatible: false, reason: "Manufacturer, SKU or commercial context differs." };
  }
  if (normField(a.material) !== normField(b.material) || normField(a.grade) !== normField(b.grade)) {
    const approved = equivalences.some((rule) => {
      const reqMat = normalizeMaterial(rule.requestedMaterial);
      const offMat = normalizeMaterial(rule.offeredMaterial);
      const reqGrade = rule.requestedGrade ? normalizeGrade(rule.requestedGrade) : "";
      const offGrade = rule.offeredGrade ? normalizeGrade(rule.offeredGrade) : "";
      const forward =
        reqMat === normField(a.material) &&
        offMat === normField(b.material) &&
        (!reqGrade || reqGrade === normField(a.grade)) &&
        (!offGrade || offGrade === normField(b.grade));
      const reverse =
        reqMat === normField(b.material) &&
        offMat === normField(a.material) &&
        (!reqMat || reqGrade === normField(b.grade)) &&
        (!offGrade || offGrade === normField(a.grade));
      return forward || reverse;
    });
    if (!approved) {
      return { compatible: false, reason: "Material or grade differs without an approved equivalence." };
    }
  }
  if (normField(a.pressureRating) !== normField(b.pressureRating)) {
    return { compatible: false, reason: "Pressure rating differs." };
  }
  if (normField(a.schedule) !== normField(b.schedule)) {
    return { compatible: false, reason: "Schedule differs." };
  }
  if (normField(a.standard) !== normField(b.standard)) {
    return { compatible: false, reason: "Applicable standard differs." };
  }
  if (normField(a.unit) !== normField(b.unit)) {
    return { compatible: false, reason: "Unit differs." };
  }
  if (a.certifications.map(normField).join(",") !== b.certifications.map(normField).join(",")) {
    return { compatible: false, reason: "Required certifications differ." };
  }
  if (normField(a.size) !== normField(b.size) || normField(a.dimensions) !== normField(b.dimensions)) {
    return { compatible: false, reason: "Dimensions or size differ." };
  }
  if (normField(a.brand) !== normField(b.brand) || normField(a.partNumber) !== normField(b.partNumber)) {
    return { compatible: false, reason: "Brand, manufacturer or part number differs." };
  }
  if (normField(a.packSize) !== normField(b.packSize)) {
    return { compatible: false, reason: "Pack size differs." };
  }
  if (normField(a.category) !== normField(b.category)) {
    return { compatible: false, reason: "Product category differs." };
  }
  return { compatible: true };
}

export type DemandForMerge = {
  id: string;
  enquiryId: string;
  enquiryItemId: string;
  description: string;
  quantity: number;
  unit: string;
  spec: CanonicalDemandSpec;
};

export function mergeCompatibleDemandGroups(
  demands: DemandForMerge[],
  equivalences: Array<{
    requestedMaterial: string;
    offeredMaterial: string;
    requestedGrade?: string | null;
    offeredGrade?: string | null;
  }> = [],
): Array<{
  canonicalKey: string;
  description: string;
  spec: CanonicalDemandSpec;
  quantity: number;
  unit: string;
  demands: DemandForMerge[];
}> {
  const groups: Array<{
    canonicalKey: string;
    description: string;
    spec: CanonicalDemandSpec;
    quantity: number;
    unit: string;
    demands: DemandForMerge[];
  }> = [];
  for (const demand of demands) {
    const existing = groups.find(
      (group) =>
        group.unit === demand.unit &&
        areDemandSpecsCompatible(group.spec, demand.spec, equivalences).compatible,
    );
    if (existing) {
      existing.demands.push(demand);
      existing.quantity += demand.quantity;
    } else {
      groups.push({
        canonicalKey: canonicalDemandKey(demand.spec),
        description: demand.description,
        spec: demand.spec,
        quantity: demand.quantity,
        unit: demand.unit,
        demands: [demand],
      });
    }
  }
  return groups;
}
