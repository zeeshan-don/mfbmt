import { describe, expect, it } from "vitest";
import {
  priceForMargin,
  priceForMarkup,
  grossProfit,
  grossMarginPct,
  markupPct,
  marginPct,
} from "../src/lib/pricing/rules";
import { recommendSellingPrice } from "../src/lib/pricing/recommendation";

describe("margin math", () => {
  it("target gross margin examples", () => {
    expect(priceForMargin(100, 20)).toBe(125);
    expect(priceForMargin(100, 25)).toBe(133.34);
    expect(priceForMargin(100, 30)).toBe(142.86);
  });

  it("percentage markup", () => {
    expect(priceForMarkup(100, 20)).toBe(120);
  });

  it("gross profit / margin / markup", () => {
    expect(grossProfit(100, 125)).toBe(25);
    expect(grossMarginPct(100, 125)).toBe(20);
    expect(markupPct(100, 125)).toBe(25);
    expect(marginPct(100, 125)).toBe(20);
  });

  it("rounds minimum price up to protect floor", () => {
    // 100 / (1 - 0.15) = 117.647 -> 117.65
    expect(priceForMargin(100, 15)).toBe(117.65);
  });

  it("rejects invalid inputs", () => {
    expect(priceForMargin(0, 20)).toBeNull();
    expect(priceForMargin(100, 100)).toBeNull();
    expect(priceForMargin(100, -5)).toBeNull();
    expect(priceForMarkup(0, 20)).toBeNull();
    expect(grossMarginPct(100, 0)).toBeNull();
  });
});

describe("selling price recommendation", () => {
  it("produces minimum/recommended/competitive/premium for cost 100", () => {
    const r = recommendSellingPrice({ unitCost: 100, minMarginPct: 15, targetMarginPct: 20 });
    expect(r.minimum?.price).toBe(117.65);
    expect(r.recommended?.price).toBe(125);
    expect(r.competitive?.price).toBeLessThanOrEqual(r.recommended!.price);
    expect(r.premium?.price).toBeGreaterThan(r.recommended!.price);
    expect(r.minimum!.price).toBeLessThanOrEqual(r.competitive!.price);
  });

  it("returns no recommendation for unknown cost", () => {
    const r = recommendSellingPrice({ unitCost: null });
    expect(r.recommended).toBeNull();
    expect(r.warnings).toContain("MISSING_COST");
  });

  it("uses accepted history when provided", () => {
    const r = recommendSellingPrice({
      unitCost: 100,
      minMarginPct: 15,
      targetMarginPct: 20,
      acceptedPrices: [{ price: 124, accepted: true }, { price: 126, accepted: true }, { price: 128, accepted: true }],
    });
    expect(r.evidenceLevel).toBe("STRONG");
    // recommended anchored to average ~126
    expect(r.recommended?.price).toBeGreaterThanOrEqual(124);
  });

  it("minimum never exceeds recommended", () => {
    const r = recommendSellingPrice({ unitCost: 50, minMarginPct: 30, targetMarginPct: 20 });
    // target < min, so recommended clamped to minimum
    expect(r.recommended?.price).toBeGreaterThanOrEqual(r.minimum!.price);
  });
});