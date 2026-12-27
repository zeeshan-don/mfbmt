import {ownerNativeWorkStatus} from "@/lib/automation/ownerWorkspaceStatus";
import { procurementWorkListScope } from "@/lib/enquiries/procurementListScope";
import { currentIntegrityOnlyEnquiryIds } from "@/lib/enquiries/current-integrity-records";
import { attachmentIntegrityTitle } from "@/lib/workflow/attachmentIntegrityDiagnostic";
import { hasPassiveImageIntake } from "@/lib/workflow/passiveImageIntake";
import { hasPassiveProductRouting } from "@/lib/workflow/passiveProductRouting";
import Link from "next/link";
import { Inbox, Plus, Search } from "lucide-react";
import { db } from "@/lib/db";
import { requirePermission } from "@/lib/auth";
import { timeAgo } from "@/lib/format";
import { Badge, EmptyState, inputClass, ButtonLink } from "@/components/ui";
import { activeProcurementLines } from "@/lib/workflow/procurementReadiness";
import { businessStageLabel } from "@/lib/commercial/overview";
import { enquirySenderDisplayInclude, enquiryDisplayNames } from "@/lib/enquiries/senderDisplay";

export const dynamic = "force-dynamic";

const FILTERS = [
  { key: "all", label: "All", href: "/enquiries" },
  { key: "sourcing", label: "Sourcing", href: "/enquiries?filter=sourcing" },
  { key: "negotiating", label: "Negotiating", href: "/enquiries?filter=negotiating" },
  { key: "quoted", label: "Quoted", href: "/enquiries?filter=quoted" },
  { key: "confirmed", label: "Confirmed", href: "/enquiries?filter=confirmed" },
  { key: "attention", label: "Needs attention", href: "/enquiries?filter=attention" },
  { key: "completed", label: "Completed", href: "/enquiries?filter=completed" },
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
  const after = params.after?.trim();

  const nativeAttention=user.role==="OWNER"&&(filter==="attention"||filter==="clarify"||status==="NEEDS_REVIEW")?await ownerNativeWorkStatus(user.organizationId):null;
  const filterWhere = (() => {
    switch (filter) {
      case "sourcing":
        return { status: { in: ["NEW", "EXTRACTING", "READY", "SOURCING", "AWAITING_APPROVAL", "APPROVED"] } };
      case "negotiating":
        return {
          items: {
            some: {
              supplierQuotes: { some: { OR: [{ status: "RESPONDED" }, { sourceQuoteId: { not: null } }] } },
            },
          },
        };
      case "quoted":
        return {
          OR: [
            { status: "QUOTED" },
            { quotations: { some: { status: { in: ["APPROVED", "SENT"] } } } },
          ],
        };
      case "confirmed":
        return { salesOrders: { some: { status: { notIn: ["CANCELLED"] } } } };
      case "attention":
        return {
          OR: [
            { status: "NEEDS_REVIEW" },
            {
              items: {
                some: {
                  retiredAt: null,
                  OR: [
                    { reviewStatus: "NEEDS_CLARIFICATION" },
                    { quantity: null },
                    { unit: null },
                    { missingFields: { not: "[]" } },
                  ],
                },
              },
            },
          ],
        };
      case "completed":
        return { status: { in: ["CLOSED", "IGNORED", "REJECTED"] } };
      case "clarify":
        return {
          items: {
            some: {
              retiredAt: null,
              OR: [
                { reviewStatus: "NEEDS_CLARIFICATION" },
                { quantity: null },
                { unit: null },
                { missingFields: { not: "[]" } },
              ],
            },
          },
        };
      default:
        return {};
    }
  })();

  const pageRows = await db.enquiry.findMany({
    where: {
      archivedAt: null,
      ...procurementWorkListScope,
      ...(status&&!nativeAttention ? { status } : {}),
      AND: [nativeAttention?{OR:[{id:{in:nativeAttention.holds.map(h=>h.id)}},{id:{notIn:nativeAttention.nativeIds},AND:[filterWhere,...(status?[{status}]:[])]}]}:filterWhere,
      (query
        ? {
            OR: [
              { customerName: { contains: query } },
              { customerPhone: { contains: query } },
              { customerEmail: { contains: query } },
              { publicRef: { contains: query } },
              { rawText: { contains: query } },
              { items: { some: { description: { contains: query } } } },
              { quotations: { some: { quoteNumber: { contains: query } } } },
              { salesOrders: { some: { orderNumber: { contains: query } } } },
            ],
          }
        : {})],
    },
    orderBy: { createdAt: "desc" },
    take: 60,
    ...(after ? { cursor: { id: after }, skip: 1 } : {}),
    include: {
      items: {
        where: activeProcurementLines,
        select: { id: true, description: true, quantity: true, unit: true },
        orderBy: { lineNo: "asc" },
      },
      quotations: { select: { id: true, status: true, outcome: true, quoteNumber: true, total: true, currency: true }, orderBy: { version: "desc" }, take: 1 },
      salesOrders: { select: { orderNumber: true, status: true }, orderBy: { createdAt: "desc" }, take: 1 },
      ...enquirySenderDisplayInclude,
      _count: { select: { items: true } },
    },
  });

  const native=nativeAttention??(user.role==="OWNER"?await ownerNativeWorkStatus(user.organizationId,pageRows.map(e=>e.id)):null);
  const displayNames=await enquiryDisplayNames(pageRows,user.organizationId);
  const attentionOnly = status === "NEEDS_REVIEW" || filter === "attention" || filter === "clarify";
  const integrityOnly = await currentIntegrityOnlyEnquiryIds(pageRows);
  const enquiries = attentionOnly ? pageRows.filter(e => nativeAttention?.holds.some(h=>h.id===e.id)||(!hasPassiveProductRouting(e) &&
    !hasPassiveImageIntake(e,e.items.length) && !integrityOnly.has(e.id))) : pageRows;
  return (
    <div className="space-y-5">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <p className="argus-eyebrow">Commercial inbox</p>
          <h1 className="argus-serif mt-1 text-3xl text-ink">Enquiries</h1>
          <p className="mt-1 text-sm text-soft">
            {enquiries.length} enquir{enquiries.length === 1 ? "y" : "ies"} shown. Product details, sourcing progress and quotations are recorded here.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">{user.role==="OWNER"?<Link href="/quote-tracking" className="text-xs text-accent hover:underline">Quotation history</Link>:null}{user.role==="OWNER"?<Link href="/sourcing" className="text-xs text-accent hover:underline">Sourcing history</Link>:null}
        <ButtonLink href="/enquiries/new" variant="primary">
          <Plus size={15} aria-hidden /> Add a request
        </ButtonLink></div>
      </header>

      <div className="flex flex-col gap-3 rounded-card border border-line bg-surface p-3 xl:flex-row xl:items-center xl:justify-between">
        <nav className="argus-tabs border-b-0" aria-label="Filter enquiries">
          {FILTERS.map((entry) => {
            const active =
              (entry.key === "all" && !status && !filter) ||
              (entry.key === "attention" && (status === "NEEDS_REVIEW" || filter === "clarify")) ||
              filter === entry.key ||
              (entry.key === "quoted" && status === "QUOTED");
            return (
              <Link key={entry.key} href={entry.href} className="argus-tab" aria-selected={active} data-active={active}>
                {entry.label}
              </Link>
            );
          })}
        </nav>
        <form className="flex min-w-0 items-center gap-2" action="/enquiries">
          <label htmlFor="q" className="sr-only">Search enquiries</label>
          <div className="relative min-w-0 flex-1 xl:flex-none">
            <Search size={14} className="pointer-events-none absolute left-2.5 top-2.5 text-muted" aria-hidden />
            <input
              id="q"
              name="q"
              defaultValue={query}
              placeholder="Customer, product, enquiry, supplier, order"
              className={`${inputClass} pl-8 sm:w-80`}
            />
          </div>
          <button className="h-9 rounded-control border border-line bg-surface px-3 text-sm text-ink hover:bg-elevated">Search</button>
        </form>
      </div>

      {enquiries.length === 0 ? (
        <div className="argus-card">
          <EmptyState
            icon={<Inbox size={18} aria-hidden />}
            title={attentionOnly && pageRows.length === 60 ? "No owner reviews on this page" : query || status || filter ? "No enquiries match this view" : "No enquiries yet"}
            description={
              attentionOnly && pageRows.length === 60 ? "Use Older enquiries to continue, or switch to All to see the original product records." : query || status || filter
                ? "Try clearing the filter or searching for a different customer or product."
                : "Connect a mailbox in Settings, or add a request manually. Every new request appears here with its products, value and sourcing progress."
            }
            action={!query && !status && !filter ? <ButtonLink href="/settings">Connect a channel</ButtonLink> : undefined}
          />
        </div>
      ) : (
        <div className="argus-card overflow-hidden">
          <div className="scroll-x">
            <table className="argus-table w-full border-collapse text-sm" style={{ minWidth: 880 }}>
              <thead>
                <tr className="text-left text-[11px] uppercase tracking-wide text-muted">
                  <th scope="col" className="px-4 py-2.5 font-medium">Customer</th>
                  <th scope="col" className="px-4 py-2.5 font-medium">Products</th>
                  <th scope="col" className="px-4 py-2.5 text-right font-medium">Items</th>
                  <th scope="col" className="px-4 py-2.5 text-right font-medium">Value</th>
                  <th scope="col" className="px-4 py-2.5 font-medium">Stage</th>
                  <th scope="col" className="px-4 py-2.5 text-right font-medium">Due</th>
                  <th scope="col" className="px-4 py-2.5 text-right font-medium">Latest activity</th>
                </tr>
              </thead>
              <tbody>
                {enquiries.map((enquiry) => {
                  const quotation = enquiry.quotations[0] ?? null;
                  const order = enquiry.salesOrders[0] ?? null;
                  const first = enquiry.items[0]?.description ?? "Awaiting product lines";
                  const summary = enquiry.items.length > 1 ? `${first} +${enquiry.items.length - 1} more` : first;
                  const stageLabel = order ? (order.status === "DELIVERED" || order.status === "CLOSED" ? "Delivery completed" : "Orders placed") : native?.stageById[enquiry.id]??businessStageLabel(enquiry.status, quotation, hasPassiveProductRouting(enquiry), hasPassiveImageIntake(enquiry,enquiry.items.length), integrityOnly.has(enquiry.id));
                  return (
                    <tr key={enquiry.id} className="border-t border-line/70 transition-colors hover:bg-elevated/40">
                      <td className="px-4 py-3">
                        <Link href={`/enquiries/${enquiry.id}`} className="font-medium text-ink hover:text-accent">
                          {displayNames.get(enquiry.id) ?? "Unnamed customer"}
                        </Link>
                        <span className="mt-0.5 block text-[11px] text-muted">
                          <span className="font-mono">{enquiry.publicRef}</span> · {enquiry.channel.toLowerCase()}
                        </span>
                      </td>
                      <td className="max-w-[20rem] px-4 py-3">
                        <Link href={`/enquiries/${enquiry.id}`} className="block truncate text-xs text-soft hover:text-ink">
                          {summary}
                        </Link>
                      </td>
                      <td className="argus-money px-4 py-3 text-right text-xs text-soft">{enquiry._count.items}</td>
                      <td className="argus-money px-4 py-3 text-right text-ink">
                        {quotation ? `${quotation.currency} ${quotation.total.toLocaleString("en-GB", { maximumFractionDigits: 0 })}` : "—"}
                      </td>
                      <td className="px-4 py-3">
                        <Badge
                          tone={
                            stageLabel === "Needs attention" || stageLabel === attachmentIntegrityTitle
                              ? "warn"
                              : ["Quotation sent", "Quotation ready", "Customer confirmed", "Orders placed", "Delivery completed"].includes(stageLabel)
                                ? "ok"
                                : "neutral"
                          }
                          dot
                        >
                          {stageLabel}
                        </Badge>
                      </td>
                      <td className="argus-money px-4 py-3 text-right text-xs text-soft">
                        {enquiry.deliveryDate
                          ? enquiry.deliveryDate.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" })
                          : "—"}
                      </td>
                      <td className="px-4 py-3 text-right text-[11px] text-muted">
                        {timeAgo(enquiry.Message?.receivedAt ?? enquiry.createdAt, tz)}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted">
        <p>Showing {enquiries.length} enquir{enquiries.length === 1 ? "y" : "ies"}.</p>
        {pageRows.length === 60 ? (
          <Link
            href={(() => {
              const next = new URLSearchParams();
              if (status) next.set("status", status);
              if (filter) next.set("filter", filter);
              if (query) next.set("q", query);
              next.set("after", pageRows[pageRows.length - 1].id);
              return `/enquiries?${next.toString()}`;
            })()}
            className="rounded-control border border-line bg-surface px-2.5 py-1.5 text-xs text-ink hover:bg-elevated"
          >
            Older enquiries
          </Link>
        ) : null}
      </div>
    </div>
  );
}
