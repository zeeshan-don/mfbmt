"use client";

import { useState } from "react";
import { priceForMargin, grossMarginPct } from "@/lib/pricing/rules";
import { Card, CardHeader } from "@/components/ui";

export function SellingPriceSimulator({
  currency,
  standardCost,
  standardSelling,
  fasterCost,
  fasterSelling,
  minMarginPct,
}: {
  currency: string;
  standardCost: number | null;
  standardSelling: number | null;
  fasterCost: number | null;
  fasterSelling: number | null;
  minMarginPct: number;
}) {
  const [option, setOption] = useState<"STANDARD" | "FASTER">("STANDARD");
  const [discount, setDiscount] = useState("0");

  const baseCost = option === "FASTER" ? fasterCost : standardCost;
  const baseSelling = option === "FASTER" ? fasterSelling : standardSelling;
  const discountPct = Number(discount) || 0;
  const netSelling = baseSelling != null ? Math.round(baseSelling * (1 - discountPct / 100) * 100) / 100 : null;
  const profit = baseCost != null && netSelling != null ? Math.round((netSelling - baseCost) * 100) / 100 : null;
  const margin = grossMarginPct(baseCost, netSelling);
  const floorPrice = baseCost != null ? priceForMargin(baseCost, minMarginPct) : null;
  const withinPolicy = floorPrice != null && netSelling != null ? netSelling >= floorPrice : true;

  const money = (value: number | null) =>
    value == null ? "—" : `${currency} ${value.toLocaleString("en-GB", { minimumFractionDigits: 0, maximumFractionDigits: 0 })}`;

  return (
    <Card>
      <CardHeader title="Selling price simulator" description="Read-only simulation. No quotation is changed until you take an explicit quotation action." />
      <div className="space-y-4 px-4 py-4">
        <div className="inline-flex rounded-control border border-line bg-bg p-0.5" role="group" aria-label="Delivery option">
          {(["STANDARD", "FASTER"] as const).map((entry) => (
            <button
              key={entry}
              type="button"
              onClick={() => setOption(entry)}
              aria-pressed={option === entry}
              className={`argus-focus h-8 rounded-[6px] px-3 text-xs font-medium transition-colors ${option === entry ? "bg-accent text-[color:rgb(var(--gold-ink))]" : "text-soft hover:text-ink"}`}
            >
              {entry === "STANDARD" ? "Standard" : "Faster"}
            </button>
          ))}
        </div>
        <label className="block text-xs text-soft">
          Proposed discount %
          <input
            type="number"
            min="0"
            max="100"
            step="0.1"
            value={discount}
            onChange={(event) => setDiscount(event.target.value)}
            className="mt-1 h-9 w-28 rounded-control border border-line bg-surface px-3 text-sm tabular text-ink"
          />
        </label>
        <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          <div>
            <dt className="text-[11px] text-muted">Net selling price</dt>
            <dd className="argus-metric-value mt-1 text-lg text-ink">{money(netSelling)}</dd>
          </div>
          <div>
            <dt className="text-[11px] text-muted">Expected gross profit</dt>
            <dd className="argus-metric-value mt-1 text-lg text-ok">{money(profit)}</dd>
          </div>
          <div>
            <dt className="text-[11px] text-muted">Gross margin</dt>
            <dd className="argus-metric-value mt-1 text-lg text-ink">{margin == null ? "—" : `${margin}%`}</dd>
          </div>
          <div>
            <dt className="text-[11px] text-muted">Policy</dt>
            <dd className={`mt-1 text-sm font-medium ${withinPolicy ? "text-ok" : "text-danger"}`}>
              {withinPolicy ? "Within policy" : "Exceeds standing policy"}
            </dd>
          </div>
        </dl>
        {!withinPolicy ? (
          <p className="text-xs text-danger">
            The proposed price is below the {minMarginPct}% margin floor. Minimum selling price: {money(floorPrice)}.
          </p>
        ) : null}
      </div>
    </Card>
  );
}
