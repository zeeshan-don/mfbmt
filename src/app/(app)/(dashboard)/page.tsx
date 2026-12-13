import Link from "next/link";
import { ArrowDown, ArrowRight, ArrowUpRight, BadgeCheck, ClipboardList, Inbox, Plus, Radar, Send, ShieldAlert } from "lucide-react";
import { dismissAllWorkItemsAction, dismissWorkItemAction } from "@/app/actions/workQueue";
import { Badge, Card, EmptyState, statusTone } from "@/components/ui";
import { WorkerRunTimer } from "@/components/worker-run-timer";
import { canViewPlatformCosts, requireUser } from "@/lib/auth";
import { ENQUIRY_STATUS_LABELS, label } from "@/lib/constants";
import { db } from "@/lib/db";
import { timeAgo, truncate } from "@/lib/format";
import { parseJson } from "@/lib/json";
import { aiBudgetStatus, getOrgLimits } from "@/lib/limits";
import { ownerDashboardSummary } from "@/lib/orders/dashboard";
import { getMonthlyUsage } from "@/lib/usage";
import { queueStats, workerSchedule } from "@/lib/workflow/jobs";
import { getOwnerWorkQueue } from "@/lib/workflow/ownerWorkQueue";

export const dynamic = "force-dynamic";

export default async function OverviewPage() {
  const user = await requireUser();
  const owner = user.role === "OWNER";
  const platformAdmin = canViewPlatformCosts(user);
  const tz = user.organizationTimezone;
  const organizationId = user.organizationId;
  const rfqWhere = { status: "SENT", kind: "RFQ", enquiryItem: { enquiry: { archivedAt: null } } };

  const ownerWork = owner ? Promise.all([
    getOwnerWorkQueue({ limit: 12, timeZone: tz, userId: user.id }),
    ownerDashboardSummary(),
    db.decisionPackage.count({ where: { organizationId, status: "PENDING", enquiry: { archivedAt: null } } }),
    db.commercialFinding.count({ where: { organizationId, status: "OPEN", comparison: { enquiry: { archivedAt: null } } } }),
    db.decisionPackage.findMany({
      where: { organizationId, status: "PENDING", enquiry: { archivedAt: null } },
      orderBy: { createdAt: "asc" },
      take: 5,
      select: { id: true, enquiryId: true, createdAt: true, enquiry: { select: { publicRef: true, customerName: true } } },
    }),
  ]) : Promise.resolve(null);

  const staffWork = owner ? Promise.resolve(null) : Promise.all([
    db.enquiry.count({ where: { status: "NEEDS_REVIEW" } }),
    db.enquiryItem.count({ where: { reviewStatus: "NEEDS_CLARIFICATION" } }),
    db.supplierQuote.count({ where: { status: "RESPONDED" } }),
    db.enquiryItem.count({ where: { sourcingStatus: { in: ["NOT_STARTED", "QUEUED", "SEARCHING", "NO_RESULTS"] }, quantityToSource: { gt: 0 } } }),
    db.supplierQuote.count({ where: { ...rfqWhere, sentAt: { lt: new Date(Date.now() - 3 * 86_400_000) } } }),
    db.approval.count({ where: { status: "PENDING", type: "SOURCING" } }),
    db.approval.count({ where: { status: "PENDING", type: "CUSTOMER_QUOTATION" } }),
  ]);

  const [ownerData, staffData, usage, unanswered, recentEnquiries, research, worker, system] = await Promise.all([
    ownerWork,
    staffWork,
    getMonthlyUsage(),
    db.supplierQuote.count({ where: rfqWhere }),
    db.enquiry.findMany({
      where: { archivedAt: null },
      orderBy: { createdAt: "desc" },
      take: 6,
      select: {
        id: true,
        publicRef: true,
        customerName: true,
        customerPhone: true,
        createdAt: true,
        channel: true,
        status: true,
        isDemo: true,
        Message: { select: { receivedAt: true } },
        _count: { select: { items: true } },
      },
    }),
    db.searchSession.findMany({
      orderBy: { startedAt: "desc" },
      take: 5,
      include: { enquiryItem: { select: { description: true, enquiryId: true } } },
    }),
    workerSchedule(),
    platformAdmin ? Promise.all([queueStats(), getOrgLimits().then(aiBudgetStatus)]) : Promise.resolve(null),
  ]);

  const ownerQueue = ownerData?.[0];
  const commercial = ownerData?.[1];
  const ready = ownerData?.[4] ?? [];
  const attention = staffData ? [
    { count: staffData[0], title: "Enquiries need review", href: "/enquiries?status=NEEDS_REVIEW" },
    { count: staffData[1], title: "Line items need details", href: "/enquiries?filter=clarify" },
    { count: staffData[2], title: "Supplier quotations received", href: "/suppliers/replies" },
    { count: staffData[3], title: "Line items need sourcing", href: "/sourcing" },
    { count: staffData[4], title: "Supplier replies overdue", href: "/sourcing?tab=responses" },
    { count: staffData[5], title: "Sourcing results awaiting approval", href: "/approvals" },
    { count: staffData[6], title: "Customer quotations awaiting approval", href: "/approvals" },
  ].filter((item) => item.count > 0) : [];
  const metrics = [
    ...(ownerData ? [
      { title: "Pending decisions", value: ownerData[2], note: "Awaiting owner review", href: "/reporting", icon: ClipboardList },
      { title: "Open findings", value: ownerData[3], note: "Commercial exceptions", href: "/anti-commission", icon: ShieldAlert },
    ] : [
      { title: "Enquiries to review", value: staffData?.[0] ?? 0, note: "Need intake review", href: "/enquiries?status=NEEDS_REVIEW", icon: ClipboardList },
      { title: "Quotations received", value: staffData?.[2] ?? 0, note: "Responded supplier requests", href: "/suppliers/replies", icon: BadgeCheck },
    ]),
    { title: "Monthly enquiries", value: usage.enquiriesReceived, note: "Received this month", href: "/enquiries", icon: Inbox },
    { title: "RFQs awaiting replies", value: unanswered, note: "Sent to suppliers", href: owner ? "/suppliers/outreach" : "/suppliers/replies", icon: Send },
  ];
  const today = new Date().toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long", timeZone: tz });

  return (
    <div className="argus-overview">
      <header className="argus-hero">
        <div className="argus-hero-art" aria-hidden><span /><span /><span /><i /></div>
        <div>
          <p className="argus-hero-date">{today}</p>
          <h1 className="argus-display">Procurement overview</h1>
          <p className="argus-hero-copy">{owner ? "Review supplier offers, resolve exceptions, and make purchase decisions with the evidence in view." : "Track enquiries, supplier requests, and the work that needs your attention."}</p>
          <div className="argus-hero-actions">
            {owner ? <a href="#ready-for-decision" className="argus-hero-action argus-hero-action-main"><ArrowDown size={15} aria-hidden /> Review decisions</a> : null}
            <Link href="/enquiries/new" className={"argus-hero-action " + (owner ? "argus-hero-action-secondary" : "argus-hero-action-main")}><Plus size={16} aria-hidden /> New enquiry</Link>
          </div>
        </div>
      </header>

      <dl className="argus-metrics" aria-label="Procurement metrics">
        {metrics.map(({ title, value, note, href, icon: Icon }) => (
          <div key={title} className="argus-metric argus-metric-linked min-w-0">
            <dt className="argus-metric-title"><Link href={href}>{title}</Link><Icon size={15} strokeWidth={1.7} aria-hidden /></dt>
            <dd className="argus-metric-value">{value.toLocaleString("en-GB")}</dd>
            <dd className="argus-metric-detail">{note}</dd>
          </div>
        ))}
      </dl>

      <div className="argus-columns">
        {ownerQueue ? (
          <section aria-labelledby="next-actions-heading">
            <div className="argus-section-heading">
              <h2 id="next-actions-heading" className="argus-display">Your next actions</h2>
              {ownerQueue.items.length > 0 ? (
                <form action={dismissAllWorkItemsAction}>
                  <button type="submit" className="argus-section-link text-muted hover:text-danger" title="Remove all next actions from this list">Remove all</button>
                </form>
              ) : null}
            </div>
            <Card>
              {ownerQueue.items.length ? (
                <>
                  <ul className="divide-y divide-line">
                    {ownerQueue.items.map((item) => (
                      <li key={item.id} className="argus-queue-row">
                        <div className="min-w-0">
                          <p className="argus-record-title">{item.title}</p>
                          <p className="argus-record-meta">{item.detail}</p>
                          <div className="mt-2.5">
                            <Badge tone={item.priority === "urgent" ? "danger" : item.priority === "high" ? "warn" : "neutral"} dot>
                              {item.priority === "urgent" ? "Urgent" : item.priority === "high" ? "Needs attention" : "Ready"}
                            </Badge>
                          </div>
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                          <Link href={item.href} className="argus-queue-action">{item.action}<ArrowRight size={13} aria-hidden /></Link>
                          <form action={dismissWorkItemAction}>
                            <input type="hidden" name="itemKey" value={item.id} />
                            <button type="submit" className="rounded px-1 py-2 text-[11px] font-semibold text-muted hover:text-danger" title="Remove this notification" aria-label="Remove this notification">Remove</button>
                          </form>
                        </div>
                      </li>
                    ))}
                  </ul>
                  <p className="argus-queue-footer">Showing {ownerQueue.items.length} of {ownerQueue.total} active deal{ownerQueue.total === 1 ? "" : "s"}. One action per deal.</p>
                </>
              ) : <EmptyState icon={<BadgeCheck size={20} aria-hidden />} title="You're up to date" description="New enquiries, supplier replies, and order issues will appear here as they need attention." />}
            </Card>
          </section>
        ) : (
          <section aria-labelledby="attention-heading">
            <div className="argus-section-heading"><h2 id="attention-heading" className="argus-display">Needs your attention</h2></div>
            <Card>
              {attention.length ? (
                <ul className="argus-record-list">
                  {attention.map((item) => (
                    <li key={item.title}>
                      <Link href={item.href} className="flex min-w-0 items-center gap-3">
                        <span className="grid h-8 w-8 shrink-0 place-items-center rounded-control bg-accent/10 text-xs font-bold text-accent tabular">{item.count}</span>
                        <span className="argus-record-title flex-1">{item.title}</span><ArrowRight size={15} className="shrink-0 text-accent" aria-hidden />
                      </Link>
                    </li>
                  ))}
                </ul>
              ) : <EmptyState icon={<BadgeCheck size={20} aria-hidden />} title="Nothing is waiting for you" description="New enquiries and sourcing results will appear here as they arrive." />}
            </Card>
          </section>
        )}

        <div className="min-w-0 space-y-6">
          {owner ? (
            <section id="ready-for-decision" aria-labelledby="decisions-heading" className="scroll-mt-24">
              <div className="argus-section-heading">
                <h2 id="decisions-heading" className="argus-display">Ready for decision</h2>
                <Link href="/reporting" className="argus-section-link">Reporting <ArrowUpRight size={14} aria-hidden /></Link>
              </div>
              <Card>
                {ready.length ? (
                  <ul className="argus-record-list">
                    {ready.map((entry) => (
                      <li key={entry.id}>
                        <Link href={"/enquiries/" + entry.enquiryId + "#procurement-review"} className="group flex items-center justify-between gap-3">
                          <span className="min-w-0">
                            <span className="argus-record-title block group-hover:text-accent">{entry.enquiry.customerName || entry.enquiry.publicRef}</span>
                            <span className="argus-record-meta block">{entry.enquiry.publicRef} · {timeAgo(entry.createdAt, tz)}</span>
                          </span>
                          <ArrowUpRight size={16} className="shrink-0 text-accent" aria-hidden />
                        </Link>
                      </li>
                    ))}
                  </ul>
                ) : <EmptyState icon={<ClipboardList size={20} aria-hidden />} title="No decisions waiting" description="Completed price comparisons appear here when they are ready for review." />}
              </Card>
            </section>
          ) : null}

          <section aria-labelledby="research-heading">
            <div className="argus-section-heading">
              <h2 id="research-heading" className="argus-display">Sourcing activity</h2>
              <Link href="/sourcing" className="argus-section-link">Sourcing <ArrowUpRight size={14} aria-hidden /></Link>
            </div>
            <Card>
              {research.length ? (
                <ul className="argus-record-list">
                  {research.map((session) => {
                    const summary = parseJson<{ suppliers?: number; results?: number }>(session.summaryJson, {});
                    return (
                      <li key={session.id}>
                        <div className="flex flex-wrap items-start justify-between gap-2">
                          <Link href={"/enquiries/" + session.enquiryItem.enquiryId} className="argus-record-title">{truncate(session.enquiryItem.description, 65)}</Link>
                          <Badge tone={statusTone(session.status)}>{session.status.toLowerCase().replaceAll("_", " ")}</Badge>
                        </div>
                        <p className="argus-record-meta">{summary.suppliers ?? 0} suppliers · {summary.results ?? 0} results · {timeAgo(session.startedAt, tz)}</p>
                      </li>
                    );
                  })}
                </ul>
              ) : <EmptyState icon={<Radar size={20} aria-hidden />} title="No supplier searches yet" description="Supplier searches will appear here once sourcing begins." />}
            </Card>
          </section>
        </div>
      </div>

      <section aria-labelledby="recent-enquiries-heading">
        <div className="argus-section-heading">
          <h2 id="recent-enquiries-heading" className="argus-display">Recent enquiries</h2>
          <Link href="/enquiries" className="argus-section-link">All enquiries <ArrowUpRight size={14} aria-hidden /></Link>
        </div>
        <Card>
          {recentEnquiries.length ? (
            <ul className="argus-record-list">
              {recentEnquiries.map((enquiry) => (
                <li key={enquiry.id}>
                  <Link href={"/enquiries/" + enquiry.id} className="group flex flex-wrap items-center justify-between gap-x-5 gap-y-2">
                    <span className="min-w-0 flex-1 basis-36">
                      <span className="argus-record-title block group-hover:text-accent">{enquiry.customerName || enquiry.customerPhone || enquiry.publicRef}</span>
                      <span className="argus-record-meta block">{enquiry.publicRef}{enquiry.isDemo ? " · Sample" : ""} · {enquiry.channel.toLowerCase()}</span>
                    </span>
                    <span className="hidden text-xs font-semibold text-muted sm:inline">{enquiry._count.items} items · {timeAgo(enquiry.Message?.receivedAt ?? enquiry.createdAt, tz)}</span>
                    <Badge tone={statusTone(enquiry.status)} dot>{label(ENQUIRY_STATUS_LABELS, enquiry.status)}</Badge>
                    <ArrowUpRight size={15} className="shrink-0 text-accent" aria-hidden />
                  </Link>
                </li>
              ))}
            </ul>
          ) : <EmptyState icon={<Inbox size={20} aria-hidden />} title="No enquiries yet" description="Add a request manually or receive one from a connected channel." />}
        </Card>
      </section>

      {commercial ? (
        <section aria-labelledby="operations-heading">
          <div className="argus-section-heading">
            <h2 id="operations-heading" className="argus-display">Commercial operations</h2>
            <Link href="/orders" className="argus-section-link">Sales orders <ArrowUpRight size={14} aria-hidden /></Link>
          </div>
          <dl className="argus-metrics">
            {[
              { title: "Confirmed order value", amounts: commercial.money.confirmedOrderValue, note: commercial.overview.openSalesOrders + " open sales orders" },
              { title: "Customer receivables", amounts: commercial.money.receivables, note: commercial.overview.settledDeals + " settled deals" },
              { title: "Supplier payables", amounts: commercial.money.payables, note: commercial.overview.openSupplierPos + " supplier POs open" },
            ].map(({ title, amounts, note }) => (
              <div key={title} className="argus-metric">
                <dt className="argus-metric-title">{title}</dt>
                {amounts.length ? amounts.map(({ currency, amount }) => <dd key={currency} className="break-words text-lg font-extrabold tabular">{currency} {amount}</dd>) : <dd className="text-sm text-muted">None outstanding</dd>}
                <dd className="argus-metric-detail">{note}</dd>
              </div>
            ))}
            <div className="argus-metric">
              <dt className="argus-metric-title">Order flow</dt>
              <dd className="text-sm font-bold">{commercial.overview.ordersInProcurement} in procurement · {commercial.overview.ordersInFulfilment} in fulfilment</dd>
              <dd className="argus-metric-detail">{commercial.overview.quotationsOutstanding} quotations outstanding</dd>
            </div>
          </dl>
        </section>
      ) : null}

      <Card>
        <details className="argus-utility-disclosure">
          <summary>System status and usage</summary>
          <dl className="grid gap-4 px-4 py-4 text-xs sm:grid-cols-2 lg:grid-cols-4">
            <div>
              <dt className="font-bold text-muted">Background worker</dt>
              <dd className="mt-1"><WorkerRunTimer mode={worker.mode} status={worker.status} lastSeenAt={worker.lastSeenAt?.toISOString() ?? null} nextRunAt={worker.nextRunAt?.toISOString() ?? null} intervalMinutes={worker.intervalMinutes} pollMs={worker.pollMs} /></dd>
            </div>
            <div><dt className="font-bold text-muted">Quotations sent this month</dt><dd className="mt-1 font-semibold tabular">{usage.quotationsSent}</dd></div>
            {system ? (
              <>
                <div><dt className="font-bold text-muted">Jobs waiting / running</dt><dd className="mt-1 font-semibold tabular">{system[0].queued} / {system[0].processing} · <Link href="/activity" className="text-accent hover:underline">{system[0].failed} failed</Link></dd></div>
                <div><dt className="font-bold text-muted">AI budget</dt><dd className="mt-1 font-semibold tabular">{system[1].spentAed == null ? "Incomplete usage data" : system[1].spentAed.toFixed(0) + " / " + system[1].budgetAed.toFixed(0) + " AED"}</dd></div>
              </>
            ) : null}
          </dl>
        </details>
      </Card>
    </div>
  );
}
