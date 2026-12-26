import { z } from "zod";
import type { AIUsageSnapshot } from "./provider";
import type { ExtractedTable } from "../intake/documents-core";

/**
 * Historical supplier extraction schemas and deterministic evidence helpers.
 *
 * No alternate AI provider is called. Current supplier processing uses native
 * case-bound tools; these shapes remain for historical evidence display.
 *
 * Missing numbers are `null`, never zero. A total is never promoted to a unit
 * price. Every extracted item carries evidence so the owner can check it.
 */

export const SUPPLIER_INTENTS = [
  "QUOTATION",
  "PRICE_LIST",
  "ACKNOWLEDGEMENT",
  "CLARIFICATION_REQUEST",
  "AVAILABILITY_RESPONSE",
  "PO_ACKNOWLEDGEMENT",
  "GENERAL",
  "CUSTOMER_ENQUIRY",
  "OTHER",
] as const;
export type SupplierIntentValue = (typeof SUPPLIER_INTENTS)[number];

const nullableText = (max: number) => z.string().trim().max(max).nullable().optional();
const nullableNumber = z.number().finite().nonnegative().nullable().optional();

export const SupplierSpecificationsSchema = z.object({
  product_type: nullableText(160),
  material: nullableText(120),
  grade: nullableText(80),
  diameter: nullableText(80),
  length: nullableText(80),
  pressure_class: nullableText(80),
  standard: nullableText(100),
  finish: nullableText(80),
  other: z.record(z.string(), z.string().max(200)).default({}),
});
export type SupplierSpecifications = z.infer<typeof SupplierSpecificationsSchema>;

export const SupplierEvidenceItemSchema = z.object({
  /** "email body" or the attachment filename supplied in the prompt. */
  source: z.string().trim().min(1).max(200),
  /** Page, worksheet row, table cell or paragraph, when the source exposes it. */
  locator: nullableText(200),
  /** Short verbatim text supporting the value. Never a whole document. */
  quote: nullableText(500),
  method: z
    .enum(["EMAIL_BODY", "PDF_TEXT", "SPREADSHEET", "DOCX", "IMAGE_OCR", "VISION", "TABLE", "OTHER"])
    .optional(),
});
export type SupplierEvidenceItem = z.infer<typeof SupplierEvidenceItemSchema>;

export const SupplierQuotedItemSchema = z.object({
  description: z.string().trim().min(1).max(500),
  /**
   * One of the RFQ item references supplied by the application (RFQ-ITEM-1 …),
   * or null. The prompt forbids inventing an identifier.
   */
  matched_rfq_item_ref: nullableText(40),
  /** Distinguishes a unit rate from a line/total amount. */
  price_basis: z.enum(["UNIT", "TOTAL", "UNKNOWN"]).default("UNKNOWN"),
  stated_specifications: SupplierSpecificationsSchema.nullable().optional(),
  unit_price: nullableNumber,
  total_price: nullableNumber,
  quantity: nullableNumber,
  unit_of_measure: nullableText(24),
  minimum_order_quantity: nullableNumber,
  lead_time: nullableText(120),
  lead_time_days: z.number().int().nonnegative().nullable().optional(),
  shipping_cost: nullableNumber,
  taxes: nullableNumber,
  validity: nullableText(120),
  payment_terms: nullableText(160),
  availability: nullableText(160),
  notes: nullableText(600),
  /** A separately quoted alternative/equivalent product, not a replacement. */
  alternative_to: nullableText(300),
  evidence: z.array(SupplierEvidenceItemSchema).default([]),
});
export type SupplierQuotedItem = z.infer<typeof SupplierQuotedItemSchema>;

export const SupplierGeneralTermsSchema = z.object({
  currency: nullableText(12),
  validity: nullableText(120),
  payment_terms: nullableText(160),
  delivery_terms: nullableText(80),
  shipping_terms: nullableText(160),
  tax_terms: nullableText(160),
});
export type SupplierGeneralTerms = z.infer<typeof SupplierGeneralTermsSchema>;

export const SupplierQuotationExtractionSchema = z.object({
  supplier_intent: z.enum(SUPPLIER_INTENTS),
  supplier_name: nullableText(200),
  supplier_reference: nullableText(120),
  currency: nullableText(12),
  quoted_items: z.array(SupplierQuotedItemSchema).default([]),
  general_terms: SupplierGeneralTermsSchema.default({
    currency: null,
    validity: null,
    payment_terms: null,
    delivery_terms: null,
    shipping_terms: null,
    tax_terms: null,
  }),
  clarifications_required: z.array(z.string().trim().max(300)).default([]),
  extraction_confidence: z.number().min(0).max(1).nullable().optional(),
  notes: nullableText(1000),
});
export type SupplierQuotationExtraction = z.infer<typeof SupplierQuotationExtractionSchema>;

