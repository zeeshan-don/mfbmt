import { z } from "zod";
import { FastenerSpecSchema } from "../fasteners/spec";
import { IndustrialSpecSchema } from "../catalog/industrialSpec";

export const CLASSIFICATION_VALUES = [
  "RFQ",
  "AVAILABILITY",
  "FOLLOW_UP",
  "SUPPLIER",
  "BUSINESS_OTHER",
  "PERSONAL",
  "UNCLEAR",
] as const;

export const ClassificationSchema = z.object({
  classification: z.enum(CLASSIFICATION_VALUES),
  confidence: z.number().min(0).max(1),
  reason: z.string().max(600),
  mentionsProducts: z.boolean(),
  isQuotationRequest: z.boolean(),
});
export type ClassificationResult = z.infer<typeof ClassificationSchema>;

/**
 * Tolerant field coercion.
 *
 * A language model that is right about 19 rows must never have the whole
 * response rejected because row 7 wrote `"1600"` instead of `1600`, used a
 * numeric value in `otherSpecs`, or returned a verbose unit. These validators
 * repair the value first and only then apply the domain rule. Values that
 * cannot be repaired become null (unknown), never invented.
 */
function cleanText(value: unknown, max: number): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "object") return null;
  const text = String(value).replace(/\s+/g, " ").trim();
  if (!text) return null;
  return text.slice(0, max);
}

const boundedString = (max: number) =>
  z.preprocess((value) => cleanText(value, max), z.string().max(max).nullable());

const optionalBounded = (max: number) => boundedString(max).optional();

const requiredDescription = z.preprocess((value) => {
  if (value === null || value === undefined) return "";
  return String(value).replace(/\s+/g, " ").trim().slice(0, 500);
}, z.string().min(1).max(500));

const numericOrNull = z.preprocess((value) => {
  if (value === null || value === undefined) return null;
  if (typeof value === "number") return Number.isFinite(value) && value > 0 ? value : null;
  const text = String(value).trim();
  if (!text) return null;
  // "1,600" is a thousands separator; "1,5" is a decimal comma.
  const thousands = /^\d{1,3}(?:,\d{3})+(?:\.\d+)?$/.test(text);
  const numeric = Number(thousands ? text.replace(/,/g, "") : text.replace(/,/g, "."));
  return Number.isFinite(numeric) && numeric > 0 ? numeric : null;
}, z.number().finite().positive().nullable());

const tolerantCurrency = z.preprocess((value) => {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  // Only a real three-letter code is kept. "" and "USD (approx)" are unknown.
  return /^[A-Za-z]{3}$/.test(text) ? text.toUpperCase() : null;
}, z.string().length(3).nullable());

const tolerantOtherSpecs = z.preprocess((value) => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const out: Record<string, string> = {};
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    if (raw === null || raw === undefined || typeof raw === "object") continue;
    const text = String(raw).trim();
    if (!text) continue;
    out[key.slice(0, 60)] = text.slice(0, 300);
  }
  return out;
}, z.record(z.string(), z.string()));

const tolerantStringArray = (max: number, limit = 40) =>
  z.preprocess((value) => {
    if (!Array.isArray(value)) return [];
    return value
      .map((entry) => cleanText(entry, max))
      .filter((entry): entry is string => Boolean(entry))
      .slice(0, limit);
  }, z.array(z.string().max(max)).max(limit));

const tolerantConfidence = z.preprocess((value) => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const out: Record<string, number> = {};
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    const numeric = typeof raw === "number" ? raw : Number(raw);
    if (!Number.isFinite(numeric)) continue;
    out[key.slice(0, 60)] = Math.min(1, Math.max(0, numeric));
  }
  return out;
}, z.record(z.number().min(0).max(1)));

/**
 * Note: zod's `.optional()` is used instead of a default object so rule-based
 * extraction (which runs without AI) can still return a compact result. The
 * pipeline fills a deterministic context for it.
 */
export const CustomerContextSchema = z.object({
  projectName: optionalBounded(200),
  messageId: optionalBounded(200),
  greeting: optionalBounded(200),
  urgency: optionalBounded(120),
  requestedDeliveryTimeframe: optionalBounded(160),
  deliveryLocation: optionalBounded(200),
  instructions: tolerantStringArray(400, 20).default([]),
  commercialRequirements: tolerantStringArray(400, 20).default([]),
  certifications: tolerantStringArray(200, 20).default([]),
  notes: tolerantStringArray(400, 20).default([]),
});
export type CustomerContext = z.infer<typeof CustomerContextSchema>;

