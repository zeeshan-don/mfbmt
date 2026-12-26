import { currentMessageScope, decisiveCurrentIntent } from "./currentMessageIntent";
import { env } from "../env";
import { isStandaloneOwnerAlert } from "../email/ownerAlertFormat";
import type { ClassificationResult } from "../validation/extraction";

export type ClassifyInput = {
  text: string;
  subject?: string | null;
  channel: string;
  hasAttachments: boolean;
  senderKind?: string | null;
  excludedCategory?: string | null;
  organizationId?: string | null;
  /** Sender address, used to detect automated/marketing mail. */
  from?: string | null;
  /** Selected email headers, used to detect automated/marketing mail. */
  headers?: Record<string, string> | null;
  /**
   * Whether an external AI provider may read this message. Unknown senders are
   * classified locally until the owner confirms they are a business contact.
   */
  allowAi?: boolean;
  /** The inbound adapter proved and removed quoted body history. */
  sourceHasQuotedHistory?: boolean;
};

const PERSONAL_WORDS = [
  "happy birthday", "birthday", "wedding", "how are you", "how r u", "see you", "lunch",
  "dinner", "family", "congratulations", "eid mubarak", "good morning bro", "love you",
  "did you eat", "call me later", "school", "kids",
];
const SUPPLIER_WORDS = [
  "we can supply", "we supply", "our offer", "our quotation", "our best price", "price list",
  "kindly find our", "please find our offer", "we are a manufacturer", "we are distributor",
  "ex-stock", "our lead time", "we can offer",
];
const RFQ_WORDS = [
  "quote", "quotation", "quotation request", "rfq", "enquiry", "inquiry", "requirement",
  "require", "required", "need", "please price", "price for", "price of", "what is the price", "provide price", "best price for",
  "send us your offer", "rate for", "budgetary",
];
const AVAILABILITY_WORDS = ["do you have", "do you stock", "in stock", "availability", "is this available", "have you got"];
const NON_RFQ_BUSINESS = ["invoice", "payment", "delivery note", "statement", "ledger", "cheque", "vat", "trn"];
const MARKETING_WORDS = [
  "unsubscribe", "opt out", "opt-out", "view in browser", "view this email in your browser",
  "manage preferences", "email preferences", "newsletter", "campaign", "webinar", "digest",
  "promotional", "marketing", "mailing list", "subscription", "weekly update", "monthly update",
  "no longer want to receive", "update your preferences",
];
const PRODUCT_HINTS = [
  "elbow", "valve", "flange", "gasket", "hose", "fitting", "bolt", "nut", "washer", "pipe",
  "ss", "stainless", "pvc", "ppr", "hdpe", "steel", "hammer", "coupling", "tee", "reducer",
  "nipple", "union", "clamp", "fastener", "flanges", "valves", "bearings", "tools",
  "acid", "chemical", "caustic", "soda", "chloride", "hypochlorite", "solvent", "seal kit",
];

function countMatches(text: string, words: string[]): number {
  return words.reduce((acc, word) => (text.includes(word) ? acc + 1 : acc), 0);
}

/** True when the sender/header/body signals an automated or marketing email. */
export function isAutomatedOrMarketingEmail(input: {
  text?: string | null;
  subject?: string | null;
  from?: string | null;
  headers?: Record<string, string> | null;
}): boolean {
  const text = `${input.subject ?? ""}\n${input.text ?? ""}`.toLowerCase();
  const from = (input.from ?? "").toLowerCase();
  const headers = input.headers ?? {};
  const headerLower: Record<string, string> = {};
  for (const key of Object.keys(headers)) headerLower[key.toLowerCase()] = String(headers[key] ?? "").toLowerCase();

  let score = countMatches(text, MARKETING_WORDS);
  const automatedSender =
    /(no-?reply|donotreply|do-not-reply|mailer-daemon|postmaster|notifications?@|newsletter@|marketing@|updates@|digest@)/i.test(from);
  if (automatedSender) score += 2;
  const listUnsubscribe = headerLower["list-unsubscribe"];
  if (listUnsubscribe) score += 2;
  const autoSubmitted = headerLower["auto-submitted"];
  if (autoSubmitted && !/no/i.test(autoSubmitted)) score += 2;
  const precedence = headerLower["precedence"];
  if (precedence && /bulk|list|junk/i.test(precedence)) score += 2;

  const rfqScore = countMatches(text, RFQ_WORDS);
  // Strong marketing signal with no quotation intent.
  if (score >= 2 && rfqScore === 0) return true;
  if (score >= 4) return true;
  return false;
}

