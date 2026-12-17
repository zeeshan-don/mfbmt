"use client";

import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import { useEffect, useState } from "react";
import { ArrowLeft } from "lucide-react";

export type WorkspaceTabsProps = {
  hasCosts: boolean;
  tabs?: Array<{ key: string; label: string; href: string }>;
};

const DEFAULT_TABS = [
  { key: "overview", label: "Overview", href: "#workspace-top" },
  { key: "products", label: "Products", href: "#products" },
  { key: "supplier-quotes", label: "Supplier quotes", href: "#supplier-quotes" },
  { key: "selling-price", label: "Selling price", href: "#selling-price" },
  { key: "activity", label: "Activity", href: "#activity" },
];

export function ArgusWorkspaceHeader(client: {
  publicRef: string;
  channel: string;
  isDemo: boolean;
  customerName: string;
  productSummary: string;
  location: string | null;
  deliveryLabel: string | null;
  statusLabel: string;
  statusTone: "neutral" | "accent" | "ok" | "warn" | "danger";
  canViewCosts: boolean;
  currency: string;
  standardCost: number | null;
  fasterCost: number | null;
  standardSelling: number | null;
  fasterSelling: number | null;
  standardDelivery: string | null;
  fasterDelivery: string | null;
  quotedReduction: number | null;
  hasAcceptedQuote: boolean;
  receivedLabel: string;
  enquiryId: string;
  isOwner: boolean;
}) {
  const [option, setOption] = useState<"STANDARD" | "FASTER">("STANDARD");
  const searchParams = useSearchParams();
  const pathname = usePathname();
  const activeTab = searchParams.get("tab") ?? "overview";
  useEffect(() => {
    const target = document.getElementById(activeTab);
    if (target) target.scrollIntoView({ block: "start" });
  }, [activeTab]);

  const p = client;
  const accent = p.canViewCosts ? { gold: true } : { gold: false };
  void accent;

  const cost = option === "FASTER" && p.fasterCost != null ? p.fasterCost : p.standardCost;
  const selling = option === "FASTER" && p.fasterSelling != null ? p.fasterSelling : p.standardSelling;
  const profit = cost != null && selling != null ? Math.round((selling - cost) * 100) / 100 : null;
  const marginPct = selling != null && profit != null && selling > 0 ? Math.round((profit / selling) * 1000) / 10 : null;
  const canToggleFaster = p.canViewCosts && p.fasterCost != null && p.fasterSelling != null;
  const delivery = option === "FASTER" && p.fasterDelivery ? p.fasterDelivery : p.standardDelivery;

  function money(value: number | null): string {
    if (value == null) return "—";
    return `${p.currency} ${value.toLocaleString("en-GB", { minimumFractionDigits: 0, maximumFractionDigits: 0 })}`;
  }

  return (
    <div id="workspace-top" className="scroll-mt-20 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-[11px] uppercase tracking-[0.16em] text-muted">
          <Link href="/enquiries" className="inline-flex items-center gap-1 hover:text-accent">
            <ArrowLeft size={13} aria-hidden /> Enquiries
          </Link>
          <span>/</span>
          <span className="font-mono text-accent">{p.publicRef}</span>
          {p.isDemo ? <span className="text-muted">· sample</span> : null}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <span
            className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11px] font-medium ${
              p.statusTone === "ok"
                ? "border-ok/30 bg-ok/10 text-ok"
                : p.statusTone === "warn"
                  ? "border-warn/30 bg-warn/10 text-warn"
                  : p.statusTone === "danger"
                    ? "border-danger/30 bg-danger/10 text-danger"
                    : "border-line bg-elevated text-soft"
            }`}
          >
            <span className="h-1.5 w-1.5 rounded-full bg-current" aria-hidden />
            {p.statusLabel}
          </span>
        </div>
      </div>

      <header className="argus-card overflow-hidden">
        <div className="grid gap-5 border-b border-line p-5 sm:p-6 lg:grid-cols-[1.2fr_1fr]">
          <div className="min-w-0">
            <p className="argus-eyebrow">Enquiry</p>
            <h1 className="argus-serif mt-1.5 text-3xl leading-tight text-ink sm:text-[32px]">{p.customerName}</h1>
            <p className="mt-2 text-sm text-soft">{p.productSummary}</p>
            <p className="mt-1 text-xs text-muted">
              {p.location ? `${p.location} · ` : ""}
              {p.deliveryLabel ? `Required ${p.deliveryLabel}` : "Delivery date not set"} · Received {p.receivedLabel}
            </p>
          </div>

          {p.canViewCosts ? (
            <div className="min-w-0">
              <div className="grid grid-cols-3 gap-3">
                <div>
                  <p className="text-[11px] text-muted">Purchase cost</p>
                  <p className="argus-metric-value mt-1 text-lg text-ink sm:text-xl">{money(cost)}</p>
                </div>
                <div>
                  <p className="text-[11px] text-muted">Selling price</p>
                  <p className="argus-metric-value mt-1 text-lg text-ink sm:text-xl">{money(selling)}</p>
                </div>
                <div>
                  <p className="text-[11px] text-muted">Gross profit</p>
                  <p className="argus-metric-value mt-1 text-lg text-ok sm:text-xl">{money(profit)}</p>
                </div>
              </div>
              <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-muted">
                {marginPct != null ? <span>{marginPct}% gross margin</span> : null}
                {p.quotedReduction != null && p.quotedReduction > 0 ? (
                  <span className="text-ok">{money(p.quotedReduction)} negotiated</span>
                ) : null}
                {delivery ? <span>Delivery {delivery}</span> : null}
              </div>
              {canToggleFaster ? (
                <div className="mt-4">
                  <div className="inline-flex rounded-control border border-line bg-bg p-0.5" role="group" aria-label="Delivery option">
                    {(["STANDARD", "FASTER"] as const).map((entry) => (
                      <button
                        key={entry}
                        type="button"
                        onClick={() => setOption(entry)}
                        aria-pressed={option === entry}
                        className={`argus-focus h-8 rounded-[6px] px-3 text-xs font-medium transition-colors ${
                          option === entry ? "bg-accent text-[color:rgb(var(--gold-ink))]" : "text-soft hover:text-ink"
                        }`}
                      >
                        {entry === "STANDARD" ? "Standard" : "Faster"}
                      </button>
                    ))}
                  </div>
                  {p.hasAcceptedQuote ? (
                    <p className="mt-2 text-[11px] text-muted">The accepted quotation is not changed by this comparison.</p>
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : (
            <div className="flex items-center text-xs text-muted">Commercial cost figures are restricted for your role.</div>
          )}
        </div>

        <nav className="argus-tabs px-2 sm:px-4" aria-label="Enquiry workspace">
          {DEFAULT_TABS.map((tab) => {
            const target = `${pathname}?tab=${tab.key}${tab.href.startsWith("#") ? tab.href : ""}`;
            const active = activeTab === tab.key;
            return (
              <Link key={tab.key} href={target} className="argus-tab" aria-selected={active} data-active={active}>
                {tab.label}
              </Link>
            );
          })}
        </nav>
      </header>
    </div>
  );
}
