import Link from "next/link";
import { ButtonLink, Card } from "@/components/ui";
import { enquiryTabHref, type enquiryNextStep } from "@/lib/enquiries/workspace";
import type { OverviewAttention } from "@/lib/enquiries/overview-attention";

export function EnquiryWorkspaceOverview({
  enquiryId,
  nextStep,
  ready,
  products,
  quoteValue,
  blockers,
  attention,
}: {
  enquiryId: string;
  nextStep: ReturnType<typeof enquiryNextStep>;
  ready: number;
  products: number;
  quoteValue: string | null;
  blockers: { products: number; sourcing: number; approvals: number };
  attention?: OverviewAttention | null;
}) {
  const warning = [
    blockers.products ? `${blockers.products} product ${blockers.products === 1 ? "line needs" : "lines need"} checking` : null,
    blockers.sourcing ? `${blockers.sourcing} product ${blockers.sourcing === 1 ? "line needs" : "lines need"} a verified supplier` : null,
    blockers.approvals ? `${blockers.approvals} pending ${blockers.approvals === 1 ? "approval" : "approvals"}` : null,
    attention?.supplierMessageCount ? `${attention.supplierMessageCount} supplier ${attention.supplierMessageCount === 1 ? "request needs" : "requests need"} a send check` : null,
    attention?.jobFailed ? "Processing needs a check" : null,
  ].filter(Boolean).join(" · ");
  const reviewLinks = [
    blockers.products ? { href: enquiryTabHref(enquiryId, "products"), label: "Review products" } : null,
    blockers.sourcing || attention?.supplierMessageCount || blockers.approvals
      ? { href: enquiryTabHref(enquiryId, "supplier-quotes") + "#supplier-quotes", label: "Open Supplier quotes" } : null,
    blockers.approvals ? { href: enquiryTabHref(enquiryId, "selling-price"), label: "Open Selling price" } : null,
    attention?.jobFailed ? { href: enquiryTabHref(enquiryId, "activity"), label: "Open Activity" } : null,
  ].filter((link): link is { href: string; label: string } => link !== null);

  return (
    <div className="space-y-3">
      <Card className="border-accent/30 p-4 sm:p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0">
            <h2 id="overview-title" className="text-xs font-medium text-muted">Next step</h2>
            <p className="mt-1 text-lg font-semibold text-ink">{nextStep.title}</p>
            <p className="mt-1 text-sm text-soft">{nextStep.detail}</p>
          </div>
          {nextStep.tab && nextStep.action ? (
            <ButtonLink href={enquiryTabHref(enquiryId, nextStep.tab)} variant="primary">{nextStep.action}</ButtonLink>
          ) : null}
        </div>
      </Card>
      <Card className="p-4 sm:p-5">
        <h2 className="text-sm font-semibold text-ink">At a glance</h2>
        <dl className="mt-3 grid grid-cols-2 gap-3 text-sm sm:grid-cols-3">
          <div><dt className="text-xs text-muted">Products</dt><dd className="mt-1 font-medium text-ink">{products}</dd></div>
          <div><dt className="text-xs text-muted">Ready for supplier requests</dt><dd className="mt-1 font-medium text-ink">{ready}</dd></div>
          {quoteValue ? <div><dt className="text-xs text-muted">Latest quotation</dt><dd className="mt-1 break-words font-medium text-ink">{quoteValue}</dd></div> : null}
        </dl>
        {warning ? (
          attention ? (
            <details id="attention-details" className="group/attention mt-3 scroll-mt-20 border-t border-line pt-3 text-xs">
              <summary className="argus-focus cursor-pointer list-none rounded [&::-webkit-details-marker]:hidden">
                <span className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
                  <span className="text-warn"><strong>Needs attention:</strong> {warning}</span>
                  <span className="inline-flex min-h-8 shrink-0 items-center font-medium text-accent underline underline-offset-2">
                    <span className="group-open/attention:hidden">View details</span>
                    <span className="hidden group-open/attention:inline">Hide details</span>
                  </span>
                </span>
                {attention.summary ? <span className="mt-1 block leading-relaxed text-soft">{attention.summary}</span> : null}
              </summary>
              {attention.groups.length ? (
                <ul className="mt-3 divide-y divide-line rounded-control border border-line">
                  {attention.groups.map((group) => (
                    <li key={group.key} className="px-3 py-2.5">
                      <p className="font-semibold text-ink">{group.title}{group.messageCount ? ` (${group.messageCount})` : ""}</p>
                      <p className="mt-1 text-soft">{group.detail}</p>
                      {group.lineNumbers.length ? <p className="mt-1 text-muted">Product {group.lineNumbers.length === 1 ? "line" : "lines"} {group.lineNumbers.join(", ")}</p> : null}
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="mt-2 text-soft">Review the pending approval in its workspace tab before continuing.</p>
              )}
              {reviewLinks.length ? (
                <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1">
                  {reviewLinks.map((link) => <Link key={link.href} href={link.href} className="argus-focus inline-flex min-h-8 items-center rounded font-medium text-accent hover:underline">{link.label}</Link>)}
                </div>
              ) : null}
            </details>
          ) : (
            <p className="mt-3 border-t border-line pt-3 text-xs text-warn">Needs attention: {warning}</p>
          )
        ) : attention && attention.supplierRetryCount > 0 ? (
          <p className="mt-3 border-t border-line pt-3 text-xs text-soft">
            Argus has scheduled {attention.supplierRetryCount === 1 ? "an automatic supplier email retry" : "automatic supplier email retries"}. No action needed.
          </p>
        ) : null}
      </Card>
    </div>
  );
}
