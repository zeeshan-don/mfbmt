import Link from "next/link";
import { activeProcurementLines, procurementSummary } from "@/lib/workflow/procurementReadiness";
import { db } from "@/lib/db";
import { requirePermission } from "@/lib/auth";
import { ENQUIRY_STATUS_LABELS, SOURCING_STATUS_LABELS, label } from "@/lib/constants";
import { timeAgo, truncate } from "@/lib/format";
import { Badge, DataTable, EmptyState, Td, Th, statusTone, inputClass, ButtonLink } from "@/components/ui";
import { getOrgLimits } from "@/lib/limits";
import { Inbox, Search } from "lucide-react";
import { AgentQueue, AgentWorkspace } from "@/components/agent-workspace";

export const dynamic = "force-dynamic";

const FILTERS = [
  { key: "all", label: "All", href: "/enquiries" },
  { key: "NEEDS_REVIEW", label: "Needs review", href: "/enquiries?status=NEEDS_REVIEW" },
  { key: "waiting_supplier", label: "Waiting on suppliers", href: "/enquiries?filter=waiting_supplier" },
  { key: "ready_to_quote", label: "Ready to quote", href: "/enquiries?filter=ready_to_quote" },
  { key: "overdue", label: "Overdue", href: "/enquiries?filter=overdue" },
  { key: "QUOTED", label: "Quoted", href: "/enquiries?status=QUOTED" },
];

