import { db } from "@/lib/db";
import { requireOwner } from "@/lib/auth";
import { timeAgo } from "@/lib/format";
import { parseJson, parseStringArray } from "@/lib/json";
import { Badge, EmptyState } from "@/components/ui";
import { AgentQueue, AgentWorkspace, OfferAmount, PurchaseQueueLink, agentStatusLabel } from "@/components/agent-workspace";
import { Scale } from "lucide-react";

export const dynamic = "force-dynamic";

export default async function PriceReviewPage() {
  const user = await requireOwner();
  const organizationId = user.organizationId;
  const comparisons = await db.priceComparison.findMany({
    where: { organizationId, enquiry: { organizationId } },
    orderBy: { createdAt: "desc" },
    take: 40,
    include: { enquiry: { select: { publicRef: true, customerName: true } } },
  });

  return (
    <AgentWorkspace
      title="Price Review Agent"
      description="Review like-for-like comparisons between buyer offers and independent quotes. Open a purchase to inspect its evidence."
      icon={Scale}
      metrics={[
        { label: "Recent comparisons", value: comparisons.length },
        { label: "Comparable", value: comparisons.filter((comparison) => comparison.status === "COMPARABLE").length },
        { label: "Missing terms", value: comparisons.filter((comparison) => comparison.status === "INSUFFICIENT").length, emphasis: true },
      ]}
    >
      <AgentQueue id="price-comparisons" title="Offer comparisons" count={comparisons.length}>
        {comparisons.length === 0 ? (
          <EmptyState icon={<Scale size={20} aria-hidden />} title="No price comparisons yet" description="A comparison appears when a buyer offer and an independent quote are available." />
        ) : (
          <ul className="divide-y divide-line">
            {comparisons.map((comparison) => {
              const difference = parseJson<{ difference?: number | null; currency?: string | null } | null>(comparison.differenceJson, null);
              const missing = parseStringArray(comparison.missingJson);
              const differences = parseStringArray(comparison.differencesJson);
              const comparable = comparison.status === "COMPARABLE";
              return (
                <li key={comparison.id} className="px-5 py-5 sm:px-6">
                  <div className="grid items-start gap-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto]">
                    <div className="min-w-0">
                      <PurchaseQueueLink href={`/enquiries/${comparison.enquiryId}`} reference={comparison.enquiry.publicRef} name={comparison.enquiry.customerName || "Purchase review"} />
                      <p className="mt-2 text-xs text-muted">Created {timeAgo(comparison.createdAt, user.organizationTimezone)}</p>
                    </div>
                    <div className="min-w-0">
                      {comparable && difference?.difference != null ? (
                        <>
                          <p className="mb-1 text-xs font-medium text-muted">Independent offer − buyer offer</p>
                          <OfferAmount price={difference.difference} currency={difference.currency} unavailable="Difference unavailable" />
                        </>
                      ) : (
                        <p className="text-xs leading-relaxed text-muted">No like-for-like difference available</p>
                      )}
                    </div>
                    <div className="sm:text-right">
                      <Badge dot tone={comparable ? "ok" : ["NOT_COMPARABLE", "INSUFFICIENT"].includes(comparison.status) ? "warn" : "neutral"}>
                        {agentStatusLabel(comparison.status)}
                      </Badge>
                    </div>
                  </div>
                  {missing.length || differences.length ? (
                    <div className="mt-4 grid gap-4 rounded-lg border border-line bg-elevated p-4 sm:grid-cols-2">
                      {missing.length > 0 ? (
                        <div>
                          <p className="text-xs font-semibold text-warn">Missing terms</p>
                          <ul className="mt-1.5 list-inside list-disc break-words text-xs leading-relaxed text-soft">{missing.map((term) => <li key={term}>{term}</li>)}</ul>
                        </div>
                      ) : null}
                      {differences.length > 0 ? (
                        <div>
                          <p className="text-xs font-semibold text-ink">Commercial differences</p>
                          <ul className="mt-1.5 list-inside list-disc break-words text-xs leading-relaxed text-soft">{differences.map((term) => <li key={term}>{term}</li>)}</ul>
                        </div>
                      ) : null}
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
      </AgentQueue>
    </AgentWorkspace>
  );
}
