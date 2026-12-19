import Link from "next/link";
import { db } from "@/lib/db";
import { requireOwner } from "@/lib/auth";
import { formatDateTime, formatMoney, truncate } from "@/lib/format";
import { parseJson } from "@/lib/json";
import { supplierDailyUsage } from "@/lib/suppliers/sendGuard";
import { Badge, ButtonLink, EmptyState, Notice } from "@/components/ui";
import { approveSupplierDraftsAction } from "@/app/actions/supplierOutreach";
import { PendingSubmitButton } from "@/components/pending-submit-button";
import { Send } from "lucide-react";
import { AgentQueue, AgentWorkspace } from "@/components/agent-workspace";

export const dynamic = "force-dynamic";

export default async function SupplierOutreachPage({
  searchParams,
}: {
  searchParams: Promise<{ sent?: string; delegated?: string; error?: string }>;
}) {
  const user = await requireOwner();
  const tz = user.organizationTimezone;
  const organizationId = user.organizationId;
  const flags = await searchParams;
  const [drafts, usage] = await Promise.all([
    db.supplierQuote.findMany({
      where: { status: "DRAFT", organizationId },
      orderBy: { createdAt: "desc" },
      take: 100,
      include: {
        supplier: { select: { id: true, name: true, email: true, whatsapp: true, city: true, country: true, doNotContact: true, status: true, identityStatus: true } },
        items: true,
        enquiryItem: { include: { enquiry: { select: { publicRef: true, customerName: true } } } },
      },
    }),
    supplierDailyUsage(),
  ]);

  return (
    <AgentWorkspace
      title="RFQ Sending Agent"
      description="Review prepared supplier requests and select which messages to approve and send."
      icon={Send}
      metrics={[
        { label: "Drafts shown", value: drafts.length, emphasis: true },
        { label: "Sent today", value: usage.sentToday },
        { label: "Daily send cap", value: usage.dailyLimit },
      ]}
      actions={<ButtonLink href="/suppliers">Back to suppliers</ButtonLink>}
    >

      {flags.error ? <Notice tone="danger" title="Some drafts were not sent">{flags.error}</Notice> : null}
      {flags.sent ? <Notice tone="ok">{flags.sent} RFQ(s) sent. Replies will be matched to their reference automatically.</Notice> : null}
      {flags.delegated ? <Notice tone="ok">{flags.delegated} draft(s) handed off to grouped sourcing. No individual draft email was sent.</Notice> : null}

      <Notice tone="info" title="Approval is recorded for every message">
        Each selected message gets an approval record. The sender checks supplier contact restrictions, bounced addresses, and the daily limit.
      </Notice>

      <AgentQueue id="outreach-queue" title="Waiting to send" count={drafts.length}>
        {drafts.length === 0 ? (
          <EmptyState
            title="No drafted RFQs"
            description="Sourcing creates a draft when it finds a public supplier with a contact address but no usable public price."
          />
        ) : (
          <form action={approveSupplierDraftsAction} className="divide-y divide-line">
            {drafts.map((draft) => {
              const blocked = draft.supplier.doNotContact || draft.supplier.status === "BLOCKED";
              const quality = parseJson<{ findings?: Array<{ severity: string; message: string }> }>(
                draft.draftQualityJson ?? "{}",
                {},
              );
              const qualityErrors = (quality.findings ?? []).filter((finding) => finding.severity === "error");
              const disabled = blocked || qualityErrors.length > 0;
              return (
                <label key={draft.id} className="flex cursor-pointer gap-4 px-5 py-4 hover:bg-elevated/50 sm:px-6">
                  <input
                    type="checkbox"
                    name="quoteIds"
                    value={draft.id}
                    disabled={disabled}
                    defaultChecked={!disabled}
                    className="mt-1 h-4 w-4 shrink-0 accent-accent"
                  />
                  <span className="min-w-0 flex-1">
                    <span className="flex flex-wrap items-center gap-2">
                      <span className="text-[15px] font-semibold text-ink">{draft.supplier.name}</span>
                      <Badge tone={blocked ? "danger" : draft.supplier.identityStatus === "VERIFIED" ? "ok" : "warn"}>
                        {blocked ? "blocked" : draft.supplier.identityStatus.replaceAll("_", " ").toLowerCase()}
                      </Badge>
                      <span className="text-[11px] text-muted">
                        {draft.enquiryItem?.enquiry.publicRef ?? "RFQ"} · {draft.enquiryItem?.enquiry.customerName ?? "Customer"}
                      </span>
                    </span>
                    <span className="mt-1 block text-xs text-soft">{truncate(draft.subject ?? "Quotation request", 110)}</span>
                    <span className="mt-1 block text-[11px] text-muted">
                      {[draft.supplier.city, draft.supplier.country].filter(Boolean).join(", ") || "Location not recorded"} ·{" "}
                      {draft.supplier.email ?? draft.supplier.whatsapp ?? "no contact"} · drafted {formatDateTime(draft.createdAt, tz)}
                    </span>
                    {draft.items[0] ? (
                      <span className="mt-1 block text-[11px] text-soft">
                        {truncate(draft.items[0].description, 120)} · {draft.items[0].quantity} {draft.items[0].unit}
                        {draft.items[0].unitPrice != null ? ` · ${formatMoney(draft.items[0].unitPrice, draft.items[0].currency ?? "AED")}` : ""}
                      </span>
                    ) : null}
                    {qualityErrors.length > 0 ? (
                      <span className="mt-1 block text-[11px] text-danger">
                        Quality check: {qualityErrors.map((finding) => finding.message).join(" ")}
                      </span>
                    ) : null}
                    {draft.lastError ? <span className="mt-1 block text-[11px] text-danger">{draft.lastError}</span> : null}
                    <Link
                      href={`/suppliers/outreach/${draft.id}`}
                      className="mt-2 inline-flex text-xs font-medium text-accent hover:underline"
                    >
                      Inspect and edit this message
                    </Link>
                    {blocked ? (
                      <span className="mt-1 block text-[11px] text-warn">
                        This supplier is excluded from contact. Clear the block on the supplier record only if that is intended.
                      </span>
                    ) : null}
                  </span>
                </label>
              );
            })}
            <div className="flex flex-wrap items-center justify-between gap-3 bg-elevated px-5 py-4 sm:px-6">
              <p className="text-[11px] text-muted">
                Approval applies only to the selected drafts. It does not approve a supplier price or place a purchase order.
              </p>
              <PendingSubmitButton variant="primary" pendingLabel="Sending…">Approve &amp; send selected</PendingSubmitButton>
            </div>
          </form>
        )}
      </AgentQueue>
    </AgentWorkspace>
  );
}
