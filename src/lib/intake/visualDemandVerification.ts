import type { SourceDocument } from "../ai/extract";
import { hasProductEvidence } from "../ai/segmentation";

export type VisualDemandCandidate = {
  sourceRef: string;
  description: string;
  quantity: number | null;
  unit?: string | null;
};

export type VisualDemandProofRow = {
  sourceDocumentId: string;
  filename: string;
  rowNumber: number;
  sourceRef: string;
  description: string;
  quantity: number;
  unit: string;
  originalText: string;
};

type HoldReason =
  | "ambiguous_source" | "unsupported_source" | "unreliable_ocr"
  | "unstructured_ocr" | "incomplete_ocr_rows" | "invalid_demand_row"
  | "unknown_candidate_row" | "duplicate_candidate_row" | "candidate_mismatch"
  | "missing_candidate_rows";

export type VisualDemandVerification =
  | { verified: true; rows: VisualDemandProofRow[] }
  | { verified: false; reason: HoldReason };

const MIN_OCR_CONFIDENCE = 95;
const MAX_ROWS = 100;
const MAX_OCR_CHARS = 60_000;
const COMMERCIAL_TEXT = /\b(?:deliver(?:y|ed)\s+(?:in|within|by|to|date|address|charges?)|lead\s+time|working\s+days?|calendar\s+days?)\b/i;
const NON_PRODUCT_START = /^(?:please|kindly|ignore|note|delivery|freight|shipping|subtotal|total|terms|payment|quotation|discount|services?|tax)\b/i;

// No unit guessing, broad conversions, or inferred pack counts.
const UNIT_ALIASES = new Map(Object.entries({
  pc: "pcs", pcs: "pcs", piece: "pcs", pieces: "pcs", ea: "pcs", each: "pcs", nos: "pcs",
  set: "set", sets: "set", pair: "pair", pairs: "pair", lot: "lot", lots: "lot",
  kg: "kg", kilogram: "kg", kilograms: "kg",
  metre: "m", meter: "m", metres: "m", meters: "m", mtr: "m", mtrs: "m",
  box: "box", boxes: "box", kit: "kit", kits: "kit", roll: "roll", rolls: "roll",
}));

function unitOf(value?: string | null): string | null {
  const literal = value?.trim() ?? "";
  // Lowercase "m" denotes metres. Don't reinterpret a bare capital "M".
  return literal === "m" ? "m" : UNIT_ALIASES.get(literal.toLowerCase()) ?? null;
}

function sameDescription(left: string, right: string): boolean {
  const spacing = (value: string) => value.replace(/[ \t\u00a0]+/g, " ").trim();
  // Lossy punctuation, grade/SKU case, digit repairs, and fuzzy matches can
  // change a specification. They should not release this hold.
  return spacing(left) === spacing(right);
}

