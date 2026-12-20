/**
 * Row-level source evidence.
 *
 * The AI interprets the document; this module only records what the row itself
 * says. It never fills a value from a neighbouring row, from the product family
 * or from the catalogue, and it never rewrites the model's description unless the
 * row text explicitly contains a distinguishing token the model dropped.
 *
 * Two rules matter for industrial RFQs:
 *  - A bare "NUT" is not a hex nut. Without an explicit qualifier the type is
 *    ambiguous and stays review-required.
 *  - A finish token ("EG Finish", "FG Finish") is a part identity. It is copied
 *    from the row verbatim, and when the OCR reading of the same row differs from
 *    the model reading, both observations are kept and the line is flagged.
 */
import { quoteBlockingMessage } from "../fasteners/requirements";
import type { ExtractedItem } from "../validation/extraction";
import { statedAnchorDesignation, cataloguedStudAnchor, normalizeFinishValue, type FastenerFinish } from "../fasteners/spec";

/** Qualified product types, longest first so "HEX NUT" beats "NUT". */
const PRODUCT_TYPES = [
  "HEAVY HEX NUT",
  "NYLON INSERT NUT",
  "SOCKET HEAD CAP SCREW",
  "HEX CAP SCREW",
  "COUPLING NUT",
  "FLANGE NUT",
  "SPRING WASHER",
  "FLAT WASHER",
  "SQUARE NUT",
  "WING NUT",
  "LOCK NUT",
  "JAM NUT",
  "CAP NUT",
  "DOME NUT",
  "TEE NUT",
  "HEX NUT",
  "HEX BOLT",
  "U-BOLT",
  "DROP IN ANCHOR",
] as const;

/**
 * Nouns whose qualifier changes the part identity. A bare "NUT" is not a hex nut;
 * washers and anchors are not listed because their family wording is not a
 * distinguishing qualifier on its own.
 */
const BARE_NOUNS = ["NUT", "BOLT", "SCREW"] as const;

export type FinishObservation = {
  /** Exactly as written on the row ("EG", "FG"), never canonicalised. */
  originalToken: string | null;
  /** Only when the wording maps unambiguously onto a supported finish. */
  normalized: FastenerFinish | null;
  /** Independent OCR reading of the same row, when one exists. */
  ocrToken: string | null;
  /** True when OCR and the row description name different tokens. */
  disagreement: boolean;
  reviewRequired: boolean;
};

export type ProductTypeObservation = {
  /** Explicit qualifier present in the row source ("HEX NUT"), else null. */
  stated: string | null;
  /** A bare NUT/BOLT/... with no qualifier: the type must be confirmed. */
  ambiguous: boolean;
  /** True when the qualifier was restored into the description from the source. */
  restored: boolean;
  reviewRequired: boolean;
};

export type RowSourceEvidence = {
  /** The row text the description was read from, verbatim. */
  originalDescription: string;
  rowRef: string | null;
  productType: ProductTypeObservation;
  finish: FinishObservation;
  confidence: number;
  reviewRequired: boolean;
  note: string | null;
};

/** "EG Finish", "FG FINISH", "HDG finish" — a token bound to the word finish. */
const FINISH_TOKEN = /\b(EG|FG|HDG|ZP|ZN|GEOMET|DACROMET)\b[\s-]*(?:finish|coating|plated)\b/i;

/** Longer wordings that map onto a supported finish value. */
const SPOKEN_FINISH: Array<{ re: RegExp; value: FastenerFinish }> = [
  { re: /\bhot[\s-]*dip\s*galvani[sz]ed\b/i, value: "HOT_DIP_GALVANIZED" },
  { re: /\belectro[\s-]*galvani[sz]ed\b/i, value: "ZINC_PLATED" },
  { re: /\bzinc\s*plated?\b/i, value: "ZINC_PLATED" },
  { re: /\bblack\s*oxide\b/i, value: "BLACK_OXIDE" },
  { re: /\bpassivat(?:ed|ion)\b/i, value: "PASSIVATED" },
  { re: /\bplain\b|\buncoated\b/i, value: "PLAIN" },
];

export function finishTokenIn(text: string | null | undefined): string | null {
  if (!text) return null;
  const match = text.match(FINISH_TOKEN);
  return match?.[1] ?? null;
}

/** A supported canonical finish, only when the wording supports it. */
export function normalizedFinishIn(text: string | null | undefined): FastenerFinish | null {
  if (!text) return null;
  for (const entry of SPOKEN_FINISH) {
    if (entry.re.test(text)) return entry.value;
  }
  // A bare two-letter token is a customer abbreviation, not a canonical finish.
  if (FINISH_TOKEN.test(text)) return null;
  return normalizeFinishValue(text);
}

