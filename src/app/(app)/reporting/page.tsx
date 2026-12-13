import type { DecisionPackage } from "@prisma/client";
import { ClipboardCheck, History } from "lucide-react";
import { recordDecisionAction } from "@/app/actions/procurementReview";
import { AgentField, AgentQueue, AgentWorkspace, PurchaseQueueLink, agentFieldClass, agentStatusLabel } from "@/components/agent-workspace";
import { Badge, Button, Card, EmptyState } from "@/components/ui";
import { requireOwner } from "@/lib/auth";
import { db } from "@/lib/db";
import { timeAgo } from "@/lib/format";

export const dynamic = "force-dynamic";

type ListedPackage = DecisionPackage & { enquiry: { publicRef: string; customerName: string | null } };

function DecisionRow({ item, timeZone, canDecide }: { item: ListedPackage; timeZone: string; canDecide: boolean }) {
  const pending = item.status === "PENDING";
  const tone = pending ? "warn" : item.status === "APPROVED" ? "ok" : item.status === "REJECTED" ? "danger" : "neutral";

  return (
    <li className="px-5 py-5 sm:px-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <PurchaseQueueLink href={"/enquiries/" + item.enquiryId + "#procurement-review"} reference={item.enquiry.publicRef} name={item.enquiry.customerName || "Purchase review"} />
          <p className="mt-2 text-xs text-muted">
            {item.decidedAt ? "Decided " + timeAgo(item.decidedAt, timeZone) : "Prepared " + timeAgo(item.createdAt, timeZone)}
          </p>
        </div>
        <Badge dot tone={tone}>{pending ? "Awaiting decision" : agentStatusLabel(item.status)}</Badge>
      </div>
      {pending && canDecide ? (
        <form action={recordDecisionAction} className="mt-4 grid gap-3 rounded-lg border border-line bg-elevated p-4 lg:grid-cols-[minmax(10rem,1fr)_auto] lg:items-end">
          <input type="hidden" name="packageId" value={item.id} />
          <AgentField label="Decision notes">
            <input name="reason" placeholder="Reason / notes" className={agentFieldClass} />
          </AgentField>
          <div className="flex flex-wrap gap-2">
            <Button variant="primary" name="decision" value="approve" type="submit">Approve</Button>
            <Button variant="secondary" name="decision" value="clarify" type="submit">Request clarification</Button>
            <Button variant="danger" name="decision" value="reject" type="submit">Reject</Button>
          </div>
        </form>
      ) : item.decisionReason ? (
        <p className="mt-4 break-words border-l-2 border-accent/30 pl-3 text-sm leading-relaxed text-soft">{item.decisionReason}</p>
      ) : null}
    </li>
  );
}

export default async function ReportingPage() {
  const user = await requireOwner();
  const organizationId = user.organizationId;
  const enquiries = { organizationId, enquiry: { organizationId } };
  const [current, history, awaitingCount, approvedCount] = await Promise.all([
    db.decisionPackage.findMany({ where: { ...enquiries, status: "PENDING" }, orderBy: { createdAt: "asc" }, take: 40, include: { enquiry: { select: { publicRef: true, customerName: true } } } }),
    db.decisionPackage.findMany({ where: { ...enquiries, status: { not: "PENDING" } }, orderBy: { createdAt: "desc" }, take: 40, include: { enquiry: { select: { publicRef: true, customerName: true } } } }),
    db.decisionPackage.count({ where: { ...enquiries, status: "PENDING" } }),
    db.decisionPackage.count({ where: { ...enquiries, status: "APPROVED" } }),
  ]);

  return (
    <AgentWorkspace
      title="Reporting Agent"
      description="Open the purchase evidence and record a decision on the current package."
      icon={ClipboardCheck}
      metrics={[
        { label: "Awaiting decision", value: awaitingCount, emphasis: true },
        { label: "Approved", value: approvedCount },
      ]}
    >
      <AgentQueue id="decision-packages" title="Awaiting decision" count={current.length}>
        {current.length ? (
          <>
            <ul className="divide-y divide-line">
              {current.map((item) => <DecisionRow key={item.id} item={item} timeZone={user.organizationTimezone} canDecide={user.role === "OWNER"} />)}
            </ul>
            {awaitingCount > current.length ? <p className="argus-queue-footer">Showing the {current.length} oldest of {awaitingCount} pending decisions.</p> : null}
          </>
        ) : <EmptyState icon={<ClipboardCheck size={20} aria-hidden />} title="No decisions waiting" description="Packages appear here when a purchase comparison is ready for manager review." />}
      </AgentQueue>
      {history.length > 0 ? (
        <Card>
          <details className="argus-utility-disclosure">
            <summary><History size={16} className="mr-2 inline text-muted" aria-hidden />Recent decision history ({history.length})</summary>
            <ul className="divide-y divide-line">
              {history.map((item) => <DecisionRow key={item.id} item={item} timeZone={user.organizationTimezone} canDecide={false} />)}
            </ul>
          </details>
        </Card>
      ) : null}
    </AgentWorkspace>
  );
}
