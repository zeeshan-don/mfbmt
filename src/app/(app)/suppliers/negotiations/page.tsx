import { db } from "@/lib/db";
import { requireOwner } from "@/lib/auth";
import { formatDateTime } from "@/lib/format";
import { Badge, ButtonLink, EmptyState, Notice } from "@/components/ui";
import { AgentQueue, AgentWorkspace, OfferAmount, PurchaseQueueLink, agentStatusLabel } from "@/components/agent-workspace";

import { MessagesSquare } from "lucide-react";

export const dynamic = "force-dynamic";

export default async function NegotiationsPage({
  searchParams,
}: {
  searchParams: Promise<{ error?: string }>;
}) {
  const user = await requireOwner();
  const organizationId = user.organizationId;
  const flags = await searchParams;
  const quotes = await db.supplierQuote.findMany({
    where: {
      kind: "RFQ",
      status: { in: ["SENT", "RESPONDED"] },
      organizationId,
    },
    orderBy: { createdAt: "desc" },
    take: 100,
    include: {
      supplier: { select: { name: true } },
      items: true,
      enquiryItem: { include: { enquiry: { select: { publicRef: true, customerName: true } } } },
    },
  });
  const threaded = quotes.filter((quote) => quote.providerThreadId || quote.providerMessageId);

  return (
    <AgentWorkspace
      title="Historical negotiation correspondence"
      description="Read-only supplier quotation and thread evidence. Current supplier negotiations are managed through the enquiry case."
      icon={MessagesSquare}
      metrics={[
        { label: "Quotes with a thread", value: threaded.length },
        { label: "Supplier responses", value: threaded.filter((quote) => quote.status === "RESPONDED").length, emphasis: true },
      ]}
      actions={<ButtonLink href="/enquiries">Open enquiries</ButtonLink>}
    >
      {flags.error ? <Notice tone="danger">{flags.error}</Notice> : null}
      <AgentQueue id="negotiation-quotes" title="Historical supplier quotes" count={threaded.length}>
        {threaded.length === 0 ? (
          <EmptyState icon={<MessagesSquare size={20} aria-hidden />} title="No historical supplier quotes" description="No previously recorded supplier RFQ threads are available here." />
        ) : (
          <ul className="divide-y divide-line">
            {threaded.map((quote) => {
              const item = quote.items[0];
              const purchase = quote.enquiryItem?.enquiry;
              return (
                <li key={quote.id} className="grid gap-5 px-5 py-5 sm:px-6 lg:grid-cols-[minmax(12rem,0.75fr)_minmax(0,1.7fr)] xl:gap-7">
                  <div className="min-w-0">
                    <div className="mb-3 flex flex-wrap items-center gap-2">
                      <Badge dot tone={quote.status === "RESPONDED" ? "ok" : "neutral"}>{agentStatusLabel(quote.status)}</Badge>
                      <span className="text-xs text-muted">{formatDateTime(quote.createdAt, user.organizationTimezone)}</span>
                    </div>
                    {quote.enquiryItem && purchase ? (
                      <PurchaseQueueLink href={`/enquiries/${quote.enquiryItem.enquiryId}`} reference={purchase.publicRef} name={quote.supplier.name} />
                    ) : (
                      <p className="break-words text-[15px] font-semibold leading-snug text-ink">{quote.supplier.name}</p>
                    )}
                    <p className="mt-2 break-words text-sm leading-relaxed text-soft">
                      {item?.description ?? "Quoted item"}
                      {item ? ` · ${item.quantity} ${item.unit ?? ""}` : ""}
                    </p>
                    <div className="mt-2"><OfferAmount price={item?.unitPrice ?? null} currency={item?.currency} /></div>
                    <details className="mt-3 text-xs text-muted">
                      <summary className="w-fit cursor-pointer rounded-sm font-medium hover:text-ink">Thread reference</summary>
                      <p className="mt-2 break-all font-mono">{quote.providerThreadId ?? quote.providerMessageId}</p>
                    </details>
                  </div>
                  <div className="rounded-lg border border-line p-4 text-sm text-muted">Historical supplier quotation. Current follow-ups and negotiation are handled by the native enquiry case; no manual counteroffer can be sent from this record.</div>
                </li>
              );
            })}
          </ul>
        )}
      </AgentQueue>
    </AgentWorkspace>
  );
}
