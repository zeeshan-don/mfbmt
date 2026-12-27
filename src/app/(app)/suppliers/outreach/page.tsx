import Link from "next/link";
import { db } from "@/lib/db";
import { requireOwner } from "@/lib/auth";
import { formatDateTime, formatMoney, truncate } from "@/lib/format";
import { parseJson } from "@/lib/json";
import { readSupplierOutreachTimeline } from "@/lib/procurement/supplierCorrespondenceView";
import { Badge, ButtonLink, EmptyState, Notice } from "@/components/ui";

import { Send } from "lucide-react";
import { AgentQueue, AgentWorkspace } from "@/components/agent-workspace";

export const dynamic = "force-dynamic";

export default async function SupplierOutreachPage({
  searchParams,
}: {
  searchParams: Promise<{ sent?: string; delegated?: string; error?: string; after?: string; enquiry?:string }>;
}) {
  const user = await requireOwner();
  const tz = user.organizationTimezone;
  const organizationId = user.organizationId;
  const flags = await searchParams;
  const [historicalDrafts, timeline] = await Promise.all([
    flags.enquiry?Promise.resolve([]):db.supplierQuote.findMany({
      where: { status: "DRAFT", organizationId },
      orderBy: { createdAt: "desc" },
      take: 100,
      include: {
        supplier: { select: { id: true, organizationId: true, name: true, email: true, whatsapp: true, city: true, country: true, doNotContact: true, status: true, identityStatus: true } },
        items: true,
        enquiryItem: { include: { enquiry: { select: { organizationId:true, publicRef: true, customerName: true } } } },
      },
    }),
    readSupplierOutreachTimeline(organizationId,user.id,flags.after,flags.enquiry),
  ]);

  const drafts=historicalDrafts.filter(d=>d.supplier.organizationId===organizationId&&(!d.enquiryItem||d.enquiryItem.organizationId===organizationId&&d.enquiryItem.enquiry.organizationId===organizationId));
  return (
    <AgentWorkspace
      title="Supplier outreach"
      description={flags.enquiry?"Current supplier messages for this enquiry.":"Current supplier messages, actual delivery receipts and earlier read-only drafts."}
      icon={Send}
      metrics={[
        { label: "Current messages shown", value: timeline.length, emphasis: true },
        { label: "Provider-confirmed sent", value: timeline.filter(r=>r.sent).length },
        ...(flags.enquiry?[]:[{ label: "Historical drafts", value: drafts.length }]),
      ]}
      actions={<ButtonLink href="/suppliers">Back to suppliers</ButtonLink>}
    >

      {flags.error ? <Notice tone="danger" title="Some drafts were not sent">{flags.error}</Notice> : null}
      {flags.sent ? <Notice tone="ok">Historical action notice. Current delivery status is verified from the message records below.</Notice> : null}
      {flags.delegated ? <Notice tone="ok">Historical delegation notice. Current delivery status is verified from the message records below.</Notice> : null}

      <AgentQueue id="native-outreach-log" title={flags.enquiry?"Supplier messages for this enquiry":flags.after?"Earlier supplier messages":"Latest 100 supplier messages"} count={timeline.length}>
        {!timeline.length ? <EmptyState title="No current supplier messages" description="Supplier requests and automated negotiation correspondence appear here when Argus records them."/> :
          <ul className="divide-y divide-line">{timeline.map(r=><li key={r.id} className="space-y-2 px-5 py-4">
            <div className="flex flex-wrap items-center gap-2">
              <Link href={`/enquiries/${r.enquiryId}`} className="font-medium text-accent hover:underline">{r.caseRef}</Link>
              <Badge tone={r.sent?"ok":r.status.includes("failed")||r.status.includes("uncertain")?"warn":undefined}>{r.status}</Badge>
              <span className="text-xs text-muted">{r.label}{r.archived?" | archived enquiry":""}</span>
            </div>
            <p className="break-words text-sm font-medium">{r.subject||"No subject"}</p>
            <p className="break-words text-xs text-muted">To: {r.recipient}{r.sender?` | From: ${r.sender}`:""}</p>
            <p className="text-xs text-muted">{r.sentAt?`Provider receipt: ${formatDateTime(r.sentAt,tz)}`:`Recorded: ${formatDateTime(r.createdAt,tz)}`}</p>
            <details className="rounded-control border border-line p-3 text-sm">
              <summary className="cursor-pointer font-medium">View full supplier message</summary>
              <pre className="mt-2 whitespace-pre-wrap break-words font-sans text-xs text-soft">{r.body||"No retained body"}</pre>
            </details>
          </li>)}</ul>}
        <div className="flex gap-4 px-5 py-3 text-xs">{flags.after?<Link className="text-accent underline" href={flags.enquiry?`/suppliers/outreach?enquiry=${encodeURIComponent(flags.enquiry)}`:"/suppliers/outreach"}>Latest messages</Link>:null}{timeline.length===100?<Link className="text-accent underline" href={`/suppliers/outreach?after=${encodeURIComponent(timeline[timeline.length-1].id)}${flags.enquiry?"&enquiry="+encodeURIComponent(flags.enquiry):""}`}>Older messages</Link>:null}</div>
      </AgentQueue>
      {!flags.enquiry?<><Notice tone="info" title="Historical drafts cannot be dispatched">
        Original evidence is preserved. Open Enquiries to follow authorized current supplier outreach.
      </Notice>

      <AgentQueue id="outreach-queue" title="Historical drafts" count={drafts.length}>
        {drafts.length === 0 ? (
          <EmptyState
            title="No drafted RFQs"
            description="No previous draft records are available."
          />
        ) : (
          <div className="divide-y divide-line">
            {drafts.map((draft) => {
              const blocked = draft.supplier.doNotContact || draft.supplier.status === "BLOCKED";
              const quality = parseJson<{ findings?: Array<{ severity: string; message: string }> }>(
                draft.draftQualityJson ?? "{}",
                {},
              );
              const qualityErrors = (quality.findings ?? []).filter((finding) => finding.severity === "error");
              return (
                <div key={draft.id} className="flex gap-4 px-5 py-4 sm:px-6">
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
                      View original draft
                    </Link>
                    {blocked ? (
                      <span className="mt-1 block text-[11px] text-warn">
                        This supplier is excluded from contact. Clear the block on the supplier record only if that is intended.
                      </span>
                    ) : null}
                  </span>
                </div>
              );
            })}
          </div>
        )}
      </AgentQueue></>:null}
    </AgentWorkspace>
  );
}