export function productTypeIn(text: string | null | undefined): Pick<ProductTypeObservation, "stated" | "ambiguous"> {
  if (!text) return { stated: null, ambiguous: false };
  if (statedAnchorDesignation(text)) return { stated: "ANCHOR BOLT", ambiguous: false };
  if (cataloguedStudAnchor(text)) return { stated: "STUD ANCHOR BOLT", ambiguous: false };
  const upper = text.toUpperCase();
  for (const type of PRODUCT_TYPES) {
    if (new RegExp(`\\b${type.replace(/[-]/g, "[- ]")}\\b`).test(upper)) {
      return { stated: type, ambiguous: false };
    }
  }
  const bare = BARE_NOUNS.find((noun) => new RegExp(`\\b${noun}\\b`).test(upper)) ?? null;
  return { stated: null, ambiguous: Boolean(bare) };
}

/**
 * Restores a qualifier the model dropped, but only when the row itself states it.
 * Never invents one: a bare "NUT" stays bare and is flagged instead.
 */
export function restoreStatedType(description: string, sourceRow: string): { description: string; restored: boolean } {
  const { stated } = productTypeIn(sourceRow);
  if (!stated) return { description, restored: false };
  if (productTypeIn(description).stated) return { description, restored: false };
  const noun = BARE_NOUNS.find((value) => stated.endsWith(value));
  if (!noun) return { description, restored: false };
  const pattern = new RegExp(`\\b${noun}\\b`, "i");
  if (!pattern.test(description)) return { description, restored: false };
  // Replace only the noun, keeping the row's own wording around it.
  return { description: description.replace(pattern, stated), restored: true };
}

