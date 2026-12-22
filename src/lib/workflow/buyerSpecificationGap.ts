import { procurementUnit } from "../catalog/procurementUnits";
import { parseJson } from "../json";
import { procurementReadiness } from "./procurementReadiness";

type ProcurementLine = Parameters<typeof procurementReadiness>[0] & { specSource?: string | null };
type Evidence = {
  procurementEvidence?: {
    sourceDocumentId?: string;
    description?: string;
    quantity?: number | null;
    unit?: string | null;
    filename?: string;
    rowNumber?: number;
    fields?: { partNumber?: {value?: unknown} };
  };
};

export type BuyerSpecificationGap = {
  kind: "shellac-container" | "sack-order-basis" | "unidentified-unifix";
  question: string;
  sourceMessageId: string;
  rowNumber: number;
};

const display = (value:string) => value.replace(/\s+/g, " ").trim();
const dimensionsOnly = /^(?:m\s*)?\d+(?:[.,/]\d+)?\s*(?:mm|cm|inch(?:es)?|in\.?|["″])?(?:\s*[x×*]\s*(?:m\s*)?\d+(?:[.,/]\d+)?\s*(?:mm|cm|inch(?:es)?|in\.?|["″])?)*$/i;

function hasOnlyUnifixAndSize(description:string): boolean {
  // Names and dimensional qualifiers can occur in either order. A nominal M
  // size is still only a dimension, not enough to choose a product family.
  const parts=description.split(/\bunifix\b/i);
  if (parts.length!==2) return false;
  const before=parts[0].trim(), after=parts[1].trim();
  return !(before && after) && (!before && !after || dimensionsOnly.test(before||after));
}

/**
 * Distinguishes a few source-proven commercial ambiguities from failures to read
 * the source. Does not classify a product, fill a field, qualify a supplier, or
 * authorize an email. A different/unknown hold continues on its existing route.
 */
export function buyerSpecificationGap(line: ProcurementLine): BuyerSpecificationGap | null {
  if (line.specSource !== "EXTRACTED") return null;
  const readiness = procurementReadiness(line);
  if (readiness.canRequest || !readiness.reasons.includes("category_uncertain") ||
      readiness.reasons.some(reason => reason !== "category_uncertain" && reason !== "missing:product identity" &&
        reason !== "missing:product type" && reason !== "missing:size")) return null;
  const evidence = parseJson<Evidence>(line.extractedJson, {}).procurementEvidence;
  if (!evidence?.sourceDocumentId || evidence.filename !== "Email body" ||
      !Number.isSafeInteger(evidence.rowNumber) || !evidence.rowNumber || evidence.rowNumber < 1 ||
      typeof evidence.description !== "string" || display(evidence.description) !== display(line.description) ||
      evidence.quantity !== line.quantity || !procurementUnit(line.unit) ||
      procurementUnit(evidence.unit) !== procurementUnit(line.unit)) return null;

  const description = display(evidence.description);
  const base = { sourceMessageId: evidence.sourceDocumentId, rowNumber: evidence.rowNumber };
  // Do not ask for a known volume or substitute a known catalogue reference.
  const hasPart = typeof evidence.fields?.partNumber?.value === "string" &&
    /^(?=.{3,100}$)(?=[a-z0-9./_-]*\d)[a-z0-9][a-z0-9./_-]+$/i.test(evidence.fields.partNumber.value.trim());
  if (hasPart || /\b(?:p\/n|part no\.?|catalog(?:ue)? no\.?|sku)\s*[:#]?\s*[a-z0-9./_-]*\d/i.test(description)) return null;

  if (/^(?:shellac\s+bottles?|bottles?\s+(?:of\s+)?shellac)$/i.test(description)) {
    return { ...base, kind: "shellac-container",
      question: "Does this mean shellac supplied in a bottle, or an empty bottle? Please confirm the fill volume or container size, as applicable." };
  }
  if (/^jute\s+sacks?(?:\s*[-,:]?\s*\d+(?:[.,]\d+)?\s*kg)?$/i.test(description) &&
      (procurementUnit(line.unit) === "kg" || /\d\s*kg$/i.test(description))) {
    return { ...base, kind: "sack-order-basis",
      question: "Does the kg figure mean total order weight or how much each sack must hold? If it is a per-sack capacity, how many sacks are required?" };
  }
  if (hasOnlyUnifixAndSize(description)) {
    return { ...base, kind: "unidentified-unifix",
      question: "For this Unifix variant, please confirm which product it is or provide the exact manufacturer and catalogue part number." };
  }
  return null;
}