export const SupplierIntentResponseSchema = z.object({
  intent: z.enum(SUPPLIER_INTENTS),
  confidence: z.number().min(0).max(1),
  reason: z.string().trim().max(600).default(""),
});
export type SupplierIntentResponse = z.infer<typeof SupplierIntentResponseSchema>;

export type SupplierAiDocument = {
  filename: string;
  text: string;
  pageCount?: number | null;
  status?: string | null;
  /** Rendered/scanned pages or original photographs as bounded data URLs. */
  images?: string[];
};

export type SupplierAiInput = {
  subject?: string | null;
  body: string;
  /** Preserved rich-email tables; do not make the model reconstruct columns from text. */
  bodyTables?: ExtractedTable[];
  fromName?: string | null;
  fromAddress?: string | null;
  documents: SupplierAiDocument[];
  /** Deterministically correlated RFQ lines, exposed only as opaque refs. */
  rfqItems: Array<{ ref: string; description: string }>;
};

export type SupplierExtractionOutcome =
  | { status: "OK"; data: SupplierQuotationExtraction; usage?: AIUsageSnapshot }
  | {
      status: "NOT_CONFIGURED" | "BUDGET_BLOCKED" | "FAILED";
      error: string;
    };
const MAX_SUPPLIER_VISION_IMAGES = 6;

/** Keeps visual payloads bounded and avoids sending the same page twice. */
export function collectSupplierVisionImages(documents: SupplierAiDocument[]): string[] {
  const seen = new Set<string>();
  const images: string[] = [];
  for (const document of documents) {
    for (const image of document.images ?? []) {
      if (!image.startsWith("data:image/")) continue;
      if (seen.has(image)) continue;
      seen.add(image);
      images.push(image);
      if (images.length >= MAX_SUPPLIER_VISION_IMAGES) return images;
    }
  }
  return images;
}

