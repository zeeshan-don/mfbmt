import { RETIRED_PROCUREMENT_REASON } from "../procurement/retiredWorkflow";

/** Historic per-line search API refuses without updating item or enqueueing work. */
export async function queueSupplierSearch(itemId: string, mode: "QUICK" | "DEEP" = "QUICK") {
  void itemId; void mode;
  return {ok:false as const,error:RETIRED_PROCUREMENT_REASON};
}