function normalizeForCompare(value: string): string {
  return value
    .toUpperCase()
    .replace(/[^A-Z0-9 ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function partNumberIn(text: string): string | null {
  const match = text.match(/\b(?:P\/N|PART\s*NO)\s*[:.]?\s*([A-Z]{0,3}\d{4,})\b/i);
  if (match) return match[1].toUpperCase();
  const bare = text.match(/\b[A-Z]{2,4}\d{4,}\b/i);
  return bare ? bare[0].toUpperCase() : null;
}

export type SourceRow = { text: string; ref: string | null };

/**
 * Source rows for one document: table rows when the document has them, otherwise
 * text lines. Table rows are already one product per row; text rows are the
 * lines that carry product evidence.
 */
export function sourceRowsFrom(
  documents: Array<{ filename: string; text: string; tables?: Array<{
    page?: number | null;
    sheet?: string | null;
    rows: Array<{ cells: string[]; rowNumber?: number }>;
  }> }>,
): SourceRow[] {
  const rows: SourceRow[] = [];
  for (const doc of documents) {
    const tables = doc.tables ?? [];
    if (tables.length > 0) {
      for (const table of tables) {
        for (const [index, row] of table.rows.entries()) {
          const text = row.cells.join(" ").trim();
          const location = table.sheet ? ` · ${table.sheet}` : table.page ? ` page ${table.page}` : "";
          if (text) rows.push({ text, ref: `${doc.filename}${location} row ${row.rowNumber ?? index + 1}` });
        }
      }
      continue;
    }
    for (const [index, line] of doc.text.split(/\r?\n/).entries()) {
      const text = line.trim();
      if (text.length >= 3) rows.push({ text, ref: `${doc.filename} line ${index + 1}` });
    }
  }
  return rows;
}

/**
 * Finds the row an extracted line came from. A part number is decisive; otherwise
 * the row with the most overlapping words wins, and a weak match is no match.
 */
export function findSourceRow(item: ExtractedItem, rows: SourceRow[]): SourceRow | null {
  const partNumber = partNumberIn(item.description) ?? partNumberIn(item.otherSpecs?.partNumber ?? "");
  if (partNumber) {
    const exact = rows.filter((row) => partNumberIn(row.text) === partNumber);
    return exact.length === 1 ? exact[0] : null;
  }
  const itemDiameter = item.description.match(/\bM\s*(\d+(?:\.\d+)?)\b/i)?.[1];
  const itemTokens = new Set(normalizeForCompare(item.description.replace(FINISH_TOKEN, " ")).split(" ").filter((token) => token.length > 2));
  if (itemTokens.size === 0) return null;
  let bestRow: SourceRow | null = null;
  let bestScore = 1;
  for (const row of rows) {
    const rowDiameter = row.text.match(/\bM\s*(\d+(?:\.\d+)?)\b/i)?.[1];
    if (itemDiameter && rowDiameter !== itemDiameter) continue;
    const rowTokens = new Set(normalizeForCompare(row.text.replace(FINISH_TOKEN, " ")).split(" "));
    let score = 0;
    for (const token of itemTokens) if (rowTokens.has(token)) score++;
    if (score > bestScore) {
      bestScore = score;
      bestRow = row;
    } else if (score === bestScore) {
      bestRow = null;
    }
  }
  return bestRow;
}

/**
 * Records the evidence for one line and returns the description to keep. The
 * finish comes from this row only; a disagreement with OCR is preserved, never
 * resolved silently.
 */
export function evidenceForItem(
  item: ExtractedItem,
  row: SourceRow | null,
  options: { ocrText?: string | null } = {},
): { description: string; evidence: RowSourceEvidence } {
  const sourceText = row?.text ?? "";
  const originalFinish = finishTokenIn(item.description) ?? finishTokenIn(sourceText);
  const ocrLine = options.ocrText ? ocrLineFor(item, options.ocrText) : null;
  const ocrFinish = finishTokenIn(ocrLine);

  const disagreement = Boolean(originalFinish && ocrFinish && originalFinish.toUpperCase() !== ocrFinish.toUpperCase());
  const normalized = normalizedFinishIn(sourceText) ?? normalizedFinishIn(item.description);

  const type = productTypeIn(sourceText || item.description);
  const modelType = productTypeIn(item.description).stated;
  const { description, restored } = type.ambiguous && modelType
    ? { description: item.description.replace(new RegExp(`\\b${modelType.replace(/-/g, "[- ]")}\\b`, "i"), modelType.split(" ").at(-1) ?? modelType), restored: false }
    : restoreStatedType(item.description, sourceText);

  const finishReview = disagreement || (!originalFinish && !normalized);
  const typeReview = type.ambiguous || restored;
  const evidence: RowSourceEvidence = {
    originalDescription: sourceText || item.description,
    rowRef: row?.ref ?? null,
    productType: {
      stated: type.stated,
      ambiguous: type.ambiguous,
      restored,
      reviewRequired: typeReview,
    },
    finish: {
      originalToken: originalFinish,
      normalized,
      ocrToken: ocrFinish,
      disagreement,
      reviewRequired: finishReview,
    },
    confidence: disagreement ? 0.3 : type.ambiguous ? 0.6 : 0.9,
    reviewRequired: finishReview || typeReview,
    note: disagreement
      ? `The image text and the OCR reading disagree on the finish (${originalFinish} vs ${ocrFinish}); both are kept for review.`
      : type.ambiguous
        ? "The row names a nut/bolt/washer without a qualifying type; confirm the type before quoting."
        : restored
          ? `The qualifier "${type.stated}" was restored from the source row.`
          : null,
  };
  return { description, evidence };
}

/**
 * The OCR line for this row only. A wider window would pull the neighbouring
 * row's finish token into the comparison and invent a disagreement.
 */
function ocrLineFor(item: ExtractedItem, ocrText: string): string | null {
  return findSourceRow(item, sourceRowsFrom([{ filename: "", text: ocrText }]))?.text ?? null;
}

/**
 * Attaches row evidence to finalized items. Pure: it returns new item objects and
 * leaves the description untouched unless a qualifier was explicitly restored.
 */
export function attachRowEvidence<T extends ExtractedItem>(
  items: T[],
  rows: SourceRow[],
  options: { ocrText?: string | null } = {},
): T[] {
  if (rows.length === 0) return items;
  return items.map((item) => {
    const row = findSourceRow(item, rows);
    const { description, evidence } = evidenceForItem(item, row, options);
    const missing = new Set(item.missingFields ?? []);
    if (evidence.finish.disagreement) missing.add("Finish (confirm)");
    if (evidence.productType.ambiguous) missing.add("Product type");
    let spec = item.fastenerSpec;
    if (spec && evidence.productType.ambiguous) {
      const provenance = { ...spec.provenance };
      delete provenance.type;
      spec = { ...spec, type: null, provenance };
    }
    return {
      ...item,
      description,
      fastenerSpec: spec,
      ...(spec && evidence.productType.ambiguous && "clarificationQuestion" in item
        ? { clarificationQuestion: quoteBlockingMessage(spec) || null } : {}),
      missingFields: [...missing],
      sourceEvidence: evidence,
    };
  });
}