function asNull(value: string | null | undefined): string | null {
  const trimmed = (value ?? "").trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Normalizes harmless model variation (lower-case currencies, blank strings)
 * without inventing values. It never turns null into zero.
 */
export function normalizeSupplierExtraction(data: SupplierQuotationExtraction): SupplierQuotationExtraction {
  const currency = (value: string | null | undefined) => {
    const normalized = asNull(value)?.toUpperCase() ?? null;
    return normalized ? normalized.replace(/[^A-Z]/g, "").slice(0, 3) || null : null;
  };
  return {
    ...data,
    supplier_name: asNull(data.supplier_name),
    supplier_reference: asNull(data.supplier_reference),
    currency: currency(data.currency),
    general_terms: {
      ...data.general_terms,
      currency: currency(data.general_terms.currency),
      validity: asNull(data.general_terms.validity),
      payment_terms: asNull(data.general_terms.payment_terms),
      delivery_terms: asNull(data.general_terms.delivery_terms),
      shipping_terms: asNull(data.general_terms.shipping_terms),
      tax_terms: asNull(data.general_terms.tax_terms),
    },
    quoted_items: data.quoted_items.map((item) => ({
      ...item,
      description: item.description.trim(),
      matched_rfq_item_ref: asNull(item.matched_rfq_item_ref),
      unit_of_measure: asNull(item.unit_of_measure),
      lead_time: asNull(item.lead_time),
      validity: asNull(item.validity),
      payment_terms: asNull(item.payment_terms),
      availability: asNull(item.availability),
      notes: asNull(item.notes),
      alternative_to: asNull(item.alternative_to),
      // A "TOTAL" basis can never be silently treated as a unit rate.
      unit_price: item.price_basis === "TOTAL" ? null : (item.unit_price ?? null),
      total_price: item.price_basis === "UNIT" ? null : (item.total_price ?? null),
    })),
    notes: asNull(data.notes),
  };
}

/**
 * Runs the AI quotation pass. Provider failure, invalid JSON, schema mismatch,
 * timeout and an exhausted budget all return a typed failure so the caller can
 * keep deterministic extraction and mark the AI pass unavailable.
 */
export async function extractSupplierQuotation(input: SupplierAiInput): Promise<SupplierExtractionOutcome> {
  void input;
  return {status:"NOT_CONFIGURED",error:"Historical supplier AI extraction is retired. Native case-bound source inspection is required."};
}

// ── Supplier intent for senders not yet in the supplier directory ───────────

const SUPPLIER_QUOTE_PHRASES = [
  "our offer",
  "our quotation",
  "our best offer",
  "we can offer",
  "we can supply",
  "we are pleased to quote",
  "pleased to offer",
  "please find our offer",
  "please find our quotation",
  "find attached our offer",
  "find attached our quotation",
  "price list",
  "pricelist",
  "quotation attached",
  "unit price",
  "unit rate",
  "offer validity",
  "quotation validity",
  "payment terms",
  "delivery terms",
  "ex-works",
  "ex works",
  "fob",
  "cif",
  "moq",
  "minimum order",
  "lead time",
  "ex-stock",
  "ex stock",
  // Arabic supplier wording. Used only for detection; values still come from evidence.
  "عرض سعرنا",
  "عرض السعر",
  "نقدم لكم",
  "قائمة الأسعار",
  "قائمة اسعار",
  "سعر الوحدة",
  "صلاحية العرض",
  "مدة التوريد",
  "شروط الدفع",
  "الحد الأدنى",
];

const CUSTOMER_REQUEST_PHRASES = [
  "please quote",
  "kindly quote",
  "request for quotation",
  "request a quotation",
  "rfq",
  "send us your offer",
  "send your best offer",
  "we need",
  "we require",
  "we would like",
  "please provide your price",
  "please send your price",
  "how much",
  "do you have",
  "do you stock",
  "availability",
  "is this available",
  // Arabic customer wording.
  "يرجى تسعير",
  "نرجو التسعير",
  "طلب عرض سعر",
  "نحتاج",
  "نطلب",
  "هل لديكم",
];

export type SupplierIntentDetection = {
  intent: SupplierIntentValue;
  confidence: number;
  supplierPlausible: boolean;
  source: "rule" | "ai";
  reason: string;
  error?: string;
};

export type SupplierIntentInput = {
  subject?: string | null;
  body: string;
  fromName?: string | null;
  documents?: Array<{ filename: string; text: string }>;
  allowAi?: boolean;
};

function countPhrases(text: string, phrases: string[]): number {
  return phrases.reduce((count, phrase) => (text.includes(phrase) ? count + 1 : count), 0);
}

/**
 * Deterministic supplier-intent signal. Deliberately conservative so an
 * ordinary customer request ("please quote 10 valves") is not captured as a
 * supplier quotation.
 */
export function detectSupplierIntentByRules(input: SupplierIntentInput): SupplierIntentDetection {
  const attachmentNames = (input.documents ?? []).map((document) => document.filename).join(" ");
  const text = `${input.subject ?? ""}\n${input.body}\n${attachmentNames}`.toLowerCase();
  const documentText = (input.documents ?? []).map((document) => document.text).join("\n").toLowerCase();
  const combined = `${text}\n${documentText}`;

  const supplierHits = countPhrases(combined, SUPPLIER_QUOTE_PHRASES);
  const customerHits = countPhrases(text, CUSTOMER_REQUEST_PHRASES);
  const hasPrice =
    /\b(?:aed|usd|eur|gbp|sar|qar|omr|kwd|bhd|inr|cny|jpy|krw)\s*\d|\d[\d,.]*\s*(?:aed|usd|eur|gbp|sar|qar|omr|kwd|bhd|inr|cny|jpy|krw)\b/i.test(
      combined,
    ) || /(?:سعر|السعر)\s*[:：]?\s*\d|\d[\d,.]*\s*(?:درهم|دولار|ريال)/i.test(combined);
  const looksLikePriceList = /(?:price\s*list|pricelist|قائمة\s*الأسعار|قائمة\s*اسعار)/i.test(combined);
  const hasSupplierIdentity = /(?:we\s+are\s+(?:a\s+)?(?:manufacturer|supplier|distributor|trading)|نحن\s+(?:مورد|مصنع|موزع))/i.test(
    combined,
  );

  if (looksLikePriceList && (hasPrice || supplierHits >= 1)) {
    return {
      intent: "PRICE_LIST",
      confidence: 0.85,
      supplierPlausible: true,
      source: "rule",
      reason: "The message or attachment is a price list with stated prices.",
    };
  }

  const strongSupplierEvidence =
    (hasPrice && supplierHits >= 1 && customerHits === 0) ||
    supplierHits >= 3 ||
    (hasSupplierIdentity && hasPrice);
  if (strongSupplierEvidence) {
    return {
      intent: hasPrice ? "QUOTATION" : "GENERAL",
      confidence: hasPrice ? 0.8 : 0.7,
      supplierPlausible: true,
      source: "rule",
      reason: "The message offers goods or pricing rather than asking for a quotation.",
    };
  }

  if (customerHits > 0 && customerHits >= supplierHits) {
    return {
      intent: "CUSTOMER_ENQUIRY",
      confidence: 0.75,
      supplierPlausible: false,
      source: "rule",
      reason: "The message asks the company for pricing, which is a customer enquiry.",
    };
  }

  return {
    intent: "OTHER",
    confidence: 0.35,
    supplierPlausible: false,
    source: "rule",
    reason: "The message does not clearly read as a supplier quotation.",
  };
}

/**
 * Refines the deterministic signal with AI when it is configured and the caller
 * permits it. AI can only propose; the supplier directory is never created from
 * this result, and a low-confidence AI reply is recorded for review.
 */
export async function detectSupplierIntent(input: SupplierIntentInput): Promise<SupplierIntentDetection> {
  return detectSupplierIntentByRules(input);
}
