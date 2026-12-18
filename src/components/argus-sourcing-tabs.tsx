"use client";

import { useMemo, useState } from "react";
import {
  saveArgusPolicyAction,
  toggleArgusPausedAction,
  releaseArgusPlanAction,
  reconcileArgusMessageAction,
  retryArgusMessageAction,
  runArgusAction,
  recomputeArgusAllocationAction,
  selectArgusOfferAction,
} from "@/app/actions/unattended";

export type ArgusMessageView = {
  id: string;
  kind: string;
  status: string;
  recipient: string;
  subject: string;
  body: string;
  error: string | null;
  createdAt: string;
  sentAt: string | null;
  round: number;
  targetPriceStated: boolean;
};

export type ArgusOfferVersionView = {
  id: string;
  lineNo: number;
  supplierName: string;
  version: number;
  unitPrice: number | null;
  currency: string | null;
  priceBasis: string;
  leadTimeDays: number | null;
  quantityAvailable: number | null;
  moq: number | null;
  packSize: number | null;
  validityDate: string | null;
  responseStatus: string;
  matchStatus: string;
  eligible: boolean;
  exclusionReason: string | null;
  receivedAt: string;
};

export type ArgusSupplierView = {
  id: string;
  name: string;
  email: string;
  threadStatus: string;
  requestedCount: number;
  selectedCount: number;
  arrival: string | null;
  total: number | null;
  messages: ArgusMessageView[];
  evidence: ArgusOfferVersionView[];
};

export type ArgusLineOption = {
  offerVersionId: string;
  supplierName: string;
  unitPrice: number;
  currency: string | null;
  leadDays: number | null;
  deliveryDate: string | null;
  eligible: boolean;
  exclusionReason: string | null;
  originalUnitPrice: number | null;
  latestUnitPrice: number | null;
  validityDate: string | null;
  matchStatus: string;
  version: number;
  sourceReplyId: string | null;
};

export type ArgusOfferStateView = {
  offerVersionId: string;
  supplierName: string;
  version: number;
  status: string;
  reason: string | null;
  eligible: boolean;
  unitPrice: number | null;
  originalUnitPrice: number | null;
  latestUnitPrice: number | null;
  currency: string | null;
  quantityAvailable: number | null;
  moq: number | null;
  packSize: number | null;
  validityDate: string | null;
  matchStatus: string;
  leadTimeDays: number | null;
  sourceReplyId: string | null;
};

export type ArgusBasketLineView = {
  lineNo: number;
  supplierName: string;
  purchaseQty: number;
  unitPrice: number | null;
  lineTotal: number | null;
  leadTimeDays: number | null;
  deliveryDate: string | null;
  option: string;
};

export type ArgusBasketSupplierView = {
  supplierId: string;
  supplierName: string;
  subtotal: number | null;
  freight: number | null;
  discount: number | null;
  express: number | null;
  total: number | null;
  lineCount: number;
  latestDeliveryDate: string | null;
};

export type ArgusBasketView = {
  kind: "STANDARD" | "FASTER";
  label: string;
  feasible: boolean;
  solverStatus: string;
  total: number | null;
  deadline: string | null;
  lines: ArgusBasketLineView[];
  suppliers: ArgusBasketSupplierView[];
};

export type ArgusLineView = {
  lineNo: number;
  description: string;
  quantity: number;
  unit: string;
  status: string;
  stockQty: number;
  purchaseQty: number;
  supplierName: string | null;
  unitPrice: number | null;
  lineTotal: number | null;
  deliveryDate: string | null;
  leadTimeDays: number | null;
  reason: string | null;
  options: ArgusLineOption[];
  offerStates: ArgusOfferStateView[];
  currency: string;
};

export type ArgusPolicyView = {
  version: number;
  outreachEnabled: boolean;
  followUpEnabled: boolean;
  negotiationEnabled: boolean;
  customerQuotingEnabled: boolean;
  purchasingEnabled: boolean;
  resaleMode: boolean;
  maxItemsPerEnquiry: number;
  maxNegotiationRounds: number;
  maxOrderValueAed: number | null;
  maxEnquiryExposureAed: number | null;
  maxOrdersPerSupplier: number;
  allowSplitFulfilment: boolean;
  allowSurplusPurchases: boolean;
  planningDeadlineHours: number;
  quoteValidityDays: number;
  markupPct: number;
  marginFloorPct: number;
  paused: boolean;
  pausedBy: string | null;
};

export type ArgusOverviewView = {
  planStatus: string;
  planVersion: number;
  deliveryDate: string | null;
  fasterDeliveryDate: string | null;
  plannedAt: string | null;
  invalidatedReason: string | null;
  timeToSourceHours: number | null;
  stockCoveredLines: number;
  awardedLines: number;
  unresolvedLines: number;
  totalLines: number;
  purchaseQty: number;
  stockQty: number;
  standardTotal: number | null;
  fasterTotal: number | null;
  firstComparableTotal: number | null;
  quotedReduction: number | null;
  realizedSavings: number | null;
  fasterIncremental: number | null;
  missingLines: Array<{ lineNo: number; description: string; reason: string }>;
  exceptions: Array<{ title: string; detail: string }>;
  customerQuote: { quoteNumber: string; status: string; total: number; pdfPath: string | null } | null;
  salesOrders: number;
  purchaseOrders: number;
  deliveredEvents: number;
  currency: string;
  provisional: boolean;
  standardBasket: ArgusBasketView;
  fasterBasket: ArgusBasketView | null;
};

export type ArgusSourcingTabsProps = {
  enquiryId: string;
  returnTo: string;
  canViewCosts: boolean;
  canManage: boolean;
  simulatedClock: boolean;
  clockLabel: string;
  policy: ArgusPolicyView | null;
  overview: ArgusOverviewView;
  suppliers: ArgusSupplierView[];
  lines: ArgusLineView[];
  excludedAlternatives: Array<{ lineNo: number | null; supplierName: string; reason: string }>;
};

