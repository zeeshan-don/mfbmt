import { parseStringArray } from "../json";
import {
  extractIndustrialAttributesWithProvenance,
  INDUSTRIAL_SCHEMAS,
  resolveIndustrialCategory,
  schemaFor,
  type AttributeProvenance,
  type IndustrialAttributeInput,
  type IndustrialSpec,
} from "../catalog/industrialSpec";
import { lookupPipeDimensions } from "../catalog/pipeDimensions";

export type SufficiencyOutcome =
  | "PROCEED"
  | "FOUND_IN_PACKAGE"
  | "DERIVED_FROM_STANDARD"
  | "CLARIFICATION_REQUIRED"
  | "NOT_REQUIRED";

export type SufficiencyEvidence = { field: string; source: string; value?: string };

export type SufficiencyResult = {
  outcome: SufficiencyOutcome;
  canProcure: boolean;
  blockingMissing: string[];
  foundInPackage: SufficiencyEvidence[];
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
const BLOCKING_LABELS: Record<string, Set<string>> = {
  Pipes: new Set(["Material", "Grade", "Nominal size", "Schedule", "Standard"]),
  Valves: new Set(["Valve type", "Size", "Pressure class", "End connection", "Body material", "Standard"]),
  Flanges: new Set(["Flange type", "Nominal size", "Pressure class", "Facing", "Material", "Grade", "Standard"]),
  Fittings: new Set(["Fitting type", "Size", "Schedule", "Material", "Grade", "Connection type", "Standard"]),
  Gaskets: new Set(["Gasket type", "Size", "Pressure class", "Material", "Standard"]),
  "Insulation Kits": new Set(["Insulation kit type", "Size", "Insulation material"]),
  Chemicals: new Set(["Product name", "Chemical grade", "Purity / concentration", "Physical form", "Packaging", "Quantity", "Unit"]),
  "Industrial Spares": new Set(["Manufacturer", "Part number", "Compatible equipment", "Specifications"]),
  Services: new Set(["Service type", "Scope of work"]),
};

const BLOCKING_ALIASES: Record<string, string> = {
  "material grade": "grade",
  "grade of material": "grade",
  "pressure rating": "pressure class",
  "nominal diameter": "nominal size",
  "end connection type": "end connection",
};

const OPTIONAL_LABELS = new Set([
  "length",
  "manufacturing type",
  "coating",
  "certification",
  "length basis",
  "service condition",
  "trim material",
  "operation type",
  "testing / certification",
  "dimensions",
  "filler material",
  "pressure class",
  "applicable standard / procedure",
  "required turnaround",
  "manufacturer",
  "old / previous part number",
  "model",
  "documentation",
  "sds / msds",
  "certificate of analysis",
  "hazardous-material details",
  "quantity",
  "unit",
]);

export function normalizeField(value: string): string {
  return value.trim().toLowerCase();
}

export function resolveIndustrialCategoryLabel(category: string | null | undefined): string | null {
  return resolveIndustrialCategory(category);
}

export function isProcurementBlocking(category: string | null | undefined, field: string): boolean {
  const resolved = resolveIndustrialCategory(category);
  const normalized = normalizeField(field);
  if (!resolved) {
    // Without an industrial schema there is no safe list of optional fields;
    // keep the established behaviour and only drop clearly optional attributes.
    return !OPTIONAL_LABELS.has(normalized);
  }
  const labels = BLOCKING_LABELS[resolved];
  if (!labels) return true;
  const canonical = BLOCKING_ALIASES[normalized] ?? normalized;
  // Missing-field lists may carry either the schema key ("nominalSize") or the
  // human label ("Nominal size") depending on where the line was produced.
  const attribute = schemaFor(resolved)?.find(
    (candidate) =>
      normalizeField(candidate.key) === canonical ||
      normalizeField(candidate.label) === canonical ||
      normalizeField(candidate.key) === normalized ||
      normalizeField(candidate.label) === normalized,
  );
  return labels.has(attribute?.label ?? field.trim());
}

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

export type PackageEvidenceInput = string | { source?: string; text: string };

function normalizeEvidence(evidence: PackageEvidenceInput[]): Array<{ source: string; text: string }> {
  return evidence.map((entry, index) =>
    typeof entry === "string"
      ? { source: `package:${index + 1}`, text: entry }
      : { source: entry.source ?? `package:${index + 1}`, text: entry.text },
  );
}

function packageTextFor(evidence: Array<{ source: string; text: string }>): string {
  return evidence.map((entry) => entry.text).join("\n").slice(0, 60_000);
}

/**
 * Connects attributes stated elsewhere in the enquiry package to a product line.
 * Only attributes that are currently absent are copied, so an extracted value is
 * never overwritten and the original source evidence stays intact.
 */
export function resolveIndustrialSpecFromPackage(
  spec: IndustrialSpec,
  input: IndustrialAttributeInput,
  evidence: PackageEvidenceInput[],
): { spec: IndustrialSpec; filledKeys: string[]; provenance: Record<string, AttributeProvenance> } {
  const entries = normalizeEvidence(evidence);
  const schema = INDUSTRIAL_SCHEMAS[spec.category];
  if (!entries.length || !schema) return { spec, filledKeys: [], provenance: {} };

  const extracted = extractIndustrialAttributesWithProvenance(spec.category, {
    ...input,
    extraText: packageTextFor(entries),
  });
  const attributes = { ...spec.attributes };
  const provenance = { ...(spec.attributeProvenance ?? {}) };
  const filledKeys: string[] = [];

  for (const attribute of schema) {
    if (attributes[attribute.key]) continue;
    const value = extracted.attributes[attribute.key];
    if (!value) continue;
    attributes[attribute.key] = value;
    const sourceEntry = entries.find((entry) => entry.text.toLowerCase().includes(value.toLowerCase()));
    provenance[attribute.key] = {
      ...(extracted.provenance[attribute.key] ?? { source: "DOCUMENT_EXTRACTED" }),
      ...(extracted.provenance[attribute.key]?.ref || !sourceEntry ? {} : { ref: sourceEntry.source }),
    };
    filledKeys.push(attribute.key);
  }

  if (filledKeys.length === 0) return { spec, filledKeys, provenance: {} };

  return {
    spec: {
      ...spec,
      attributes,
      attributeProvenance: provenance,
      missingRequired: schema
        .filter((attribute) => attribute.required && !attributes[attribute.key])
        .map((attribute) => attribute.label),
      missingOptional: schema
        .filter((attribute) => !attribute.required && !attributes[attribute.key])
        .map((attribute) => attribute.label),
    },
    filledKeys,
    provenance: Object.fromEntries(filledKeys.map((key) => [key, provenance[key]])),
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
    packageEvidence?: PackageEvidenceInput[];
    industrialSpec?: { category?: string | null; attributes?: Record<string, string>; missingRequired?: string[] } | null;
  } = {},
): SufficiencyResult {
  const category = line.category ?? options.industrialSpec?.category ?? null;
  const resolvedCategory = resolveIndustrialCategory(category) ?? resolveIndustrialCategory(line.description);
  const spec = options.industrialSpec ?? (line.industrialSpecJson ? safeParseSpec(line.industrialSpecJson) : null);
  const specCategory = resolveIndustrialCategory(spec?.category) ?? resolvedCategory;
  const attributes = spec?.attributes ?? {};
  const missingRaw = Array.isArray(line.missingFields)
    ? line.missingFields
    : parseStringArray(line.missingFields ?? "[]");
  const missingFromSpec = spec?.missingRequired ?? [];
  const allMissing = [...new Set([...missingRaw, ...missingFromSpec])];

  const evidence = normalizeEvidence(options.packageEvidence ?? []);
  // Parse the package once for this category. A label merely being mentioned is
  // not proof that a value exists; only an extracted value can resolve a field.
  const packageExtracted =
    evidence.length > 0 && specCategory
      ? extractIndustrialAttributesWithProvenance(specCategory, {
          description: line.description ?? "",
          extraText: packageTextFor(evidence),
        })
      : null;
  const packageAttributes = packageExtracted?.attributes ?? {};
  const combinedAttributes = { ...packageAttributes, ...attributes };

  const blockingMissing: string[] = [];
  const foundInPackage: SufficiencyEvidence[] = [];
  const resolvedOnLine: SufficiencyEvidence[] = [];
  const derived: SufficiencyEvidence[] = [];
  const ignoredOptional: string[] = [];

  // Derivation: pipe dimensions can be derived when size + schedule are present,
  // even when one of those values was found in the package rather than the line.
  const size = combinedAttributes.nominalSize ?? combinedAttributes.size ?? null;
  const schedule = combinedAttributes.schedule ?? null;
  const hasOd = Boolean(combinedAttributes.outsideDiameter);
  const hasWt = Boolean(combinedAttributes.wallThickness);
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

    // Package evidence can resolve the field without asking. The value is what
    // matters, not a passing mention of the field name.
    const packageValue = attribute ? packageAttributes[attribute.key] : undefined;
    if (packageValue) {
      const source =
        evidence.find((entry) => entry.text.toLowerCase().includes(packageValue.toLowerCase()))?.source ??
        evidence[0]?.source ?? "package";
      foundInPackage.push({ field, source, value: packageValue });
      continue;
    }

    if (isProcurementBlocking(specCategory, field)) {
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
  else if (foundInPackage.length > 0) outcome = "FOUND_IN_PACKAGE";

  const reason =
    outcome === "PROCEED"
      ? "All information required for a reliable procurement decision is present."
      : outcome === "DERIVED_FROM_STANDARD"
        ? `Derived ${derived.map((item) => item.field).join(", ")} from ${derived.map((item) => item.source).join(", ")}.`
        : outcome === "FOUND_IN_PACKAGE"
          ? `Resolved ${foundInPackage.map((item) => item.field).join(", ")} from the enquiry package.`
          : `Missing ${uniqueBlocking.join(", ")} prevents a reliable procurement decision.`;

  return {
    outcome,
    canProcure,
    blockingMissing: uniqueBlocking,
    foundInPackage,
    resolvedOnLine,
    derived,
    ignoredOptional,
    reason,
  };
}

function safeParseSpec(raw: string): { category?: string | null; attributes?: Record<string, string>; missingRequired?: string[] } | null {
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return null;
    return parsed as { category?: string | null; attributes?: Record<string, string>; missingRequired?: string[] };
  } catch {
    return null;
  }
}