/** Where a single extracted value came from. */
export const ExtractedEvidenceSchema = z.object({
  field: z.string().max(40),
  value: z.string().max(300),
  sourceRef: z.string().max(160),
  quote: z.string().max(300).optional(),
});
export type ExtractedEvidence = z.infer<typeof ExtractedEvidenceSchema>;

/**
 * What the source row itself said, kept apart from the normalized item.
 * The original wording and the original finish token are never overwritten by
 * canonicalisation; an unsupported token stays raw and the line stays reviewable.
 */
export const RowSourceEvidenceSchema = z.object({
  originalDescription: z.string().max(500),
  rowRef: z.string().max(160).nullable().optional(),
  productType: z
    .object({
      stated: z.string().max(60).nullable(),
      ambiguous: z.boolean(),
      restored: z.boolean(),
      reviewRequired: z.boolean(),
    })
    .optional(),
  finish: z
    .object({
      originalToken: z.string().max(20).nullable(),
      normalized: z.string().max(40).nullable(),
      ocrToken: z.string().max(20).nullable(),
      disagreement: z.boolean(),
      reviewRequired: z.boolean(),
    })
    .optional(),
  confidence: z.number().min(0).max(1),
  reviewRequired: z.boolean(),
  note: z.string().max(300).nullable().optional(),
});
export type RowSourceEvidence = z.infer<typeof RowSourceEvidenceSchema>;

/** A row that could not be trusted, persisted with the line it belongs to. */
export const RowReviewSchema = z.object({
  flags: z.array(z.string().max(200)).default([]),
  reasons: z.array(z.string().max(300)).default([]),
  rowIndex: z.number().int().nonnegative().optional(),
  rawDescription: z.string().max(500).optional(),
  rawQuantity: z.number().nullable().optional(),
  unsure: z.boolean().optional(),
  reviewed: z.boolean().optional(),
  splitRetry: z.boolean().optional(),
});
export type RowReview = z.infer<typeof RowReviewSchema>;

export const ExtractedItemSchema = z.object({
  description: requiredDescription,
  quantity: numericOrNull,
  unit: optionalBounded(24),
  category: optionalBounded(80),
  brand: optionalBounded(80),
  size: optionalBounded(80),
  material: optionalBounded(80),
  grade: optionalBounded(60),
  pressureRating: optionalBounded(60),
  schedule: optionalBounded(40),
  standard: optionalBounded(80),
  otherSpecs: tolerantOtherSpecs.optional(),
  /** Structured fastener fields. Optional: the deterministic parser fills gaps from the text. */
  fastenerSpec: FastenerSpecSchema.optional().catch(undefined),
  /** Versioned OGS industrial specification. Only present for industrial categories. */
  industrialSpec: IndustrialSpecSchema.optional().nullable().catch(null),
  sourceRef: optionalBounded(120),
  /** Row-level source evidence: original wording, finish token, disagreement flags. */
  sourceEvidence: RowSourceEvidenceSchema.optional().catch(undefined),
  /** Per-field provenance: where description/quantity/material/grade came from. */
  evidence: z
    .preprocess((value) => {
      if (!Array.isArray(value)) return undefined;
      return value.slice(0, 30).flatMap((entry) => {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) return [];
        const row = entry as Record<string, unknown>;
        const field = cleanText(row.field, 40);
        const valueText = cleanText(row.value, 300);
        const sourceRef = cleanText(row.sourceRef, 160);
        if (!field || !valueText || !sourceRef) return [];
        return [{ field, value: valueText, sourceRef, quote: cleanText(row.quote, 300) ?? undefined }];
      });
    }, z.array(ExtractedEvidenceSchema).max(30).optional()),
  missingFields: tolerantStringArray(80, 30).default([]),
  confidence: tolerantConfidence.default({}),
  /** Per-row human review state for photographed/scanned tables. */
  rowReview: RowReviewSchema.optional().catch(undefined),
});
export type ExtractedItem = z.infer<typeof ExtractedItemSchema>;

