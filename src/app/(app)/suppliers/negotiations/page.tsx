import { db } from "@/lib/db";
import { requireOwner } from "@/lib/auth";
import { formatDateTime } from "@/lib/format";
import { Badge, Button, ButtonLink, EmptyState, Notice } from "@/components/ui";
import { AgentField, AgentQueue, AgentWorkspace, OfferAmount, PurchaseQueueLink, agentFieldClass, agentStatusLabel } from "@/components/agent-workspace";
import { createNegotiationDraftAction } from "@/app/actions/supplierOutreach";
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
      title="Negotiation drafts"
      description="Draft a counteroffer against a supplier quote in its existing email thread. Drafts go to the outreach queue for approval."
      icon={MessagesSquare}
      metrics={[
        { label: "Quotes with a thread", value: threaded.length },
        { label: "Supplier responses", value: threaded.filter((quote) => quote.status === "RESPONDED").length, emphasis: true },
      ]}
      actions={<ButtonLink href="/suppliers/outreach">Open outreach queue</ButtonLink>}
    >
      {flags.error ? <Notice tone="danger">{flags.error}</Notice> : null}
      <AgentQueue id="negotiation-quotes" title="Eligible supplier quotes" count={threaded.length}>
        {threaded.length === 0 ? (
          <EmptyState icon={<MessagesSquare size={20} aria-hidden />} title="No eligible supplier quotes" description="Start with a sent RFQ or a supplier reply that has an email thread." />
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
                  <form action={createNegotiationDraftAction} className="grid min-w-0 gap-3 rounded-lg border border-line bg-elevated p-4 sm:grid-cols-2 xl:grid-cols-3">
                    <input type="hidden" name="sourceQuoteId" value={quote.id} />
                    <AgentField label="Concession">
                      <select name="concession" defaultValue="PRICE" className={agentFieldClass}>
                        <option value="PRICE">Price</option>
                        <option value="DELIVERY">Delivery</option>
                        <option value="PAYMENT_TERMS">Payment terms</option>
                      </select>
                    </AgentField>
                    <AgentField label="Target price">
                      <input name="targetPrice" type="number" step="0.01" className={agentFieldClass} />
                    </AgentField>
                    <AgentField label="Currency">
                      <input name="targetCurrency" className={agentFieldClass} placeholder="AED" />
                    </AgentField>
                    <AgentField label="Delivery days">
                      <input name="targetDeliveryDays" type="number" className={agentFieldClass} />
                    </AgentField>
                    <AgentField label="Payment terms" className="sm:col-span-2">
                      <input name="targetPaymentTerms" className={agentFieldClass} placeholder="Net 30" />
                    </AgentField>
                    <div className="border-t border-line pt-3 sm:col-span-2 xl:col-span-3">
                      <Button variant="primary" type="submit">Draft counteroffer</Button>
                    </div>
                  </form>
                </li>
              );
            })}
          </ul>
        )}
      </AgentQueue>
    </AgentWorkspace>
  );
}
