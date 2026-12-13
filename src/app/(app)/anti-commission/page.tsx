import { db } from "@/lib/db";
import { requireOwner } from "@/lib/auth";
import { timeAgo } from "@/lib/format";
import { Badge, Button, EmptyState } from "@/components/ui";
import { AgentField, AgentQueue, AgentWorkspace, OfferAmount, PurchaseQueueLink, agentFieldClass, agentStatusLabel } from "@/components/agent-workspace";
import { dismissFindingAction } from "@/app/actions/procurementReview";
import { ScanLine } from "lucide-react";

export const dynamic = "force-dynamic";

export default async function AntiCommissionPage() {
  const user = await requireOwner();
  const organizationId = user.organizationId;
  const findings = await db.commercialFinding.findMany({
    where: { organizationId, comparison: { organizationId, enquiry: { organizationId } } },
    orderBy: { createdAt: "desc" },
    take: 40,
    include: { comparison: { include: { enquiry: { select: { publicRef: true, customerName: true } } } } },
  });

  return (
    <AgentWorkspace
      title="Anti-Commission Checking Agent"
      description="Review pricing exceptions, see which rule raised each finding, and record the outcome."
      icon={ScanLine}
      metrics={[
        { label: "Recent findings", value: findings.length },
        { label: "Open findings", value: findings.filter((finding) => finding.status === "OPEN").length, emphasis: true },
      ]}
    >
      <AgentQueue id="commercial-findings" title="Commercial findings" count={findings.length}>
        {findings.length === 0 ? (
          <EmptyState icon={<ScanLine size={20} aria-hidden />} title="No findings" description="A finding appears when a comparable price gap exceeds a review threshold." />
        ) : (
          <ul className="divide-y divide-line">
            {findings.map((finding) => {
              const open = finding.status === "OPEN";
              return (
                <li key={finding.id} className="px-5 py-5 sm:px-6">
                  <div className="grid items-start gap-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto]">
                    <div className="min-w-0">
                      <PurchaseQueueLink href={`/enquiries/${finding.comparison.enquiryId}`} reference={finding.comparison.enquiry.publicRef} name={finding.comparison.enquiry.customerName || "Purchase review"} />
                      <p className="mt-2 text-xs text-muted">Raised {timeAgo(finding.createdAt, user.organizationTimezone)}</p>
                    </div>
                    <div className="min-w-0">
                      <p className="break-words text-xs font-medium text-muted">{finding.rule}</p>
                      <div className="mt-1"><OfferAmount price={finding.difference} currency={finding.currency} unavailable="Difference unavailable" /></div>
                    </div>
                    <div className="sm:text-right"><Badge dot tone={open ? "warn" : "neutral"}>{agentStatusLabel(finding.status)}</Badge></div>
                  </div>
                  {open && user.role === "OWNER" ? (
                    <form action={dismissFindingAction} className="mt-4 flex flex-col gap-3 rounded-lg border border-line bg-elevated p-4 sm:flex-row sm:items-end">
                      <input type="hidden" name="findingId" value={finding.id} />
                      <AgentField label="Disposition reason" className="w-full sm:max-w-md">
                        <input name="reason" placeholder="Disposition reason" className={agentFieldClass} />
                      </AgentField>
                      <Button className="self-start sm:self-end" type="submit">Dismiss</Button>
                    </form>
                  ) : finding.reason ? (
                    <p className="mt-4 break-words border-l-2 border-accent/30 pl-3 text-sm leading-relaxed text-soft">{finding.reason}</p>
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
