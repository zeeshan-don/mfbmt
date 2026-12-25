import { procurementWorkListScope } from "@/lib/enquiries/procurementListScope";
import { db } from "@/lib/db";
import { can, requirePermission } from "@/lib/auth";
import { timeAgo } from "@/lib/format";
import { Badge, EmptyState } from "@/components/ui";
import { AgentQueue, AgentWorkspace, OfferAmount, PurchaseQueueLink, agentStatusLabel } from "@/components/agent-workspace";
import { PackageCheck } from "lucide-react";
import { RecordOfferForm } from "@/components/record-offer-form";

export const dynamic = "force-dynamic";

export default async function QuoteTrackingPage() {
  const user = await requirePermission("enquiries.view");
  const organizationId = user.organizationId;
  const [enquiries, offers] = await Promise.all([
    db.enquiry.findMany({ where: { organizationId, archivedAt: null, ...procurementWorkListScope }, orderBy: { createdAt: "desc" }, take: 40 }),
    db.buyerOffer.findMany({
      where: { organizationId, enquiry: { organizationId } },
      orderBy: { createdAt: "desc" },
      take: 40,
      include: { enquiry: { select: { publicRef: true } } },
    }),
  ]);

  return (
    <AgentWorkspace
      title="Quote Tracking Agent"
      description="Keep the buyer's original notes and see which terms still need written supplier confirmation. Recording a note does not send an email or create a commercial approval."
      icon={PackageCheck}
      metrics={[
        { label: "Recent buyer offers", value: offers.length },
        { label: "Awaiting confirmation", value: offers.filter((offer) => offer.awaitingConfirmation).length, emphasis: true },
      ]}
    >
      <div className="grid items-start gap-5 xl:grid-cols-[minmax(20rem,0.95fr)_minmax(0,1.5fr)]">
        {can(user,"enquiries.review") && <section aria-labelledby="record-offer-title" className="min-w-0 rounded-xl border border-line bg-surface shadow-panel">
          <div className="flex items-start gap-3 border-b border-line px-5 py-4 sm:px-6">
            <h2 id="record-offer-title" className="font-serif text-2xl font-medium tracking-tight text-ink">Record a buyer offer</h2>
          </div>
          <RecordOfferForm enquiries={enquiries} />
        </section>}

        <AgentQueue id="buyer-offers" title="Buyer offers" count={offers.length}>
          {offers.length === 0 ? (
            <EmptyState icon={<PackageCheck size={20} aria-hidden />} title="No buyer offers recorded" description="Recorded offers appear here for reference." />
          ) : (
            <ul className="divide-y divide-line">
              {offers.map((offer) => (
                <li key={offer.id} className="grid gap-x-5 gap-y-3 px-5 py-4 sm:grid-cols-[minmax(0,1fr)_auto] sm:px-6">
                  <div className="min-w-0">
                    <PurchaseQueueLink href={`/enquiries/${offer.enquiryId}`} reference={offer.enquiry.publicRef} name={offer.supplierName} />
                    <p className="mt-2 break-words text-xs leading-relaxed text-muted">
                      {offer.quantity != null ? `${offer.quantity} ${offer.quantityUnit ?? ""} · ` : ""}
                      Recorded {timeAgo(offer.createdAt, user.organizationTimezone)}
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-2 sm:flex-col sm:items-end">
                    <OfferAmount price={offer.price} currency={offer.currency} />
                    {offer.awaitingConfirmation
                      ? <Badge tone="warn">Awaiting written confirmation</Badge>
                      : <Badge tone={offer.status === "CONFIRMED" ? "ok" : "neutral"}>{agentStatusLabel(offer.status)}</Badge>}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </AgentQueue>
      </div>
    </AgentWorkspace>
  );
}
