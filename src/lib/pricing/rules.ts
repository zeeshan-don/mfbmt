import { Prisma } from "@prisma/client";
import { dec } from "../orders/money";

export type PricingRuleLike = {
  id: string;
  scope: string;
  category: string | null;
  customerTier?: string | null;
  type: string;
  value: number;
  priority: number;
  isActive: boolean;
  createdAt?: Date;
};

const round2 = (value: number) => Math.round(value * 100) / 100;

/**
 * Category rule first, then a matching customer-tier rule, then the most
 * specific active global rule. A tier-specific rule wins over a generic rule
 * with the same priority.
 */
export function resolvePricingRule(
  rules: PricingRuleLike[],
  category: string | null | undefined,
  customerTier?: string | null,
): PricingRuleLike | null {
  const tier = customerTier?.trim().toUpperCase() || null;
  const active = rules.filter((rule) => rule.isActive && (!rule.customerTier || rule.customerTier === tier));
  // The settings form gives new rules the same default priority. Prefer the
  // newest in a tie so a replacement rule also works with an existing seed.
  const byPriority = (a: PricingRuleLike, b: PricingRuleLike) =>
    Number(Boolean(b.customerTier)) - Number(Boolean(a.customerTier)) ||
    a.priority - b.priority ||
    (b.createdAt?.getTime() ?? 0) - (a.createdAt?.getTime() ?? 0);
  if (category) {
    const byCategory = active
      .filter((rule) => rule.scope === "CATEGORY" && rule.category?.toLowerCase() === category.toLowerCase())
      .sort(byPriority);
    if (byCategory[0]) return byCategory[0];
  }
  const global = active.filter((rule) => rule.scope === "GLOBAL").sort(byPriority);
  return global[0] ?? null;
}

/** The lowest two-decimal selling price that still earns the requested gross margin. */
export function priceForMargin(cost: number, targetPct: number): number | null {
  if (!Number.isFinite(cost) || cost <= 0 || !Number.isFinite(targetPct) || targetPct < 0 || targetPct >= 100) return null;
  const price = dec(cost).times(100).div(dec(100).minus(targetPct)).toDecimalPlaces(2, Prisma.Decimal.ROUND_CEIL);
  return price.times(100).lte(Number.MAX_SAFE_INTEGER) ? price.toNumber() : null;
}

export function belowMarginFloor(cost: number, subtotal: number, floor: number): boolean {
  return floor > 0 && (subtotal <= 0 || dec(subtotal).times(dec(100).minus(floor)).lt(dec(cost).times(100)));
}

export function sellingPriceFromCost(
  cost: number | null,
  rule: PricingRuleLike | null,
  manualPrice?: number | null,
  minMarginPct = 0,
): number | null {
  if (manualPrice != null) {
    if (!Number.isFinite(manualPrice) || manualPrice <= 0) return null;
    return round2(manualPrice);
  }
  if (cost == null || !Number.isFinite(cost)) return null;
  if (!rule) return null;
  if (rule.type === "TARGET_MARGIN") {
    if (rule.value <= 0) return null;
    return priceForMargin(cost, Math.max(rule.value, minMarginPct));
  }
  let price: number | null = null;
  if (rule.type === "PERCENT_MARKUP") price = round2(cost * (1 + rule.value / 100));
  else if (rule.type === "FIXED_MARKUP") price = round2(cost + rule.value);
  if (price == null || !Number.isFinite(price) || price <= 0) return null;
  return price; // MANUAL rules require an explicit price
}

export function marginPct(cost: number | null, price: number | null): number | null {
  if (cost == null || price == null || price <= 0) return null;
  return Math.round(((price - cost) / price) * 1000) / 10;
}

/** Selling price for a percentage markup on cost (cost * (1 + markup/100)). */
export function priceForMarkup(cost: number, markupPct: number): number | null {
  if (!Number.isFinite(cost) || cost <= 0 || !Number.isFinite(markupPct) || markupPct < 0) return null;
  return round2(cost * (1 + markupPct / 100));
}

/** Gross profit = selling price - total unit cost. */
export function grossProfit(cost: number | null, price: number | null): number | null {
  if (cost == null || price == null || !Number.isFinite(cost) || !Number.isFinite(price)) return null;
  return round2(price - cost);
}

/** Gross margin % = gross profit / selling price * 100. */
export function grossMarginPct(cost: number | null, price: number | null): number | null {
  if (cost == null || price == null || price <= 0) return null;
  return Math.round(((price - cost) / price) * 10000) / 100;
}

/** Markup % = gross profit / total unit cost * 100. */
export function markupPct(cost: number | null, price: number | null): number | null {
  if (cost == null || price == null || cost <= 0) return null;
  return Math.round(((price - cost) / cost) * 10000) / 100;
}