export default async function EnquiriesPage({
  searchParams,
}: {
  searchParams: Promise<{ status?: string; q?: string; filter?: string; after?: string }>;
}) {
  const user = await requirePermission("enquiries.view");
  const tz = user.organizationTimezone;
  const params = await searchParams;
  const status = params.status && params.status !== "all" ? params.status : undefined;
  const filter = params.filter;
  const query = params.q?.trim();
  // Keyset pagination: the page never asks the database for an offset it has to
  // count through, and the tenant guard keeps the cursor inside this company.
  const after = params.after?.trim();
  const limits = await getOrgLimits();
  const overdueBefore = new Date(Date.now() - limits.slaOverdueHours * 60 * 60 * 1000);

  const enquiries = await db.enquiry.findMany({
    where: {
      archivedAt: null,
      ...(status ? { status } : {}),
      ...(filter === "clarify" ? { items: { some: { retiredAt: null, OR: [{ reviewStatus: "NEEDS_CLARIFICATION" }, { quantity: null }, { unit: null }, { missingFields: { not: "[]" } }] } } } : {}),
      ...(filter === "waiting_supplier" ? { items: { some: { supplierQuotes: { some: { status: "SENT" } } } } } : {}),
      ...(filter === "ready_to_quote" ? { status: "APPROVED" } : {}),
      ...(filter === "overdue"
        ? { createdAt: { lt: overdueBefore }, status: { notIn: ["QUOTED", "CLOSED", "REJECTED", "IGNORED"] } }
        : {}),
      ...(query
        ? {
            OR: [
              { customerName: { contains: query } },
              { customerPhone: { contains: query } },
              { publicRef: { contains: query } },
              { rawText: { contains: query } },
            ],
          }
        : {}),
    },
    orderBy: { createdAt: "desc" },
    take: 60,
    ...(after ? { cursor: { id: after }, skip: 1 } : {}),
    include: {
      items: { where: activeProcurementLines, select: { id: true, description: true, category: true, inventoryStatus: true, sourcingStatus: true, missingFields: true, quantity: true, unit: true, reviewStatus: true, extractedJson: true, fastenerSpecJson: true } },
      quotations: { select: { id: true, status: true, quoteNumber: true }, orderBy: { version: "desc" }, take: 1 },
      Message: { select: { receivedAt: true } },
    },
  });

  const isOverdue = (enquiry: (typeof enquiries)[number]) =>
    enquiry.createdAt < overdueBefore && !["QUOTED", "CLOSED", "REJECTED", "IGNORED"].includes(enquiry.status);

  return (
    <AgentWorkspace
      title="Enquiry Catching Agent"
      description="See incoming purchase requests from email, WhatsApp, and manual intake, and identify which ones need attention."
      icon={Inbox}
      metrics={[
        { label: "Enquiries shown", value: enquiries.length },
        { label: "In review", value: enquiries.filter((enquiry) => enquiry.status === "NEEDS_REVIEW").length },
        { label: "Overdue", value: enquiries.filter(isOverdue).length, emphasis: true },
      ]}
      actions={<ButtonLink href="/enquiries/new" variant="primary">Add a request</ButtonLink>}
    >

      <div className="flex flex-col gap-3 rounded-xl border border-line bg-surface p-3 xl:flex-row xl:items-center xl:justify-between">
        <nav className="flex flex-wrap gap-1.5" aria-label="Filter enquiries">
          {FILTERS.map((entry) => (
            <Link
              key={entry.key}
              href={entry.href}
              className={`rounded-control border px-2.5 py-1.5 text-xs transition-colors ${
                (entry.key === "all" && !status && !filter) || status === entry.key || filter === entry.key
                  ? "border-accent/40 bg-accent/10 font-medium text-accent"
                  : "border-line bg-surface text-soft hover:bg-elevated hover:text-ink"
              }`}
            >
              {entry.label}
            </Link>
          ))}
        </nav>
        <form className="flex min-w-0 items-center gap-2" action="/enquiries">
          <label htmlFor="q" className="sr-only">
            Search enquiries
          </label>
          <div className="relative min-w-0 flex-1 xl:flex-none">
            <Search size={14} className="pointer-events-none absolute left-2.5 top-2.5 text-muted" aria-hidden />
            <input id="q" name="q" defaultValue={query} placeholder="Customer, reference or text" className={`${inputClass} pl-8 sm:w-64`} />
          </div>
          <button className="h-9 rounded-control border border-line bg-surface px-3 text-sm text-ink hover:bg-elevated">
            Search
          </button>
        </form>
      </div>

      <AgentQueue id="enquiry-queue" title="Enquiries" count={enquiries.length}>
        {enquiries.length === 0 ? (
          <EmptyState
            icon={<Inbox size={18} aria-hidden />}
            title={query || status ? "No enquiries match this view" : "No enquiries yet"}
            description={
              query || status
                ? "Try clearing the filter or searching for a different customer."
                : "Connect WhatsApp or email in Settings, or add a request manually. Every new request will appear here with its products and sourcing progress."
            }
            action={<ButtonLink href="/settings">Connect a channel</ButtonLink>}
          />
        ) : (
          <DataTable minWidth={860}>
            <thead>
              <tr>
                <Th>Customer / reference</Th>
                <Th>Received</Th>
                <Th align="right">Products</Th>
                <Th>Stock position</Th>
                <Th>Stage</Th>
                <Th>Quotation</Th>
              </tr>
            </thead>
            <tbody>
              {enquiries.map((enquiry) => {
                const missing = procurementSummary(enquiry.items).needsClarification;
                const inStock = enquiry.items.filter((item) => item.inventoryStatus === "AVAILABLE").length;
                const partial = enquiry.items.filter((item) => item.inventoryStatus === "PARTIAL").length;
                const sourcing = enquiry.items.filter((item) => item.sourcingStatus !== "NOT_REQUIRED").length;
                const quotation = enquiry.quotations[0];
                const overdue = isOverdue(enquiry);
                return (
                  <tr key={enquiry.id} className="hover:bg-elevated/60">
                    <Td>
                      <Link href={`/enquiries/${enquiry.id}`} className="font-medium text-ink hover:text-accent">
                        {enquiry.customerName || enquiry.customerPhone || "Unknown customer"}
                      </Link>
                      <span className="mt-0.5 block text-[11px] text-muted">
                        <span className="font-mono">{enquiry.publicRef}</span> · {enquiry.channel.toLowerCase()}
                        {enquiry.isDemo ? " · sample" : ""}
                      </span>
                    </Td>
                    <Td>
                      <span className="text-xs text-soft">{timeAgo(enquiry.Message?.receivedAt ?? enquiry.createdAt, tz)}</span>
                    </Td>
                    <Td align="right">
                      <span className="tabular">{enquiry.items.length}</span>
                      <span className="block text-[11px] text-muted">
                        {missing > 0 ? `${missing} need details` : `${sourcing} to source`}
                      </span>
                    </Td>
                    <Td>
                      <div className="flex flex-wrap gap-1">
                        {inStock > 0 ? <Badge tone="ok">{inStock} in stock</Badge> : null}
                        {partial > 0 ? <Badge tone="warn">{partial} partial</Badge> : null}
                        {enquiry.items.length - inStock - partial > 0 ? (
                          <Badge tone="neutral">{enquiry.items.length - inStock - partial} missing</Badge>
                        ) : null}
                        {enquiry.items.length === 0 ? <span className="text-xs text-muted">Not read yet</span> : null}
                      </div>
                    </Td>
                    <Td>
                      <Badge tone={statusTone(enquiry.status)} dot>
                        {label(ENQUIRY_STATUS_LABELS, enquiry.status)}
                      </Badge>
                      {enquiry.items.some((item) => item.sourcingStatus === "SEARCHING") ? (
                        <span className="mt-1 block text-[11px] text-muted">
                          {label(SOURCING_STATUS_LABELS, "SEARCHING")}
                        </span>
                      ) : null}
                      {overdue ? <span className="mt-1 block"><Badge tone="danger">overdue</Badge></span> : null}
                    </Td>
                    <Td>
                      {quotation ? (
                        <Link href={`/quotations/${quotation.id}`} className="text-xs text-accent hover:underline">
                          {quotation.quoteNumber} · {quotation.status.toLowerCase()}
                        </Link>
                      ) : (
                        <span className="text-xs text-muted">—</span>
                      )}
                    </Td>
                  </tr>
                );
              })}
            </tbody>
          </DataTable>
        )}
      </AgentQueue>

      <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted">
        <p>
          Showing {enquiries.length} enquir{enquiries.length === 1 ? "y" : "ies"}.{" "}
          {enquiries[0] ? `Latest: ${truncate(enquiries[0].rawText, 80)}` : ""}
        </p>
        {enquiries.length === 60 ? (
          <Link
            href={(() => {
              const next = new URLSearchParams();
              if (status) next.set("status", status);
              if (filter) next.set("filter", filter);
              if (query) next.set("q", query);
              next.set("after", enquiries[enquiries.length - 1].id);
              return `/enquiries?${next.toString()}`;
            })()}
            className="rounded-control border border-line bg-surface px-2.5 py-1.5 text-xs text-ink hover:bg-elevated"
          >
            Older enquiries
          </Link>
        ) : null}
      </div>
    </AgentWorkspace>
  );
}
