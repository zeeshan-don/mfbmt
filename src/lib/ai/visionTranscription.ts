import { z } from "zod";
import { env } from "../env";
import { completeJson, DATA_ONLY_RULE, type AIResult } from "./provider";
import { selectVisionModel } from "./vision-model";

/**
 * Stage 1 of the photographed-RFQ pipeline: reading, not deciding.
 *
 * The vision model reads the layout of the image and returns, per row, the
 * complete description exactly as printed plus the attributes it can actually
 * see, each with the row text that supports it. It is not allowed to contribute
 * an attribute without evidence, and every value is re-checked here against the
 * row wording before it is accepted. Stage 2 then normalises the accepted
 * wording with the deterministic parsers, so the model never becomes the
 * authority on a grade, standard or thread and cannot inflate the JSON until it
 * truncates.
 */

/** Bump when the transcription prompt or coercion changes. */
export const VISION_TRANSCRIPTION_PROMPT_VERSION = "2026-12-11.spec-checklist.1";

/**
 * Attributes every industrial product may have. Product-specific wording that
 * does not fit here goes into `extraAttributes`, so a valve, a chemical and a
 * bolt are not forced into one universal schema.
 */
export const VISION_ATTRIBUTE_KEYS = [
  "productFamily",
  "partNumber",
  "unit",
  "size",
  "length",
  "thread",
  "material",
  "grade",
  "finish",
  "standard",
  "certification",
] as const;
export type VisionAttributeKey = (typeof VISION_ATTRIBUTE_KEYS)[number];

/** A stated value plus the row wording that supports it. */
export type VisionAttribute = { value: string; evidence: string };

/** One row the model transcribed. Flags are filled by deterministic checks. */
export type VisionRow = {
  rowIndex: number;
  /** The row's wording, verbatim. Never rewritten by attribute normalisation. */
  description: string;
  sectionHeading: string | null;
  rowText: string;
  reference: boolean;
  quantity: number | null;
  /** Only attributes whose evidence was found in this row's own text. */
  attributes: Partial<Record<VisionAttributeKey, VisionAttribute>>;
  /** Product-specific attributes (pressure class, packing, country, etc.). */
  extraAttributes: Record<string, VisionAttribute>;
  unsure: boolean;
  unsureReason: string | null;
  /** Deterministic review flags (never from the model's own confidence). */
  flags: string[];
  reasons: string[];
};

export type VisionTranscription = {
  /** Identity explicitly reported by the provider for every accepted part. */
  providerModel?: string;
  pageRole?: "DEMAND" | "NON_DEMAND" | "UNCLEAR";
  rows: VisionRow[];
  /** Rows the model returned that could not be validated at all. */
  rejected: Array<{ rowIndex: number; error: string }>;
  rowCountSeen: number | null;
  unreadableParts: string[];
  notes: string | null;
  attempts: number;
  splitRetry: boolean;
};

export type VisionTranscriptionResult =
  | ({ ok: true } & VisionTranscription)
  | { ok: false; error: string; truncated: boolean; attempts: number; stopReason?: string; providerStatus?: number };

/**
 * The provider envelope is deliberately loose around rows: `rows` must be an
 * array, but each row is validated individually afterwards so one malformed
 * row cannot reject the entire read.
 */
const RawTranscriptionSchema = z.object({
  pageRole: z.unknown().optional(),
  rowCountSeen: z.unknown().optional(),
  rows: z.array(z.unknown()),
  unreadableParts: z.unknown().optional(),
  notes: z.unknown().optional(),
});

function textOf(value: unknown, max: number): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "object") return null;
  const text = String(value).replace(/\s+/g, " ").trim();
  return text ? text.slice(0, max) : null;
}

/** "1,600" → 1600, "1 600" → 1600, anything unreadable → null. Never guesses. */
export function coerceQuantity(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "number") {
    return Number.isFinite(value) && value > 0 ? value : null;
  }
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (!text) return null;
  const thousands = /^(\d{1,3}(?:[,\s]\d{3})+(?:\.\d+)?)$/.test(text);
  const numeric = Number(thousands ? text.replace(/[,\s]/g, "") : text.replace(",", "."));
  return Number.isFinite(numeric) && numeric > 0 ? numeric : null;
}

