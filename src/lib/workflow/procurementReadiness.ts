import { evaluateFastenerReadiness } from "../fasteners/requirements";
import { parseFastenerSpecJson } from "../fasteners/spec";
import { parseStringArray, parseJson } from "../json";
import { procurementUnit } from "../catalog/procurementUnits";
import { isProcurementBlocking, evaluateProcurementSufficiency } from "./procurementSufficiency";
import { parseIndustrialSpecJson } from "../catalog/industrialSpec";
import { inspectStoredLineEvidence } from "./sourceRowSafety";
import { requisitionGasketDiscoveryHeld } from "../intake/requisitionGasketHold";

type ReviewLine = {
  description: string;
  category?: string | null;
  quantity: number | null;
  unit: string | null;
  missingFields: string;
  reviewStatus?: string;
  retiredAt?: Date | null;
  extractedJson?: string | null;
  fastenerSpecJson?: string | null;
  industrialSpecJson?: string | null;
  specConfirmedAt?: Date | null;
};

export function procurementReadiness(line: ReviewLine) {
  const missing = new Map<string, string>();
  const fastener = parseFastenerSpecJson(line.fastenerSpecJson);
  const fastenerReadiness = fastener ? evaluateFastenerReadiness(fastener) : null;
  const advisory = new Set(fastenerReadiness?.clarifications.map(({ label }) => label.toLowerCase()));
  // Pipe fittings use the stated schedule or wall thickness. Pressure class is
  // a separate requirement for valves and flanges.
  if (/^(?:stainless steel |pipe )?fittings$/i.test(line.category ?? "")) advisory.add("pressure class");
  const unresolved = parseStringArray(line.missingFields);
  // Procurement sufficiency: a missing field only blocks readiness when it is
  // genuinely essential for a reliable procurement decision. Optional or
  // derivable attributes are ignored here (see procurementSufficiency.ts).
  const sufficiency = evaluateProcurementSufficiency(
    {
      description: line.description,
      category: line.category,
      quantity: line.quantity,
      unit: line.unit,
      missingFields: line.missingFields,
      industrialSpecJson: line.industrialSpecJson,
    },
  );
  const ignoredOptional = new Set(sufficiency.ignoredOptional.map((value) => value.toLowerCase()));
  const resolvedOnLine = new Set(sufficiency.resolvedOnLine.map((item) => item.field.toLowerCase()));
  for (const label of unresolved) {
    const normalized = label.toLowerCase();
    if (advisory.has(normalized)) continue;
    if (ignoredOptional.has(normalized)) continue;
    if (resolvedOnLine.has(normalized)) continue;
    if (!isProcurementBlocking(line.category, label, line.description)) continue;
    missing.set(normalized, label);
  }
  for (const { label } of fastenerReadiness?.quoteMissing ?? []) missing.set(label.toLowerCase(), label);
  if (!line.description.trim()) missing.set("product identity", "Product identity");
  if (line.quantity == null || !Number.isFinite(line.quantity) || line.quantity <= 0) missing.set("quantity", "Quantity");
  if (!procurementUnit(line.unit)) missing.set("unit", "Unit");
  const source = parseJson<{
    rowReview?: { flags?: string[]; reviewed?: boolean };
    procurementIssues?: string[];
  }>(line.extractedJson, {});
  const review = source.rowReview?.reviewed ? [] : [...(source.rowReview?.flags ?? [])];
  if (requisitionGasketDiscoveryHeld(line) && !review.includes("requisition_appendix_rfq_handoff_missing")) {
    review.push("requisition_appendix_rfq_handoff_missing");
  }
  const spec = parseIndustrialSpecJson(line.industrialSpecJson);
  if (spec && inspectStoredLineEvidence(spec, line.description).unboundFields.length) {
    review.push("unverified_package_specs");
  }
  // Previous persistence could default a blank/invalid source unit.
  if (!(line.specConfirmedAt || line.reviewStatus === "CONFIRMED") &&
      source.procurementIssues?.includes("unit_missing_or_invalid")) {
    missing.set("unit", "Unit");
  }
  const excluded = Boolean(line.retiredAt || line.reviewStatus === "REJECTED");
  const missingFields = [...missing.values()];

  const reasons = [
    ...(excluded ? ["inactive_source_row"] : []),
    ...[...missing.keys()].map((key) => `missing:${key}`),
    ...review,
  ];
  return {
    status: excluded ? "BLOCKED" : review.length ? "NEEDS_REVIEW"
      : missingFields.length ? "NEEDS_CLARIFICATION" : "READY_FOR_RFQ",
    canRequest: !reasons.length,
    hasClarification: missingFields.length > 0 || unresolved.some((label) => advisory.has(label.toLowerCase())),
    missingFields,
    reasons,
  };
}

export const activeProcurementLines = { retiredAt: null, reviewStatus: { not: "REJECTED" } } as const;

export function procurementSummary(lines: ReviewLine[]) {
  const demand = lines.filter((line) => !line.retiredAt && line.reviewStatus !== "REJECTED").map(procurementReadiness);
  return {
    total: demand.length,
    needsClarification: demand.filter((line) => line.hasClarification).length,
    missingCritical: demand.filter((line) => line.missingFields.length > 0).length,
    readyForRfq: demand.filter((line) => line.canRequest).length,
    needsReview: demand.filter((line) => line.status === "NEEDS_REVIEW").length,
  };
}
