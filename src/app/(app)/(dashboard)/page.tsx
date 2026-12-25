import { procurementWorkListScope } from "@/lib/enquiries/procurementListScope";
import Link from "next/link";
import { attachmentIntegrityTitle } from "@/lib/workflow/attachmentIntegrityDiagnostic";
import { ArrowRight, ArrowUpRight, BadgeCheck, Inbox, Plus, Sparkles } from "lucide-react";
import { Badge, Card, EmptyState } from "@/components/ui";
import { requireUser } from "@/lib/auth";
import { db } from "@/lib/db";
import { timeAgo } from "@/lib/format";
import {
  activeEnquiryRows,
  attentionRows,
  buildBusinessOverview,
  recentActivityRows,
} from "@/lib/commercial/overview";

export const dynamic = "force-dynamic";

function money(currency: string, value: number | null): string {
  if (value == null) return "—";
  return `${currency} ${value.toLocaleString("en-GB", { minimumFractionDigits: 0, maximumFractionDigits: 0 })}`;
}

export default async function OverviewPage() {
  const user = await requireUser();
  const tz = user.organizationTimezone;
  const [overview, enquiries, activity] = await Promise.all([
    buildBusinessOverview(),
    activeEnquiryRows(6),
    recentActivityRows(5),
  ]);
  const attention = await attentionRows(overview);
  const today = new Date().toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long", timeZone: tz });
  const firstName = user.name?.split(" ")[0] ?? "";
  const dayStart = new Date();
  dayStart.setUTCHours(0, 0, 0, 0);
  const [
    enquiriesToday,
    demandsToday,
    rfqsSentToday,
    repliesToday,
    revisedQuotesToday,
    pendingQuotationApprovals,
    pendingPurchaseApprovals,
    pendingExceptions,
    reductionAggregate,
  ] = await Promise.all([
    db.enquiry.count({ where: { createdAt: { gte: dayStart }, ...procurementWorkListScope } }),
    db.sourcingDemand.findMany({ where: { createdAt: { gte: dayStart } }, select: { canonicalKey: true } }),
    db.sourcingBatch.count({ where: { sentAt: { gte: dayStart }, status: { in: ["SENT", "RESPONDING", "CLOSED"] } } }),
    db.sourcingMessage.count({ where: { kind: "REPLY", receivedAt: { gte: dayStart } } }),
    db.sourcingOfferVersion.count({ where: { version: { gt: 1 }, receivedAt: { gte: dayStart } } }),
    db.approval.count({ where: { status: "PENDING", type: "CUSTOMER_QUOTATION" } }),
    db.approval.count({ where: { status: "PENDING", type: "SUPPLIER_PO" } }),
    db.approval.count({ where: { status: "PENDING", type: { notIn: ["CUSTOMER_QUOTATION", "SUPPLIER_PO", "CUSTOMER_INVOICE"] } } }),
    db.sourcingAllocationPlan.aggregate({ _sum: { quotedReduction: true }, where: { createdAt: { gte: dayStart } } }),
  ]);
  const uniqueProductsToday = new Set(demandsToday.map((demand) => demand.canonicalKey)).size;
  const quotedReductionsToday = Number(reductionAggregate._sum?.quotedReduction ?? 0);
  const dailySummary = [
    { label: "Customer enquiries", value: String(enquiriesToday), href: "/enquiries" },
    { label: "Unique products", value: String(uniqueProductsToday), href: "/sourcing" },
    { label: "Supplier RFQs sent", value: String(rfqsSentToday), href: "/suppliers/outreach" },
    { label: "Supplier replies", value: String(repliesToday), href: "/suppliers/replies" },
    { label: "Negotiations revised", value: String(revisedQuotesToday), href: "/suppliers/negotiations" },
    { label: "Quoted reductions", value: money(overview.currency, quotedReductionsToday), href: "/sourcing" },
    { label: "Expected gross profit", value: overview.hasData.quoted ? money(overview.currency, overview.expectedGrossProfit) : "—", href: "/enquiries?filter=quoted" },
    { label: "Quotations awaiting approval", value: String(pendingQuotationApprovals), href: "/approvals" },
    { label: "Purchases awaiting approval", value: String(pendingPurchaseApprovals), href: "/approvals" },
    { label: "Genuine exceptions", value: String(pendingExceptions), href: "/approvals" },
  ];

  const hasAny = overview.hasData.quoted || overview.hasData.confirmed || enquiries.length > 0;

  return (
    <div className="space-y-6">
      <header className="flex flex-flex-wrap items-end justify-between gap-3">
        <div>
          <p className="argus-eyebrow">Business overview</p>
          <h1 className="argus-serif mt-1 text-3xl text-ink sm:text-[34px]">Good day{firstName ? `, ${firstName}` : ""}.</h1>
          <p className="mt-1 text-sm text-soft">{today} · {overview.activeEnquiryCount} active enquir{overview.activeEnquiryCount === 1 ? "y" : "ies"}</p>
        </div>
        <Link
          href="/enquiries/new"
          className="inline-flex h-9 items-center gap-2 rounded-control bg-accent px-3.5 text-sm font-semibold text-[color:rgb(var(--gold-ink))] transition-opacity hover:opacity-90"
        >
          <Plus size={15} aria-hidden /> New enquiry
        </Link>
      </header>

      {/* Daily business summary */}
      <section aria-label="Today at a glance" className="argus-card overflow-hidden">
        <div className="border-b border-line px-5 py-3 sm:px-6">
          <h2 className="text-sm font-semibold text-ink">Today at a glance</h2>
          <p className="mt-0.5 text-xs text-muted">Daily business summary in plain terms.</p>
        </div>
        <dl className="grid grid-cols-2 gap-px bg-line sm:grid-cols-3 lg:grid-cols-5">
          {dailySummary.map((entry) => (
            <Link key={entry.label} href={entry.href} className="bg-surface px-4 py-3 transition-colors hover:bg-elevated/60 sm:px-5">
              <dt className="text-[11px] text-muted">{entry.label}</dt>
              <dd className="argus-metric-value mt-1 text-lg text-ink">{entry.value}</dd>
            </Link>
          ))}
        </dl>
      </section>

      {/* Commercial summary */}
      <section aria-label="Commercial summary" className="argus-card overflow-hidden">
        <div className="grid gap-6 p-5 sm:p-6 lg:grid-cols-[1.15fr_1.85fr]">
          <div className="min-w-0">
            <p className="text-xs font-medium text-muted">Expected gross profit</p>
            <p className="argus-metric-value mt-2 text-4xl text-ink sm:text-5xl">
              {overview.hasData.quoted ? money(overview.currency, overview.expectedGrossProfit) : "—"}
            </p>
            <p className="mt-2 text-xs text-soft">
              {overview.hasData.quoted
                ? overview.currencyComplete
                  ? "Open customer quotations, after expected purchase cost."
                  : "Quotations use more than one currency; totals are shown separately below."
                : "No open quotations yet. Expected profit appears when Argus prices a real enquiry."}
            </p>
          </div>
          <dl className="grid grid-cols-1 gap-4 sm:grid-cols-3">
            <Link href="/enquiries?filter=quoted" className="group rounded-control border border-line/70 bg-surface2/60 p-4 transition-colors hover:border-accent/40" style={{ backgroundColor: "rgb(var(--surface-2))" }}>
              <dt className="text-xs text-muted">Sales quoted</dt>
              <dd className="argus-metric-value mt-1.5 text-xl text-ink group-hover:text-accent">
                {overview.hasData.quoted ? money(overview.currency, overview.quotedRevenue) : "—"}
              </dd>
              <dd className="mt-1 text-[11px] text-muted">Latest quotation per enquiry</dd>
            </Link>
            <Link href="/orders" className="group rounded-control border border-line/70 p-4 transition-colors hover:border-accent/40" style={{ backgroundColor: "rgb(var(--surface-2))" }}>
              <dt className="text-xs text-muted">Order value</dt>
              <dd className="argus-metric-value mt-1.5 text-xl text-ink group-hover:text-accent">
                {overview.hasData.confirmed ? money(overview.currency, overview.confirmedOrderValue) : "—"}
              </dd>
              <dd className="mt-1 text-[11px] text-muted">
                {overview.hasData.confirmed
                  ? overview.estimatedOrderProfit == null
                    ? "Estimated order profit unavailable: placed PO costs are incomplete"
                    : `Estimated order profit ${money(overview.currency, overview.estimatedOrderProfit)}`
                  : "Confirmed sales appear here"}
              </dd>
            </Link>
            <Link href="/enquiries?filter=negotiating" className="group rounded-control border border-line/70 p-4 transition-colors hover:border-accent/40" style={{ backgroundColor: "rgb(var(--surface-2))" }}>
              <dt className="text-xs text-muted">Negotiated reductions</dt>
              <dd className="argus-metric-value mt-1.5 text-xl text-ok group-hover:opacity-90">
                {overview.hasData.reductions ? money(overview.currency, overview.quotedReduction) : "—"}
              </dd>
              <dd className="mt-1 text-[11px] text-muted">
                {overview.hasData.reductions
                  ? `Realised savings ${money(overview.currency, overview.realisedSavings)}`
                  : "Savings appear after supplier negotiation"}
              </dd>
            </Link>
          </dl>
        </div>
      </section>

      {!hasAny ? (
        <Card>
          <EmptyState
            icon={<Sparkles size={20} aria-hidden />}
            title="Forward an enquiry and let Argus handle the commercial work"
            description="Send a customer request by email or add one here. Argus checks stock, finds suppliers, negotiates prices and prepares documents for your approval."
            action={
              <Link href="/enquiries/new" className="inline-flex h-9 items-center gap-2 rounded-control bg-accent px-3.5 text-sm font-semibold text-[color:rgb(var(--gold-ink))]">
                <Plus size={15} aria-hidden /> New enquiry
              </Link>
            }
          />
        </Card>
      ) : null}

      {/* Active enquiries */}
      <section aria-labelledby="active-enquiries-heading">
        <div className="mb-3 flex items-center justify-between gap-3">
          <h2 id="active-enquiries-heading" className="argus-serif text-xl text-ink">Active enquiries</h2>
          <Link href="/enquiries" className="inline-flex items-center gap-1 text-xs font-medium text-accent hover:underline">
            View all <ArrowUpRight size={13} aria-hidden />
          </Link>
        </div>
        <Card>
          {enquiries.length === 0 ? (
            <EmptyState
              icon={<Inbox size={20} aria-hidden />}
              title="No active enquiries"
              description="New customer requests appear here with their value, stage and delivery deadline."
            />
          ) : (
            <div className="scroll-x">
              <table className="w-full border-collapse text-sm" style={{ minWidth: 720 }}>
                <thead>
                  <tr className="text-left text-[11px] uppercase tracking-wide text-muted">
                    <th scope="col" className="px-4 py-2.5 font-medium">Customer</th>
                    <th scope="col" className="px-4 py-2.5 font-medium">Products</th>
                    <th scope="col" className="px-4 py-2.5 text-right font-medium">Value</th>
                    <th scope="col" className="px-4 py-2.5 font-medium">Status</th>
                    <th scope="col" className="px-4 py-2.5 text-right font-medium">Due</th>
                    <th scope="col" className="w-8 px-2 py-2.5" aria-label="Open" />
                  </tr>
                </thead>
                <tbody>
                  {enquiries.map((enquiry) => (
                    <tr key={enquiry.id} className="border-t border-line/70 transition-colors hover:bg-elevated/40">
                      <td className="px-4 py-3">
                        <Link href={`/enquiries/${enquiry.id}`} className="font-medium text-ink hover:text-accent">
                          {enquiry.customer}
                        </Link>
                        <span className="mt-0.5 block font-mono text-[11px] text-muted">{enquiry.publicRef}</span>
                      </td>
                      <td className="max-w-[18rem] px-4 py-3 text-xs text-soft">
                        <span className="block truncate">{enquiry.productSummary}</span>
                        <span className="text-[11px] text-muted">{enquiry.itemCount} item{enquiry.itemCount === 1 ? "" : "s"}</span>
                      </td>
                      <td className="argus-money px-4 py-3 text-right text-ink">
                        {enquiry.value == null ? "—" : money(enquiry.currency, enquiry.value)}
                      </td>
                      <td className="px-4 py-3">
                        <Badge tone={enquiry.stageLabel === attachmentIntegrityTitle || enquiry.stageLabel === "Needs attention" ? "warn" : enquiry.stage === "QUOTED" ? "ok" : "neutral"} dot>
                          {enquiry.stageLabel}
                        </Badge>
                      </td>
                      <td className="argus-money px-4 py-3 text-right text-xs text-soft">{enquiry.dueLabel}</td>
                      <td className="px-3 py-3 text-right">
                        <Link href={`/enquiries/${enquiry.id}`} aria-label={`Open ${enquiry.publicRef}`} className="text-muted hover:text-accent">
                          <ArrowRight size={15} aria-hidden />
                        </Link>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      </section>

      <div className="grid gap-6 lg:grid-cols-[1.15fr_0.85fr]">
        {/* Recent activity */}
        <section aria-labelledby="activity-heading">
          <div className="mb-3 flex items-center justify-between gap-3">
            <h2 id="activity-heading" className="argus-serif text-xl text-ink">Recent activity</h2>
            <Link href="/activity" className="inline-flex items-center gap-1 text-xs font-medium text-accent hover:underline">
              History <ArrowUpRight size={13} aria-hidden />
            </Link>
          </div>
          <Card>
            {activity.length === 0 ? (
              <EmptyState
                icon={<BadgeCheck size={20} aria-hidden />}
                title="Nothing yet"
                description="Negotiations, quotations and order events will appear here as Argus works."
              />
            ) : (
              <ul className="divide-y divide-line/70">
                {activity.map((event) => (
                  <li key={event.id}>
                    <Link href={event.href} className="group flex items-start justify-between gap-3 px-4 py-3">
                      <span className="min-w-0">
                        <span className="block text-sm text-ink group-hover:text-accent">{event.text}</span>
                        <span className="mt-0.5 block truncate text-xs text-muted">{event.detail}</span>
                      </span>
                      <span className="shrink-0 text-[11px] text-muted">{timeAgo(event.at, tz)}</span>
                    </Link>
                  </li>
                ))}
              </ul>
            )}
          </Card>
        </section>

        {/* Needs attention */}
        <section aria-labelledby="attention-heading">
          <div className="mb-3 flex items-center justify-between gap-3">
            <h2 id="attention-heading" className="argus-serif text-xl text-ink">Needs attention</h2>
          </div>
          <Card>
            {attention.length === 0 ? (
              <div className="flex items-center gap-3 px-4 py-5 text-sm text-soft">
                <span className="grid h-8 w-8 place-items-center rounded-full border border-ok/30 bg-ok/10 text-ok">
                  <BadgeCheck size={16} aria-hidden />
                </span>
                Nothing needs your attention. Argus is handling routine work.
              </div>
            ) : (
              <ul className="divide-y divide-line/70">
                {attention.map((row) => (
                  <li key={row.label}>
                    <Link href={row.href} className="group flex items-center justify-between gap-3 px-4 py-3">
                      <span className="flex min-w-0 items-center gap-3">
                        <span className={`grid h-7 min-w-7 place-items-center rounded-full px-1.5 text-xs font-semibold tabular ${row.tone === "danger" ? "bg-danger/15 text-danger" : row.tone === "warn" ? "bg-warn/15 text-warn" : "bg-elevated text-soft"}`}>
                          {row.count}
                        </span>
                        <span className="min-w-0">
                          <span className="block truncate text-sm text-ink group-hover:text-accent">{row.label}</span>
                          <span className="block" />
                        </span>
                      </span>
                      <ArrowRight size={14} className="shrink-0 text-muted group-hover:text-accent" aria-hidden />
                    </Link>
                  </li>
                ))}
              </ul>
            )}
          </Card>
        </section>
      </div>

      {/* Ask Argus prompt */}
      <section className="argus-card flex flex-wrap items-center justify-between gap-4 px-5 py-4">
        <div className="min-w-0">
          <p className="text-sm font-medium text-ink">Have a commercial question?</p>
          <p className="mt-0.5 text-xs text-muted">Ask Argus using your real records — pricing, supplier choice, savings or delivery risk.</p>
        </div>
        <Link
          href="/assistant?embedded=1&readOnly=1&scopePath=%2F"
          className="inline-flex h-9 shrink-0 items-center gap-2 rounded-control border border-accent/30 bg-accent/10 px-3.5 text-sm font-medium text-accent transition-colors hover:bg-accent/15"
        >
          <Sparkles size={15} aria-hidden /> Ask Argus
        </Link>
      </section>
    </div>
  );
}
