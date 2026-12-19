import {
  schemaFor,
  withoutPackageValveMetadata,
  type IndustrialSpec,
} from "../catalog/industrialSpec";

/**
 * Old builds could copy specs from unscoped package text into the structured
 * spec and top-level item fields. Do not assume the latter are safe. Keep the
 * saved/audited values, but hold the affected line until confirmed or reread.
 * The existing legacy valve repair derives only from its own source row.
 */
export function inspectStoredLineEvidence(input: IndustrialSpec, description: string): {
  spec: IndustrialSpec;
  unboundFields: string[];
} {
  const spec = withoutPackageValveMetadata(input, description);
  const unboundFields = Object.entries(spec.attributeProvenance ?? {})
    .filter(([key, origin]) => spec.attributes[key] &&
      origin.source === "DOCUMENT_EXTRACTED" && /^package(?::|$)/i.test(origin.ref ?? ""))
    .map(([key]) => key);
  if (!unboundFields.length) return { spec, unboundFields };
  const attributes = { ...spec.attributes };
  const provenance = { ...spec.attributeProvenance };
  for (const key of unboundFields) {
    delete attributes[key];
    delete provenance[key];
  }
  const schema = schemaFor(spec.category) ?? [];
  return {
    unboundFields,
    spec: {
      ...spec, attributes, attributeProvenance: provenance,
      missingRequired: schema.filter((field) => field.required && !attributes[field.key]).map((field) => field.label),
      missingOptional: schema.filter((field) => !field.required && !attributes[field.key]).map((field) => field.label),
    },
  };
}
