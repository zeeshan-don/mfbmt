import { parseJson } from "../json";

export const requisitionGasketHandoffHold = "This gasket needs a verified technical supplier match before Argus can request a quote.";

type ItemWithAppendix = { description: string; category?: string | null; extractedJson?: string | null };

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

/** The explicit hold may not be cleared by a generic owner-review badge or by
 * a positive match against the short title. Fall back to the preserved typed
 * appendix cell for earlier rows that predate the specific marker. */
export function requisitionGasketDiscoveryHeld(item: ItemWithAppendix): boolean {
  const stored = record(parseJson<unknown>(item.extractedJson, null));
  const rowReview = record(stored?.rowReview);
  const flags = rowReview?.flags;
  if (Array.isArray(flags) && flags.includes("requisition_appendix_rfq_handoff_missing")) return true;
  if (!/\bgaskets?\b/i.test(item.description + " " + (item.category ?? ""))) return false;
  const fields = record(stored?.otherSpecs);
  const appendix = record(record(stored?.procurementEvidence)?.otherFields)?.["Technical appendix"];
  return [fields?.source_technical_appendix, record(appendix)?.value].some(v => typeof v === "string" && v.trim().length > 0);
}
