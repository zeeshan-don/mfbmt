import { ButtonLink, Card } from "@/components/ui";
import { enquiryTabHref, type enquiryNextStep } from "@/lib/enquiries/workspace";

export function EnquiryWorkspaceOverview({
  enquiryId,
  nextStep,
  ready,
  products,
  quoteValue,
  blockers,
}: {
  enquiryId: string;
  nextStep: ReturnType<typeof enquiryNextStep>;
  ready: number;
  products: number;
  quoteValue: string | null;
  blockers: { products: number; sourcing: number; approvals: number };
}) {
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
        {blockers.products || blockers.sourcing || blockers.approvals ? (
          <p className="mt-3 border-t border-line pt-3 text-xs text-warn">
            Needs attention: {[
              blockers.products ? `${blockers.products} product ${blockers.products === 1 ? "line needs" : "lines need"} checking` : null,
              blockers.sourcing ? `${blockers.sourcing} product ${blockers.sourcing === 1 ? "line needs" : "lines need"} a verified supplier` : null,
              blockers.approvals ? `${blockers.approvals} pending ${blockers.approvals === 1 ? "approval" : "approvals"}` : null,
            ].filter(Boolean).join(" · ")}
          </p>
        ) : null}
      </Card>
    </div>
  );
}
