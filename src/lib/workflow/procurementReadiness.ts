import { evaluateFastenerReadiness } from "../fasteners/requirements";
import { parseFastenerSpecJson } from "../fasteners/spec";
import { parseStringArray, parseJson } from "../json";
import { procurementUnit } from "../catalog/procurementUnits";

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
  for (const label of unresolved) {
    if (!advisory.has(label.toLowerCase())) missing.set(label.toLowerCase(), label);
  }
  for (const { label } of fastenerReadiness?.quoteMissing ?? []) missing.set(label.toLowerCase(), label);
  if (!line.description.trim()) missing.set("product identity", "Product identity");
  if (line.quantity == null || !Number.isFinite(line.quantity) || line.quantity <= 0) missing.set("quantity", "Quantity");
  if (!procurementUnit(line.unit)) missing.set("unit", "Unit");
  const row = parseJson<{ rowReview?: { flags?: string[]; reviewed?: boolean } }>(line.extractedJson, {}).rowReview;
  const review = row?.reviewed ? [] : row?.flags ?? [];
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
