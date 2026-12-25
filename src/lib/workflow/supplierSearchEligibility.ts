import { isServiceRequest } from "../catalog/industrialSpec";
import { inventoryCoverage } from "../inventory/coverage";
import { procurementReadiness } from "./procurementReadiness";

import { parseJson } from "../json";

export type SupplierSearchLine = Parameters<typeof procurementReadiness>[0] & Parameters<typeof inventoryCoverage>[0] & {
  sourcingStatus: string;
  matchedStockJson?: string | null;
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
    && Boolean(line.description && line.description.trim())
    && !readiness.missingFields.some((field) => /^(?:product identity|product type|quantity)$/i.test(field))
    && !readiness.missingFields.some((field) => /^(?:product identity|product type|size|quantity|unit)$/i.test(field));
  const searching = line.sourcingStatus === "SEARCHING";
  const queued = line.sourcingStatus === "QUEUED";
  const observation = parseJson<{confirmedZero?: boolean;note?: string;coverage?: {basis?: string;status?: string;fromStock?: number | null;productId?: string | null}}>(line.matchedStockJson, {}) ?? {};
  // A fresh match and NONE can also mean sourcing-first skipped an available SKU. Allocation zero is not physical zero.
  const physicalZero = observation.confirmedZero === true || (typeof observation.note==="string" && observation.note.endsWith(" matches the request and your company's stock is confirmed at zero.")) ||
    (observation.coverage?.basis === "PHYSICAL_MATCH" && observation.coverage.status === "CONFIRMED_SHORT" && observation.coverage.fromStock === 0 && observation.coverage.productId === line.matchedProductId);
  const stockKnown = ["AVAILABLE", "PARTIAL"].includes(coverage.status) || (coverage.status === "NONE" && Boolean(line.matchedProductId) && physicalZero && ["EXACT", "EQUIVALENT"].includes(line.stockMatchStatus ?? ""));
  const displayStatus = !stockKnown && coverage.status === "NONE" ? "UNKNOWN" : coverage.status;
  return { ...coverage, stockKnown, displayStatus, eligible, discoveryOnly, searching, queued, service,
    showSearch: (eligible || discoveryOnly) && !searching && !queued,
    failed: line.sourcingStatus === "FAILED", reasons: readiness.reasons };
}
