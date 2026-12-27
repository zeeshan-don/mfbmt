import { hasProductEvidence } from "../ai/segmentation";

import { type DocumentText } from "../intake/documents";

import { type SupplierQuotationExtraction, type SupplierQuotedItem } from "../ai/supplierExtraction";

/**
 * Automatic supplier RFQ reply ingestion.
 *
 * Correlation is evidence-based and ordered. A reply is attached automatically
 * only when a strong identifier matches exactly one outstanding RFQ (provider
 * thread/message, In-Reply-To/References, or the opaque token embedded in the
 * RFQ). Sender identity or a similar subject alone never auto-attaches an
 * unrelated email: those become NEEDS_REVIEW with possible matches for the
 * owner. Nothing is ever silently discarded.
 *
 * Native offers require an independently verified case-bound receipt. Historical
 * sources are retained without creating or changing offers.
 */

const TOKEN_PATTERN = /\bRFQ-([A-Z0-9]{8,24})\b/i;
const CURRENCY_PATTERN = /\b(AED|USD|EUR|GBP|SAR|QAR|OMR|KWD|BHD|INR|CNY|JPY|KRW)\b/i;

export type ReplyCorrelationInput = {
  fromAddress: string;
  subject?: string | null;
  bodyText?: string | null;
  providerThreadId?: string | null;
  internetMessageId?: string | null;
  inReplyTo?: string | null;
  references?: string | null;
};

export type ReplyCorrelationCandidate = {
  quoteId: string;
  supplierId: string;
  supplierEmail: string | null;
  sentTo: string | null;
  status: string;
  correlationToken: string | null;
  subject: string | null;
  publicRef: string | null;
  sentAt: number | null;
  providerThreadId?: string | null;
  providerMessageId?: string | null;
};

export type ReplyCorrelation = {
  status: "MATCHED" | "NEEDS_REVIEW" | "UNMATCHED";
  quoteId: string | null;
  confidence: number;
  method: string;
  possible: Array<{ quoteId: string; confidence: number; method: string }>;
  reasons: string[];
};

export function extractCorrelationTokens(text: string | null | undefined): string[] {
  if (!text) return [];
  const pattern = new RegExp(TOKEN_PATTERN.source, "gi");
  const tokens = new Set<string>();
  for (const match of text.matchAll(pattern)) {
    if (match[1]) tokens.add(match[1].toUpperCase());
  }
  return [...tokens];
}

export function extractCorrelationToken(text: string | null | undefined): string | null {
  return extractCorrelationTokens(text)[0] ?? null;
}

function headerIds(value: string | null | undefined): string[] {
  if (!value) return [];
  return value
    .split(/[\s,<>]+/)
    .map((part) => part.trim())
    .filter((part) => part.length > 3);
}

function messageId(value: string | null | undefined): string {
  // Provider ids are stored as the RFC Message-ID local part (Gmail/Graph),
  // while headers carry the full <local@domain> form. Compare local parts
  // exactly; never substring-match, so "msg-1" cannot match "msg-10".
  const raw = (value ?? "").trim().replace(/^<+/, "").replace(/>+$/, "").toLowerCase();
  const at = raw.lastIndexOf("@");
  return at > 0 ? raw.slice(0, at) : raw;
}