/**
 * Rule-based first pass. Runs even when no AI is configured, so behaviour is
 * predictable and testable. AI may refine but can never turn an excluded
 * personal contact into a business enquiry.
 */
export function ruleClassify(input: ClassifyInput): ClassificationResult {
  if (!input.excludedCategory && isStandaloneOwnerAlert(input, env.APP_URL)) return {classification:"BUSINESS_OTHER",confidence:0.99,reason:"This is an Argus owner notification, not a customer enquiry.",mentionsProducts:false,isQuotationRequest:false};
  const scope = currentMessageScope(input.text, input.subject, input.channel);
  if(input.sourceHasQuotedHistory) scope.hasHistory=true;
  const raw = `${scope.subject}\n${scope.body}`.trim();
  const text = raw.toLowerCase();
  const excluded = input.excludedCategory;

  if (excluded === "FAMILY" || excluded === "PERSONAL" || excluded === "OTHER") {
    return {
      classification: "PERSONAL",
      confidence: 0.99,
      reason: "This contact is marked as a family or personal contact.",
      mentionsProducts: false,
      isQuotationRequest: false,
    };
  }

  const decisive = decisiveCurrentIntent(input, scope);
  if (decisive) return decisive;
  if (text.length === 0 && input.hasAttachments) {
    return { classification: "UNCLEAR", confidence: 0.4,
      reason: "An unread attachment might contain a request, but the sender did not state one.",
      mentionsProducts: false, isQuotationRequest: false };
  }

  const personalScore = countMatches(text, PERSONAL_WORDS);
  const productScore = countMatches(text, PRODUCT_HINTS);
  const rfqScore = countMatches(text, RFQ_WORDS);
  const availabilityScore = countMatches(text, AVAILABILITY_WORDS);
  const supplierScore = countMatches(text, SUPPLIER_WORDS);
  // A standalone tax-registration identifier is signature metadata, not a
  // request about an invoice or payment. Keep substantive tax prose intact.
  const businessText = text.split(/\r?\n/).filter(line =>
    !/^\s*[*_]*\s*(?:trn|vat)\s*(?:(?:registration\s+)?(?:number|no\.?|id))?\s*[:#-]?\s*\d[\d -]{6,26}\d\s*[*_]*\s*$/i.test(line)
  ).join("\n");
  const businessScore = countMatches(businessText, NON_RFQ_BUSINESS);
  const hasQuantity = /\b\d+\s*(pcs|pc|pieces?|nos?|units?|kg|m|sets?|box(es)?)\b/i.test(text);

  const marketing = isAutomatedOrMarketingEmail({
    text: scope.body,
    subject: scope.subject,
    from: input.from,
    headers: input.headers,
  });
  if (marketing && rfqScore === 0) {
    return {
      classification: "BUSINESS_OTHER",
      confidence: 0.9,
      reason: "This looks like a marketing or automated email, not a quotation request.",
      mentionsProducts: false,
      isQuotationRequest: false,
    };
  }
  const hasSpec = /\b\d+\s*[x×]\s*\d+/.test(text);

  if (personalScore > 0 && productScore === 0 && rfqScore === 0) {
    return {
      classification: "PERSONAL",
      confidence: 0.9,
      reason: "The message reads as a personal message, not a business request.",
      mentionsProducts: false,
      isQuotationRequest: false,
    };
  }

  if (supplierScore >= 2) {
    return {
      classification: "SUPPLIER",
      confidence: 0.8,
      reason: "The sender is offering goods or pricing rather than requesting a quotation.",
      mentionsProducts: productScore > 0,
      isQuotationRequest: false,
    };
  }

  if (availabilityScore > 0 && rfqScore === 0) {
    return {
      classification: "AVAILABILITY",
      confidence: 0.7,
      reason: "This asks whether a product is available rather than requesting a formal quotation.",
      mentionsProducts: productScore > 0,
      isQuotationRequest: false,
    };
  }

  if (input.channel !== "EMAIL" && rfqScore > 0 && (productScore > 0 || hasQuantity || hasSpec) && (!input.hasAttachments || hasQuantity || hasSpec)) {
    return {
      classification: "RFQ",
      confidence: hasQuantity && productScore > 0 ? 0.85 : 0.7,
      reason: "The message asks for pricing or a quotation for products.",
      mentionsProducts: true,
      isQuotationRequest: true,
    };
  }

  if (businessScore > 0) {
    return {
      classification: "FOLLOW_UP",
      confidence: 0.6,
      reason: "This is a business request that is not a quotation request.",
      mentionsProducts: false,
      isQuotationRequest: false,
    };
  }

  if (text.includes("thank") && (text.includes("delivery") || text.includes("order") || text.includes("yesterday"))) {
    return {
      classification: "FOLLOW_UP",
      confidence: 0.75,
      reason: "The customer is following up on an existing order, not requesting a quote.",
      mentionsProducts: false,
      isQuotationRequest: false,
    };
  }

  if (productScore > 0 && hasQuantity) {
    return {
      classification: "UNCLEAR",
      confidence: 0.4,
      reason: "Products and quantities were mentioned, but the message does not clearly ask for a quotation.",
      mentionsProducts: true,
      isQuotationRequest: false,
    };
  }

  return {
    classification: "UNCLEAR",
    confidence: 0.3,
    reason: "The system could not tell whether this is a quotation request.",
    mentionsProducts: productScore > 0,
    isQuotationRequest: false,
  };
}

export type ClassificationOutput = {
  result: ClassificationResult;
  source: "rule" | "ai";
  aiError?: string;
  governorHold?: string;
  needsReview: boolean;
};

export async function classifyMessage(input: ClassifyInput): Promise<ClassificationOutput> {
  if (!input.excludedCategory && isStandaloneOwnerAlert(input, env.APP_URL)) {
    return {
      result: {
        classification: "BUSINESS_OTHER",
        confidence: 0.99,
        reason: "This is an Argus owner notification, not a customer enquiry.",
        mentionsProducts: false,
        isQuotationRequest: false,
      },
      source: "rule",
      needsReview: false,
    };
  }
  const rule = ruleClassify(input);
  const excluded = input.excludedCategory;

  const scope = currentMessageScope(input.text, input.subject, input.channel);
  if(input.sourceHasQuotedHistory) scope.hasHistory=true;
  const lowerText = `${scope.subject}\n${scope.body}`.toLowerCase();
  const rfqScore = countMatches(lowerText, RFQ_WORDS);
  const marketing = isAutomatedOrMarketingEmail({
    text: scope.body,
    subject: scope.subject,
    from: input.from,
    headers: input.headers,
  });
  // A marketing/automated email is never a quotation request, even when the
  // model (or a product word) would otherwise label it as one.
  if (marketing && rfqScore === 0) {
    return {
      result: {
        classification: "BUSINESS_OTHER",
        confidence: 0.9,
        reason: "This looks like a marketing or automated email, not a quotation request.",
        mentionsProducts: false,
        isQuotationRequest: false,
      },
      source: "rule",
      needsReview: false,
    };
  }

  // An unambiguous single-product price request must stay an RFQ even when
  // the AI model would otherwise relabel it as availability or unclear.
  if (!excluded || !["FAMILY", "PERSONAL", "OTHER"].includes(excluded)) {
    const { explicitPriceRequest } = await import("../pricing/customerPriceReply");
    if (explicitPriceRequest(scope.body) !== null && !decisiveCurrentIntent(input, scope)) {
      return {
        result: {
          classification: "RFQ",
          confidence: 0.9,
          reason: "Unambiguous price request.",
          mentionsProducts: true,
          isQuotationRequest: true,
        },
        source: "rule",
        needsReview: false,
      };
    }
  }

  // Hard stop for excluded personal contacts: never call the model with their text.
  if (excluded === "FAMILY" || excluded === "PERSONAL" || excluded === "OTHER") {
    return { result: rule, source: "rule", needsReview: false };
  }

  // No model disagreement can turn a clear current response into a new RFQ,
  // nor block a clear current request. Preserve source-by-source review rules.
  if (decisiveCurrentIntent(input, scope)) return { result: rule, source: "rule", needsReview: rule.classification === "UNCLEAR" };

  // A historical classification caller can observe this deterministic result only.
  return {result:rule,source:"rule",needsReview:rule.confidence<0.65||rule.classification==="UNCLEAR"};
}
