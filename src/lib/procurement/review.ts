import type { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { requireTenantId } from "@/lib/tenant";
import { parseJson } from "@/lib/json";
import { equals, isZero, money, qty, toNumber } from "@/lib/orders/money";
import {
  classifyOfferProvenance,
  isIndependentProvenance,
  type OfferProvenance,
} from "./provenance";

export type BuyerOfferInput = {
  enquiryId: string;
  enquiryItemId?: string | null;
  supplierName: string;
  supplierId?: string | null;
  scope?: string | null;
  quantity?: number | null;
  quantityUnit?: string | null;
  price?: number | null;
  currency?: string | null;
  terms?: Record<string, unknown>;
  evidence?: Record<string, unknown>;
  source?: string;
  verbal?: boolean;
};

export async function recordBuyerOffer(input: BuyerOfferInput) {
  const organizationId = await requireTenantId();
  const offer = await db.buyerOffer.create({
    data: {
      organizationId,
      enquiryId: input.enquiryId,
      enquiryItemId: input.enquiryItemId ?? null,
      supplierId: input.supplierId ?? null,
      supplierName: input.supplierName,
      scope: input.scope ?? null,
      quantity: input.quantity ?? null,
      quantityUnit: input.quantityUnit ?? null,
      price: input.price ?? null,
      currency: input.currency ?? null,
      termsJson: JSON.stringify(input.terms ?? {}),
      evidenceJson: JSON.stringify(input.evidence ?? {}),
      source: input.source ?? (input.verbal ? "VERBAL" : "BUYER"),
      status: input.verbal ? "AWAITING_CONFIRMATION" : "RECORDED",
      awaitingConfirmation: Boolean(input.verbal),
    },
  });
  if (input.verbal) {
    try {
      const { requestVerbalConfirmation } = await import("./automation");
      await requestVerbalConfirmation({ buyerOfferId: offer.id });
    } catch (error) {
      console.error("verbal confirmation request failed", error);
    }
  }
  return offer;
}

export type OfferLike = {
  id?: string;
  quantity?: number | null;
  quantityUnit?: string | null;
  price?: number | null;
  currency?: string | null;
  scope?: string | null;
  priceBasis?: string | null;
  deliveryLocation?: string | null;
  terms?: Record<string, unknown>;
};

/** Case-level commercial requirements beyond the two offers themselves. */
export type CompareOptions = {
  /** Terms the case requires both offers to state, for example payment terms. */
  requiredTerms?: readonly string[];
  /** Services priced per engagement have no deliverable quantity or unit. */
  requireQuantity?: boolean;
  requireUnit?: boolean;
  /** The delivery location the buyer requested, when the case records one. */
  caseRequirements?: { deliveryLocation?: string | null };
};

export type ComparisonResult = {
  status: "PENDING" | "COMPARABLE" | "NOT_COMPARABLE" | "INSUFFICIENT";
  difference: number | null;
  currency: string | null;
  missing: string[];
  differences: string[];
};

function present(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (typeof value === "string") return value.trim().length > 0;
  if (typeof value === "number") return Number.isFinite(value);
  return true;
}

function normalizeText(value: unknown): string {
  return String(value ?? "").trim().replace(/\s+/g, " ").toLowerCase();
}

function displayValue(value: unknown): string {
  if (typeof value === "number") return String(toNumber(value));
  return String(value);
}

/**
 * Compares one buyer offer with one supplier offer on a like-for-like basis.
 *
 * A required dimension is insufficient evidence when it is missing on either
 * side — including when both sides omit it. The old behaviour only reported a
 * missing quantity when the other side stated one, so two equally incomplete
 * offers could look comparable. All money arithmetic uses the decimal helpers
 * from `src/lib/orders/money.ts`; no binary float subtraction decides savings.
 */
export function compareOffers(
  buyer: OfferLike,
  independent: OfferLike,
  options: CompareOptions = {},
): ComparisonResult {
  const missing: string[] = [];
  const differences: string[] = [];
  const requireQuantity = options.requireQuantity !== false;
  const requireUnit = options.requireUnit !== false;

  if (!present(buyer.price)) missing.push("Buyer offer price");
  if (!present(independent.price)) missing.push("Independent offer price");

  // Currency is required on both offers. An unknown currency is never assumed.
  const buyerCurrency = present(buyer.currency);
  const independentCurrency = present(independent.currency);
  if (!buyerCurrency && !independentCurrency) {
    missing.push("Currency missing on both offers");
  } else if (!buyerCurrency) {
    missing.push("Buyer offer currency");
  } else if (!independentCurrency) {
    missing.push("Independent offer currency");
  } else if (normalizeText(buyer.currency) !== normalizeText(independent.currency)) {
    differences.push(`Currency differs (${buyer.currency} vs ${independent.currency})`);
  }

  if (requireQuantity) {
    const buyerQuantity = present(buyer.quantity);
    const independentQuantity = present(independent.quantity);
    if (!buyerQuantity && !independentQuantity) {
      missing.push("Quantity missing on both offers");
    } else if (!buyerQuantity) {
      missing.push("Buyer offer quantity");
    } else if (!independentQuantity) {
      missing.push("Independent offer quantity");
    } else if (!equals(qty(buyer.quantity), qty(independent.quantity))) {
      differences.push(`Quantity differs (${displayValue(buyer.quantity)} vs ${displayValue(independent.quantity)})`);
    }
  }

  if (requireUnit) {
    const buyerUnit = present(buyer.quantityUnit);
    const independentUnit = present(independent.quantityUnit);
    if (!buyerUnit && !independentUnit) {
      missing.push("Unit missing on both offers");
    } else if (!buyerUnit) {
      missing.push("Buyer offer unit");
    } else if (!independentUnit) {
      missing.push("Independent offer unit");
    } else if (normalizeText(buyer.quantityUnit) !== normalizeText(independent.quantityUnit)) {
      differences.push(`Unit differs (${buyer.quantityUnit} vs ${independent.quantityUnit})`);
    }
  }

  const buyerScope = present(buyer.scope);
  const independentScope = present(independent.scope);
  if (!buyerScope && !independentScope) {
    missing.push("Scope missing on both offers");
  } else if (!buyerScope) {
    missing.push("Buyer offer scope");
  } else if (!independentScope) {
    missing.push("Independent offer scope");
  } else if (normalizeText(buyer.scope) !== normalizeText(independent.scope)) {
    differences.push(`Scope differs (${buyer.scope} vs ${independent.scope})`);
  }

  const buyerBasis = present(buyer.priceBasis);
  const independentBasis = present(independent.priceBasis);
  if (!buyerBasis && !independentBasis) {
    missing.push("Price basis missing on both offers");
  } else if (!buyerBasis) {
    missing.push("Buyer offer price basis");
  } else if (!independentBasis) {
    missing.push("Independent offer price basis");
  } else if (normalizeText(buyer.priceBasis) !== normalizeText(independent.priceBasis)) {
    differences.push(`Price basis differs (${buyer.priceBasis} vs ${independent.priceBasis})`);
  }

  const buyerTerms = buyer.terms ?? {};
  const independentTerms = independent.terms ?? {};
  const checkedTerms = new Set<string>(["pricebasis"]);

  // Terms the case requires both sides to state. A missing term is insufficient,
  // never an assumed match.
  for (const key of options.requiredTerms ?? []) {
    const normalizedKey = key.trim();
    if (!normalizedKey || checkedTerms.has(normalizedKey.toLowerCase())) continue;
    checkedTerms.add(normalizedKey.toLowerCase());
    const buyerValue = buyerTerms[key];
    const independentValue = independentTerms[key];
    const buyerHas = present(buyerValue);
    const independentHas = present(independentValue);
    if (!buyerHas && !independentHas) {
      missing.push(`Term "${normalizedKey}" missing on both offers`);
    } else if (!buyerHas) {
      missing.push(`Buyer offer term "${normalizedKey}"`);
    } else if (!independentHas) {
      missing.push(`Independent offer term "${normalizedKey}"`);
    } else if (normalizeText(buyerValue) !== normalizeText(independentValue)) {
      differences.push(`Term "${normalizedKey}" differs (${String(buyerValue)} vs ${String(independentValue)})`);
    }
  }

  // The buyer's requested delivery location is a case requirement. The supplier
  // must state the same location or a delivered price basis.
  const requestedDelivery = options.caseRequirements?.deliveryLocation?.trim();
  if (requestedDelivery) {
    const supplierLocation = independent.deliveryLocation?.trim() ?? "";
    // A delivered price basis on its own does not prove delivery to the buyer's
    // required location. The supplier must state where the price delivers; when
    // that destination is missing we ask for clarification and hold the
    // comparison instead of accepting "delivered" as proof.
    if (!supplierLocation) {
      missing.push("Supplier delivery location");
    } else if (normalizeText(supplierLocation) !== normalizeText(requestedDelivery)) {
      differences.push(`Delivery location differs (${requestedDelivery} vs ${supplierLocation})`);
    }
  }

  // Optional terms that both sides state must agree; an unstated optional term
  // does not block the comparison.
  for (const key of new Set([...Object.keys(buyerTerms), ...Object.keys(independentTerms)])) {
    if (checkedTerms.has(key.toLowerCase())) continue;
    if (present(buyerTerms[key]) && present(independentTerms[key]) && normalizeText(buyerTerms[key]) !== normalizeText(independentTerms[key])) {
      differences.push(`Term "${key}" differs (${String(buyerTerms[key])} vs ${String(independentTerms[key])})`);
    }
  }

  const currency = present(buyer.currency)
    ? (buyer.currency as string)
    : present(independent.currency)
      ? (independent.currency as string)
      : null;

  if (missing.length > 0) {
    return { status: "INSUFFICIENT", difference: null, currency, missing, differences };
  }
  if (differences.length > 0) {
    return { status: "NOT_COMPARABLE", difference: null, currency, missing, differences };
  }
  const difference = toNumber(money(independent.price).minus(money(buyer.price)));
  return { status: "COMPARABLE", difference, currency, missing, differences };
}

export async function ensureComparison(input: {
  organizationId: string;
  enquiryId: string;
  enquiryItemId?: string | null;
  buyerOfferId?: string | null;
  independentOfferId?: string | null;
}) {
  // Idempotent: reuse existing comparison for same offer pair
  const existing = await db.priceComparison.findFirst({
    where: {
      organizationId: input.organizationId,
      enquiryId: input.enquiryId,
      buyerOfferId: input.buyerOfferId ?? null,
      independentOfferId: input.independentOfferId ?? null,
    },
  });
  if (existing) return existing;
  return db.priceComparison.create({
    data: {
      organizationId: input.organizationId,
      enquiryId: input.enquiryId,
      enquiryItemId: input.enquiryItemId ?? null,
      buyerOfferId: input.buyerOfferId ?? null,
      independentOfferId: input.independentOfferId ?? null,
      status: "PENDING",
    },
  });
}

export async function applyComparisonResult(comparisonId: string, result: ComparisonResult) {
  const existing = await db.priceComparison.findUnique({ where: { id: comparisonId } });
  const next = {
    status: result.status,
    differenceJson: JSON.stringify({ difference: result.difference, currency: result.currency }),
    missingJson: JSON.stringify(result.missing),
    differencesJson: JSON.stringify(result.differences),
  };
  if (
    existing &&
    existing.status === next.status &&
    existing.differenceJson === next.differenceJson &&
    existing.missingJson === next.missingJson &&
    existing.differencesJson === next.differencesJson
  ) {
    // Skip the write when nothing changed so an unchanged review does not bump
    // updatedAt and falsely look like a new comparison to an approval in flight.
    return existing;
  }
  return db.priceComparison.update({ where: { id: comparisonId }, data: next });
}

export async function createFindingIfThreshold(input: {
  comparisonId: string;
  organizationId: string;
  thresholdAmount?: number | null;
  thresholdPct?: number | null;
  buyerPrice: number;
  independentPrice: number;
  currency: string | null;
}) {
  const diff = toNumber(money(input.independentPrice).minus(money(input.buyerPrice)));
  const pct = isZero(input.buyerPrice) ? 0 : toNumber(money(diff).div(money(input.buyerPrice)).times(100));
  let triggered = false;
  let rule = "";
  if (input.thresholdAmount != null && Math.abs(diff) >= input.thresholdAmount) {
    triggered = true;
    rule = `Amount threshold ${input.thresholdAmount}`;
  }
  if (input.thresholdPct != null && Math.abs(pct) >= input.thresholdPct) {
    triggered = true;
    rule = rule ? `${rule}; Percentage threshold ${input.thresholdPct}%` : `Percentage threshold ${input.thresholdPct}%`;
  }
  if (!triggered) return null;
  // Idempotent: don't create duplicate open finding for same comparison+rule
  const existing = await db.commercialFinding.findFirst({
    where: { comparisonId: input.comparisonId, rule, status: "OPEN" },
  });
  if (existing) return existing;
  return db.commercialFinding.create({
    data: {
      organizationId: input.organizationId,
      comparisonId: input.comparisonId,
      rule,
      difference: diff,
      currency: input.currency,
      status: "OPEN",
      evidenceJson: JSON.stringify({ buyerPrice: input.buyerPrice, independentPrice: input.independentPrice, pct }),
    },
  });
}

// ── Verification of one offer as an independent benchmark ──────────────────

export type VerifiedOffer = {
  id: string;
  supplierId: string | null;
  supplierName: string;
  parentOfferId: string | null;
  offerSource: string | null;
  provenance: OfferProvenance;
  independent: boolean;
  reason: string | null;
};

function supplierKey(supplierId: string | null, supplierName: string): string {
  return supplierId ? `id:${supplierId}` : `name:${normalizeText(supplierName)}`;
}

/**
 * Classifies every supplier offer against the buyer's offer.
 *
 * This runs at use time, not only at creation time. A legacy row already stored
 * as `INDEPENDENT` is re-checked: a revision, a parent offer or the same
 * supplier as the buyer's offer can never be an independent benchmark.
 */
export function verifySupplierOffers(input: {
  buyerSupplierId: string | null;
  buyerSupplierName: string;
  offers: Array<{
    id: string;
    supplierId: string | null;
    supplierName: string;
    offerSource?: string | null;
    parentOfferId?: string | null;
    sourceType?: string | null;
    createdAt?: Date | string | null;
  }>;
}): VerifiedOffer[] {
  const ordered = [...input.offers].sort((a, b) => {
    const left = a.createdAt ? new Date(a.createdAt).getTime() : 0;
    const right = b.createdAt ? new Date(b.createdAt).getTime() : 0;
    return left - right;
  });
  const firstBySupplier = new Map<string, string>();
  const verified: VerifiedOffer[] = [];
  for (const offer of ordered) {
    const key = supplierKey(offer.supplierId, offer.supplierName);
    const firstId = firstBySupplier.get(key);
    // A catalogue listing or sourcing result is not a written supplier quote,
    // so it cannot make a later written quote look like a revision.
    const nonWrittenSourceTypes = new Set([
      "INTERNAL_DB",
      "INTERNAL_SUPPLIER_RECORD",
      "INTERNAL",
      "PUBLIC_WEB",
      "MARKETPLACE",
      "SEARCH_RESULT",
      "PAGE",
      "SEARCH_SNIPPET",
    ]);
    const isWrittenQuote = !nonWrittenSourceTypes.has(String(offer.sourceType ?? ""));
    const provenance = classifyOfferProvenance({
      // `SupplierOffer.offerSource` defaults to INDEPENDENT in the database. A
      // row that predates the column, or a caller that omits it, is treated the
      // same way instead of becoming a buyer budget.
      offerSource: offer.offerSource ?? "INDEPENDENT",
      supplierId: offer.supplierId,
      supplierName: offer.supplierName,
      buyerSupplierId: input.buyerSupplierId,
      buyerSupplierName: input.buyerSupplierName,
      parentOfferId: offer.parentOfferId,
      hasEarlierSupplierOffer: Boolean(firstId && firstId !== offer.id && isWrittenQuote),
    });
    // Only written quotes establish the "first" marker for revision detection.
    if (isWrittenQuote && !firstId) firstBySupplier.set(key, offer.id);
    const independent = isIndependentProvenance(provenance);
    const reason = independent
      ? null
      : provenance === "SAME_SUPPLIER_REVISION"
        ? "This offer is a revision of an earlier offer or a counteroffer, not an independent benchmark."
        : provenance === "FIRST_SUPPLIER_QUOTE"
          ? "This offer is from the same supplier as the buyer's offer, so it cannot confirm that price."
          : "This row is not a supplier quote.";
    verified.push({
      id: offer.id,
      supplierId: offer.supplierId,
      supplierName: offer.supplierName,
      parentOfferId: offer.parentOfferId ?? null,
      offerSource: offer.offerSource ?? null,
      provenance,
      independent,
      reason,
    });
  }
  return verified;
}

// ── Decision evidence and stale approval ───────────────────────────────────

export type DecisionEvidenceOffer = {
  id: string;
  enquiryItemId: string;
  version: number;
  supplierId: string | null;
  supplierName: string;
  offerSource: string | null;
  parentOfferId: string | null;
  hasEarlierSupplierOffer: boolean;
  price: number | null;
  currency: string | null;
  quantity: number | null;
  quantityUnit: string | null;
  scope: string | null;
  priceBasis: string | null;
  deliveryLocation: string | null;
  terms: Record<string, unknown>;
  validityDate: Date | null;
  createdAt: Date;
};

export type DecisionEvidence = {
  packageStatus: string;
  snapshot: {
    buyerOfferId?: string | null;
    buyerOfferVersion?: number | null;
    independentOfferId?: string | null;
    independentOfferVersion?: number | null;
    comparisonUpdatedAt?: string | null;
    policyVersion?: number | string | null;
  };
  buyer: DecisionEvidenceOffer | null;
  independent: DecisionEvidenceOffer | null;
  comparison: { status: string; difference: number | null; currency: string | null; updatedAt: string } | null;
  requiredTerms?: readonly string[];
  caseRequirements?: { deliveryLocation?: string | null };
};

export type DecisionVerdict =
  | { ok: true; result: ComparisonResult }
  | {
      ok: false;
      code:
        | "NOT_PENDING"
        | "MISSING_EVIDENCE"
        | "PROVENANCE"
        | "STALE_VERSION"
        | "COMPARISON_CHANGED"
        | "NOT_COMPARABLE";
      reason: string;
      missing: string[];
      differences: string[];
      markStale: boolean;
    };

function notOk(
  code: Exclude<DecisionVerdict, { ok: true }>["code"],
  reason: string,
  extra: { missing?: string[]; differences?: string[]; markStale?: boolean } = {},
): DecisionVerdict {
  return {
    ok: false,
    code,
    reason,
    missing: extra.missing ?? [],
    differences: extra.differences ?? [],
    markStale: extra.markStale ?? true,
  };
}

/**
 * Pure check that a decision package still rests on the exact evidence it was
 * built from: the same offer versions, an independent benchmark that is still
 * independent, and a comparison that is still comparable.
 */
export function evaluateDecisionEvidence(evidence: DecisionEvidence): DecisionVerdict {
  if (evidence.packageStatus !== "PENDING") {
    return notOk("NOT_PENDING", "This decision is no longer waiting.", { markStale: false });
  }
  const { buyer, independent, comparison, snapshot } = evidence;
  if (!buyer || !independent || !comparison) {
    return notOk("MISSING_EVIDENCE", "The offers behind this decision are no longer available.", {
      missing: ["A linked buyer offer, supplier offer and comparison are required."],
    });
  }

  const expectedBuyerId = snapshot.buyerOfferId ?? null;
  const expectedIndependentId = snapshot.independentOfferId ?? null;
  if ((expectedBuyerId && expectedBuyerId !== buyer.id) || (expectedIndependentId && expectedIndependentId !== independent.id)) {
    return notOk("STALE_VERSION", "The decision points at different offers than the current comparison.");
  }
  if (snapshot.buyerOfferVersion != null && buyer.version !== snapshot.buyerOfferVersion) {
    return notOk("STALE_VERSION", "The buyer offer changed after this decision was prepared.");
  }
  if (snapshot.independentOfferVersion != null && independent.version !== snapshot.independentOfferVersion) {
    return notOk("STALE_VERSION", "The supplier offer changed after this decision was prepared.");
  }
  if (snapshot.comparisonUpdatedAt && snapshot.comparisonUpdatedAt !== comparison.updatedAt) {
    return notOk("COMPARISON_CHANGED", "The price comparison changed after this decision was prepared.");
  }

  const provenance = classifyOfferProvenance({
    offerSource: independent.offerSource,
    supplierId: independent.supplierId,
    supplierName: independent.supplierName,
    buyerSupplierId: buyer.supplierId,
    buyerSupplierName: buyer.supplierName,
    parentOfferId: independent.parentOfferId,
    hasEarlierSupplierOffer: independent.hasEarlierSupplierOffer,
  });
  if (!isIndependentProvenance(provenance)) {
    return notOk("PROVENANCE", "The supplier offer is not an independent benchmark for this buyer price.");
  }

  if (independent.validityDate && independent.validityDate.getTime() < Date.now()) {
    return notOk("STALE_VERSION", "The supplier offer has expired.");
  }

  const result = compareOffers(
    {
      id: buyer.id,
      price: buyer.price,
      currency: buyer.currency,
      quantity: buyer.quantity,
      quantityUnit: buyer.quantityUnit,
      scope: buyer.scope,
      priceBasis: buyer.priceBasis,
      deliveryLocation: buyer.deliveryLocation,
      terms: buyer.terms,
    },
    {
      id: independent.id,
      price: independent.price,
      currency: independent.currency,
      quantity: independent.quantity,
      quantityUnit: independent.quantityUnit,
      scope: independent.scope,
      priceBasis: independent.priceBasis,
      deliveryLocation: independent.deliveryLocation,
      terms: independent.terms,
    },
    {
      requiredTerms: evidence.requiredTerms,
      caseRequirements: evidence.caseRequirements,
    },
  );

  if (result.status !== "COMPARABLE") {
    return notOk("NOT_COMPARABLE", "The current offers no longer support this comparison.", {
      missing: result.missing,
      differences: result.differences,
    });
  }
  if (comparison.status !== "COMPARABLE") {
    return notOk("NOT_COMPARABLE", "The stored comparison is not comparable.", {
      missing: result.missing,
      differences: result.differences,
    });
  }
  if (comparison.difference != null && result.difference != null && !equals(money(comparison.difference), money(result.difference), "0.01")) {
    return notOk("COMPARISON_CHANGED", "The price difference changed after this decision was prepared.");
  }
  return { ok: true, result };
}

type DecisionClient = Pick<
  Prisma.TransactionClient,
  "decisionPackage" | "buyerOffer" | "supplierOffer" | "priceComparison" | "enquiry"
>;

function buyerOfferEvidence(offer: {
  id: string;
  enquiryItemId: string | null;
  version: number;
  supplierId: string | null;
  supplierName: string;
  price: number | null;
  currency: string | null;
  quantity: number | null;
  quantityUnit: string | null;
  scope: string | null;
  termsJson: string;
  createdAt: Date;
}): DecisionEvidenceOffer {
  const terms = parseJson<Record<string, unknown>>(offer.termsJson, {});
  return {
    id: offer.id,
    enquiryItemId: offer.enquiryItemId ?? "",
    version: offer.version,
    supplierId: offer.supplierId,
    supplierName: offer.supplierName,
    offerSource: "BUYER",
    parentOfferId: null,
    hasEarlierSupplierOffer: false,
    price: offer.price,
    currency: offer.currency,
    quantity: offer.quantity,
    quantityUnit: offer.quantityUnit,
    scope: offer.scope,
    priceBasis: typeof terms.priceBasis === "string" ? terms.priceBasis : null,
    deliveryLocation: null,
    terms,
    validityDate: null,
    createdAt: offer.createdAt,
  };
}

function supplierOfferEvidence(
  offer: {
    id: string;
    enquiryItemId: string;
    version: number;
    supplierId: string | null;
    supplierName: string;
    offerSource: string;
    parentOfferId: string | null;
    unitPrice: number | null;
    currency: string | null;
    procurementQuantity: number | null;
    quantityAvailable: number | null;
    productTitle: string;
    paymentTerms: string | null;
    leadTimeDays: number | null;
    deliveryLocation: string | null;
    validityDate: Date | null;
    evidenceJson: string;
    createdAt: Date;
  },
  quantityUnit: string | null,
  hasEarlierSupplierOffer: boolean,
): DecisionEvidenceOffer {
  const evidence = parseJson<Record<string, unknown>>(offer.evidenceJson, {});
  return {
    id: offer.id,
    enquiryItemId: offer.enquiryItemId,
    version: offer.version,
    supplierId: offer.supplierId,
    supplierName: offer.supplierName,
    offerSource: offer.offerSource,
    parentOfferId: offer.parentOfferId,
    hasEarlierSupplierOffer,
    price: offer.unitPrice,
    currency: offer.currency,
    quantity: offer.procurementQuantity ?? offer.quantityAvailable,
    quantityUnit,
    scope: offer.productTitle?.replace(/^\s*(?:we can offer|our offer|our quotation|we are pleased to offer|please find our (?:offer|quotation)|offer)[:\s-]*/i, "").trim() || offer.productTitle,
    priceBasis: typeof evidence.priceBasis === "string" ? evidence.priceBasis : null,
    deliveryLocation: offer.deliveryLocation,
    terms: {
      paymentTerms: offer.paymentTerms,
      leadTimeDays: offer.leadTimeDays,
      deliveryLocation: offer.deliveryLocation,
    },
    validityDate: offer.validityDate,
    createdAt: offer.createdAt,
  };
}

export type PackageVerification =
  | { ok: true; packageId: string; result: ComparisonResult }
  | { ok: false; packageId: string; code: string; reason: string; missing: string[]; differences: string[]; markStale: boolean };

/**
 * Loads the current evidence for a package and runs the shared checks. This is
 * the one path used by the review worker and the owner approval action.
 */
export async function verifyDecisionPackage(
  packageId: string,
  client: DecisionClient = db as unknown as DecisionClient,
): Promise<PackageVerification> {
  const pkg = await client.decisionPackage.findUnique({
    where: { id: packageId },
    include: { comparison: true },
  });
  if (!pkg) {
    return { ok: false, packageId, code: "MISSING_EVIDENCE", reason: "This decision was not found.", missing: [], differences: [], markStale: false };
  }
  if (pkg.status !== "PENDING") {
    return { ok: false, packageId, code: "NOT_PENDING", reason: "This decision is no longer waiting.", missing: [], differences: [], markStale: false };
  }
  const buyerOfferId = pkg.comparison?.buyerOfferId ?? null;
  const independentOfferId = pkg.comparison?.independentOfferId ?? null;
  const buyer = buyerOfferId ? await client.buyerOffer.findUnique({ where: { id: buyerOfferId } }) : null;
  const independent = independentOfferId
    ? await client.supplierOffer.findUnique({ where: { id: independentOfferId } })
    : null;
  const enquiry = await client.enquiry.findUnique({
    where: { id: pkg.enquiryId },
    select: { id: true, deliveryLocation: true, items: { select: { id: true, unit: true } } },
  });
  if (!buyer || !independent || !pkg.comparison || !enquiry) {
    return {
      ok: false,
      packageId,
      code: "MISSING_EVIDENCE",
      reason: "The offers behind this decision are no longer available.",
      missing: [],
      differences: [],
      markStale: true,
    };
  }

  const earlier = await client.supplierOffer.findFirst({
    where: {
      enquiryItemId: independent.enquiryItemId,
      supplierId: independent.supplierId,
      id: { not: independent.id },
      createdAt: { lt: independent.createdAt },
      sourceType: { notIn: ["INTERNAL_DB", "INTERNAL_SUPPLIER_RECORD", "INTERNAL", "PUBLIC_WEB", "MARKETPLACE", "SEARCH_RESULT", "PAGE", "SEARCH_SNIPPET"] },
    },
    select: { id: true },
  });
  const item = enquiry.items.find((line) => line.id === independent.enquiryItemId);
  const buyerEvidence = buyerOfferEvidence(buyer);
  const independentEvidence = supplierOfferEvidence(independent, item?.unit ?? null, Boolean(earlier));
  const snapshot = parseJson<DecisionEvidence["snapshot"]>(pkg.snapshotJson, {});
  const comparisonDifference = parseJson<{ difference?: unknown; currency?: unknown }>(pkg.comparison.differenceJson, {});

  const verdict = evaluateDecisionEvidence({
    packageStatus: pkg.status,
    snapshot,
    buyer: buyerEvidence,
    independent: independentEvidence,
    comparison: {
      status: pkg.comparison.status,
      difference: typeof comparisonDifference.difference === "number" ? comparisonDifference.difference : null,
      currency: typeof comparisonDifference.currency === "string" ? comparisonDifference.currency : null,
      updatedAt: pkg.comparison.updatedAt.toISOString(),
    },
    requiredTerms: buyerEvidence.terms.paymentTerms ? ["paymentTerms"] : [],
    caseRequirements: { deliveryLocation: enquiry.deliveryLocation },
  });

  if (!verdict.ok) {
    return {
      ok: false,
      packageId,
      code: verdict.code,
      reason: verdict.reason,
      missing: verdict.missing,
      differences: verdict.differences,
      markStale: verdict.markStale,
    };
  }
  return { ok: true, packageId, result: verdict.result };
}

/**
 * The single owner-decision path. It revalidates the current evidence in the
 * same serializable transaction as the decision, so a stale page, a late
 * supplier reply or a changed offer version cannot be approved.
 */
export async function recordDecision(input: {
  packageId: string;
  decision: "approve" | "reject" | "clarify";
  reason?: string | null;
  userId: string;
}): Promise<{ status: string }> {
  const status =
    input.decision === "approve" ? "APPROVED" : input.decision === "reject" ? "REJECTED" : "CLARIFICATION_REQUESTED";

  const outcome = await db.$transaction(
    async (tx) => {
      const verification = await verifyDecisionPackage(input.packageId, tx);
      if (!verification.ok) {
        if (verification.markStale) {
          await tx.decisionPackage.updateMany({
            where: { id: input.packageId, status: "PENDING" },
            data: { status: "STALE", decisionReason: verification.reason.slice(0, 500) },
          });
        }
        return { ok: false as const, reason: verification.reason };
      }
      const updated = await tx.decisionPackage.updateMany({
        where: { id: input.packageId, status: "PENDING" },
        data: {
          status,
          decidedById: input.userId,
          decidedAt: new Date(),
          decisionReason: input.reason?.trim() || null,
        },
      });
      return updated.count === 1
        ? { ok: true as const }
        : { ok: false as const, reason: "This decision is no longer waiting." };
    },
    { isolationLevel: "Serializable" },
  );

  if (!outcome.ok) throw new Error(outcome.reason);
  return { status };
}

// ── Worker path ────────────────────────────────────────────────────────────

export async function orchestrateProcurementReview(enquiryId: string) {
  const organizationId = await requireTenantId();
  const enquiry = await db.enquiry.findUnique({ where: { id: enquiryId }, include: { items: true } });
  if (!enquiry) return { status: "missing" };

  const buyerOffers = await db.buyerOffer.findMany({
    where: { enquiryId, status: { not: "SUPERSEDED" } },
    orderBy: { createdAt: "asc" },
  });
  const itemIds = enquiry.items.map((i) => i.id);
  const itemUnitById = new Map(enquiry.items.map((item) => [item.id, item.unit]));
      const supplierOffers = itemIds.length
    ? await db.supplierOffer.findMany({
        where: {
          enquiryItemId: { in: itemIds },
          offerSource: { in: ["INDEPENDENT", "NEGOTIATED"] },
          sourceType: { notIn: ["INTERNAL_DB", "INTERNAL_SUPPLIER_RECORD", "INTERNAL", "PUBLIC_WEB", "MARKETPLACE", "SEARCH_RESULT", "PAGE", "SEARCH_SNIPPET"] },
        },
        orderBy: { createdAt: "asc" },
      })
    : [];

  let comparisons = 0;
  for (const buyer of buyerOffers) {
    if (buyer.awaitingConfirmation) continue;
    const itemOffers = supplierOffers.filter((offer) => !buyer.enquiryItemId || offer.enquiryItemId === buyer.enquiryItemId);
    const verified = verifySupplierOffers({
      buyerSupplierId: buyer.supplierId,
      buyerSupplierName: buyer.supplierName,
      offers: itemOffers.map((offer) => ({
        id: offer.id,
        supplierId: offer.supplierId,
        supplierName: offer.supplierName,
        offerSource: offer.offerSource,
        parentOfferId: offer.parentOfferId,
        sourceType: offer.sourceType,
        createdAt: offer.createdAt,
      })),
    });
    const verifiedById = new Map(verified.map((entry) => [entry.id, entry]));

    // Legacy rows are re-checked here: an INDEPENDENT label alone is not proof.
    const candidates = itemOffers
      .filter((offer) => {
        const provenance = verifiedById.get(offer.id);
        if (!provenance?.independent) return false;
        if (offer.validityDate && offer.validityDate.getTime() < Date.now()) return false;
        let evidence: { priceBasis?: unknown } = {};
        try {
          evidence = JSON.parse(offer.evidenceJson || "{}") as { priceBasis?: unknown };
        } catch {
          evidence = {};
        }
        const complete =
          offer.unitPrice != null &&
          Boolean(offer.currency) &&
          typeof evidence.priceBasis === "string" &&
          evidence.priceBasis.length > 0;
        return offer.isEligible === true || (complete && ["EXACT", "EQUIVALENT"].includes(offer.matchStatus));
      })
      .sort((a, b) => (a.unitPrice ?? 0) - (b.unitPrice ?? 0));
    if (candidates.length === 0) {
      // The last comparable quote expired or became ineligible: the pending or
      // approved recommendation can no longer be used.
      await db.decisionPackage.updateMany({
        where: { enquiryId, status: { in: ["PENDING", "APPROVED"] } },
        data: { status: "STALE", decisionReason: "A fresh supplier quote is needed." },
      });
      continue;
    }

    const buyerTerms = (() => {
      try {
        return JSON.parse(buyer.termsJson || "{}") as Record<string, unknown>;
      } catch {
        return {};
      }
    })();
    const requiredTerms = typeof buyerTerms.paymentTerms === "string" && buyerTerms.paymentTerms.trim() ? ["paymentTerms"] : [];

    const evaluated: Array<{ ind: typeof candidates[number]; cmp: { id: string }; result: ComparisonResult }> = [];
    for (const ind of candidates) {
      const cmp = await ensureComparison({
        organizationId,
        enquiryId,
        enquiryItemId: buyer.enquiryItemId ?? ind.enquiryItemId,
        buyerOfferId: buyer.id,
        independentOfferId: ind.id,
      });
      let indEvidence: Record<string, unknown> = {};
      try {
        indEvidence = JSON.parse(ind.evidenceJson || "{}") as Record<string, unknown>;
      } catch {
        indEvidence = {};
      }
      const indTerms: Record<string, unknown> = { paymentTerms: ind.paymentTerms, leadTimeDays: ind.leadTimeDays };
      if (indEvidence.priceBasis != null) indTerms.priceBasis = indEvidence.priceBasis;
      const result = compareOffers(
        {
          id: buyer.id,
          price: buyer.price,
          currency: buyer.currency,
          quantity: buyer.quantity,
          quantityUnit: buyer.quantityUnit,
          scope: buyer.scope,
          priceBasis: (buyerTerms.priceBasis as string | null | undefined) ?? null,
          terms: buyerTerms,
        },
        {
          id: ind.id,
          price: ind.unitPrice,
          currency: ind.currency,
          quantity: ind.procurementQuantity ?? ind.quantityAvailable,
          quantityUnit: itemUnitById.get(ind.enquiryItemId) ?? null,
          scope: ind.productTitle?.replace(/^\s*(?:we can offer|our offer|our quotation|we are pleased to offer|please find our (?:offer|quotation)|offer)[:\s-]*/i, "").trim() || ind.productTitle,
          priceBasis: (indEvidence.priceBasis as string | null | undefined) ?? null,
          deliveryLocation: ind.deliveryLocation,
          terms: indTerms,
        },
        {
          requiredTerms,
          caseRequirements: { deliveryLocation: enquiry.deliveryLocation },
        },
      );
      await applyComparisonResult(cmp.id, result);
      comparisons += 1;
      if (result.status === "COMPARABLE" && buyer.price != null && ind.unitPrice != null) {
        await createFindingIfThreshold({
          comparisonId: cmp.id,
          organizationId,
          thresholdAmount: 1000,
          thresholdPct: 10,
          buyerPrice: buyer.price,
          independentPrice: ind.unitPrice,
          currency: buyer.currency,
        });
      }
      evaluated.push({ ind, cmp: { id: cmp.id }, result });
      if (result.status !== "COMPARABLE") {
        // An existing recommendation must not survive a failed verification.
        await db.decisionPackage.updateMany({
          where: { enquiryId, comparisonId: cmp.id, status: { in: ["PENDING", "APPROVED"] } },
          data: { status: "STALE", decisionReason: `The comparison is now ${result.status.toLowerCase()}.` },
        });
      }
    }

    // Compare every eligible quote first, then recommend the lowest like-for-like
    // offer for this single purchase line. A deterministic tie-breaker keeps
    // the choice stable when two quotes share a price.
    const comparable = evaluated.filter((entry) => entry.result.status === "COMPARABLE");
    comparable.sort((a, b) => {
      const priceDiff = (a.ind.unitPrice ?? 0) - (b.ind.unitPrice ?? 0);
      if (priceDiff !== 0) return priceDiff;
      const createdDiff = new Date(a.ind.createdAt).getTime() - new Date(b.ind.createdAt).getTime();
      if (createdDiff !== 0) return createdDiff;
      return String(a.ind.id).localeCompare(String(b.ind.id));
    });
    if (comparable.length > 0) {
      const best = comparable[0];
      await refreshDecisionPackage(
        organizationId,
        enquiryId,
        best.cmp.id,
        buyer.id,
        best.ind.id,
        best.result,
        buyer.version,
        best.ind.version,
      );
    } else {
      await db.decisionPackage.updateMany({
        where: { enquiryId, status: { in: ["PENDING", "APPROVED"] } },
        data: { status: "STALE", decisionReason: "A fresh supplier quote is needed." },
      });
    }
  }
  return { status: "ok", comparisons };
}

async function refreshDecisionPackage(
  organizationId: string,
  enquiryId: string,
  comparisonId: string,
  buyerOfferId: string,
  independentOfferId: string,
  result: unknown,
  buyerOfferVersion: number,
  independentOfferVersion: number,
) {
  const comparison = await db.priceComparison.findUnique({ where: { id: comparisonId } });
  const comparisonUpdatedAt = comparison?.updatedAt?.toISOString() ?? null;
  // The signature intentionally ignores the comparison timestamp: applyComparisonResult
  // rewrites that row on every review even when nothing material changed, so a
  // timestamp would make identical evidence look new and split the decision
  // package. Offer versions and the comparison result are the material facts.
  const signature = JSON.stringify({ buyerOfferId, buyerOfferVersion, independentOfferId, independentOfferVersion, result });
  const snapshot = JSON.stringify({
    buyerOfferId,
    buyerOfferVersion,
    independentOfferId,
    independentOfferVersion,
    comparisonUpdatedAt,
    result,
    signature,
  });

  const latest = await db.decisionPackage.findFirst({
    where: { enquiryId, comparisonId },
    orderBy: { createdAt: "desc" },
  });

  // A stale or already-decided-in-another-way package is never reused, even when
  // the evidence happens to match: a new review must produce a fresh pending
  // decision. Only an active (pending or approved) package with identical
  // evidence is kept.
  if (!latest || (latest.status !== "PENDING" && latest.status !== "APPROVED")) {
    await db.decisionPackage.updateMany({
      where: { enquiryId, status: { in: ["PENDING", "APPROVED"] } },
      data: { status: "STALE", decisionReason: "A newer comparison replaced this recommendation." },
    });
    await db.decisionPackage.create({
      data: { organizationId, enquiryId, comparisonId, status: "PENDING", snapshotJson: snapshot },
    });
    return;
  }

  let latestSnapshot: { signature?: string | null } = {};
  try {
    latestSnapshot = JSON.parse(latest.snapshotJson || "{}");
  } catch {
    latestSnapshot = {};
  }

  if (latestSnapshot.signature === signature) {
    await db.decisionPackage.update({ where: { id: latest.id }, data: { snapshotJson: snapshot } });
    return;
  }

  await db.decisionPackage.updateMany({
    where: { enquiryId, status: { in: ["PENDING", "APPROVED"] } },
    data: { status: "STALE", decisionReason: "A newer comparison replaced this recommendation." },
  });
  await db.decisionPackage.create({
    data: { organizationId, enquiryId, comparisonId, status: "PENDING", snapshotJson: snapshot },
  });
}

export async function confirmBuyerOffer(input: { offerId: string }) {
  const organizationId = await requireTenantId();
  const offer = await db.buyerOffer.findFirst({
    where: { id: input.offerId, organizationId },
  });
  if (!offer) throw new Error("Buyer offer not found");
  if (offer.status === "AWAITING_CONFIRMATION") {
    const evidence = parseJson<Record<string, unknown>>(offer.evidenceJson ?? "{}", {});
    const hasEvidence = Boolean(evidence.supplierQuoteId || evidence.supplierReplyId);
    if (!hasEvidence) throw new Error("Linked evidence is required to confirm this offer.");
  }
  if (offer.status !== "AWAITING_CONFIRMATION") return offer;
  return db.buyerOffer.update({
    where: { id: offer.id },
    data: { status: "CONFIRMED", awaitingConfirmation: false },
  });
}