function sameMessageId(a: string | null | undefined, b: string | null | undefined): boolean {
  const left = messageId(a);
  const right = messageId(b);
  return Boolean(left && right && left === right);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Whole reference match, so ENQ-1 never matches ENQ-10. */
function containsReference(text: string, reference: string | null | undefined): boolean {
  if (!reference) return false;
  return new RegExp(`(?:^|[^A-Za-z0-9])${escapeRegExp(reference)}(?:$|[^A-Za-z0-9])`, "i").test(text);
}

function sameAddress(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

/**
 * Ranks each candidate by the strongest available evidence.
 * Auto-match requires a strong identifier (>= 90) that is unique to one RFQ.
 */
export function correlateSupplierReply(
  input: ReplyCorrelationInput,
  candidates: ReplyCorrelationCandidate[],
): ReplyCorrelation {
  const subject = input.subject ?? "";
  const body = input.bodyText ?? "";
  const combined = `${subject}\n${body}`;
  const tokens = extractCorrelationTokens(combined);
  const references = [...headerIds(input.references), ...headerIds(input.inReplyTo)];
  const reasons: string[] = [];

  const scored = candidates.map((candidate) => {
    let score = 0;
    let method = "none";

    if (
      candidate.providerMessageId &&
      references.some((reference) => sameMessageId(reference, candidate.providerMessageId))
    ) {
      score = 100;
      method = "message_id_header";
    } else if (candidate.providerThreadId && input.providerThreadId && candidate.providerThreadId === input.providerThreadId) {
      score = 100;
      method = "provider_thread";
    } else if (candidate.providerMessageId && sameMessageId(input.internetMessageId, candidate.providerMessageId)) {
      score = 100;
      method = "provider_message";
    } else if (
      candidate.correlationToken &&
      tokens.includes(candidate.correlationToken.toUpperCase())
    ) {
      score = 95;
      method = "rfq_token";
    } else if (containsReference(combined, candidate.publicRef)) {
      score = 80;
      method = "enquiry_reference";
    } else if (
      sameAddress(input.fromAddress, candidate.supplierEmail) ||
      sameAddress(input.fromAddress, candidate.sentTo)
    ) {
      score = 55;
      method = "sender";
    }

    return { quoteId: candidate.quoteId, score, method };
  });

  scored.sort((a, b) => b.score - a.score);
  const top = scored[0];
  if (!top || top.score === 0) {
    return { status: "UNMATCHED", quoteId: null, confidence: 0, method: "none", possible: [], reasons: ["No RFQ identifier matched this email."] };
  }

  const tied = scored.filter((entry) => entry.score >= top.score - 5 && entry.score >= 70);

  if (top.score >= 90 && tied.length === 1) {
    reasons.push(`Matched by ${top.method.replaceAll("_", " ")}.`);
    return {
      status: "MATCHED",
      quoteId: top.quoteId,
      confidence: top.score / 100,
      method: top.method,
      possible: [{ quoteId: top.quoteId, confidence: top.score / 100, method: top.method }],
      reasons,
    };
  }

  // A reply that explicitly identifies an earlier message or RFQ in the thread
  // must be attached to that request, even when a newer message shares the thread.
  if (top.score >= 90 && tied.length > 1) {
    const tiedQuotes = candidates.filter((candidate) => tied.some((entry) => entry.quoteId === candidate.quoteId));
    const tiedEntries = tied;
    const direct = tiedEntries.filter((entry) => entry.method === "message_id_header" || entry.method === "provider_message");
    if (direct.length === 1) {
      const chosenEntry = direct[0];
      const chosenQuote = tiedQuotes.find((candidate) => candidate.quoteId === chosenEntry.quoteId);
      if (chosenQuote) {
        reasons.push(`Matched by ${chosenEntry.method.replaceAll("_", " ")} (identified message in thread).`);
        return {
          status: "MATCHED",
          quoteId: chosenQuote.quoteId,
          confidence: chosenEntry.score / 100,
          method: chosenEntry.method,
          possible: [{ quoteId: chosenQuote.quoteId, confidence: chosenEntry.score / 100, method: chosenEntry.method }],
          reasons,
        };
      }
    }

    // When several quotes share one provider thread and the reply does not name
    // a specific message, prefer the most recent message in that thread instead
    // of forcing owner review.
    const allSameThread =
      tiedQuotes.length > 0 &&
      tiedQuotes.every((candidate) => candidate.providerThreadId && candidate.providerThreadId === input.providerThreadId);
    if (allSameThread && direct.length === 0) {
      const maxSentAt = Math.max(...tiedQuotes.map((candidate) => candidate.sentAt ?? 0));
      const latest = tiedQuotes.filter((candidate) => (candidate.sentAt ?? 0) === maxSentAt);
      if (latest.length === 1) {
        const chosen = latest[0];
        const chosenScore = tied.find((entry) => entry.quoteId === chosen.quoteId);
        reasons.push(`Matched by ${top.method.replaceAll("_", " ")} (latest message in thread).`);
        return {
          status: "MATCHED",
          quoteId: chosen.quoteId,
          confidence: (chosenScore?.score ?? top.score) / 100,
          method: top.method,
          possible: [{ quoteId: chosen.quoteId, confidence: (chosenScore?.score ?? top.score) / 100, method: top.method }],
          reasons,
        };
      }
    }
  }

  if (top.score >= 55) {
    reasons.push(
      tied.length > 1
        ? "More than one outstanding RFQ matches this email. Choose the correct one."
        : `Only weak evidence (${top.method.replaceAll("_", " ")}). Confirm the correct RFQ.`,
    );
    return {
      status: "NEEDS_REVIEW",
      quoteId: null,
      confidence: top.score / 100,
      method: top.method,
      possible: tied.map((entry) => ({ quoteId: entry.quoteId, confidence: entry.score / 100, method: entry.method })),
      reasons,
    };
  }

  return {
    status: "UNMATCHED",
    quoteId: null,
    confidence: top.score / 100,
    method: top.method,
    possible: [],
    reasons: ["No confident match to an outstanding supplier RFQ."],
  };
}

// ── Deterministic commercial term extraction ────────────────────────────────

export type SupplierQuoteTerms = {
  supplierName: string | null;
  quoteRef: string | null;
  description: string | null;
  unitPrice: number | null;
  currency: string | null;
  quantityAvailable: number | null;
  moq: number | null;
  leadTimeDays: number | null;
  shippingCost: number | null;
  otherCharges: number | null;
  taxes: number | null;
  /** Whether the quoted price includes delivery. Null means the email did not say. */
  priceBasis: "DELIVERED" | "EX_WORKS" | null;
  deliveryTerms: string | null;
  paymentTerms: string | null;
  validityDays: number | null;
  validityText: string | null;
  certifications: string[];
  countryOfOrigin: string | null;
  brand: string | null;
  manufacturer: string | null;
  material: string | null;
  grade: string | null;
  size: string | null;
  pressureRating: string | null;
  standard: string | null;
  confidence: Record<string, number>;
  missingCommercial: string[];
};

function toNumber(raw: string | null | undefined): number | null {
  if (!raw) return null;
  const parsed = Number(raw.replace(/,/g, ""));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function matchNumber(text: string, pattern: RegExp): number | null {
  return toNumber(text.match(pattern)?.[1]);
}

function cleanText(raw: string | null | undefined, max = 120): string | null {
  const value = (raw ?? "").trim().replace(/\s+/g, " ");
  return value.length > 0 ? value.slice(0, max) : null;
}

/**
 * Names the commercial inputs a quotation is still missing. A value that was
 * never stated is listed here; it is never silently treated as zero.
 */
function missingCommercialFor(terms: {
  unitPrice: number | null;
  currency: string | null;
  leadTimeDays: number | null;
  shippingCost: number | null;
  taxes: number | null;
  priceBasis: "DELIVERED" | "EX_WORKS" | null;
  validityDays: number | null;
  validityText: string | null;
  paymentTerms: string | null;
}): string[] {
  const missing: string[] = [];
  if (terms.unitPrice == null) missing.push("Unit price");
  if (!terms.currency) missing.push("Currency");
  if (terms.leadTimeDays == null) missing.push("Lead time");
  if (terms.shippingCost == null) missing.push("Shipping cost");
  if (terms.taxes == null) missing.push("Taxes");
  if (terms.priceBasis == null) missing.push("Price basis (delivered or ex-works)");
  if (terms.validityDays == null && !terms.validityText) missing.push("Quote validity");
  if (!terms.paymentTerms) missing.push("Payment terms");
  return missing;
}

/**
 * Extracts only values the supplier actually stated. Unknown shipping, tax or
 * other charges remain null; they are never treated as zero.
 */
export function extractSupplierQuoteTerms(body: string, subject?: string | null): SupplierQuoteTerms {
  const text = `${subject ?? ""}\n${body}`.replace(/\r/g, "");
  const lower = text.toLowerCase();
  const confidence: Record<string, number> = {};

  let currency = text.match(CURRENCY_PATTERN)?.[1]?.toUpperCase() ?? null;

  // A unit price needs a unit/price context. A bare total or line total is never
  // promoted to a unit price, and a bare "rate" (tax/exchange/delivery rate) is
  // not a price at all.
  let unitPrice: number | null = null;
  const pricePatterns: Array<RegExp> = [
    new RegExp(`\\b(?:AED|USD|EUR|GBP|SAR|QAR|OMR|KWD|BHD|INR|CNY|JPY|KRW)\\s*([0-9][0-9,]*(?:\\.[0-9]+)?)\\s*(?:/|per)\\s*(?:pcs?|pc|kg|m|meter|metre|set|unit|litre|liter|ton|bag|drum)\\b`, "i"),
    new RegExp(`\\b(?:unit\\s*price|price\\s*per(?:\\s*unit)?|unit\\s*rate)\\s*[:=]?\\s*(?:AED|USD|EUR|GBP|SAR|QAR|OMR|KWD|BHD|INR|CNY|JPY|KRW)?\\s*([0-9][0-9,]*(?:\\.[0-9]+)?)`, "i"),
    new RegExp(`\\b([0-9][0-9,]*(?:\\.[0-9]+)?)\\s*(?:AED|USD|EUR|GBP|SAR|QAR|OMR|KWD|BHD|INR|CNY|JPY|KRW)\\s*(?:/|per)\\s*(?:pcs?|pc|kg|m|meter|metre|set|unit|litre|liter|ton|bag|drum)\\b`, "i"),
  ];
  for (const pattern of pricePatterns) {
    const match = text.match(pattern);
    const value = toNumber(match?.[1]);
    if (value != null) {
      // The currency that actually qualified this number wins over an unrelated
      // currency mentioned earlier in the email.
      const priceCurrency = match?.[0].match(CURRENCY_PATTERN)?.[1]?.toUpperCase() ?? null;
      if (priceCurrency) currency = priceCurrency;
      unitPrice = value;
      confidence.unitPrice = 0.9;
      break;
    }
  }

  const moq = matchNumber(text, /\b(?:moq|minimum\s*(?:order)?\s*(?:quantity|qty))\s*[:=-]?\s*([0-9][0-9,]*(?:\.[0-9]+)?)/i);
  if (moq != null) confidence.moq = 0.9;

  const quantityAvailable = matchNumber(
    text,
    /\b(?:available|in\s*stock|stock\s*(?:qty|quantity)?)\s*[:=-]?\s*([0-9][0-9,]*(?:\.[0-9]+)?)/i,
  );
  if (quantityAvailable != null) confidence.quantityAvailable = 0.8;

  const leadTimeDaysValue = text.match(/\b(?:lead\s*time|delivery(?:\s*time)?|shipment)\s*[:=-]?\s*(?:within|in|of)?\s*([0-9]{1,3})\s*(?:working\s*)?days?/i)?.[1];
  const leadTimeDays = leadTimeDaysValue ? Number(leadTimeDaysValue) : null;
  if (leadTimeDays != null) confidence.leadTimeDays = 0.85;

  const shippingCost = matchNumber(
    text,
    /\b(?:freight|shipping|delivery\s*(?:charges?|cost))\s*[:=-]?\s*(?:AED|USD|EUR|GBP|SAR|QAR|OMR|KWD|BHD|INR|CNY|JPY|KRW)?\s*([0-9][0-9,]*(?:\.[0-9]+)?)/i,
  );
  if (shippingCost != null) confidence.shippingCost = 0.85;

  const otherCharges = matchNumber(
    text,
    /\b(?:other\s*charges?|handling(?:\s*charges?)?|packing\s*charges?)\s*[:=-]?\s*(?:AED|USD|EUR|GBP|SAR|QAR|OMR|KWD|BHD|INR|CNY|JPY|KRW)?\s*([0-9][0-9,]*(?:\.[0-9]+)?)/i,
  );
  if (otherCharges != null) confidence.otherCharges = 0.8;

  const taxes = matchNumber(
    text,
    /\b(?:vat|tax(?:es)?)\s*[:=-]?\s*(?:AED|USD|EUR|GBP|SAR|QAR|OMR|KWD|BHD|INR|CNY|JPY|KRW)\s*([0-9][0-9,]*(?:\.[0-9]+)?)/i,
  );
  if (taxes != null) confidence.taxes = 0.8;

  const validityDaysValue = text.match(/\bvalid(?:ity)?\s*(?:for|:)?\s*([0-9]{1,3})\s*days?/i)?.[1];
  const validityDays = validityDaysValue ? Number(validityDaysValue) : null;
  if (validityDays != null) confidence.validityDays = 0.85;
  const validityText = cleanText(text.match(/\bvalid\s*(?:until|till)\s*([^\n,;.]{4,30})/i)?.[1]);

  const paymentTerms = cleanText(
    text.match(/\bpayment\s*(?:terms?)?\s*[:=-]?\s*([^\n.;]{3,60})/i)?.[1],
    80,
  );
  if (paymentTerms) confidence.paymentTerms = 0.8;

  const deliveryTerms = cleanText(
    text.match(/\b(EXW|FOB|CIF|CFR|CPT|CIP|DAP|DDP|FCA)\b/i)?.[1],
    12,
  );
  // The comparison needs a price basis. Read only explicit delivery wording;
  // when the email is unclear the value stays null and review asks for it.
  let priceBasis: "DELIVERED" | "EX_WORKS" | null = null;
  if (/\b(EXW|FOB|FCA)\b/i.test(deliveryTerms ?? "")) {
    priceBasis = "EX_WORKS";
  } else if (/\b(CIF|CFR|CPT|CIP|DAP|DDP)\b/i.test(deliveryTerms ?? "")) {
    priceBasis = "DELIVERED";
  } else if (/\b(?:price\s*(?:is\s*)?(?:inclusive|includes?)\s*(?:of\s*)?delivery|delivery\s*(?:is\s*)?included|free\s*delivery|delivered\s*(?:to|price)|landed\s*(?:price|cost))\b/i.test(text)) {
    priceBasis = "DELIVERED";
  } else if (/\b(?:ex[\s-]?works?|ex[\s-]?warehouse|freight\s*(?:is\s*)?(?:extra|excluded)|delivery\s*(?:is\s*)?(?:extra|excluded))\b/i.test(text)) {
    priceBasis = "EX_WORKS";
  } else if (shippingCost != null && shippingCost > 0) {
    priceBasis = "EX_WORKS";
  }
  if (priceBasis) confidence.priceBasis = 0.8;
  const countryOfOrigin = cleanText(
    text.match(/\b(?:country\s*of\s*origin|origin)\s*[:=-]?\s*([A-Za-z][A-Za-z .-]{1,40})/i)?.[1],
    40,
  );
  const quoteRef = cleanText(
    text.match(/\b(?:quotation|quote|offer|ref(?:erence)?)\s*(?:no\.?|number|#|:)?\s*[:#-]?\s*([A-Za-z0-9][A-Za-z0-9/_-]{2,30})/i)?.[1],
    40,
  );
  const brand = cleanText(text.match(/\b(?:brand|make)\s*[:=-]?\s*([A-Za-z0-9][A-Za-z0-9 &._/-]{1,40})/i)?.[1], 60);
  const manufacturer = cleanText(
    text.match(/\b(?:manufacturer|mfg\.?|maker)\s*[:=-]?\s*([A-Za-z0-9][A-Za-z0-9 &._/-]{1,50})/i)?.[1],
    70,
  );

  const material = text.match(/\b(?:ss\s*-?\s*(?:316l?|304l?)|stainless\s*steel(?:\s*(?:316l?|304l?))?|carbon\s*steel|mild\s*steel|cast\s*iron|ductile\s*iron|copper|brass|pvc|upvc|ppr|hdpe|alloy\s*steel|duplex)\b/i)?.[0] ?? null;
  const grade = text.match(/\b(?:gr\.?\s*[0-9a-z.]+|astm\s*a\d+(?:\s*(?:gr\.?|grade)\s*[a-z0-9]+)?|a\d{3}\s*(?:gr\.?|grade)?\s*[a-z]?)\b/i)?.[0] ?? null;
  const size = text.match(/\b(?:dn\s*\d+|\d+(?:\.\d+)?\s*(?:inch|in|"|mm)|\d+\/\d+(?:\s*(?:inch|in|"))?)\b/i)?.[0] ?? null;
  const pressureRating = text.match(/\b(?:class\s*\d+|pn\s*\d+|\d+(?:\.\d+)?\s*(?:bar|psi))\b/i)?.[0] ?? null;
  const standard = text.match(/\b(?:asme\s*[a-z]?\d+(?:\.\d+)?|ansi\s*[a-z]?\d+(?:\.\d+)?|astm\s*[a-z]\d+|api\s*\d+[a-z]?|din\s*\d+|bs\s*\d+|en\s*\d+|iso\s*\d+)\b/i)?.[0] ?? null;

  const certifications = [
    ...new Set(
      (text.match(/\b(?:EN\s*10204\s*3\.1|ISO\s*\d{4,5}|API\s*\d+[A-Z]?|CE|SASO|mill\s*certificate)\b/gi) ?? []).map(
        (entry) => entry.replace(/\s+/g, " ").toUpperCase(),
      ),
    ),
  ].slice(0, 6);

  // A quoted RFQ describes the buyer's request. Look for the offered product
  // in the supplier's own text, preferring a product line over a heading.
  const replyLines = body.split(/\r?\n/).map((line) => line.trim());
  const quoteStart = replyLines.findIndex((line, index) =>
    /^(?:>|On\s+.+\bwrote:\s*$|-{2,}\s*(?:Original|Forwarded)\s+message\b)/i.test(line) ||
    (/^From:\s+\S/i.test(line) && /^(?:Sent|Date|To):/i.test(replyLines[index + 1] ?? "")),
  );
  const authoredLines = quoteStart === -1 ? replyLines : replyLines.slice(0, quoteStart);
  const itemLabel = /\b(?:description|item|product)[ \t]*[:=-][ \t]*([^\n]{3,160})/i;
  const labeledDescription = cleanText(authoredLines.join("\n").match(itemLabel)?.[1], 160) ??
    (/^\s*(?:re|fw|fwd)\s*:/i.test(subject ?? "") ? null : cleanText(subject?.match(itemLabel)?.[1], 160));
  const productLines = authoredLines.filter((line) =>
    line.length > 8 &&
    !/^(dear|hello|hi|regards|thanks|please|kindly|quotation|quote|subject)/i.test(line) &&
    !/^(?:unit\s*price|price|rate|total|subtotal|moq|minimum|quantity|qty|lead\s*time|delivery|validity|payment|vat|tax|shipping|freight)\b/i.test(line) &&
    !/(?:aed|usd|eur|gbp|sar|qar|omr|kwd|bhd|inr|cny|jpy|krw|درهم|دولار|ريال)\s*\d|\d[\d,.]*\s*(?:aed|usd|eur|gbp|sar|qar|omr|kwd|bhd|inr|cny|jpy|krw|درهم|دولار|ريال)/i.test(line) &&
    !/\b(?:سعر|السعر|الكمية|صلاحية|التوريد|شروط\s*الدفع)\b/.test(line),
  );
  const description = labeledDescription ?? cleanText(
    productLines.find((line) => hasProductEvidence(line.slice(0, 160))) ?? productLines[0],
    160,
  );

  const missingCommercial = missingCommercialFor({
    unitPrice,
    currency,
    leadTimeDays,
    shippingCost,
    taxes,
    priceBasis,
    validityDays,
    validityText,
    paymentTerms,
  });
  if (/\b(?:vat|tax)\s*(?:@\s*)?\d{1,2}\s*%/i.test(lower)) {
    missingCommercial.push("Tax amount (only a percentage was stated)");
  }

  return {
    supplierName: manufacturer ?? brand,
    quoteRef,
    description,
    unitPrice,
    currency,
    quantityAvailable,
    moq,
    leadTimeDays: leadTimeDays != null ? Math.round(leadTimeDays) : null,
    shippingCost,
    otherCharges,
    taxes,
    priceBasis,
    deliveryTerms,
    paymentTerms,
    validityDays: validityDays != null ? Math.round(validityDays) : null,
    validityText,
    certifications,
    countryOfOrigin,
    brand,
    manufacturer,
    material,
    grade,
    size,
    pressureRating,
    standard,
    confidence,
    missingCommercial: [...new Set(missingCommercial)],
  };
}

// ── AI + deterministic commercial merging ───────────────────────────────────

export type SupplierAiConflict = {
  field: string;
  deterministic: string | number | null;
  ai: string | number | null;
  source: string;
  /** The deterministic (document/body) value is kept; the AI value is retained for review. */
  resolution: "deterministic_kept";
};

export type SupplierAiMerge = {
  terms: SupplierQuoteTerms;
  primaryItem: SupplierQuotedItem | null;
  provenance: Record<string, string>;
  fieldsFromAi: string[];
  conflicts: SupplierAiConflict[];
  clarifications: string[];
};

function displayValue(value: unknown): string | number | null {
  if (typeof value === "number") return value;
  if (typeof value === "string") return value.length > 0 ? value : null;
  return null;
}

function sameCommercialValue(a: unknown, b: unknown): boolean {
  if (typeof a === "number" && typeof b === "number") return Math.abs(a - b) < 0.0001;
  return String(a ?? "").trim().toLowerCase() === String(b ?? "").trim().toLowerCase();
}

/** Reads "14 days", "2 weeks", "30 days from order" or Arabic day/week wording. */
export function daysFromSupplierText(text: string | null | undefined): number | null {
  if (!text) return null;
  const value = text.trim();
  const weeks = value.match(/(\d{1,3})\s*(?:weeks?|wks?|أسابيع|اسبوع)/i);
  if (weeks) return Number(weeks[1]) * 7;
  const days = value.match(/(\d{1,4})\s*(?:working\s*)?(?:days?|dys?|يوم|أيام|ايام)/i);
  if (days) return Number(days[1]);
  return null;
}

function wordsForMatching(value: string): string[] {
  return [...new Set((value.toLowerCase().match(/[a-z0-9\u0600-\u06ff]{3,}/g) ?? []).filter(Boolean))].slice(0, 30);
}

/**
 * Chooses the quoted line that answers the deterministically matched RFQ line.
 * This is line association inside an already-matched reply, never RFQ choice:
 * an AI-supplied ref is accepted only when it was one of the refs we supplied.
 */
export function selectPrimaryQuotedItem(
  items: SupplierQuotedItem[],
  options: { rfqRef?: string | null; rfqDescription?: string | null } = {},
): SupplierQuotedItem | null {
  if (items.length === 0) return null;
  const nonAlternatives = items.filter((item) => !item.alternative_to);
  const candidates = nonAlternatives.length > 0 ? nonAlternatives : items;
  if (options.rfqRef) {
    const exact = candidates.find((item) => item.matched_rfq_item_ref === options.rfqRef);
    if (exact) return exact;
  }
  if (options.rfqDescription) {
    const wanted = wordsForMatching(options.rfqDescription);
    let best: { item: SupplierQuotedItem; score: number } | null = null;
    for (const item of candidates) {
      const offered = new Set(wordsForMatching(item.description));
      const score = wanted.reduce((total, word) => (offered.has(word) ? total + 1 : total), 0);
      if (!best || score > best.score) best = { item, score };
    }
    if (best && best.score > 0) return best.item;
  }
  return candidates[0];
}

/**
 * Fills only fields the deterministic body/attachment pass left null. A
 * conflicting AI value never overwrites document evidence; both values are
 * retained in `conflicts` for owner review. Missing values stay null.
 */
export function mergeAiSupplierExtraction(
  deterministic: SupplierQuoteTerms,
  ai: SupplierQuotationExtraction,
  options: { rfqRef?: string | null; rfqDescription?: string | null } = {},
): SupplierAiMerge {
  const terms: SupplierQuoteTerms = {
    ...deterministic,
    confidence: { ...deterministic.confidence },
    certifications: [...deterministic.certifications],
  };
  const provenance: Record<string, string> = {};
  const fieldsFromAi: string[] = [];
  const conflicts: SupplierAiConflict[] = [];
  const clarifications = [...ai.clarifications_required];

  const primaryItem = selectPrimaryQuotedItem(ai.quoted_items, options);
  const source = primaryItem?.evidence[0]
    ? `${primaryItem.evidence[0].source}${primaryItem.evidence[0].locator ? ` (${primaryItem.evidence[0].locator})` : ""}`
    : "AI extraction";

  const specs = primaryItem?.stated_specifications ?? null;
  const general = ai.general_terms;
  const availability = primaryItem?.availability ?? "";
  const quantityAvailable =
    primaryItem?.quantity != null && /\b(?:in\s*stock|available|stock|ex-stock|متوفر|المخزون)\b/i.test(availability)
      ? primaryItem.quantity
      : null;

  const values: Array<[keyof SupplierQuoteTerms, unknown]> = [
    ["quoteRef", ai.supplier_reference],
    ["description", primaryItem?.description ?? null],
    ["unitPrice", primaryItem ? primaryItem.price_basis === "TOTAL" ? null : (primaryItem.unit_price ?? null) : null],
    ["currency", ai.currency ?? general.currency],
    ["quantityAvailable", quantityAvailable],
    ["moq", primaryItem?.minimum_order_quantity ?? null],
    ["leadTimeDays", primaryItem?.lead_time_days ?? daysFromSupplierText(primaryItem?.lead_time)],
    ["shippingCost", primaryItem?.shipping_cost ?? null],
    ["taxes", primaryItem?.taxes ?? null],
    ["deliveryTerms", general.delivery_terms],
    ["paymentTerms", primaryItem?.payment_terms ?? general.payment_terms],
    ["validityText", primaryItem?.validity ?? general.validity],
    [
      "validityDays",
      daysFromSupplierText(primaryItem?.validity) ?? daysFromSupplierText(general.validity),
    ],
    ["material", specs?.material ?? null],
    ["grade", specs?.grade ?? null],
    ["size", specs?.diameter ?? specs?.length ?? null],
    ["pressureRating", specs?.pressure_class ?? null],
    ["standard", specs?.standard ?? null],
  ];

  for (const [field, rawValue] of values) {
    if (rawValue == null) continue;
    const current = terms[field];
    if (current == null) {
      (terms as unknown as Record<string, unknown>)[field] = rawValue;
      terms.confidence[field] = 0.75;
      provenance[field] = source;
      fieldsFromAi.push(field);
    } else if (!sameCommercialValue(current, rawValue)) {
      conflicts.push({
        field,
        deterministic: displayValue(current),
        ai: displayValue(rawValue),
        source,
        resolution: "deterministic_kept",
      });
    }
  }

  if (primaryItem?.total_price != null && primaryItem.price_basis !== "UNIT" && primaryItem.unit_price == null) {
    clarifications.push(
      `Only a total price was stated (${primaryItem.total_price}${
        ai.currency ?? general.currency ? ` ${ai.currency ?? general.currency}` : ""
      }); the unit price remains unknown.`,
    );
  }
  if (primaryItem?.minimum_order_quantity != null && primaryItem.quantity != null) {
    if (primaryItem.minimum_order_quantity > primaryItem.quantity) {
      clarifications.push("The stated MOQ is higher than the quoted quantity.");
    }
  }

  terms.missingCommercial = missingCommercialFor(terms);
  return {
    terms,
    primaryItem,
    provenance,
    fieldsFromAi,
    conflicts,
    clarifications: [...new Set(clarifications)].slice(0, 20),
  };
}

// ── Supplier attachment reading ─────────────────────────────────────────────

export type SupplierAttachmentDocument = {
  attachmentId: string;
  filename: string;
  text: string;
  status: DocumentText["status"];
  note: string | null;
  pageCount: number | null;
  /** Actual rendered pages/photos; transient and never persisted as data URLs. */
  images?: string[];
};

export type SupplierAttachmentEvidence = {
  attachmentId: string;
  filename: string;
  pageCount: number | null;
  status: DocumentText["status"];
  note: string | null;
  /** Page, sheet or row markers found in the extracted text. */
  sourceRefs: string[];
  /** Fields this file supplied that the email body did not. */
  fieldsFound: string[];
};

/** Commercial/technical fields an attachment may fill when the body omits them. */
const MERGEABLE_TERM_FIELDS = [
  "quoteRef",
  "description",
  "unitPrice",
  "currency",
  "quantityAvailable",
  "moq",
  "leadTimeDays",
  "shippingCost",
  "otherCharges",
  "taxes",
  "deliveryTerms",
  "paymentTerms",
  "validityDays",
  "validityText",
  "countryOfOrigin",
  "brand",
  "manufacturer",
  "material",
  "grade",
  "size",
  "pressureRating",
  "standard",
] as const;

/** Page/sheet/row markers the document parsers already embed in their text. */
function sourceRefsFromText(text: string): string[] {
  const refs = new Set<string>();
  for (const match of text.matchAll(/\[page (\d+)\]/gi)) refs.add(`page ${match[1]}`);
  for (const match of text.matchAll(/\[([A-Za-z0-9 _.-]{1,60}?) row (\d+)\]/g)) {
    refs.add(`${match[1].trim()} row ${match[2]}`);
  }
  return [...refs].slice(0, 12);
}

/**
 * Fills terms the email body did not state from the supplier's own attachments.
 * Body wording always wins; every attachment-sourced value keeps the file and
 * page/sheet reference that produced it, and unknown values stay null.
 */
export function mergeSupplierAttachmentTerms(
  bodyTerms: SupplierQuoteTerms,
  documents: SupplierAttachmentDocument[],
): {
  terms: SupplierQuoteTerms;
  provenance: Record<string, string>;
  fromAttachments: string[];
  evidence: SupplierAttachmentEvidence[];
} {
  const terms: SupplierQuoteTerms = {
    ...bodyTerms,
    confidence: { ...bodyTerms.confidence },
    certifications: [...bodyTerms.certifications],
  };
  const provenance: Record<string, string> = {};
  const fromAttachments: string[] = [];
  const evidence: SupplierAttachmentEvidence[] = [];

  for (const document of documents) {
    const extracted = extractSupplierQuoteTerms(document.text, document.filename);
    const sourceRefs = sourceRefsFromText(document.text);
    const where = sourceRefs.length > 0 ? `${document.filename} (${sourceRefs[0]})` : document.filename;
    const fieldsFound: string[] = [];

    for (const field of MERGEABLE_TERM_FIELDS) {
      if (terms[field] != null) continue;
      const value = extracted[field];
      if (value == null) continue;
      (terms as unknown as Record<string, unknown>)[field] = value;
      terms.confidence[field] = extracted.confidence[field] ?? 0.6;
      provenance[field] = where;
      fromAttachments.push(field);
      fieldsFound.push(field);
    }

    if (terms.certifications.length === 0 && extracted.certifications.length > 0) {
      terms.certifications = extracted.certifications;
      provenance.certifications = where;
      fromAttachments.push("certifications");
      fieldsFound.push("certifications");
    }

    evidence.push({
      attachmentId: document.attachmentId,
      filename: document.filename,
      pageCount: document.pageCount,
      status: document.status,
      note: document.note,
      sourceRefs,
      fieldsFound,
    });
  }

  terms.missingCommercial = missingCommercialFor(terms);
  return { terms, provenance, fromAttachments, evidence };
}

// ── Ingestion ───────────────────────────────────────────────────────────────

export type SupplierReplyInput = {
  provider: "GMAIL" | "MICROSOFT365" | "ZOHO_MAIL";
  externalMessageId: string;
  providerThreadId?: string | null;
  internetMessageId?: string | null;
  inReplyTo?: string | null;
  references?: string | null;
  from: string;
  fromName?: string | null;
  subject?: string | null;
  body: string;
  /** Raw rich body from Gmail/Graph. It is parsed once and never flattened for AI extraction. */
  bodyHtml?: string | null;
  receivedAt?: Date;
  /** Message resource ID, not the Internet Message-ID header. */
  providerNativeReplyId?: string;
  nativeConnectionId?:string;providerAuthFailed?:boolean;loadOriginalMime?:()=>Promise<Buffer|null>;
  /** Same connected Procurement mailbox, exact locally prequalified issued provider ID only. */
  loadSentOriginalMime?:(providerMessageId:string)=>Promise<Buffer|null>;
  /** Native mailbox receipt time only; never sender date or a poll-time fallback. */
  providerReceivedAt?: Date;
  /** An explicit incomplete provider envelope is never canonical evidence. */
  sourcePacketComplete?:boolean;
  /** Native fetch or upload validation omitted an attachment; not a complete offer. */
  attachmentFetchIncomplete?: boolean;
  attachments?: Array<{ filename: string; buffer: Buffer }>;
  /** Mailbox role that received this message while split mailboxes are enabled. */
  mailboxRole?: string | null;
  mailboxAddress?: string | null;
};

export type SupplierReplyResult = {
  handled: boolean;
  duplicate?: boolean;
  replyId?: string;
  status?: "MATCHED" | "NEEDS_REVIEW" | "UNMATCHED";
  quoteId?: string | null;
  offerId?: string | null;
  reason?: string;
  /** Unassigned mailbox source only; permits the adapter to run its separately consented local read, never a commercial action. */
  unassignedOriginal?:boolean;
  /** Read-only provenance of one historically issued document; never a commercial link. */
  relatedOriginalEnquiryId?:string;
  /** A source-only transfer must retry from the same still-authorized resource. Not a credential or send failure. */
  originalTransferRetry?:boolean;
  /** True when the durable follow-up job could not be enqueued. */
  enqueueFailed?: boolean;
};

/** Records an inbound email as a supplier reply when its sender is a supplier. */
export async function ingestSupplierReply(input: SupplierReplyInput): Promise<SupplierReplyResult> {
  const from = input.from.trim().toLowerCase();
  if (!from) return { handled: false, reason: "No sender address." };
  // An unbound object naming a known supplier is not a provider delivery.
  // In particular it must never reserve an arbitrary Sales Message-ID in the
  // wrong-inbox retention path. The originating mailbox adapter still owns
  // normal source retention for partial, unauthenticated or unlinked intake.
  if(input.mailboxRole==="SALES"&&["GMAIL","MICROSOFT365"].includes(input.provider)){
    const at=input.providerReceivedAt?.valueOf();
    const next={handled:false,reason:"No exact authenticated Sales supplier receipt; continue originating mailbox source intake."};
    if(!input.nativeConnectionId?.trim()||!input.providerNativeReplyId?.trim()||!input.providerThreadId?.trim()||!input.internetMessageId?.trim()||input.internetMessageId!==input.externalMessageId||!input.mailboxAddress?.trim()||input.providerAuthFailed||input.sourcePacketComplete!==true||input.attachmentFetchIncomplete!==false||at===undefined||!Number.isFinite(at)||at!==input.receivedAt?.valueOf()||at>Date.now())return next;
    const organizationId=await (await import("../tenant")).requireTenantId();
    const {db}=await import("../db");
    const box=await db.mailboxConnection.findFirst({where:{organizationId,id:input.nativeConnectionId,provider:input.provider,role:"SALES",status:"CONNECTED",address:{equals:input.mailboxAddress,mode:"insensitive"}}});
    if(!box||!(await(await import("../onboarding/readiness")).readMailboxSetupState(box)).connected)return next;
  }
  // A provider resource that was already retained as an unrelated price list
  // cannot later be replayed as a case reply with different commercial meaning.
  const preliminary=await(await import("../procurement/nativePreliminaryReply")).captureNativePreliminaryReply(input);
  if(preliminary)return preliminary;
  const existingNativeOriginal=await(await import("../procurement/unlinkedSupplierReceipt")).retainProvenUnlinkedSupplier(input,true);
  if(existingNativeOriginal)return existingNativeOriginal;
  const nativePoAck=await(await import("../procurement/nativePoAcknowledgement")).captureNativePurchaseAcknowledgement(input);
  if(nativePoAck)return nativePoAck;
  // Provider ingress for both mailbox roles passes here before commercial
  // reply handling. Claim only losslessly retained exact historical wording;
  // the authentic current native case is explicitly excluded by this helper.
  // A verified new Sales envelope without an existing business parent goes
  // to the ordinary native intake below the mail adapters. It is not skipped.
  if(await(await import("../procurement/newSalesEnvelope")).isUnlinkedNativeSalesMail(input))return {handled:false,reason:"Unlinked first-contact Sales mail belongs to native enquiry classification."};
  const prior=await(await import("../procurement/historicalTextCorrespondence")).routeExactHistoricalQuotationText(input);
  if(prior?.complete)return {handled:true,status:"NEEDS_REVIEW",duplicate:prior.duplicate,reason:"Original historical quotation correspondence is available on its enquiry. No offer, order or send was created."};
  if(prior)return {handled:true,status:"NEEDS_REVIEW",enqueueFailed:true,reason:"Exact historical correspondence changed or could not be retained completely. Delivery is not acknowledged."};
  // Native RFQ receipt correlation is the only active supplier reply route.
  const { hasUnattendedPolicy } = await import("../unattended/policy");
  // A database outage is not evidence that this message belongs to an older
  // engine. Let the mailbox sync retry instead of entering commercial fallback.
  if (await hasUnattendedPolicy() || (input.nativeConnectionId && input.providerNativeReplyId && input.inReplyTo && input.mailboxRole==="PROCUREMENT")) {
    const { ingestUnattendedSupplierReply } = await import("../unattended/replies");
    const routed = await ingestUnattendedSupplierReply(input);
    if (routed) {
      if(routed.sourceArchived)return routed;
      if(routed.status!=="MATCHED"){
        if(input.mailboxRole==="PROCUREMENT"&&input.nativeConnectionId&&input.providerNativeReplyId){
          const {retainProvenUnlinkedSupplier:retain}=await import("../procurement/unlinkedSupplierReceipt");
          const complete=await retain(input)??await retain(input,false,true);
          return complete??{handled:true,status:"NEEDS_REVIEW",enqueueFailed:true,reason:"The provider original could not be verified and retained; no case association or commercial action was made."};
        }
        const retained=await(await import("../procurement/retiredInbound")).retainParkedProcurementMail(input,null,routed.reason);
        return {...routed,duplicate:routed.duplicate??retained.duplicate};
      }
      return routed as SupplierReplyResult;
    }
  }

  // Exact current-case dispatch has had first refusal. A verified, unrelated
  // price list with no business parent is evidence, not a new quote or order.
  const unlinked=await(await import("../procurement/unlinkedSupplierReceipt")).retainProvenUnlinkedSupplier(input);
  if(unlinked)return unlinked;

  // Native linked Procurement events and historically proven original RFQs have
  // already had first refusal. An authentic split-box resource with a disputed
  // parent is a source record only, never a guessed link or legacy commercial act.
  if((input.provider==="GMAIL"||input.provider==="MICROSOFT365")&&input.nativeConnectionId&&input.providerNativeReplyId){
    if(input.mailboxRole==="PROCUREMENT"){
      const held=await(await import("../procurement/unlinkedSupplierReceipt")).retainProvenUnlinkedSupplier(input,false,true);
      return held??{handled:true,status:"NEEDS_REVIEW",enqueueFailed:true,reason:"This procurement resource could not be verified and retained completely. Keep the original in the mailbox for retry; no offer or order was created."};
    }
    // The next adapter stage checks actual native buyer quotation replies before
    // ordinary native Sales intake. A supplier price word is not buyer authority.
    if(input.mailboxRole==="SALES")return {handled:false,reason:"Continue with the verified buyer case or native Sales intake."};
  }

  // The no-role adapter retains the original under its authenticated single
  // account without assigning Procurement/Sales authority. Zoho also has its
  // own verified source-only adapter. A direct malformed call cannot restore
  // a second procurement engine or make a commercial commitment.
  if(input.mailboxRole==="PROCUREMENT")return {handled:true,status:"NEEDS_REVIEW",enqueueFailed:true,reason:"A connected provider mailbox and complete original are required. No commercial event occurred."};
  return {handled:false,reason:"No authenticated Procurement event; retain the original using the originating mailbox adapter."};
}

export async function setSupplierReplyReviewStatus(input: {
  replyId: string;
  reviewStatus: "REVIEWED" | "DISMISSED";
  userId: string;
  actorLabel: string;
}): Promise<{ ok: true } | { ok: false; error: string }> {
  void input;
  return {ok:false,error:"Historical supplier correspondence is read-only."};
}

// ── Owner review, correction and reprocessing ──────────────────────────────

type StoredQuotedItem = SupplierQuotedItem & { irrelevant?: boolean; irrelevantNote?: string | null };

export type SupplierReplyStored = SupplierQuoteTerms & {
  ai?: SupplierQuotationExtraction | null;
  aiStatus?: string | null;
  quotedItems?: StoredQuotedItem[];
  primaryQuotedItemIndex?: number | null;
  offerIds?: string[];
  provenance?: Record<string, string>;
  review?: { confirmedAt?: string; confirmedBy?: string; userId?: string } | null;
  ownerCorrections?: Record<string, { value: string | number | null; at: string; by: string }>;
};

/** Confirms that the owner checked the extraction. It does not verify an offer. */
export async function confirmSupplierReplyExtraction(input: {
  replyId: string;
  userId: string;
  actorLabel: string;
}): Promise<{ ok: true } | { ok: false; error: string }> {
  void input;
  return {ok:false,error:"Historical supplier extraction is read-only. Review the native case and original receipt."};
}

/** Marks one quoted product irrelevant without deleting it or approving anything. */
export async function markSupplierReplyQuotedItemIrrelevant(input: {
  replyId: string;
  itemIndex: number;
  note?: string | null;
  userId: string;
  actorLabel: string;
}): Promise<{ ok: true } | { ok: false; error: string }> {
  void input;
  return {ok:false,error:"Historical supplier extraction is read-only. The original evidence and offers are unchanged."};
}

/** Links an unknown sender to an existing supplier after owner review. */
export async function linkSupplierReplyToSupplier(input: {
  replyId: string;
  supplierId: string;
  userId: string;
  actorLabel: string;
}): Promise<{ ok: true } | { ok: false; error: string }> {
  void input;
  return {ok:false,error:"Historical supplier correspondence cannot create new supplier authority."};
}
