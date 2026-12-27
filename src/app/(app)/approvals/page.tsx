import {ownerPendingApprovals} from "@/lib/automation/ownerWorkspaceStatus";
import Link from "next/link";
import { db } from "@/lib/db";
import { requireOwner } from "@/lib/auth";
import { parseJson } from "@/lib/json";
import { formatMoney, timeAgo, truncate } from "@/lib/format";
import { Badge, Card, CardHeader, Notice, PageHeader, statusTone } from "@/components/ui";
import { RETIRED_PROCUREMENT_REASON } from "@/lib/procurement/retiredWorkflow";
import { nativeApprovalBlock, isProcurementDocumentApproval, retiredProcurementApprovalTypes } from "@/lib/procurement/nativeApprovalGate";
import { ApprovalSections, type ApprovalItemView } from "@/components/approvals-sections";

export const dynamic = "force-dynamic";

const CATEGORY_BY_TYPE: Record<string, string> = {
  CUSTOMER_QUOTATION: "CUSTOMER_QUOTATION",
  SUPPLIER_PO: "SUPPLIER_PURCHASE",
  CUSTOMER_INVOICE: "CUSTOMER_INVOICE",
};

export default async function ApprovalsPage({
  searchParams,
}: {
  searchParams: Promise<{ decided?: string; sent?: string; error?: string; bulk?: string; done?: string; excluded?: string }>;
}) {
  const user = await requireOwner();
  const tz = user.organizationTimezone;
  const flags = await searchParams;

  const current=await ownerPendingApprovals(user.organizationId);
  const currentIds=new Set(current.ids);
  const approvals = await db.approval.findMany({
    where: { status: "PENDING" },
    orderBy: { createdAt: "asc" },
    include: {
      enquiry: { select: { id: true, publicRef: true, customerName: true } },
    },
  });

  const decided = await db.approval.findMany({
    where: { status: { not: "PENDING" } },
    orderBy: { decidedAt: "desc" },
    take: 15,
    include: { enquiry: { select: { id: true, publicRef: true } }, decidedBy: { select: { name: true } } },
  });

  const caseKeys=approvals.filter(isProcurementDocumentApproval).flatMap(a=>a.enquiryId?["procurement.case.v2:"+a.enquiryId]:[]);
  const currentNativeKeys=new Set(caseKeys.length?(await db.appSetting.findMany({where:{organizationId:user.organizationId,key:{in:[...new Set(caseKeys)]}},select:{key:true}})).map(r=>r.key):[]);
  const items: ApprovalItemView[] = [];
  for(const approval of approvals) {
    const payload = parseJson<Record<string, unknown>>(approval.payloadJson, {});
    const category = approval.category ?? CATEGORY_BY_TYPE[approval.type] ?? "EXCEPTION";
    const warnings = Array.isArray(payload.warnings) ? (payload.warnings as string[]) : [];
    let excludedReason: string | null = retiredProcurementApprovalTypes.some(t=>t===approval.type)||isProcurementDocumentApproval(approval)&&(!approval.enquiryId||!currentNativeKeys.has("procurement.case.v2:"+approval.enquiryId))?RETIRED_PROCUREMENT_REASON:null;
    if (!excludedReason && approval.expiresAt && approval.expiresAt.getTime() < Date.now()) excludedReason = "Approval expired.";
    else if (!excludedReason && approval.status !== "PENDING") excludedReason = "Already decided or invalidated.";
    else if (!excludedReason && warnings.some((warning) => /no price|missing/i.test(warning))) excludedReason = warnings.join(" ");
    else if (!excludedReason && category === "SUPPLIER_PURCHASE" && String(payload.customerAcceptanceStatus ?? "") !== "CONVERTED") excludedReason = "Verified customer acceptance is missing.";
    if(!excludedReason) excludedReason=await nativeApprovalBlock(db,{organizationId:user.organizationId,type:approval.type,entityId:approval.entityId,approvalId:approval.id,actorId:user.id,stage:"APPROVE"}).catch(()=>"Current approval binding could not be verified.");
    items.push({
      id: approval.id,
      type: approval.type,
      category,
      createdAtLabel: timeAgo(approval.createdAt, tz),
      enquiryId: approval.enquiryId ?? approval.enquiry?.id ?? null,
      enquiryRef: approval.enquiry?.publicRef ?? (typeof payload.enquiryRef === "string" ? payload.enquiryRef : null),
      payload: {
        ...payload,
        recipient:approval.boundRecipient??payload.recipient,
        sender:approval.boundSender??payload.sender,
        customerName: payload.customerName ?? approval.enquiry?.customerName ?? null,
      },
      excludedReason,
    });
  }

  return (
    <div className="space-y-5">
      <PageHeader
        title="Approvals"
        description="Review and send the customer quotation first. Approve supplier purchases only after the customer has accepted."
        actions={<Link href="/price-review" className="text-xs text-accent hover:underline">Commercial comparison history</Link>}
      />

      {flags.error ? <Notice tone="warn">{flags.error}</Notice> : null}
      {flags.sent ? <Notice tone="ok">Approved and sent through the recorded outbound ledger.</Notice> : null}
      {flags.decided ? <Notice tone="ok">Decision recorded.</Notice> : null}
      {flags.bulk ? (
        <Notice tone={flags.excluded ? "warn" : "ok"}>
          Bulk {flags.bulk} completed for {flags.done ?? "0"} item(s)
          {flags.excluded ? `; ${flags.excluded} excluded because they were expired, changed, incomplete, disputed or blocked.` : "."}
        </Notice>
      ) : null}

      <Notice tone="info" title="Approval controls">
        Customer quotations and supplier purchase commitments are separate approvals. Approving a quotation never authorises a
        supplier purchase; approving a supplier purchase never sends a customer document. Bulk actions never mix categories.
      </Notice>

      <ApprovalSections items={items.filter(i=>currentIds.has(i.id))} />
      {items.some(i=>!currentIds.has(i.id))?<details className="rounded-card border border-line bg-surface p-4"><summary className="cursor-pointer text-sm font-medium">Held, expired or previous-workflow approval records</summary><p className="mt-2 text-xs text-muted">These records are not counted as current pending decisions. Their evidence remains available; a changing document still needs fresh approval.</p><ul className="mt-2 divide-y divide-line">{items.filter(i=>!currentIds.has(i.id)).map(i=><li key={i.id} className="py-2 text-xs"><Link className="text-accent hover:underline" href={`/approvals/${i.id}`}>{i.enquiryRef??"Approval record"} | {i.type.replaceAll("_"," ").toLowerCase()}</Link>{i.excludedReason?<p className="text-muted">{i.excludedReason}</p>:null}</li>)}</ul></details>:null}

      <Card>
        <CardHeader title="History" description="Permanent record of decisions, invalidations and who decided what and why." />
        {decided.length === 0 ? (
          <p className="px-4 py-5 text-sm text-muted">No decisions recorded yet.</p>
        ) : (
          <ul className="divide-y divide-line">
            {decided.map((approval) => {
              const payload = parseJson<{ quoteNumber?: string; poNumber?: string; invoiceNumber?: string; body?: string }>(approval.payloadJson, {});
              return (
                <li key={approval.id} className="flex flex-wrap items-center justify-between gap-2 px-4 py-3">
                  <div>
                    <p className="text-xs text-ink">
                      <Link href={`/approvals/${approval.id}`} className="hover:text-accent">
                        {approval.type.replaceAll("_", " ").toLowerCase()} · {approval.enquiry?.publicRef ?? "—"}
                        {payload.quoteNumber || payload.poNumber || payload.invoiceNumber ? ` · ${payload.quoteNumber ?? payload.poNumber ?? payload.invoiceNumber}` : ""}
                      </Link>
                    </p>
                    <p className="text-[11px] text-muted">
                      {approval.decidedBy?.name ?? "Owner"} · {timeAgo(approval.decidedAt ?? approval.createdAt, tz)}
                      {approval.reason ? ` · “${truncate(approval.reason, 80)}”` : ""}
                      {approval.invalidatedReason ? ` · ${truncate(approval.invalidatedReason, 90)}` : ""}
                    </p>
                  </div>
                  <Badge tone={statusTone(approval.status)}>{approval.status.replaceAll("_", " ").toLowerCase()}</Badge>
                </li>
              );
            })}
          </ul>
        )}
      </Card>
    </div>
  );
}