function coerceBoolean(value: unknown): boolean {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") return /^(?:true|yes|1)$/i.test(value.trim());
  return false;
}

/** Case- and punctuation-insensitive form used only to test grounding. */
export function groundingForm(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "")
    .trim();
}

/**
 * True when `fragment` is printed in `row`.
 *
 * Everything the vision model attributes to a row must be visible in that row's
 * own wording. This is what stops a plausible but unstated grade, standard or
 * finish from entering the enquiry: the model cannot attach a value to a row
 * that does not show it.
 */
export function isGroundedInRow(fragment: string, row: string): boolean {
  const needle = groundingForm(fragment);
  if (!needle) return false;
  const haystack = groundingForm(row);
  return haystack.includes(needle);
}

/**
 * Validates the model's per-row attributes against the row text it also
 * returned. An unsupported value is dropped (and the reason recorded), never
 * repaired into a different value.
 */
export function coerceVisionAttributes(
  raw: unknown,
  description: string,
): {
  attributes: Partial<Record<VisionAttributeKey, VisionAttribute>>;
  extraAttributes: Record<string, VisionAttribute>;
  dropped: string[];
} {
  const attributes: Partial<Record<VisionAttributeKey, VisionAttribute>> = {};
  const extraAttributes: Record<string, VisionAttribute> = {};
  const dropped: string[] = [];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { attributes, extraAttributes, dropped };
  }
  const source = raw as Record<string, unknown>;

  const accept = (key: string, entry: unknown): VisionAttribute | null => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
    const record = entry as Record<string, unknown>;
    const value = textOf(record.value, 120);
    if (!value) return null;
    const stated = textOf(record.evidence, 240);
    if (stated && isGroundedInRow(stated, description) && isGroundedInRow(value, stated)) {
      return { value, evidence: stated };
    }
    // The value itself is enough evidence when it is printed on the row.
    if (isGroundedInRow(value, description)) return { value, evidence: value };
    dropped.push(key);
    return null;
  };

  for (const key of VISION_ATTRIBUTE_KEYS) {
    const accepted = accept(key, source[key]);
    if (accepted) attributes[key] = accepted;
  }

  const extras = source.extraAttributes;
  const entries: Array<[string, unknown]> = Array.isArray(extras)
    ? extras.map((entry: unknown) => {
        const record = (entry ?? {}) as Record<string, unknown>;
        return [textOf(record.label, 40) ?? "", entry] as [string, unknown];
      })
    : extras && typeof extras === "object"
      ? Object.entries(extras as Record<string, unknown>)
      : [];
  for (const [label, entry] of entries.slice(0, 8)) {
    const name = label.trim();
    if (!name) continue;
    const normalized = entry && typeof entry === "object" && !Array.isArray(entry)
      ? entry
      : { value: (entry as Record<string, unknown>)?.value ?? entry, evidence: undefined };
    const accepted = accept(`extra:${name}`, normalized);
    if (accepted) extraAttributes[name.slice(0, 40)] = accepted;
  }

  return { attributes, extraAttributes, dropped };
}

function stringList(value: unknown, max: number, limit = 40): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((entry) => textOf(entry, max))
    .filter((entry): entry is string => Boolean(entry))
    .slice(0, limit);
}

/**
 * A quantity that exactly equals a stated dimension is a classic column-read
 * error (three metres read as "3"). The check is conservative and only adds a
 * review flag; it never changes or drops the quantity.
 */