const KIND_LABELS: Record<string, string> = {
  RFQ_INITIAL: "Initial RFQ",
  RFQ_AMENDMENT: "RFQ amendment",
  CLARIFICATION: "Clarification",
  REMINDER: "Reminder",
  NEGOTIATION: "Negotiation",
  REPLY: "Supplier reply",
  CUSTOMER_QUOTE: "Customer quotation",
  CUSTOMER_PO: "Purchase order",
};

const STATUS_TONE: Record<string, string> = {
  SENT: "border-ok/30 bg-ok/10 text-ok",
  RECEIVED: "border-ok/30 bg-ok/10 text-ok",
  RELEASED: "border-ok/30 bg-ok/10 text-ok",
  COMPLETE: "border-ok/30 bg-ok/10 text-ok",
  CANDIDATE: "border-amber-500/30 bg-amber-500/10 text-amber-800",
  FROZEN: "border-line bg-elevated text-soft",
  QUEUED: "border-line bg-elevated text-soft",
  UNCERTAIN: "border-danger/30 bg-danger/10 text-danger",
  FAILED_SAFE: "border-danger/30 bg-danger/10 text-danger",
  INVALIDATED: "border-danger/30 bg-danger/10 text-danger",
};

function tone(status: string) {
  return STATUS_TONE[status] ?? "border-line bg-elevated text-soft";
}

function money(value: number | null | undefined, currency = "AED") {
  if (value == null) return "—";
  return `${currency} ${value.toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function dateLabel(value: string | null | undefined) {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleDateString("en-GB", { weekday: "short", day: "2-digit", month: "short", year: "numeric", timeZone: "UTC" });
}

function dateTimeLabel(value: string | null | undefined) {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleString("en-GB", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit", timeZone: "UTC" });
}

function Badge({ status }: { status: string }) {
  return (
    <span className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-medium ${tone(status)}`}>
      {status.replaceAll("_", " ").toLowerCase()}
    </span>
  );
}

