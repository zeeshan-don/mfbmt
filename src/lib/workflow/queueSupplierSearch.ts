import { currentInventoryCoverage } from "../inventory/currentCoverage";
import { db } from "../db";
import { JOB_TYPES } from "../constants";
import { enqueueJob } from "./jobs";
import { supplierSearchEligibility } from "./supplierSearchEligibility";

export async function queueSupplierSearch(itemId: string, mode: "QUICK" | "DEEP" = "QUICK") {
  return db.$transaction(async (tx) => {
    const item = await tx.enquiryItem.findUnique({ where: { id: itemId } });
    if (!item) return { ok: false as const, error: "Product line not found." };
    const [current] = await currentInventoryCoverage([item], tx);
    const state = supplierSearchEligibility(current);
    if (state.covered) return { ok: false as const, error: "Verified stock covers this line." };
    if (!state.eligible && (mode !== "QUICK" || !state.discoveryOnly)) {
      return { ok: false as const, error: "Resolve the required product details before searching suppliers." };
    }
    if (state.queued || state.searching) return { ok: true as const, enquiryId: item.enquiryId };
    const claimed = await tx.enquiryItem.updateMany({
      where: { id: itemId, retiredAt: null, updatedAt: item.updatedAt, sourcingStatus: { notIn: ["QUEUED", "SEARCHING"] } },
      data: { sourcingStatus: "QUEUED" },
    });
    if (!claimed.count) return { ok: false as const, error: "The line changed. Refresh its sourcing status and try again." };
    await enqueueJob({
      type: mode === "DEEP" ? JOB_TYPES.RUN_DEEP_RESEARCH : JOB_TYPES.RUN_SOURCING,
      payload: { enquiryItemId: item.id, discoveryOnly: state.discoveryOnly },
      idempotencyKey: `sourcing:${item.id}:manual:${item.updatedAt.toISOString()}`,
      ...(mode === "DEEP" ? { maxAttempts: 2 } : {}),
    }, tx);
    return { ok: true as const, enquiryId: item.enquiryId };
  });
}
