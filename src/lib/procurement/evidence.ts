import type { SupplierOffer } from "@prisma/client";
import { parseJson } from "@/lib/json";

/** Reads the supplier-reply link stored on an independent offer. */
export function supplierReplyEvidenceId(offer: Pick<SupplierOffer, "evidenceJson">) {
  const evidence = parseJson<{ supplierReplyId?: unknown } | null>(offer.evidenceJson, null);
  return typeof evidence?.supplierReplyId === "string" ? evidence.supplierReplyId : null;
}