function readRows(document: SourceDocument, sourceDocumentId: string): VisualDemandVerification {
  // The raster extractor records independent Tesseract text and confidence.
  // A PDF's OCR/text/page renders do not offer the same completeness/readability
  // guarantees. Other raster formats remain held until the decoder can attest
  // that the file contains exactly one frame.
  const singleFrame = document.format === "JPEG" ||
    (document.format === "PNG" && document.metadata?.frameCount === 1);
  if (document.kind !== "image" || !singleFrame || document.pageCount !== 1 ||
    document.images?.length !== 1 || !document.images[0] ||
    (document.imagePages?.length && (document.imagePages.length !== 1 || document.imagePages[0] !== null)) ||
    document.recoveredFromSaved || document.unreadable !== false) {
    return { verified: false, reason: "unsupported_source" };
  }
  const confidence = document.metadata?.ocrConfidence;
  if (typeof confidence !== "number" || !Number.isFinite(confidence) || confidence < MIN_OCR_CONFIDENCE || confidence > 100 ||
    !document.text || document.text.length > MAX_OCR_CHARS || /[\u0000-\u0008\u000b-\u001f\u007f\uFFFD]/.test(document.text.replace(/\r\n/g, "\n"))) {
    return { verified: false, reason: "unreliable_ocr" };
  }
  // OCR line order alone cannot bind a number to a physical column. Require
  // visible separators, an explicit demand header, and a printed line count.
  // Do not select promising lines from the middle of an otherwise unproven page.
  const lines = document.text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const [header, ...rest] = lines;
  // Bind values by printed column labels, never by guessing which cell looks numeric.
  // Keep the numbered row index first so the entire physical sequence is still proved.
  const labels = (header ?? "").split("|").map(label => label.trim());
  const descriptionAt = labels.findIndex(label => /^(?:item\s+)?description$/i.test(label));
  const quantityAt = labels.findIndex(label => /^(?:qty|quantity)$/i.test(label));
  const unitAt = labels.findIndex(label => /^(?:unit|uom)$/i.test(label));
  if (labels.length !== 4 || !/^(?:line(?:\s+no\.?)?|item\s+no\.?)$/i.test(labels[0]) ||
      [descriptionAt, quantityAt, unitAt].some(position => position < 1)) {
    return { verified: false, reason: "unstructured_ocr" };
  }
  const footer = rest.pop();
  const count = /^(?:total\s+(?:item|product|demand)\s+lines|(?:item|product|demand)\s+line\s+count)\s*:\s*([1-9]\d{0,2})$/i.exec(footer ?? "");
  if (!count || Number(count[1]) !== rest.length || rest.length > MAX_ROWS) {
    return { verified: false, reason: "incomplete_ocr_rows" };
  }
  const rows: VisualDemandProofRow[] = [];
  for (const [index, originalText] of rest.entries()) {
    const cells = originalText.split("|").map((cell) => cell.trim());
    const line = cells[0], description = cells[descriptionAt], rawQuantity = cells[quantityAt], rawUnit = cells[unitAt];
    const rowNumber = index + 1;
    if (line !== String(rowNumber)) return { verified: false, reason: "incomplete_ocr_rows" };
    const unit = unitOf(rawUnit);
    // Only positive integers: commas, decimals, superscripts, and numbered
    // ranges in a flattened OCR read are not an unambiguous quantity proof.
    if (cells.length !== 4 || !description || description.length > 500 ||
      !hasProductEvidence(description) || NON_PRODUCT_START.test(description) || COMMERCIAL_TEXT.test(description) ||
      !rawQuantity || !/^[1-9]\d{0,8}$/.test(rawQuantity) || !unit) {
      return { verified: false, reason: "invalid_demand_row" };
    }
    rows.push({
      sourceDocumentId, filename: document.filename, rowNumber,
      sourceRef: document.filename + " image row " + rowNumber,
      description, quantity: Number(rawQuantity), unit, originalText,
    });
  }
  return { verified: true, rows };
}

/**
 * Verify all candidates against an independent, complete local OCR reading.
 * The caller must provide the original document analyses, not AI transcriptions,
 * and all visually accepted demand candidates from the same successful read.
 * A positive result corroborates only the values in `rows` (not model-only
 * attributes, document intent, or authority to contact suppliers).
 */
export function verifyVisualDemand(
  documents: readonly SourceDocument[],
  candidates: readonly VisualDemandCandidate[],
): VisualDemandVerification {
  if (!documents.length) return { verified: false, reason: "unsupported_source" };

  const ids = new Set<string>();
  const filenames = new Set<string>();
  const expected = new Map<string, VisualDemandProofRow>();
  for (const document of documents) {
    const id = document.id;
    const filenameKey = document.filename.normalize("NFC").trim().toLowerCase();
    if (!id?.trim() || !filenameKey || ids.has(id) || filenames.has(filenameKey)) {
      return { verified: false, reason: "ambiguous_source" };
    }
    ids.add(id);
    filenames.add(filenameKey);
    const source = readRows(document, id);
    if (!source.verified) return source;
    for (const row of source.rows) expected.set(row.sourceRef, row);
  }
  const seen = new Set<string>();
  for (const candidate of candidates) {
    const row = expected.get(candidate.sourceRef);
    if (!row) return { verified: false, reason: "unknown_candidate_row" };
    if (seen.has(row.sourceRef)) return { verified: false, reason: "duplicate_candidate_row" };
    seen.add(row.sourceRef);
    if (!sameDescription(row.description, candidate.description) ||
      row.quantity !== candidate.quantity || row.unit !== unitOf(candidate.unit)) {
      return { verified: false, reason: "candidate_mismatch" };
    }
  }

  return seen.size === expected.size
    ? { verified: true, rows: [...expected.values()] }
    : { verified: false, reason: "missing_candidate_rows" };
}
