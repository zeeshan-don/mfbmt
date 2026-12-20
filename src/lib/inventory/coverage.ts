import { isStockStale, stockSplit } from "./matching";
import { requisitionGasketDiscoveryHeld } from "../intake/requisitionGasketHold";

type CoverageLine = {
  description?: string | null;
  category?: string | null;
  extractedJson?: string | null;
  quantity: number | null;
  quantityFromStock: number;
  inventoryStatus: string;
  inventoryCheckedAt: Date | null;
  stockIsStale: boolean;
  stockMatchStatus: string | null;
  matchedProductId: string | null;
};

export function inventoryCoverage(line: CoverageLine, now = new Date()) {
  const requested = line.quantity != null && Number.isFinite(line.quantity) && line.quantity > 0 ? line.quantity : null;
  // A legacy generic inventory match cannot credit a protected technical row.
  if (requisitionGasketDiscoveryHeld({ ...line, description: line.description ?? "" })) {
    return { fromStock: 0, toSource: requested, covered: false, status: "CLARIFY" };
  }
  const freshCheck = !line.stockIsStale && !isStockStale(line.inventoryCheckedAt, now);
  const verified = freshCheck && Boolean(line.matchedProductId) &&
    (line.stockMatchStatus === "EXACT" || line.stockMatchStatus === "EQUIVALENT") &&
    (line.inventoryStatus === "AVAILABLE" || line.inventoryStatus === "PARTIAL");
  if (requested == null) return { fromStock: 0, toSource: null, covered: false, status: "CLARIFY" };

  const { fromStock, toSource } = stockSplit(requested, verified ? line.quantityFromStock : 0);
  const covered = fromStock > 0 && toSource === 0;
  const status = covered ? "AVAILABLE" : fromStock > 0 ? "PARTIAL"
    : line.inventoryStatus === "CLARIFY" ? "CLARIFY"
    : line.inventoryStatus === "NOT_CONFIGURED" ? "NOT_CONFIGURED"
    : freshCheck && line.inventoryStatus === "NONE" ? "NONE" : "UNCHECKED";
  return { fromStock, toSource, covered, status };
}