const CatalogEntrySchema = z.object({
  sourceRef: z.string().min(1),
  heading: z.string().nullable(),
  description: z.string().min(1),
  rowText: z.string().min(1),
  attributes: z.record(z.object({ value: z.string(), evidence: z.string() })),
  reviewNotes: z.array(z.string()),
});
export type CatalogEntry = z.infer<typeof CatalogEntrySchema>;

export const ExtractionSchema = z.object({
  isRfq: z.boolean(),
  classification: z.enum(CLASSIFICATION_VALUES),
  classificationConfidence: z.preprocess(
    (value) => Math.min(1, Math.max(0, typeof value === "number" ? value : Number(value) || 0)),
    z.number().min(0).max(1),
  ),
  classificationReason: z.preprocess(
    (value) => cleanText(value, 800) ?? "",
    z.string().max(800),
  ),
  customerName: optionalBounded(160),
  customerPhone: optionalBounded(60),
  customerEmail: optionalBounded(160),
  deliveryLocation: optionalBounded(200),
  deliveryDate: optionalBounded(40),
  /** Customer's bid/quotation submission deadline (ISO date), not delivery. */
  responseDeadline: optionalBounded(40),
  responseDeadlineEvidence: ExtractedEvidenceSchema.nullable().optional(),
  currency: tolerantCurrency.optional(),
  /** Greeting, urgency, requested delivery window and instructions, kept apart from products. */
  customerContext: CustomerContextSchema.optional().catch(undefined),
  items: z.array(ExtractedItemSchema).default([]),
  catalogEntries: z.array(CatalogEntrySchema).optional(),
  notes: z.string().max(1000).nullable().optional(),
  unreadableParts: tolerantStringArray(300, 40).default([]),
  /** How many rows the vision model believed it saw, for the mismatch check. */
  rowCountSeen: z.number().int().nonnegative().nullable().optional(),
});
export type ExtractionResult = z.infer<typeof ExtractionSchema>;

/**
 * The provider envelope: top-level fields are validated, but product rows are
 * kept raw so one bad row cannot reject the response. Callers parse each row
 * with `parseExtractedItemRow` and route the failures to human review.
 */
export const AIExtractionEnvelopeSchema = ExtractionSchema.extend({
  items: z.preprocess((value) => (Array.isArray(value) ? value : []), z.array(z.unknown())),
});
export type AIExtractionEnvelope = z.infer<typeof AIExtractionEnvelopeSchema>;

/** Parses one model row without discarding its neighbours. */
export function parseExtractedItemRow(raw: unknown):
  | { ok: true; item: ExtractedItem }
  | { ok: false; error: string } {
  const parsed = ExtractedItemSchema.safeParse(raw);
  if (parsed.success) return { ok: true, item: parsed.data };
  return {
    ok: false,
    error: parsed.error.issues
      .slice(0, 4)
      .map((issue) => `${issue.path.join(".") || "row"}: ${issue.message}`)
      .join("; "),
  };
}

export const AIClassificationResponseSchema = z.object({
  classification: z.enum(CLASSIFICATION_VALUES),
  reason: z.string().max(800).default(""),
  confidence: z.number().min(0).max(1),
  mentionsProducts: z.boolean().default(false),
  isQuotationRequest: z.boolean().default(false),
  customerName: z.string().nullable().optional(),
  customerPhone: z.string().nullable().optional(),
  customerEmail: z.string().nullable().optional(),
});

export const AIExtractionResponseSchema = AIExtractionEnvelopeSchema;

/** Supplier page evidence — never a source of invented specs. */
export const SupplierEvidenceSchema = z.object({
  productTitle: z.string().max(300).nullable().optional(),
  unitPrice: z.number().finite().nonnegative().nullable().optional(),
  currency: z.string().length(3).nullable().optional(),
  moq: z.number().finite().nonnegative().nullable().optional(),
  availability: z.string().max(200).nullable().optional(),
  leadTimeDays: z.number().int().nonnegative().nullable().optional(),
  brand: z.string().max(80).nullable().optional(),
  size: z.string().max(80).nullable().optional(),
  material: z.string().max(80).nullable().optional(),
  grade: z.string().max(60).nullable().optional(),
  pressureRating: z.string().max(60).nullable().optional(),
  standard: z.string().max(80).nullable().optional(),
  shippingCost: z.number().finite().nonnegative().nullable().optional(),
  notes: z.string().max(600).nullable().optional(),
});
export type SupplierEvidence = z.infer<typeof SupplierEvidenceSchema>;
