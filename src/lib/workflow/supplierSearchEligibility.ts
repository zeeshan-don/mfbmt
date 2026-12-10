import { isServiceRequest } from "../catalog/industrialSpec";
import { procurementUnit } from "../catalog/procurementUnits";
import { inventoryCoverage } from "../inventory/coverage";
import { procurementReadiness } from "./procurementReadiness";

export type SupplierSearchLine = Parameters<typeof procurementReadiness>[0] & Parameters<typeof inventoryCoverage>[0] & {
  sourcingStatus: string;
  size?: string | null;
  material?: string | null;
  standard?: string | null;
  pressureRating?: string | null;
  schedule?: string | null;
};

export function supplierSearchEligibility(line: SupplierSearchLine) {
  const coverage = inventoryCoverage(line);
  const readiness = procurementReadiness(line);
  const service = isServiceRequest(line.category, line.description);
  const hasShortage = coverage.toSource != null && coverage.toSource > 0;
  const eligible = hasShortage && readiness.canRequest && !service;
  const discoveryOnly = hasShortage && !eligible && !service && readiness.status === "NEEDS_CLARIFICATION"
    && Boolean(procurementUnit(line.unit) && line.size && (line.material || line.standard || line.pressureRating || line.schedule))
    && !readiness.missingFields.some((field) => /^(?:product identity|product type|size|quantity|unit)$/i.test(field));
  const searching = line.sourcingStatus === "SEARCHING";
  const queued = line.sourcingStatus === "QUEUED";
  return { ...coverage, eligible, discoveryOnly, searching, queued, service,
    showSearch: (eligible || discoveryOnly) && !searching && !queued,
    failed: line.sourcingStatus === "FAILED", reasons: readiness.reasons };
}
