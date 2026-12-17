import { priceForMargin, priceForMarkup, grossProfit, grossMarginPct } from "./rules";

export type PriceEvidence = {
  price: number;
  currency?: string;
  observedAt?: Date;
  source?: string;
  accepted?: boolean;
};

export type SellingPriceInput = {
  /** Complete landed unit cost in target currency. Unknown/null means no recommendation. */
  unitCost: number | null;
  /** Minimum permitted gross margin percent (floor). */
  minMarginPct?: number;
  /** Target gross margin percent for the recommended price. */
  targetMarginPct?: number;
  /** Target percentage markup on cost for the recommended price. */
  targetMarkupPct?: number;
  /** Fixed monetary markup on cost for the recommended price. */
  fixedMarkupAmount?: number;
  /** Historical accepted selling prices for comparable products. */
  acceptedPrices?: PriceEvidence[];
  /** Requested quantity. */
  quantity?: number;
  /** Delivery urgency: standard or express. */
  urgent?: boolean;
  /** Scarcity flag. */
  scarce?: boolean;
  /** Customer tier label. */
  customerTier?: string;
};

export type SellingPriceOption = {
  label: "MINIMUM" | "COMPETITIVE" | "RECOMMENDED" | "PREMIUM";
  price: number;
  grossProfit: number | null;
  grossMarginPct: number | null;
};

export type SellingPriceRecommendation = {
  minimum: SellingPriceOption | null;
  competitive: SellingPriceOption | null;
  recommended: SellingPriceOption | null;
  premium: SellingPriceOption | null;
  evidenceLevel: "STRONG" | "LIMITED" | "FALLBACK";
  explanation: string;
  warnings: string[];
};

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

export function recommendSellingPrice(input: SellingPriceInput): SellingPriceRecommendation {
  const warnings: string[] = [];
  const cost = input.unitCost;
  if (cost == null || !Number.isFinite(cost) || cost <= 0) {
    return {
      minimum: null,
      competitive: null,
      recommended: null,
      premium: null,
      evidenceLevel: "FALLBACK",
      explanation: "Unit cost is unknown or invalid; no selling price can be recommended.",
      warnings: ["MISSING_COST"],
    };
  }
  const minMargin = input.minMarginPct ?? 0;
  const targetMargin = input.targetMarginPct;

  const minPrice = priceForMargin(cost, minMargin);
  if (minPrice == null) {
    return {
      minimum: null,
      competitive: null,
      recommended: null,
      premium: null,
      evidenceLevel: "FALLBACK",
      explanation: "Minimum margin configuration is invalid.",
      warnings: ["INVALID_MARGIN"],
    };
  }

  const minimum: SellingPriceOption = {
    label: "MINIMUM",
    price: minPrice,
    grossProfit: grossProfit(cost, minPrice),
    grossMarginPct: grossMarginPct(cost, minPrice),
  };

  // Evidence: accepted historical prices.
  const accepted = (input.acceptedPrices ?? []).filter((p) => p.accepted !== false && Number.isFinite(p.price) && p.price > 0);
  const evidenceLevel: SellingPriceRecommendation["evidenceLevel"] =
    accepted.length >= 3 ? "STRONG" : accepted.length > 0 ? "LIMITED" : "FALLBACK";

  // Recommended price: target margin, but anchored to historical accepted range when strong.
  let recommendedPrice: number;
  if (input.targetMarkupPct != null) {
    recommendedPrice = priceForMarkup(cost, input.targetMarkupPct) ?? minPrice;
  } else if (input.fixedMarkupAmount != null) {
    recommendedPrice = round2(cost + input.fixedMarkupAmount);
  } else if (targetMargin != null) {
    recommendedPrice = priceForMargin(cost, Math.max(targetMargin, minMargin)) ?? minPrice;
  } else {
    recommendedPrice = minPrice;
  }
  if (accepted.length > 0) {
    const avg = accepted.reduce((s, p) => s + p.price, 0) / accepted.length;
    // Prefer the historical average if it clears the minimum and is close to target.
    if (avg >= minPrice) recommendedPrice = round2(avg);
  }
  if (recommendedPrice < minPrice) recommendedPrice = minPrice;

  const recommended: SellingPriceOption = {
    label: "RECOMMENDED",
    price: recommendedPrice,
    grossProfit: grossProfit(cost, recommendedPrice),
    grossMarginPct: grossMarginPct(cost, recommendedPrice),
  };

  // Competitive: slightly below recommended but never below minimum.
  const competitivePrice = Math.max(minPrice, round2(recommendedPrice * 0.96));
  const competitive: SellingPriceOption = {
    label: "COMPETITIVE",
    price: competitivePrice,
    grossProfit: grossProfit(cost, competitivePrice),
    grossMarginPct: grossMarginPct(cost, competitivePrice),
  };

  // Premium: higher, justified by urgency/scarcity or historical high.
  let premiumMultiplier = 1.08;
  if (input.urgent) premiumMultiplier = 1.12;
  if (input.scarce) premiumMultiplier = Math.max(premiumMultiplier, 1.15);
  const premiumPrice = round2(recommendedPrice * premiumMultiplier);
  const premium: SellingPriceOption = {
    label: "PREMIUM",
    price: premiumPrice,
    grossProfit: grossProfit(cost, premiumPrice),
    grossMarginPct: grossMarginPct(cost, premiumPrice),
  };

  // If no historical evidence, only minimum + recommended are meaningful? Keep all but note.
  const explanation =
    evidenceLevel === "STRONG"
      ? `Recommended price AED ${recommendedPrice.toFixed(2)} per piece achieves ${grossMarginPct(cost, recommendedPrice)?.toFixed(1)}% gross margin. Comparable accepted prices ranged AED ${Math.min(...accepted.map((p) => p.price)).toFixed(2)}-AED ${Math.max(...accepted.map((p) => p.price)).toFixed(2)}. Minimum before margin floor: AED ${minPrice.toFixed(2)}.`
      : evidenceLevel === "LIMITED"
      ? `Recommended price AED ${recommendedPrice.toFixed(2)} per piece based on limited historical evidence. Minimum before margin floor: AED ${minPrice.toFixed(2)}.`
      : `Recommended price AED ${recommendedPrice.toFixed(2)} per piece based on target margin ${targetMargin}% (no historical evidence). Minimum before margin floor: AED ${minPrice.toFixed(2)}.`;

  if (evidenceLevel === "FALLBACK") warnings.push("LIMITED_EVIDENCE");

  return { minimum, competitive, recommended, premium, evidenceLevel, explanation, warnings };
}