export function dimensionQuantityWarning(description: string, quantity: number | null): string | null {
  if (quantity == null) return null;
  const numbers: number[] = [];
  for (const match of description.matchAll(/\b(\d+(?:\.\d+)?)\s*(?:mm|millimet(?:er|re)s?|m|meters?|metres?|inch(?:es)?|in|")\b/gi)) {
    numbers.push(Number(match[1]));
  }
  for (const match of description.matchAll(/\bM\s*(\d+(?:\.\d+)?)\b/gi)) {
    numbers.push(Number(match[1]));
  }
  if (!numbers.includes(quantity)) return null;
  return `Quantity ${quantity} is also a stated dimension, so the quantity column may have been misread.`;
}

/**
 * Flags a row when the OCR line for the same part number ends in a different
 * number than the image row. It requires a part-number match, so unrelated
 * numbers elsewhere in the OCR text cannot trigger it.
 */
export function ocrQuantityDisagreement(
  description: string,
  quantity: number | null,
  ocrText: string | null,
): string | null {
  if (quantity == null || !ocrText) return null;
  const partNumber = description.match(
    /\b(?:p\/n|part\s*(?:no\.?|number))\s*[:#-]?\s*([A-Z0-9][A-Z0-9./_-]{2,40})/i,
  )?.[1];
  if (!partNumber) return null;
  const lines = ocrText.split(/\r?\n/);
  const index = lines.findIndex((entry) => entry.toUpperCase().includes(partNumber.toUpperCase()));
  if (index < 0) return null;
  // A wrapped row puts the quantity on the next OCR line ("... SIZE 10 MM 3"
  // then "METER LENGTH 3,950"), so the continuation must be read before the
  // readings are called different.
  const window = `${lines[index]} ${lines[index + 1] ?? ""}`;
  const numbers = [...window.matchAll(/\b\d{1,3}(?:,\d{3})+\b|\b\d{2,}\b/g)].map((match) =>
    Number(match[0].replace(/,/g, "")),
  );
  const ocrValue = numbers[numbers.length - 1];
  if (ocrValue == null || ocrValue === quantity) return null;
  // The same line already contains the image's value (for example a part number);
  // there is nothing to reconcile.
  if (numbers.includes(quantity)) return null;
  return `OCR text reads ${ocrValue} for this row where the image shows ${quantity}.`;
}

function normalizeRow(
  raw: unknown,
  fallbackIndex: number,
  ocrText: string | null,
): { ok: true; row: VisionRow } | { ok: false; error: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: `Row ${fallbackIndex} was not an object.` };
  }
  const source = raw as Record<string, unknown>;
  const description = textOf(source.description, 500);
  if (!description) {
    return { ok: false, error: `Row ${fallbackIndex} had no readable description.` };
  }
  const modelIndex = Number(source.rowIndex);
  const rowIndex = Number.isInteger(modelIndex) && modelIndex > 0 ? modelIndex : fallbackIndex;
  const sectionHeading = textOf(source.sectionHeading, 180);
  const rowText = textOf(source.rowText, 700) ?? description;
  const reference = source.role === "CATALOG";
  const quantity = reference ? null : coerceQuantity(source.quantity);
  const unsure = coerceBoolean(source.unsure);
  const unsureReason = textOf(source.unsureReason, 300);

  const grounded = coerceVisionAttributes(source.attributes, [rowText, sectionHeading].filter(Boolean).join("\n"));
  const extraRaw = source.extraAttributes;
  const extraAttributes = grounded.extraAttributes;
  // Two shapes are accepted: a map keyed by label, and an array whose entries
  // carry the label. Both are grounded the same way, and an ungrounded value
  // is dropped with a flag instead of being trusted.
  const extraEntries: Array<[unknown, unknown]> = Array.isArray(extraRaw)
    ? extraRaw.map((entry) => [
        (entry as Record<string, unknown> | null)?.label ??
          (entry as Record<string, unknown> | null)?.name,
        entry,
      ])
    : extraRaw && typeof extraRaw === "object"
      ? Object.entries(extraRaw as Record<string, unknown>)
      : [];
  for (const [label, entry] of extraEntries) {
    const name = textOf(label, 40);
    if (!name || extraAttributes[name]) continue;
    const record = (entry ?? {}) as Record<string, unknown>;
    const value = textOf(record.value ?? entry, 120);
    const evidence = textOf(record.evidence, 240);
    if (value && isGroundedInRow(evidence ?? value, rowText) && isGroundedInRow(value, evidence ?? value)) {
      extraAttributes[name] = { value, evidence: evidence ?? value };
    } else if (value) {
      grounded.dropped.push(`extra:${name}`);
    }
  }

  const flags: string[] = [];
  const reasons: string[] = [];
  if (grounded.dropped.length > 0) {
    // Not a rejection: the row is still usable, but a value the model offered
    // was not printed on the row, so it was discarded instead of trusted.
    flags.push("attribute_unsupported");
    reasons.push(
      `These values were not visible in the row text, so they were discarded: ${grounded.dropped.join(", ")}.`,
    );
  }
  if (unsure) {
    flags.push("model_unsure");
    reasons.push(unsureReason ?? "The vision model was not certain about this row.");
  }
  if (quantity == null && !reference) {
    flags.push("quantity_missing");
    reasons.push("No readable quantity was found for this row.");
  }
  const dimensionWarning = dimensionQuantityWarning(description, quantity);
  if (dimensionWarning) {
    flags.push("quantity_looks_like_dimension");
    reasons.push(dimensionWarning);
  }
  const ocrWarning = ocrQuantityDisagreement(description, quantity, ocrText);
  if (ocrWarning) {
    flags.push("ocr_disagrees");
    reasons.push(ocrWarning);
  }

  return {
    ok: true,
    row: {
      rowIndex,
      description,
      sectionHeading,
      rowText,
      reference,
      quantity,
      attributes: grounded.attributes,
      extraAttributes,
      unsure,
      unsureReason,
      flags,
      reasons,
    },
  };
}

/**
 * Validates model output per row. A row that is malformed becomes a rejection
 * with a reason; its neighbours are still returned.
 */
export function normalizeTranscription(data: unknown, ocrText: string | null = null): {
  pageRole?: VisionTranscription["pageRole"];
  rows: VisionRow[];
  rejected: Array<{ rowIndex: number; error: string }>;
  rowCountSeen: number | null;
  unreadableParts: string[];
  notes: string | null;
} {
  const parsed = RawTranscriptionSchema.safeParse(data);
  if (!parsed.success) {
    return {
      rows: [],
      rejected: [{ rowIndex: 0, error: "The response did not contain a rows array." }],
      rowCountSeen: null,
      unreadableParts: [],
      notes: null,
    };
  }
  const seen = parsed.data.rowCountSeen == null ? null : coerceQuantity(parsed.data.rowCountSeen) ??
    (parsed.data.rowCountSeen === 0 ? 0 : null);
  const rowCountSeen = seen != null && Number.isInteger(seen) ? seen : null;
  const rows: VisionRow[] = [];
  const rejected: Array<{ rowIndex: number; error: string }> = [];
  let fallback = 1;
  for (const raw of parsed.data.rows) {
    const normalized = normalizeRow(raw, fallback, ocrText);
    fallback += 1;
    if (normalized.ok) rows.push(normalized.row);
    else rejected.push({ rowIndex: fallback - 1, error: normalized.error });
  }
  const mismatch =
    rowCountSeen != null && rowCountSeen !== rows.length
      ? `The model reported ${rowCountSeen} rows but returned ${rows.length}.`
      : null;
  // Only a shortfall is dangerous (a row may be missing from the output), and
  // the most likely missing position is the end of the table. An over-count is
  // usually a header or watermark, so it stays in the notes. Flagging every row
  // here would send a perfect 20-row read to a human for no reason.
  const shortfall = rowCountSeen != null && rowCountSeen > rows.length ? mismatch : null;
  if (shortfall && rows.length > 0) {
    const last = rows[rows.length - 1];
    last.flags.push("row_count_mismatch");
    last.reasons.push(`${shortfall} Check the bottom of the image for a missing row.`);
  }
  const notes = [textOf(parsed.data.notes, 600), mismatch].filter(Boolean).join(" ") || null;
  const kind = parsed.data.pageRole;
  const pageRole = kind === "NON_DEMAND" || kind === "DEMAND" || kind === "UNCLEAR" ? kind : undefined;
  return {
    ...(pageRole ? {pageRole} : {}),
    rows,
    rejected,
    rowCountSeen,
    unreadableParts: [...stringList(parsed.data.unreadableParts, 200), ...(shortfall ? [shortfall] : [])],
    notes,
  };
}

function transcriptionPrompt(unreadableHint: string | null): string {
  return (
    "You read photographed and scanned purchasing documents for an industrial trader, including product catalogs, requests for quotation and mixed pages. " +
    "Read the image itself; the attached OCR text is only a cross-check and may be wrong. " +
    "Return JSON only, with no markdown: " +
    '{"pageRole":"DEMAND"|"NON_DEMAND"|"UNCLEAR","rowCountSeen":number,"rows":[{"rowIndex":number,"role":"REQUEST"|"CATALOG","description":string,"sectionHeading":string|null,"rowText":string,"quantity":number|null,' +
    '"attributes":{"productFamily"?:{"value":string,"evidence":string},"partNumber"?:{...},"unit"?:{...},"size"?:{...},"length"?:{...},"thread"?:{...},"material"?:{...},"grade"?:{...},"finish"?:{...},"standard"?:{...},"certification"?:{...}},' +
    '"extraAttributes"?:[{"label":string,"value":string,"evidence":string}],"unsure":boolean,"unsureReason":string|null}],' +
    '"unreadableParts":string[],"notes":string|null}. ' +
    "Rules: " +
    "0. Set pageRole to NON_DEMAND and return zero requested rows for a logo, signature, contact card, invoice, completed delivery record, or other clearly non-request attachment. An illegible or ambiguous page is UNCLEAR, not NON_DEMAND. Never treat a quantity from an invoice/fulfilled record as new demand. " +
    "1. One table row, one entry. A description wrapped over two or more lines is a single row: join the lines in order and keep the full wording. A section heading that applies to many rows is not a product row. " +
    "2. Copy the description exactly as printed (part numbers, size, length, finish, country tokens). Never translate, expand, shorten or normalise it. " +
    "3. Read the visual structure first: section headings, table headings, grouped columns such as 'Description / Size', 'Type / Finish' and 'Quality / Grade', and where each column ends. A cell belongs to the column it sits under. " +
    "4. Decide whether each row lists a supplier's available variants (CATALOG) or an actual order requirement (REQUEST). For a catalog, return the variants and set quantity to null. Grade, pack size, price, dimensions and stock availability do not express a requested quantity. For a request, read quantity and its unit from QTY/UOM columns or explicit order wording. Use an unlabeled number only if the table layout and surrounding request clearly identify it as the order count. A number written as '1,600' or '57,000' means 1600 or 57000. " +
    "5. Never use a dimension as the quantity. '3 METER LENGTH', '8 MM', 'M10 x 3000mm' and row/line numbers are dimensions or identifiers, not quantities. " +
    "6. Copy the relevant section heading into sectionHeading and the visible cells for the row into rowText. Attributes may come from the row, a merged cell, or the heading that governs that row. Repeat applicable merged cell wording in rowText. Use the section heading to identify the product family and standard even when the row only shows variants. Copy each value and its supporting words from those sources. Keep ranges and wording such as 'All Sizes' intact. " +
    "7. Use the column meanings to map values: for example stainless '304' is a material grade, 'Gr 8.8' is a strength grade and 'Zinc Plated' is a finish. Preserve the printed standard number. Do not assign an exact size from a range or copy a spec from a neighboring row. " +
    "8. Put product-specific wording that does not fit the listed attributes into extraAttributes, each with its label and verbatim evidence (for example {label:'Pressure class',value:'150',evidence:'CL 150'}). " +
    "9. Ignore page numbers, 'Page 3 of 9', watermarks, stamps, headers and footers. " +
    "10. Never invent a value. If a quantity is not visible, return null. " +
    "11. Set unsure to true and give a short unsureReason whenever you are not certain: obscured text, an ambiguous column, an unreadable digit, or a row whose quantity could belong to a dimension. " +
    "12. Number product rows continuously across all sections of the page. rowCountSeen is the total number of product rows you actually saw in the image. A cover, index or contact page with no variants may return zero rows. " +
    "13. COMPLETENESS: return every product row visible, including the last rows at the bottom; never truncate the list. rowCountSeen must equal the number of rows returned. If you are unsure whether a mark is a row, include it and set unsure instead of dropping it. " +
    "14. INDUSTRIAL SPECS: capture every stated specification into attributes or extraAttributes with a descriptive label, including pressure class, end connection, facing, trim, operation, coating, end preparation, NACE/sour service, length and length basis, manufacturing type, certification, filler, CAS number, purity, physical form, packaging, hazard class, part numbers, models, compatible equipment and old part numbers. Never drop a stated specification. For reducing or multi-dimensional items, record every dimension separately. " +
    (unreadableHint ? `15. ${unreadableHint} ` : "") +
    DATA_ONLY_RULE
  );
}

function promptUser(ocrText: string | null, sourceRef: string | null): string {
  const ocrBlock = ocrText?.trim()
    ? `<ocr_text>\n${ocrText.slice(0, 12_000)}\n</ocr_text>`
    : "<ocr_text>(none)</ocr_text>";
  return (
    "Transcribe EVERY product row from the attached image - completeness is the top priority; a single missed row is a critical failure. Do not stop early, do not summarize, do not skip trailing or bottom rows. If a row is partially legible, include it with whatever is readable and mark unsure. " +
    "Before returning, count the rows you saw and verify rows has exactly that many entries; re-check the bottom of the image. " +
    "Transcribe every product row from the attached image. " +
    "Return only the JSON object described in the system prompt.\n\n" +
    (sourceRef ? `<document_source>${JSON.stringify(sourceRef)}</document_source>\n` : "") +
    ocrBlock
  );
}

/**
 * Splits a data-URL image into overlapping top and bottom halves.
 *
 * The overlap means a row cut by the boundary still appears whole in one half.
 * Returns null when the image cannot be decoded, so the caller can report the
 * original failure instead of inventing rows.
 */
export async function splitImageVertically(dataUrl: string): Promise<[string, string] | null> {
  const match = dataUrl.match(/^data:[^;]+;base64,(.+)$/);
  if (!match) return null;
  try {
    const sharpModule = (await import("sharp")) as unknown as {
      default?: (input: Buffer) => {
        metadata: () => Promise<{ width?: number; height?: number }>;
        extract: (region: { left: number; top: number; width: number; height: number }) => {
          png: () => { toBuffer: () => Promise<Buffer> };
        };
      };
    };
    const sharp = sharpModule.default;
    if (!sharp) return null;
    const buffer = Buffer.from(match[1], "base64");
    const meta = await sharp(buffer).metadata();
    const width = meta.width ?? 0;
    const height = meta.height ?? 0;
    if (width < 2 || height < 80) return null;
    const topHeight = Math.min(height, Math.ceil(height * 0.58));
    const bottomTop = Math.max(0, Math.floor(height * 0.42));
    const bottomHeight = height - bottomTop;
    // sharp pipelines are single-use: each half needs its own instance.
    const top = await sharp(buffer)
      .extract({ left: 0, top: 0, width, height: topHeight })
      .png()
      .toBuffer();
    const bottom = await sharp(buffer)
      .extract({ left: 0, top: bottomTop, width, height: bottomHeight })
      .png()
      .toBuffer();
    return [`data:image/png;base64,${top.toString("base64")}`, `data:image/png;base64,${bottom.toString("base64")}`];
  } catch {
    return null;
  }
}

function normalizeKey(row: VisionRow): string {
  return JSON.stringify([row.reference, row.rowText.toLowerCase().replace(/\s+/g, " ").trim(), row.quantity]);
}

/** Joins two halves, dropping the row(s) that appear in the overlap. */
function mergeHalves(top: VisionRow[], bottom: VisionRow[]): VisionRow[] {
  const merged = [...top];
  const recent = new Set(top.slice(-4).map(normalizeKey));
  for (const row of bottom) {
    const key = normalizeKey(row);
    if (recent.has(key)) continue;
    merged.push(row);
  }
  return merged.map((row, index) => ({ ...row, rowIndex: index + 1 }));
}

async function requestTranscription(
  images: string[],
  ocrText: string | null,
  unreadableHint: string | null,
  sourceRef: string | null,
  model: string,
  signal?: AbortSignal,
): Promise<AIResult<unknown>> {
  return completeJson(
    {
      system: transcriptionPrompt(unreadableHint),
      user: promptUser(ocrText, sourceRef),
      maxTokens: 8000,
      model,
      images,
      // One JSON object per row is short; low effort keeps thought tokens from
      // consuming the output budget while still letting the model inspect layout.
      // OpenAI-compatible endpoints may reject reasoning_effort on vision
      // models without thinking support. Keep the hint on first-party OpenAI.
      ...(/^https:\/\/api\.openai\.com(?:\/|$)/i.test(env.AI_BASE_URL) ? { reasoningEffort: "low" as const } : {}),
      timeoutMs: env.AI_VISION_TIMEOUT_MS,
      signal,
      jobType: "extraction.vision_transcription",
    },
    RawTranscriptionSchema,
  );
}

function providerStopReason(result: Extract<AIResult<unknown>, { ok: false }>): string | undefined {
  if (result.providerStatus === 429) return "The AI provider is rate-limiting image reads. Try again shortly.";
  if (result.providerStatus === 401 || result.providerStatus === 403) return "The AI provider rejected the configured credentials or permissions.";
  if (result.providerStatus === 400 || result.providerStatus === 404) return "The AI provider rejected the configured image model or request.";
  if (result.providerStatus && result.providerStatus >= 500) return "The AI provider is temporarily unavailable. Try again shortly.";
  if (result.notConfigured || result.budgetBlocked) return result.error;
}

/**
 * Reads a table from the images. If the first response is truncated or invalid,
 * it retries once on overlapping top/bottom halves before reporting failure.
 * It never fabricates rows and never falls back to guessed values.
 */
export async function transcribeImageRows(options: {
  images: string[];
  ocrText?: string | null;
  unreadableHint?: string | null;
  sourceRef?: string | null;
  model?: string;
  signal?: AbortSignal;
}): Promise<VisionTranscriptionResult> {
  const ocrText = options.ocrText ?? null;
  const sourceRef = options.sourceRef ?? null;
  let attempts = 0;
  const signal = options.signal;
  const model = options.model ?? selectVisionModel();
  const first = await requestTranscription(options.images, ocrText, options.unreadableHint ?? null, sourceRef, model, signal);
  attempts += 1;
  if (first.ok) {
    const normalized = normalizeTranscription(first.data, ocrText);
    return { ok: true, ...normalized, providerModel: first.providerModel, attempts, splitRetry: false };
  }

  if ((first.truncated || first.invalidOutput) && !signal?.aborted && options.images.length === 1) {
    const halves = await splitImageVertically(options.images[0]);
    if (halves && !signal?.aborted) {
      const [topImage, bottomImage] = halves;
      const top = await requestTranscription([topImage], ocrText, "This is the top half of the table.", sourceRef, model, signal);
      attempts += 1;
      const bottom = top.ok && !signal?.aborted
        ? await requestTranscription([bottomImage], ocrText, "This is the bottom half of the table; do not repeat rows cut at the top edge.", sourceRef, model, signal)
        : null;
      if (bottom) attempts += 1;
      if (top.ok && bottom?.ok) {
        const topRows = normalizeTranscription(top.data, ocrText);
        const bottomRows = normalizeTranscription(bottom.data, ocrText);
        const rows = mergeHalves(topRows.rows, bottomRows.rows);
        const rejected = [...topRows.rejected, ...bottomRows.rejected];
        const mismatch =
          topRows.rowCountSeen != null || bottomRows.rowCountSeen != null
            ? `Split retry: ${rows.length} row(s) read across two halves (top ${topRows.rows.length}, bottom ${bottomRows.rows.length}).`
            : null;
        const notes = [topRows.notes, bottomRows.notes, mismatch].filter(Boolean).join(" ") || null;
        return {
          ok: true,
          rows,
          rejected,
          rowCountSeen:
            topRows.rowCountSeen != null && bottomRows.rowCountSeen != null
              ? topRows.rowCountSeen + bottomRows.rowCountSeen - (topRows.rows.length + bottomRows.rows.length - rows.length)
              : null,
          unreadableParts: [...new Set([...topRows.unreadableParts, ...bottomRows.unreadableParts])],
          notes,
          attempts,
          splitRetry: true,
          providerModel: top.providerModel && top.providerModel === bottom.providerModel ? top.providerModel : undefined,
        };
      }
      // A half that failed means the read is incomplete; report it rather than
      // returning a partial table that looks complete.
      const halfError = !top.ok ? top.error : bottom && !bottom.ok ? bottom.error : "The split read failed.";
      const failure = !top.ok ? top : bottom && !bottom.ok ? bottom : null;
      return { ok: false, error: halfError, truncated: false, attempts, stopReason: failure ? providerStopReason(failure) : undefined, providerStatus: failure?.providerStatus };
    }
  }

  return { ok: false, error: first.error, truncated: first.truncated === true, attempts, stopReason: providerStopReason(first), providerStatus: first.providerStatus };
}
