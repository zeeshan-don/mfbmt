import { z } from "zod";
import { env } from "../env";
import { completeJson, DATA_ONLY_RULE, type AIResult } from "./provider";
import { selectVisionModel } from "./vision-model";

/**
 * Stage 1 of the photographed-RFQ pipeline: transcription only.
 *
 * A vision model is asked for the wording of each row and its quantity. It is
 * never asked for sizes, part numbers, finishes or evidence — those are derived
 * deterministically in stage 2 from the transcription. That keeps the prompt
 * small (a 20-row table no longer requests ~40 fields per row), keeps the JSON
 * short enough not to truncate, and prevents the model from inventing specs.
 */

/** Bump when the transcription prompt or coercion changes. */
export const VISION_TRANSCRIPTION_PROMPT_VERSION = "2026-12-03.rows.1";

/** One row the model transcribed. Flags are filled by deterministic checks. */
export type VisionRow = {
  rowIndex: number;
  description: string;
  quantity: number | null;
  unsure: boolean;
  unsureReason: string | null;
  /** Deterministic review flags (never from the model's own confidence). */
  flags: string[];
  reasons: string[];
};

export type VisionTranscription = {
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
  | { ok: false; error: string; truncated: boolean; attempts: number };

/**
 * The provider envelope is deliberately loose around rows: `rows` must be an
 * array, but each row is validated individually afterwards so one malformed
 * row cannot reject the entire read.
 */
const RawTranscriptionSchema = z.object({
  rowCountSeen: z.unknown().optional(),
  rows: z.preprocess((value) => (Array.isArray(value) ? value : []), z.array(z.unknown())),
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
  const quantity = coerceQuantity(source.quantity);
  const unsure = coerceBoolean(source.unsure);
  const unsureReason = textOf(source.unsureReason, 300);

  const flags: string[] = [];
  const reasons: string[] = [];
  if (unsure) {
    flags.push("model_unsure");
    reasons.push(unsureReason ?? "The vision model was not certain about this row.");
  }
  if (quantity == null) {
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
    row: { rowIndex, description, quantity, unsure, unsureReason, flags, reasons },
  };
}

/**
 * Validates model output per row. A row that is malformed becomes a rejection
 * with a reason; its neighbours are still returned.
 */
export function normalizeTranscription(data: unknown, ocrText: string | null = null): {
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
  const seen = Number(parsed.data.rowCountSeen);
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
    Number.isInteger(seen) && seen >= 0 && seen !== rows.length
      ? `The model reported ${seen} rows but returned ${rows.length}.`
      : null;
  // Only a shortfall is dangerous (a row may be missing from the output), and
  // the most likely missing position is the end of the table. An over-count is
  // usually a header or watermark, so it stays in the notes. Flagging every row
  // here would send a perfect 20-row read to a human for no reason.
  if (mismatch && Number(seen) > rows.length && rows.length > 0) {
    const last = rows[rows.length - 1];
    last.flags.push("row_count_mismatch");
    last.reasons.push(`${mismatch} Check the bottom of the image for a missing row.`);
  }
  const notes = [textOf(parsed.data.notes, 600), mismatch].filter(Boolean).join(" ") || null;
  return {
    rows,
    rejected,
    rowCountSeen: Number.isInteger(seen) ? seen : null,
    unreadableParts: stringList(parsed.data.unreadableParts, 200),
    notes,
  };
}

function transcriptionPrompt(unreadableHint: string | null): string {
  return (
    "You transcribe a photographed or scanned request-for-quotation table for an industrial trader. " +
    "Read the image itself; the attached OCR text is only a cross-check and may be wrong. " +
    "Return JSON only, with no markdown: " +
    '{"rowCountSeen":number,"rows":[{"rowIndex":number,"description":string,"quantity":number|null,"unsure":boolean,"unsureReason":string|null}],' +
    '"unreadableParts":string[],"notes":string|null}. ' +
    "Rules: " +
    "1. One table row is one entry. A description wrapped over two or more lines is a single row: join the lines in order, preserving the full wording. " +
    "2. Copy the description exactly as printed (part numbers, size, length, finish, country tokens). Do not translate, expand, shorten or normalise it. " +
    "3. The rightmost purely numeric column is the quantity when no header is visible. A number written as '1,600' or '57,000' means 1600 or 57000. " +
    "4. Never use a dimension as the quantity. '3 METER LENGTH', '8 MM', 'M10 x 3000mm' and row/line numbers are dimensions or identifiers, not quantities. " +
    "5. Ignore page numbers, 'Page 3 of 9', watermarks, stamps, headers and footers. " +
    "6. Never invent a value. If a quantity is not visible, return null. " +
    "7. Set unsure to true and give a short unsureReason whenever you are not certain: obscured text, an ambiguous column, an unreadable digit, or a row whose quantity could belong to a dimension. " +
    "8. rowCountSeen is the number of table rows you actually saw in the image. " +
    (unreadableHint ? `9. ${unreadableHint} ` : "") +
    DATA_ONLY_RULE
  );
}

function promptUser(ocrText: string | null): string {
  const ocrBlock = ocrText?.trim()
    ? `<ocr_text>\n${ocrText.slice(0, 12_000)}\n</ocr_text>`
    : "<ocr_text>(none)</ocr_text>";
  return (
    "Transcribe every product row from the attached image. " +
    "Return only the JSON object described in the system prompt.\n\n" +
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

function normalizeKey(description: string): string {
  return description.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

/** Joins two halves, dropping the row(s) that appear in the overlap. */
function mergeHalves(top: VisionRow[], bottom: VisionRow[]): VisionRow[] {
  const merged = [...top];
  const recent = new Set(top.slice(-4).map((row) => normalizeKey(row.description)));
  for (const row of bottom) {
    const key = normalizeKey(row.description);
    if (recent.has(key)) continue;
    merged.push(row);
  }
  return merged.map((row, index) => ({ ...row, rowIndex: index + 1 }));
}

async function requestTranscription(
  images: string[],
  ocrText: string | null,
  unreadableHint: string | null,
): Promise<AIResult<unknown>> {
  return completeJson(
    {
      system: transcriptionPrompt(unreadableHint),
      user: promptUser(ocrText),
      maxTokens: 8000,
      model: selectVisionModel(),
      images,
      // One JSON object per row is short; low effort keeps thought tokens from
      // consuming the output budget while still letting the model inspect layout.
      reasoningEffort: "low",
      timeoutMs: env.AI_VISION_TIMEOUT_MS,
      jobType: "extraction.vision_transcription",
    },
    RawTranscriptionSchema,
  );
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
}): Promise<VisionTranscriptionResult> {
  const ocrText = options.ocrText ?? null;
  let attempts = 0;
  const first = await requestTranscription(options.images, ocrText, options.unreadableHint ?? null);
  attempts += 1;
  if (first.ok) {
    const normalized = normalizeTranscription(first.data, ocrText);
    return { ok: true, ...normalized, attempts, splitRetry: false };
  }

  if (options.images.length === 1) {
    const halves = await splitImageVertically(options.images[0]);
    if (halves) {
      const [topImage, bottomImage] = halves;
      const top = await requestTranscription([topImage], ocrText, "This is the top half of the table.");
      attempts += 1;
      const bottom = top.ok
        ? await requestTranscription([bottomImage], ocrText, "This is the bottom half of the table; do not repeat rows cut at the top edge.")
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
              ? topRows.rowCountSeen + bottomRows.rowCountSeen
              : null,
          unreadableParts: [...new Set([...topRows.unreadableParts, ...bottomRows.unreadableParts])],
          notes,
          attempts,
          splitRetry: true,
        };
      }
      // A half that failed means the read is incomplete; report it rather than
      // returning a partial table that looks complete.
      const halfError = !top.ok ? top.error : bottom && !bottom.ok ? bottom.error : "The split read failed.";
      return { ok: false, error: halfError, truncated: false, attempts };
    }
  }

  return { ok: false, error: first.error, truncated: first.truncated === true, attempts };
}
