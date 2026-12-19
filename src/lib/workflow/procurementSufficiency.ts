import { parseStringArray } from "../json";
import {
  isProcurementBlocking as isProcurementBlockingFromCatalog,
  normalizeField as normalizeFieldFromCatalog,
  resolveIndustrialCategory,
  schemaFor,
  type IndustrialSpec,
} from "../catalog/industrialSpec";
import { lookupPipeDimensions } from "../catalog/pipeDimensions";
import { inspectStoredLineEvidence } from "./sourceRowSafety";

export const normalizeField = normalizeFieldFromCatalog;
export const isProcurementBlocking = isProcurementBlockingFromCatalog;

export type SufficiencyOutcome =
  | "PROCEED"
  | "DERIVED_FROM_STANDARD"
  | "CLARIFICATION_REQUIRED"
  | "NOT_REQUIRED";

export type SufficiencyEvidence = { field: string; source: string; value?: string };

export type SufficiencyResult = {
  outcome: SufficiencyOutcome;
  canProcure: boolean;
  blockingMissing: string[];
  resolvedOnLine: SufficiencyEvidence[];
  derived: SufficiencyEvidence[];
  ignoredOptional: string[];
  reason: string;
};

/**
 * Fields that are genuinely needed to identify and buy the product. Everything
 * else in a category schema is treated as optional for procurement readiness:
 * it may improve a quotation, but its absence does not prevent a reliable
 * sourcing decision.
 */
export function derivePipeDimensionsFromStandard(
  nominalSize: string | null | undefined,
  schedule: string | null | undefined,
): { outsideDiameter: string; wallThickness: string; standard: string } | null {
  const dimensions = lookupPipeDimensions(nominalSize, schedule);
  if (!dimensions) return null;
  return {
    outsideDiameter: `${dimensions.outsideDiameterMm} mm`,
    wallThickness: `${dimensions.wallThicknessMm} mm`,
    standard: dimensions.source,
  };
}

export function evaluateProcurementSufficiency(
  line: {
    description?: string | null;
    category?: string | null;
    quantity?: number | null;
    unit?: string | null;
    missingFields?: string | string[] | null;
    industrialSpecJson?: string | null;
    extractedJson?: string | null;
  },
  options: {
    industrialSpec?: { category?: string | null; attributes?: Record<string, string>; missingRequired?: string[] } | null;
  } = {},
): SufficiencyResult {
  const category = line.category ?? options.industrialSpec?.category ?? null;
  const resolvedCategory = resolveIndustrialCategory(category) ?? resolveIndustrialCategory(line.description);
  const persisted = line.industrialSpecJson ? safeParseSpec(line.industrialSpecJson) : null;
  const spec = options.industrialSpec ?? (persisted ? inspectStoredLineEvidence(persisted, line.description ?? "").spec : null);
  const specCategory = resolveIndustrialCategory(spec?.category) ?? resolvedCategory;
  const attributes = spec?.attributes ?? {};
  const missingRaw = Array.isArray(line.missingFields)
    ? line.missingFields
    : parseStringArray(line.missingFields ?? "[]");
  const missingFromSpec = spec?.missingRequired ?? [];
  const allMissing = [...new Set([...missingRaw, ...missingFromSpec])];

  const blockingMissing: string[] = [];
  const resolvedOnLine: SufficiencyEvidence[] = [];
  const derived: SufficiencyEvidence[] = [];
  const ignoredOptional: string[] = [];

  // Derive dimensions only from the size and schedule on this line.
  const size = attributes.nominalSize ?? attributes.size ?? null;
  const schedule = attributes.schedule ?? null;
  const hasOd = Boolean(attributes.outsideDiameter);
  const hasWt = Boolean(attributes.wallThickness);
  if (specCategory === "Pipes" && (!hasOd || !hasWt) && size && schedule) {
    const dims = derivePipeDimensionsFromStandard(size, schedule);
    if (dims) {
      if (!hasOd) derived.push({ field: "Outside diameter", source: dims.standard });
      if (!hasWt) derived.push({ field: "Wall thickness", source: dims.standard });
    }
  }

  const derivedFields = new Set(derived.map((item) => normalizeField(item.field)));

  const schema = specCategory ? schemaFor(specCategory) : null;
  for (const field of allMissing) {
    const key = normalizeField(field);
    if (derivedFields.has(key)) continue;
    const attribute = schema?.find(
      (candidate) => normalizeField(candidate.key) === key || normalizeField(candidate.label) === key,
    );

    // The line already carries the value even if the missing list is stale.
    if (attribute && attributes[attribute.key]) {
      resolvedOnLine.push({ field, source: "line", value: attributes[attribute.key] });
      continue;
    }

    if (isProcurementBlocking(specCategory, field, line.description)) {
      blockingMissing.push(field);
    } else {
      ignoredOptional.push(field);
    }
  }

  // Generic identity/quantity/unit checks for non-industrial or sparse lines.
  const description = (line.description ?? "").trim();
  if (!specCategory) {
    if (!description) {
      if (!blockingMissing.some((field) => normalizeField(field) === "product identity")) blockingMissing.push("Product identity");
    }
    if (line.quantity == null || !Number.isFinite(line.quantity) || (line.quantity as number) <= 0) {
      if (!blockingMissing.some((field) => normalizeField(field) === "quantity")) blockingMissing.push("Quantity");
    }
    if (!line.unit || !line.unit.trim()) {
      if (!blockingMissing.some((field) => normalizeField(field) === "unit")) blockingMissing.push("Unit");
    }
  }

  const uniqueBlocking = [...new Set(blockingMissing)];
  const canProcure = uniqueBlocking.length === 0;

  let outcome: SufficiencyOutcome = "PROCEED";
  if (!canProcure) outcome = "CLARIFICATION_REQUIRED";
  else if (derived.length > 0) outcome = "DERIVED_FROM_STANDARD";

  const reason =
    outcome === "PROCEED"
      ? "All information required for a reliable procurement decision is present."
      : outcome === "DERIVED_FROM_STANDARD"
        ? `Derived ${derived.map((item) => item.field).join(", ")} from ${derived.map((item) => item.source).join(", ")}.`
        : `Missing ${uniqueBlocking.join(", ")} prevents a reliable procurement decision.`;

  return {
    outcome,
    canProcure,
    blockingMissing: uniqueBlocking,
    resolvedOnLine,
    derived,
    ignoredOptional,
    reason,
  };
}

function safeParseSpec(raw: string): IndustrialSpec | null {
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return null;
    return parsed as IndustrialSpec;
  } catch {
    return null;
  }
}