export function ArgusSourcingTabs(props: ArgusSourcingTabsProps) {
  const { enquiryId, returnTo, canViewCosts, canManage, overview, suppliers, lines, excludedAlternatives, policy } = props;
  const [tab, setTab] = useState<"overview" | "emails" | "costs">("overview");
  const [option, setOption] = useState<"STANDARD" | "FASTER">("STANDARD");
  const [openSupplierId, setOpenSupplierId] = useState<string | null>(suppliers[0]?.id ?? null);
  const [openMessageId, setOpenMessageId] = useState<string | null>(null);

  const selectedTotal = option === "FASTER" ? overview.fasterTotal : overview.standardTotal;
  const selectedDate = option === "FASTER" ? overview.fasterDeliveryDate : overview.deliveryDate;
  const selectedBasket = option === "FASTER" ? overview.fasterBasket : overview.standardBasket;
  const selectedLines = useMemo(
    () =>
      lines.map((line) => {
        if (line.status === "STOCK") return line;
        const assignment = selectedBasket?.lines.find((entry) => entry.lineNo === line.lineNo);
        if (!assignment) return line;
        return {
          ...line,
          supplierName: assignment.supplierName,
          unitPrice: assignment.unitPrice,
          lineTotal: assignment.lineTotal,
          leadTimeDays: assignment.leadTimeDays,
          deliveryDate: assignment.deliveryDate,
        };
      }),
    [lines, selectedBasket],
  );
  const currency = overview.currency ?? "AED";
  const basketDifference =
    overview.standardBasket.total != null && overview.fasterBasket?.total != null
      ? Math.round((overview.fasterBasket.total - overview.standardBasket.total) * 100) / 100
      : null;

  const tabs: Array<{ key: typeof tab; label: string }> = [
    { key: "overview", label: "Overview" },
    { key: "emails", label: "Supplier emails" },
    { key: "costs", label: "Cost breakdown" },
  ];

  return (
    <section className="overflow-hidden rounded-2xl border border-line bg-surface shadow-panel" aria-label="Argus sourcing">
      <div className="border-b border-line bg-surface px-4 py-5 sm:px-6">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
          <div>
            <p className="text-[11px] font-medium uppercase tracking-[0.18em] text-accent">Unattended sourcing</p>
            <h2 className="mt-1 font-serif text-2xl text-ink" style={{ fontFamily: "var(--font-serif), Georgia, serif" }}>
              {overview.planStatus === "RELEASED"
                ? "Sourced and released"
                : overview.planStatus === "INVALIDATED"
                  ? "Owner re-approval required"
                  : overview.planStatus === "CANDIDATE"
                    ? "Candidate plan ready"
                    : "Sourcing in progress"}
            </h2>
            <p className="mt-1 text-sm text-soft">
              Required by {dateLabel(overview.deliveryDate)}
              {overview.fasterDeliveryDate ? ` · Faster option ${dateLabel(overview.fasterDeliveryDate)}` : ""}
              {props.simulatedClock ? ` · Simulated clock ${props.clockLabel}` : ` · Clock ${props.clockLabel}`}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Badge status={overview.planStatus} />
            {canViewCosts && overview.standardTotal != null ? (
              <span className="rounded-full border border-accent/40 bg-surface px-3 py-1 text-sm font-medium text-ink">
                {money(overview.standardTotal, currency)}
              </span>
            ) : null}
          </div>
        </div>
        <nav className="mt-5 flex gap-1 overflow-x-auto" aria-label="Sourcing views">
          {tabs.map((entry) => (
            <button
              key={entry.key}
              type="button"
              onClick={() => setTab(entry.key)}
              aria-pressed={tab === entry.key}
              className={`whitespace-nowrap rounded-full px-3.5 py-1.5 text-sm font-medium transition-colors ${
                tab === entry.key ? "bg-accent text-[color:rgb(var(--gold-ink))]" : "text-soft hover:bg-elevated hover:text-ink"
              }`}
            >
              {entry.label}
            </button>
          ))}
        </nav>
      </div>

      <div className="p-4 sm:p-6">
        {overview.provisional ? (
          <div className="mb-4 rounded-xl border border-amber-500/30 bg-amber-500/10 p-3 text-xs text-amber-900" role="status">
            <span className="font-semibold">Provisional — partial result.</span> Some lines are still awaiting replies or are unresolved. The basket can change when more offers arrive.
          </div>
        ) : null}

        <div id="compare-suppliers" className="mb-5 space-y-3 rounded-xl border border-line bg-surface2 p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="text-sm font-semibold text-ink">Compare suppliers</h3>
              <p className="mt-0.5 text-xs text-soft">
                Exact solver assignments and freight for the recommended and fastest compliant baskets. Viewing or selecting an offer updates a draft only: no email is sent and no purchase is committed.
              </p>
            </div>
            {canViewCosts && basketDifference != null ? (
              <span className="rounded-full border border-line bg-elevated px-3 py-1 text-xs font-medium text-ink">
                Fastest is {money(Math.abs(basketDifference), currency)} {basketDifference >= 0 ? "more" : "less"} than recommended
              </span>
            ) : null}
          </div>
          <div className="grid gap-3 lg:grid-cols-2">
            {[overview.standardBasket, overview.fasterBasket].filter((basket): basket is ArgusBasketView => Boolean(basket)).map((basket) => (
              <div key={basket.kind} className="rounded-xl border border-line bg-surface p-3">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div>
                    <p className="text-xs font-semibold text-ink">{basket.label}</p>
                    <p className="mt-0.5 text-[11px] text-muted">
                      Deadline {dateLabel(basket.deadline)} · {basket.feasible ? "Compliant" : `Not available (${basket.solverStatus.toLowerCase()})`}
                    </p>
                  </div>
                  {canViewCosts ? (
                    <p className="text-sm font-semibold text-ink">{money(basket.total, currency)}</p>
                  ) : (
                    <p className="text-xs text-muted">Cost restricted</p>
                  )}
                </div>
                {basket.feasible ? (
                  <>
                    <div className="mt-2 overflow-x-auto">
                      <table className="w-full min-w-[420px] text-left text-[11px]">
                        <thead className="text-muted">
                          <tr>
                            <th className="py-1 pr-2 font-medium">Line</th>
                            <th className="py-1 pr-2 font-medium">Supplier</th>
                            <th className="py-1 pr-2 text-right font-medium">Qty</th>
                            {canViewCosts ? <th className="py-1 pr-2 text-right font-medium">Unit</th> : null}
                            {canViewCosts ? <th className="py-1 pr-2 text-right font-medium">Line total</th> : null}
                            <th className="py-1 font-medium">Lead</th>
                          </tr>
                        </thead>
                        <tbody>
                          {basket.lines.map((entry) => (
                            <tr key={`${basket.kind}-${entry.lineNo}`} className="border-t border-line/60">
                              <td className="py-1 pr-2 text-ink">{entry.lineNo}</td>
                              <td className="py-1 pr-2 text-ink">{entry.supplierName}</td>
                              <td className="py-1 pr-2 text-right text-ink">{entry.purchaseQty}</td>
                              {canViewCosts ? <td className="py-1 pr-2 text-right text-ink">{money(entry.unitPrice, currency)}</td> : null}
                              {canViewCosts ? <td className="py-1 pr-2 text-right text-ink">{money(entry.lineTotal, currency)}</td> : null}
                              <td className="py-1 text-soft">
                                {entry.leadTimeDays == null ? "—" : `${entry.leadTimeDays} day(s)`}
                                <span className="block text-[10px] text-muted">{dateLabel(entry.deliveryDate)}</span>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                    {basket.suppliers.length > 0 ? (
                      <ul className="mt-2 space-y-1 border-t border-line pt-2 text-[11px]">
                        {basket.suppliers.map((supplier) => (
                          <li key={`${basket.kind}-${supplier.supplierId}`} className="flex flex-wrap justify-between gap-2 text-soft">
                            <span className="text-ink">{supplier.supplierName} · {supplier.lineCount} line(s) · arrives {dateLabel(supplier.latestDeliveryDate)}</span>
                            {canViewCosts ? (
                              <span>
                                Subtotal {money(supplier.subtotal, currency)} · Freight {money(supplier.freight, currency)}
                                {supplier.discount ? ` · Discount ${money(supplier.discount, currency)}` : ""}
                                {supplier.express ? ` · Express ${money(supplier.express, currency)}` : ""} · Delivered {money(supplier.total, currency)}
                              </span>
                            ) : null}
                          </li>
                        ))}
                      </ul>
                    ) : null}
                  </>
                ) : (
                  <p className="mt-2 text-xs text-soft">No compliant assignment exists for this basket.</p>
                )}
              </div>
            ))}
          </div>
        </div>

        {tab === "overview" ? (
          <div className="space-y-5">
            {overview.invalidatedReason ? (
              <div className="rounded-xl border border-danger/30 bg-danger/5 p-4 text-sm text-danger">
                <p className="font-medium">This released plan was invalidated.</p>
                <p className="mt-1">{overview.invalidatedReason}</p>
                {canManage ? (
                  <form action={releaseArgusPlanAction} className="mt-3">
                    <input type="hidden" name="enquiryId" value={enquiryId} />
                    <input type="hidden" name="returnTo" value={returnTo} />
                    <button className="rounded-lg border border-danger/40 bg-elevated px-3 py-1.5 text-xs font-medium text-danger" type="submit">
                      Re-approve current plan
                    </button>
                  </form>
                ) : null}
              </div>
            ) : null}

            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <div className="rounded-xl border border-line bg-surface2 p-4">
                <p className="text-[11px] uppercase tracking-wider text-muted">Coverage</p>
                <p className="mt-1 text-2xl font-semibold text-ink">
                  {overview.awardedLines + overview.stockCoveredLines}
                  <span className="text-sm font-normal text-soft"> / {overview.totalLines} lines</span>
                </p>
                <p className="mt-1 text-xs text-soft">
                  {overview.purchaseQty} pcs sourced · {overview.stockQty} pcs from stock
                </p>
              </div>
              <div className="rounded-xl border border-line bg-surface2 p-4">
                <p className="text-[11px] uppercase tracking-wider text-muted">Delivered cost</p>
                <p className="mt-1 text-2xl font-semibold text-ink">{canViewCosts ? money(overview.standardTotal, currency) : "Restricted"}</p>
                <p className="mt-1 text-xs text-soft">
                  {canViewCosts && overview.fasterTotal != null
                    ? `Faster: ${money(overview.fasterTotal, currency)} (${money(overview.fasterIncremental, currency)} more)`
                    : "Standard delivery option"}
                </p>
              </div>
              <div className="rounded-xl border border-line bg-surface2 p-4">
                <p className="text-[11px] uppercase tracking-wider text-muted">Quoted reduction</p>
                <p className="mt-1 text-2xl font-semibold text-ok">{canViewCosts ? money(overview.quotedReduction, currency) : "Restricted"}</p>
                <p className="mt-1 text-xs text-soft">Against first comparable offer {canViewCosts ? money(overview.firstComparableTotal, currency) : ""}</p>
              </div>
              <div className="rounded-xl border border-line bg-surface2 p-4">
                <p className="text-[11px] uppercase tracking-wider text-muted">Realized savings</p>
                <p className="mt-1 text-2xl font-semibold text-ink">{canViewCosts ? money(overview.realizedSavings, currency) : "Restricted"}</p>
                <p className="mt-1 text-xs text-soft">Recognized only after purchase evidence</p>
              </div>
            </div>

            {suppliers.length > 0 ? (
              <div className="rounded-xl border border-line p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="text-sm font-semibold text-ink">Supplier allocation</h3>
                  <span className="text-[11px] text-muted">Proportional by awarded product lines</span>
                </div>
                {(() => {
                  const awarded = suppliers.filter((supplier) => supplier.selectedCount > 0);
                  const totalLines = awarded.reduce((sum, supplier) => sum + supplier.selectedCount, 0);
                  const palette = ["rgb(var(--accent))", "rgb(var(--ok))", "rgb(var(--accent2))", "rgb(var(--warn))", "rgb(var(--soft))"];
                  return (
                    <>
                      <div className="argus-alloc-bar mt-3" role="img" aria-label={`Awarded allocation across ${awarded.length} suppliers`}>
                        {awarded.map((supplier, index) => (
                          <span
                            key={supplier.id}
                            className="argus-alloc-seg"
                            style={{ width: `${(supplier.selectedCount / Math.max(1, totalLines)) * 100}%`, backgroundColor: palette[index % palette.length] }}
                          />
                        ))}
                      </div>
                      <ul className="mt-3 divide-y divide-line/70">
                        {awarded.map((supplier, index) => (
                          <li key={supplier.id}>
                            <button
                              type="button"
                              onClick={() => {
                                setOpenSupplierId(supplier.id);
                                setTab("emails");
                              }}
                              className="argus-focus flex w-full flex-wrap items-center justify-between gap-2 rounded-control px-1 py-2.5 text-left text-sm transition-colors hover:bg-elevated/50"
                            >
                              <span className="flex min-w-0 items-center gap-2.5">
                                <span className="h-2.5 w-2.5 shrink-0 rounded-full" style={{ backgroundColor: palette[index % palette.length] }} aria-hidden />
                                <span className="truncate text-ink">{supplier.name}</span>
                              </span>
                              <span className="argus-money shrink-0 text-xs text-soft">
                                {supplier.selectedCount} product{supplier.selectedCount === 1 ? "" : "s"}
                                {canViewCosts && supplier.total != null ? ` · ${money(supplier.total, currency)}` : ""}
                              </span>
                            </button>
                          </li>
                        ))}
                      </ul>
                    </>
                  );
                })()}
              </div>
            ) : null}

            <div className="grid gap-4 lg:grid-cols-3">
              <div className="rounded-xl border border-line p-4 lg:col-span-2">
                <h3 className="text-sm font-semibold text-ink">What needs attention</h3>
                {overview.missingLines.length === 0 && overview.exceptions.length === 0 ? (
                  <p className="mt-2 text-sm text-ok">
                    Nothing needs intervention. Every requested line is accounted for and the plan is released under policy.
                  </p>
                ) : (
                  <ul className="mt-2 space-y-2 text-sm">
                    {overview.missingLines.map((line) => (
                      <li key={`missing-${line.lineNo}`} className="rounded-lg border border-amber-500/30 bg-amber-500/5 p-2.5">
                        <span className="font-medium text-ink">Line {line.lineNo}</span> · {line.description}
                        <p className="mt-0.5 text-xs text-soft">{line.reason}</p>
                      </li>
                    ))}
                    {overview.exceptions.map((entry, index) => (
                      <li key={`exception-${index}`} className="rounded-lg border border-line bg-surface2 p-2.5">
                        <span className="font-medium text-ink">{entry.title}</span>
                        <p className="mt-0.5 text-xs text-soft">{entry.detail}</p>
                      </li>
                    ))}
                  </ul>
                )}
                {overview.timeToSourceHours != null ? (
                  <p className="mt-3 text-xs text-muted">Time to required date at the current clock: {overview.timeToSourceHours.toFixed(1)} hours.</p>
                ) : null}
              </div>
              <div className="rounded-xl border border-line p-4">
                <h3 className="text-sm font-semibold text-ink">Standing permissions</h3>
                {policy ? (
                  <dl className="mt-2 space-y-1.5 text-xs">
                    {[
                      ["Outreach", policy.outreachEnabled],
                      ["Follow-up", policy.followUpEnabled],
                      ["Negotiation", policy.negotiationEnabled],
                      ["Customer quoting", policy.customerQuotingEnabled],
                      ["Purchasing", policy.purchasingEnabled],
                      ["Resale mode", policy.resaleMode],
                    ].map(([label, enabled]) => (
                      <div key={label as string} className="flex items-center justify-between gap-2">
                        <dt className="text-soft">{label}</dt>
                        <dd className={enabled ? "font-medium text-ok" : "text-muted"}>{enabled ? "Allowed" : "Disabled"}</dd>
                      </div>
                    ))}
                    <div className="flex items-center justify-between gap-2 border-t border-line pt-1.5">
                      <dt className="text-soft">Policy version</dt>
                      <dd className="font-medium text-ink">v{policy.version}{policy.paused ? " · paused" : ""}</dd>
                    </div>
                  </dl>
                ) : (
                  <p className="mt-2 text-xs text-soft">No policy exists yet. An owner can save one below.</p>
                )}
                {canManage ? (
                  <div className="mt-3 flex flex-wrap gap-2">
                    <form action={toggleArgusPausedAction}>
                      <input type="hidden" name="returnTo" value={returnTo} />
                      <input type="hidden" name="paused" value={policy?.paused ? "false" : "true"} />
                      <button type="submit" className="rounded-lg border border-line bg-elevated px-2.5 py-1.5 text-xs font-medium text-ink hover:bg-elevated">
                        {policy?.paused ? "Resume automation" : "Pause automation"}
                      </button>
                    </form>
                    <form action={runArgusAction}>
                      <input type="hidden" name="enquiryId" value={enquiryId} />
                      <input type="hidden" name="returnTo" value={returnTo} />
                      <button type="submit" className="rounded-lg border border-line bg-elevated px-2.5 py-1.5 text-xs font-medium text-ink hover:bg-elevated">
                        Run check now
                      </button>
                    </form>
                  </div>
                ) : (
                  <p className="mt-3 text-[11px] text-muted">Only the owner can change permissions.</p>
                )}
              </div>
            </div>

            <div className="rounded-xl border border-line p-4">
              <h3 className="text-sm font-semibold text-ink">Delivery result</h3>
              <div className="mt-2 grid gap-3 text-sm sm:grid-cols-3">
                <div>
                  <p className="text-xs text-muted">Customer quotation</p>
                  <p className="mt-0.5 text-ink">
                    {overview.customerQuote
                      ? `${overview.customerQuote.quoteNumber} · ${overview.customerQuote.status.toLowerCase()}${canViewCosts ? ` · ${money(overview.customerQuote.total)}` : ""}`
                      : "Not issued"}
                  </p>
                </div>
                <div>
                  <p className="text-xs text-muted">Sales orders / supplier POs</p>
                  <p className="mt-0.5 text-ink">{overview.salesOrders} sales order(s) · {overview.purchaseOrders} purchase order(s)</p>
                </div>
                <div>
                  <p className="text-xs text-muted">Delivery evidence</p>
                  <p className="mt-0.5 text-ink">{overview.deliveredEvents} recorded delivery event(s)</p>
                </div>
              </div>
            </div>

            {canManage ? (
              <details className="rounded-xl border border-line p-4">
                <summary className="cursor-pointer text-sm font-semibold text-ink">Edit standing permissions and limits</summary>
                <form action={saveArgusPolicyAction} className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                  <input type="hidden" name="returnTo" value={returnTo} />
                  {[
                    ["outreachEnabled", "Supplier outreach", policy?.outreachEnabled ?? false],
                    ["followUpEnabled", "Follow-up reminders", policy?.followUpEnabled ?? false],
                    ["negotiationEnabled", "Negotiation", policy?.negotiationEnabled ?? false],
                    ["customerQuotingEnabled", "Customer quoting", policy?.customerQuotingEnabled ?? false],
                    ["purchasingEnabled", "Purchasing", policy?.purchasingEnabled ?? false],
                    ["resaleMode", "Resale mode", policy?.resaleMode ?? false],
                    ["allowSplitFulfilment", "Allow split fulfilment", policy?.allowSplitFulfilment ?? true],
                    ["allowSurplusPurchases", "Allow surplus purchases", policy?.allowSurplusPurchases ?? false],
                  ].map(([name, label, checked]) => (
                    <label key={name as string} className="flex items-center gap-2 rounded-lg border border-line px-3 py-2 text-sm text-ink">
                      <input type="checkbox" name={name as string} defaultChecked={checked as boolean} className="h-4 w-4" />
                      {label}
                    </label>
                  ))}
                  {[
                    ["maxItemsPerEnquiry", "Max lines per enquiry", policy?.maxItemsPerEnquiry ?? 50],
                    ["maxNegotiationRounds", "Max negotiation rounds", policy?.maxNegotiationRounds ?? 1],
                    ["maxOrdersPerSupplier", "Max orders per supplier", policy?.maxOrdersPerSupplier ?? 5],
                    ["planningDeadlineHours", "Planning window (hours)", policy?.planningDeadlineHours ?? 24],
                    ["quoteValidityDays", "Quote validity (days)", policy?.quoteValidityDays ?? 30],
                    ["markupPct", "Customer markup %", policy?.markupPct ?? 15],
                    ["marginFloorPct", "Margin floor %", policy?.marginFloorPct ?? 0],
                    ["maxOrderValueAed", "Max supplier order (AED)", policy?.maxOrderValueAed ?? ""],
                    ["maxEnquiryExposureAed", "Max enquiry exposure (AED)", policy?.maxEnquiryExposureAed ?? ""],
                  ].map(([name, label, value]) => (
                    <label key={name as string} className="text-xs text-soft">
                      {label}
                      <input
                        type="number"
                        step="any"
                        name={name as string}
                        defaultValue={String(value ?? "")}
                        className="mt-1 h-9 w-full rounded-lg border border-line bg-elevated px-2.5 text-sm text-ink"
                      />
                    </label>
                  ))}
                  <div className="sm:col-span-2 lg:col-span-3">
                    <button type="submit" className="rounded-lg bg-accent px-4 py-2 text-sm font-medium text-[color:rgb(var(--gold-ink))]">
                      Save policy (new version)
                    </button>
                    <p className="mt-2 text-[11px] text-muted">Saving creates a new policy version. Aggregate exposure and order limits are checked before any purchase order is created.</p>
                  </div>
                </form>
              </details>
            ) : null}
          </div>
        ) : null}

        {tab === "emails" ? (
          <div className="space-y-3">
            {suppliers.length === 0 ? (
              <p className="text-sm text-soft">No supplier threads exist yet.</p>
            ) : (
              suppliers.map((supplier) => {
                const open = openSupplierId === supplier.id;
                return (
                  <div key={supplier.id} className="overflow-hidden rounded-xl border border-line">
                    <button
                      type="button"
                      onClick={() => setOpenSupplierId(open ? null : supplier.id)}
                      className="flex w-full flex-col gap-2 bg-surface2 px-4 py-3 text-left sm:flex-row sm:items-center sm:justify-between"
                      aria-expanded={open}
                    >
                      <div>
                        <p className="text-sm font-semibold text-ink">{supplier.name}</p>
                        <p className="text-xs text-muted">{supplier.email} · {supplier.threadStatus.toLowerCase()}</p>
                      </div>
                      <div className="flex flex-wrap items-center gap-3 text-xs text-soft">
                        <span>{supplier.requestedCount} requested</span>
                        <span>{supplier.selectedCount} selected</span>
                        <span>Arrives {supplier.arrival ?? "—"}</span>
                        {canViewCosts ? <span className="font-medium text-ink">{money(supplier.total, currency)}</span> : null}
                      </div>
                    </button>
                    {open ? (
                      <div className="space-y-4 border-t border-line p-4">
                        <div>
                          <h4 className="text-xs font-semibold uppercase tracking-wider text-muted">Exact grouped thread</h4>
                          {supplier.messages.length === 0 ? (
                            <p className="mt-2 text-xs text-soft">No messages recorded for this supplier.</p>
                          ) : (
                            <ul className="mt-2 space-y-2">
                              {supplier.messages.map((message) => {
                                const expanded = openMessageId === message.id;
                                return (
                                  <li key={message.id} className="rounded-lg border border-line">
                                    <button
                                      type="button"
                                      onClick={() => setOpenMessageId(expanded ? null : message.id)}
                                      className="flex w-full flex-col gap-1 px-3 py-2 text-left sm:flex-row sm:items-center sm:justify-between"
                                      aria-expanded={expanded}
                                    >
                                      <span className="text-sm text-ink">
                                        <span className="font-medium">{KIND_LABELS[message.kind] ?? message.kind}</span> · {message.subject}
                                      </span>
                                      <span className="flex items-center gap-2 text-[11px] text-muted">
                                        <span>{dateTimeLabel(message.sentAt ?? message.createdAt)}</span>
                                        <Badge status={message.status} />
                                      </span>
                                    </button>
                                    {expanded ? (
                                      <div className="border-t border-line bg-elevated px-3 py-2.5">
                                        <p className="text-[11px] text-muted">To {message.recipient} · Round {message.round} · {message.targetPriceStated ? "Target price stated" : "No target price stated"}</p>
                                        {message.error ? <p className="mt-1 text-xs text-danger">{message.error}</p> : null}
                                        <pre className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap font-sans text-xs leading-5 text-soft">{message.body}</pre>
                                        {canManage && message.status === "UNCERTAIN" ? (
                                          <div className="mt-2 flex flex-wrap gap-2">
                                            {(["CONFIRMED_SENT", "CONFIRMED_NOT_SENT"] as const).map((resolution) => (
                                              <form key={resolution} action={reconcileArgusMessageAction}>
                                                <input type="hidden" name="messageId" value={message.id} />
                                                <input type="hidden" name="enquiryId" value={enquiryId} />
                                                <input type="hidden" name="returnTo" value={returnTo} />
                                                <input type="hidden" name="resolution" value={resolution} />
                                                <button type="submit" className="rounded-lg border border-line bg-elevated px-2 py-1 text-[11px] font-medium text-ink">
                                                  {resolution === "CONFIRMED_SENT" ? "Confirm it was sent" : "Confirm it was not sent"}
                                                </button>
                                              </form>
                                            ))}
                                          </div>
                                        ) : null}
                                        {canManage && message.status === "FAILED_SAFE" ? (
                                          <form action={retryArgusMessageAction} className="mt-2">
                                            <input type="hidden" name="messageId" value={message.id} />
                                            <input type="hidden" name="enquiryId" value={enquiryId} />
                                            <input type="hidden" name="returnTo" value={returnTo} />
                                            <button type="submit" className="rounded-lg border border-line bg-elevated px-2 py-1 text-[11px] font-medium text-ink">
                                              Retry safe failure
                                            </button>
                                          </form>
                                        ) : null}
                                      </div>
                                    ) : null}
                                  </li>
                                );
                              })}
                            </ul>
                          )}
                        </div>
                        <div>
                          <h4 className="text-xs font-semibold uppercase tracking-wider text-muted">Original and revised evidence</h4>
                          {supplier.evidence.length === 0 ? (
                            <p className="mt-2 text-xs text-soft">No offers recorded yet.</p>
                          ) : (
                            <div className="mt-2 overflow-x-auto">
                              <table className="w-full min-w-[560px] text-left text-xs">
                                <thead className="border-b border-line text-muted">
                                  <tr>
                                    <th className="py-1.5 pr-3 font-medium">Line</th>
                                    <th className="py-1.5 pr-3 font-medium">Ver</th>
                                    <th className="py-1.5 pr-3 font-medium">Response</th>
                                    {canViewCosts ? <th className="py-1.5 pr-3 text-right font-medium">Unit price</th> : null}
                                    <th className="py-1.5 pr-3 font-medium">Lead</th>
                                    <th className="py-1.5 pr-3 font-medium">Match</th>
                                    <th className="py-1.5 font-medium">Status / reason</th>
                                  </tr>
                                </thead>
                                <tbody>
                                  {supplier.evidence.map((entry) => (
                                    <tr key={entry.id} className="border-b border-line/60 align-top">
                                      <td className="py-1.5 pr-3 text-ink">{entry.lineNo}</td>
                                      <td className="py-1.5 pr-3 text-soft">v{entry.version}</td>
                                      <td className="py-1.5 pr-3 text-soft">{entry.responseStatus.toLowerCase()}</td>
                                      {canViewCosts ? (
                                        <td className="py-1.5 pr-3 text-right text-ink">
                                          {money(entry.unitPrice, entry.currency ?? currency)}
                                          <span className="block text-[10px] text-muted">{entry.priceBasis.replaceAll("_", " ").toLowerCase()}</span>
                                        </td>
                                      ) : null}
                                      <td className="py-1.5 pr-3 text-soft">{entry.leadTimeDays == null ? "—" : `${entry.leadTimeDays} day(s)`}</td>
                                      <td className="py-1.5 pr-3 text-soft">{entry.matchStatus.toLowerCase()}</td>
                                      <td className="py-1.5">
                                        {entry.eligible ? (
                                          <span className="font-medium text-ok">Eligible</span>
                                        ) : (
                                          <span className="text-danger">{entry.exclusionReason ?? "Excluded"}</span>
                                        )}
                                      </td>
                                    </tr>
                                  ))}
                                </tbody>
                              </table>
                            </div>
                          )}
                        </div>
                      </div>
                    ) : null}
                  </div>
                );
              })
            )}
          </div>
        ) : null}

        {tab === "costs" ? (
          <div className="space-y-4">
            <div className="flex flex-col gap-3 rounded-xl border border-line bg-surface2 p-4 sm:flex-row sm:items-center sm:justify-between">
              <div>
                <h3 className="text-sm font-semibold text-ink">Compare delivery options</h3>
                <p className="mt-0.5 text-xs text-soft">Viewing an option recalculates the display only. Nothing is sent or committed.</p>
                {canManage ? (
                  <form action={recomputeArgusAllocationAction} className="mt-2">
                    <input type="hidden" name="enquiryId" value={enquiryId} />
                    <input type="hidden" name="returnTo" value={returnTo} />
                    <button type="submit" className="rounded-lg border border-line bg-elevated px-2.5 py-1.5 text-xs font-medium text-ink hover:bg-elevated">
                      Recalculate recommended basket
                    </button>
                  </form>
                ) : null}
              </div>
              <div className="inline-flex rounded-full border border-line bg-elevated p-0.5" role="group" aria-label="Delivery option">
                {(["STANDARD", "FASTER"] as const).map((entry) => (
                  <button
                    key={entry}
                    type="button"
                    onClick={() => setOption(entry)}
                    aria-pressed={option === entry}
                    disabled={entry === "FASTER" && overview.fasterTotal == null}
                    className={`rounded-full px-3 py-1.5 text-xs font-medium disabled:opacity-40 ${
                      option === entry ? "bg-accent text-[color:rgb(var(--gold-ink))]" : "text-soft"
                    }`}
                  >
                    {entry === "STANDARD" ? `Standard · ${dateLabel(overview.deliveryDate)}` : `Faster · ${dateLabel(overview.fasterDeliveryDate)}`}
                  </button>
                ))}
              </div>
            </div>

            {canViewCosts ? (
              <div className="grid gap-3 sm:grid-cols-3">
                <div className="rounded-xl border border-line p-4">
                  <p className="text-[11px] uppercase tracking-wider text-muted">Selected option total</p>
                  <p className="mt-1 text-2xl font-semibold text-ink">{money(selectedTotal, currency)}</p>
                  <p className="mt-1 text-xs text-soft">Delivered total by {dateLabel(selectedDate)}</p>
                </div>
                <div className="rounded-xl border border-line p-4">
                  <p className="text-[11px] uppercase tracking-wider text-muted">Fastest vs recommended</p>
                  <p className="mt-1 text-2xl font-semibold text-ink">{money(overview.fasterIncremental, currency)}</p>
                  <p className="mt-1 text-xs text-soft">Difference between the fastest compliant and recommended delivered baskets</p>
                </div>
                <div className="rounded-xl border border-line p-4">
                  <p className="text-[11px] uppercase tracking-wider text-muted">First comparable</p>
                  <p className="mt-1 text-2xl font-semibold text-ink">{money(overview.firstComparableTotal, currency)}</p>
                  <p className="mt-1 text-xs text-soft">Same quantity, specification and scope</p>
                </div>
              </div>
            ) : (
              <div className="rounded-xl border border-line bg-surface2 p-4 text-sm text-soft">
                Cost details are restricted for your role. You can still review coverage and missing lines.
              </div>
            )}

            <div className="overflow-x-auto rounded-xl border border-line">
              <table className="w-full min-w-[720px] text-left text-xs">
                <thead className="bg-surface text-muted">
                  <tr>
                    <th className="px-3 py-2 font-medium">Line</th>
                    <th className="px-3 py-2 font-medium">Item</th>
                    <th className="px-3 py-2 text-right font-medium">Qty</th>
                    <th className="px-3 py-2 font-medium">Source</th>
                    <th className="px-3 py-2 font-medium">Arrival</th>
                    {canViewCosts ? <th className="px-3 py-2 text-right font-medium">Unit price</th> : null}
                    {canViewCosts ? <th className="px-3 py-2 text-right font-medium">Line total</th> : null}
                    <th className="px-3 py-2 font-medium">Status</th>
                  </tr>
                </thead>
                <tbody>
                  {selectedLines.map((line) => {
                    const faster = "fasterOption" in line ? (line.fasterOption as ArgusLineOption | undefined) : undefined;
                    const effectiveSupplier = faster?.supplierName ?? line.supplierName;
                    const effectiveUnit = faster?.unitPrice ?? line.unitPrice;
                    const effectiveTotal =
                      faster && line.quantity > 0 ? Math.round(faster.unitPrice * line.quantity * 100) / 100 : line.lineTotal;
                    const effectiveLead = faster?.leadDays ?? line.leadTimeDays;
                    const effectiveArrival = faster?.deliveryDate ?? line.deliveryDate;
                    return (
                      <tr key={line.lineNo} className="border-t border-line/70 align-top">
                        <td className="px-3 py-2 text-ink">{line.lineNo}</td>
                        <td className="max-w-[280px] px-3 py-2 text-soft">
                          <span className="block truncate text-ink" title={line.description}>{line.description}</span>
                          {line.reason && line.status !== "AWARDED" ? <span className="mt-0.5 block text-[11px] text-muted">{line.reason}</span> : null}
                        </td>
                        <td className="px-3 py-2 text-right text-ink">
                          {line.purchaseQty > 0 ? line.purchaseQty : line.quantity} {line.unit}
                          {line.stockQty > 0 ? <span className="block text-[10px] text-muted">{line.stockQty} stock</span> : null}
                        </td>
                        <td className="px-3 py-2 text-ink">
                          {effectiveSupplier ?? (line.status === "STOCK" ? "Stock" : "—")}
                          {faster ? <span className="block text-[10px] text-accent">Faster option</span> : null}
                        </td>
                        <td className="px-3 py-2 text-soft">
                          {effectiveLead == null ? "—" : `${effectiveLead} day(s)`}
                          <span className="block text-[10px] text-muted">{dateLabel(effectiveArrival)}</span>
                        </td>
                        {canViewCosts ? <td className="px-3 py-2 text-right text-ink">{money(effectiveUnit, currency)}</td> : null}
                        {canViewCosts ? <td className="px-3 py-2 text-right font-medium text-ink">{money(effectiveTotal, currency)}</td> : null}
                        <td className="px-3 py-2">
                          <Badge status={faster ? "FASTER_OPTION" : line.status} />
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            {canManage && lines.some((line) => line.offerStates.length > 0) ? (
              <div className="rounded-xl border border-line p-4">
                <h3 className="text-sm font-semibold text-ink">Use a different offer</h3>
                <p className="mt-0.5 text-xs text-soft">
                  Choosing an offer previews the recalculated basket, then saves a draft only after confirmation. No email is sent and no purchase is committed. Invalid, expired, off-spec, declined, and excluded offers cannot be selected.
                </p>
                <div className="mt-3 space-y-3">
                  {lines.map((line) =>
                    line.offerStates.length > 0 ? (
                      <details key={line.lineNo} className="rounded-lg border border-line p-3">
                        <summary className="cursor-pointer text-sm font-medium text-ink">Line {line.lineNo} · {line.description}</summary>
                        <div className="mt-2 overflow-x-auto">
                          <table className="w-full min-w-[720px] text-left text-[11px]">
                            <thead className="text-muted">
                              <tr>
                                <th className="py-1 pr-2 font-medium">Supplier</th>
                                <th className="py-1 pr-2 font-medium">Ver</th>
                                <th className="py-1 pr-2 text-right font-medium">Original rate</th>
                                <th className="py-1 pr-2 text-right font-medium">Latest verified rate</th>
                                <th className="py-1 pr-2 text-right font-medium">Qty available</th>
                                <th className="py-1 pr-2 font-medium">Expires</th>
                                <th className="py-1 pr-2 font-medium">Spec check</th>
                                <th className="py-1 pr-2 font-medium">Status</th>
                                <th className="py-1 font-medium">Source reply</th>
                              </tr>
                            </thead>
                            <tbody>
                              {line.offerStates.map((state) => (
                                <tr key={state.offerVersionId} className="border-t border-line/60 align-top">
                                  <td className="py-1.5 pr-2 text-ink">{state.supplierName}</td>
                                  <td className="py-1.5 pr-2 text-soft">v{state.version}</td>
                                  <td className="py-1.5 pr-2 text-right text-soft">
                                    {canViewCosts ? money(state.originalUnitPrice, state.currency ?? currency) : "Restricted"}
                                  </td>
                                  <td className="py-1.5 pr-2 text-right text-ink">
                                    {canViewCosts ? money(state.latestUnitPrice, state.currency ?? currency) : "Restricted"}
                                  </td>
                                  <td className="py-1.5 pr-2 text-right text-soft">
                                    {state.quantityAvailable == null ? "—" : state.quantityAvailable}
                                    {state.moq ? <span className="block text-[10px] text-muted">MOQ {state.moq}</span> : null}
                                  </td>
                                  <td className="py-1.5 pr-2 text-soft">{dateLabel(state.validityDate)}</td>
                                  <td className="py-1.5 pr-2 text-soft">{state.matchStatus.toLowerCase()}</td>
                                  <td className="py-1.5 pr-2">
                                    <span className={state.eligible ? "font-medium text-ok" : "text-danger"}>
                                      {state.status.replaceAll("_", " ")}
                                    </span>
                                    {state.reason ? <span className="block text-[10px] text-muted">{state.reason}</span> : null}
                                  </td>
                                  <td className="py-1.5">
                                    {state.sourceReplyId ? (
                                      <span className="text-soft" data-source-reply={state.sourceReplyId}>
                                        Reply {state.sourceReplyId.slice(0, 8)}
                                      </span>
                                    ) : (
                                      <span className="text-muted">—</span>
                                    )}
                                    {state.eligible && canManage ? (
                                      <form action={selectArgusOfferAction} className="mt-1">
                                        <input type="hidden" name="enquiryId" value={enquiryId} />
                                        <input type="hidden" name="offerVersionId" value={state.offerVersionId} />
                                        <input type="hidden" name="returnTo" value={returnTo} />
                                        <button type="submit" className="rounded-lg border border-line bg-elevated px-2.5 py-1.5 text-xs font-medium text-ink hover:bg-elevated">
                                          Use this offer
                                        </button>
                                      </form>
                                    ) : null}
                                  </td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      </details>
                    ) : null,
                  )}
                </div>
              </div>
            ) : null}

            {excludedAlternatives.length > 0 ? (
              <div className="rounded-xl border border-line p-4">
                <h3 className="text-sm font-semibold text-ink">Excluded alternatives</h3>
                <ul className="mt-2 space-y-1.5 text-xs">
                  {excludedAlternatives.slice(0, 40).map((entry, index) => (
                    <li key={`${entry.supplierName}-${entry.lineNo ?? "plan"}-${index}`} className="flex flex-col gap-0.5 border-b border-line/60 pb-1.5 sm:flex-row sm:justify-between sm:gap-3">
                      <span className="font-medium text-ink">
                        {entry.lineNo ? `Line ${entry.lineNo} · ` : ""}
                        {entry.supplierName}
                      </span>
                      <span className="text-soft sm:text-right">{entry.reason}</span>
                    </li>
                  ))}
                </ul>
                {excludedAlternatives.length > 40 ? (
                  <p className="mt-2 text-[11px] text-muted">Showing 40 of {excludedAlternatives.length} exclusions. All are stored in the allocation plan evidence.</p>
                ) : null}
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
    </section>
  );
}
