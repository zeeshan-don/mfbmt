import Link from "next/link";
import { notFound } from "next/navigation";
import { db } from "@/lib/db";
import { requireOwner } from "@/lib/auth";
import { parseJson } from "@/lib/json";
import { formatMoney, timeAgo, truncate } from "@/lib/format";
import { Badge, Button, ButtonLink, Card, CardHeader, Notice, PageHeader } from "@/components/ui";
import { nativeApprovalBlock } from "@/lib/procurement/nativeApprovalGate";
import { editSupplierDraftCoverNoteAction } from "@/app/actions/supplierDraftCoverNote";
import { supplierCoverNote, supplierAcknowledgementNote, hasSupplierCoverNote } from "@/lib/commercial/supplierDraftCoverNote";
import { approveAndSendAction, decideApprovalAction } from "@/app/actions/approvals";

export const dynamic = "force-dynamic";

function text(value: unknown): string {
  if (value == null) return "—";
  if (typeof value === "string") return value;
  if (typeof value === "number") return String(value);
  return JSON.stringify(value);
}

function money(value: unknown, currency: unknown): string {
  const amount = typeof value === "number" ? value : Number(value);
  const code = typeof currency === "string" && currency ? currency : "AED";
  return Number.isFinite(amount) ? `${code} ${amount.toFixed(2)}` : "—";
}

export default async function ApprovalDetailPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ error?: string; sent?: string }>;
}) {
  const user = await requireOwner();
  const tz = user.organizationTimezone;
  const { id } = await params;
  const flags = await searchParams;

  const approval = await db.approval.findUnique({
    where: { id },
    include: { enquiry: true, decidedBy: { select: { name: true } } },
  });
  if (!approval) notFound();
  const payload = parseJson<Record<string, unknown>>(approval.payloadJson, {});
  const category = approval.category ?? approval.type;
  const isCommercial = ["CUSTOMER_QUOTATION", "SUPPLIER_PO", "CUSTOMER_INVOICE"].includes(approval.type);
  const items = Array.isArray(payload.items) ? (payload.items as Array<Record<string, unknown>>) : [];
  const evidenceLines = Array.isArray(payload.evidenceLines) ? (payload.evidenceLines as Array<Record<string, unknown>>) : [];
  const warnings = Array.isArray(payload.warnings) ? (payload.warnings as string[]) : [];
  const offers = Array.isArray(payload.offers) ? (payload.offers as Array<Record<string, unknown>>) : [];
  const po = approval.type === "SUPPLIER_PO" ? await db.purchaseOrder.findUnique({ where: { id: approval.entityId }, include: { supplier: true, salesOrder: true } }) : null;
  const quotation = approval.type === "CUSTOMER_QUOTATION" ? await db.customerQuotation.findUnique({ where: { id: approval.entityId }, select: { id: true, status: true, quoteNumber: true, sentAt: true } }) : null;
  const invoice = approval.type === "CUSTOMER_INVOICE" ? await db.customerInvoice.findUnique({ where: { id: approval.entityId }, select: { id: true, invoiceNumber: true, status: true, sentAt: true } }) : null;

  const document = quotation ?? po ?? invoice;
  const canSendApproved = isCommercial && approval.status === "APPROVED" &&
    Boolean(approval.contentHash && !approval.invalidatedAt && (!approval.expiresAt || approval.expiresAt.getTime() >= Date.now())) &&
    Boolean(document && !document.sentAt && (invoice ? ["ISSUED", "AWAITING_APPROVAL"].includes(document.status) : document.status === "APPROVED"));

  const approvalTarget={organizationId:user.organizationId,type:approval.type,entityId:approval.entityId,approvalId:approval.id,actorId:user.id};
  const releaseBlock=approval.status==="PENDING"||canSendApproved?await nativeApprovalBlock(db,{...approvalTarget,stage:approval.status==="PENDING"?"APPROVE":"SEND"}).catch(()=>"The current approval binding could not be verified. No action was executed."):null;
  const rejectBlock=approval.status==="PENDING"?await nativeApprovalBlock(db,{...approvalTarget,stage:"REJECT"}).catch(()=>"The current approval binding could not be verified."):null;

  return (
    <div className="max-w-full space-y-5 overflow-x-hidden">
      <PageHeader
        title={
          approval.type === "CUSTOMER_QUOTATION" ? "Customer quotation approval"
            : approval.type === "SUPPLIER_PO" ? "Supplier purchase approval"
              : approval.type === "CUSTOMER_INVOICE" ? "Customer invoice approval"
                : "Approval review"
        }
        description={`${String(payload.quoteNumber ?? payload.poNumber ?? payload.invoiceNumber ?? payload.description ?? approval.type)} · requested ${timeAgo(approval.createdAt, tz)}`}
      />

      {po && approval.status==="PENDING" && !releaseBlock && approval.contentHash && !hasSupplierCoverNote(po.supplierNotes) ? <Card><CardHeader title="Edit supplier purchase draft" description="Add one standard administrative note. Verified recipient, products, quantities, prices and terms stay unchanged. A fresh approval is required. Material changes need newly verified supplier terms and a new purchase draft; requesting changes does not itself send anything."/><form action={editSupplierDraftCoverNoteAction} className="space-y-3 p-4"><input type="hidden" name="approvalId" value={approval.id}/><input type="hidden" name="contentHash" value={approval.contentHash}/><label className="block text-xs text-soft">Choose one administrative note<select name="note" className="block w-full rounded border border-line p-2" required><option value="THANK_YOU">{supplierCoverNote}</option><option value="ACKNOWLEDGE">{supplierAcknowledgementNote}</option></select></label><Button variant="secondary" type="submit">Add note and review new draft</Button></form></Card>:null}
      {flags.error ? <Notice tone="warn">{flags.error}</Notice> : null}
      {flags.sent ? <Notice tone="ok">Approved and sent. The recorded outbound payload and attachment are available in the outbound ledger.</Notice> : null}

      <div className="flex flex-wrap items-center gap-2">
        <Badge tone={approval.status === "PENDING" ? "accent" : "neutral"}>{approval.status.replaceAll("_", " ").toLowerCase()}</Badge>
        <Badge>{category.replaceAll("_", " ").toLowerCase()}</Badge>
        {approval.enquiryId ? <Link href={`/enquiries/${approval.enquiryId}`} className="text-xs text-accent hover:underline">{approval.enquiry?.publicRef ?? "Enquiry"}</Link> : null}
        {quotation ? <Link href={`/quotations/${quotation.id}`} className="text-xs text-accent hover:underline">Edit draft · {quotation.quoteNumber}</Link> : null}
        {po ? <Link href={`/orders/${po.salesOrderId}`} className="text-xs text-accent hover:underline">Open order {po.salesOrder.orderNumber}</Link> : null}
      </div>

      {warnings.length > 0 ? (
        <Notice tone="warn" title="Warnings">{warnings.join(" ")}</Notice>
      ) : null}

      <div className="grid gap-4 lg:grid-cols-3">
        <Card className="lg:col-span-2">
          <CardHeader title="Financial and commercial summary" description="Bound to the exact document version, recipient and attachment." />
          <div className="grid gap-x-6 gap-y-2 px-4 pb-4 text-sm sm:grid-cols-2">
            {category === "CUSTOMER_QUOTATION" || approval.type === "CUSTOMER_QUOTATION" ? (
              <>
                <p><span className="text-muted">Customer: </span>{text(payload.customerName)}</p>
                <p><span className="text-muted">Enquiry reference: </span>{text(payload.enquiryRef)}</p>
                <p><span className="text-muted">Item count: </span>{text(payload.itemCount)}</p>
                <p><span className="text-muted">Recommended selling price: </span>{money(payload.recommendedSellingPrice, payload.currency)}</p>
                <p><span className="text-muted">Internal purchasing cost: </span>{money(payload.internalPurchasingCost, payload.currency)}</p>
                <p><span className="text-muted">Expected gross profit: </span>{money(payload.expectedGrossProfit, payload.currency)}</p>
                <p><span className="text-muted">Gross margin: </span>{payload.grossMarginPct == null ? "—" : `${Number(payload.grossMarginPct).toFixed(2)}%`}</p>
                <p><span className="text-muted">Delivery: </span>{text(payload.delivery)}</p>
                <p><span className="text-muted">Validity: </span>{text(payload.validity)}</p>
                <p><span className="text-muted">Recipient: </span>{text(approval.boundRecipient??payload.recipient)}</p>
              </>
            ) : null}
            {category === "SUPPLIER_PURCHASE" || approval.type === "SUPPLIER_PO" ? (
              <>
                <p><span className="text-muted">Supplier: </span>{text(payload.supplierName)}</p>
                <p><span className="text-muted">Related customer orders: </span>{Array.isArray(payload.relatedCustomerOrders) ? (payload.relatedCustomerOrders as string[]).join(", ") : "—"}</p>
                <p><span className="text-muted">Item count: </span>{text(payload.itemCount)}</p>
                <p><span className="text-muted">Original comparable quotation: </span>{money(payload.originalComparableQuotation, payload.currency)}</p>
                <p><span className="text-muted">Final negotiated purchasing cost: </span>{money(payload.finalNegotiatedPurchasingCost, payload.currency)}</p>
                {payload.supplierShipmentCharge&&typeof payload.supplierShipmentCharge==="object"?<><p><span className="text-muted">Goods subtotal: </span>{money(payload.goodsSubtotal,payload.currency)}</p><p><span className="text-muted">Supplier-payable shipment: </span>{money((payload.supplierShipmentCharge as {amount?:unknown}).amount,payload.currency)}</p><p><span className="text-muted">Supplier tax: </span>{money(payload.taxAmount,payload.currency)}</p></>:null}
                <p><span className="text-muted">Negotiated reduction: </span>{money(payload.negotiatedReduction, payload.currency)}</p>
                <p><span className="text-muted">Delivery commitment: </span>{text(payload.deliveryCommitment)}</p>
                <p><span className="text-muted">Specification verification: </span>{text(payload.specificationVerification)}</p>
                <p><span className="text-muted">Customer acceptance status: </span>{text(payload.customerAcceptanceStatus)}</p>
              </>
            ) : null}
            {category === "CUSTOMER_INVOICE" || approval.type === "CUSTOMER_INVOICE" ? (
              <>
                <p><span className="text-muted">Invoice: </span>{text(payload.invoiceNumber)}</p>
                <p><span className="text-muted">Customer: </span>{text(payload.customerName)}</p>
                <p><span className="text-muted">Order: </span>{text(payload.salesOrderNumber)}</p>
                <p><span className="text-muted">Item count: </span>{text(payload.itemCount)}</p>
                <p><span className="text-muted">Total: </span>{money(payload.total, payload.currency)}</p>
                <p><span className="text-muted">Invoice date: </span>{text(payload.invoiceDate)}</p>
                <p><span className="text-muted">Due date: </span>{text(payload.dueDate)}</p>
                <p><span className="text-muted">Recipient: </span>{text(approval.boundRecipient??payload.recipient)}</p>
              </>
            ) : null}
            {!isCommercial ? (
              <>
                <p><span className="text-muted">Subject: </span>{truncate(text(payload.description ?? payload.body ?? approval.type), 120)}</p>
                <p><span className="text-muted">Supplier: </span>{text(payload.supplierName)}</p>
                <p><span className="text-muted">Unpriced lines: </span>{Array.isArray(payload.unpriced) ? (payload.unpriced as string[]).length : 0}</p>
              </>
            ) : null}
          </div>

          {items.length > 0 ? (
            <div className="border-t border-line px-4 pb-4 pt-3">
              <details open>
                <summary className="cursor-pointer text-xs font-semibold text-soft">Expandable item prices ({items.length})</summary>
                <div className="mt-2 max-w-full overflow-x-auto">
                  <table className="w-full min-w-[560px] text-left text-xs">
                    <thead className="text-[10px] uppercase tracking-wide text-muted">
                      <tr><th className="py-1 pr-3">Product</th><th className="py-1 pr-3">Qty</th><th className="py-1 pr-3">Unit price</th><th className="py-1 pr-3">Internal cost</th><th className="py-1 pr-3">Line total</th><th className="py-1 pr-3">Lead time</th></tr>
                    </thead>
                    <tbody className="divide-y divide-line">
                      {items.map((item, index) => (
                        <tr key={index}>
                          <td className="py-1.5 pr-3 text-soft">{text(item.description)}</td>
                          <td className="py-1.5 pr-3 tabular">{text(item.quantity)} {text(item.unit)}</td>
                          <td className="py-1.5 pr-3 tabular">{money(item.unitPrice, payload.currency)}</td>
                          <td className="py-1.5 pr-3 tabular">{item.costPrice == null || item.costPrice === "" ? "—" : money(item.costPrice, payload.currency)}</td>
                          <td className="py-1.5 pr-3 tabular">{money(item.lineTotal, payload.currency)}</td>
                          <td className="py-1.5 pr-3">{item.leadTimeDays == null ? "—" : `${String(item.leadTimeDays)} days`}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </details>
            </div>
          ) : null}

          {offers.length > 0 ? (
            <div className="border-t border-line px-4 pb-4 pt-3">
              <p className="text-xs font-semibold text-soft">Supplier offers</p>
              <ul className="mt-2 space-y-1 text-xs">
                {offers.map((offer, index) => (
                  <li key={index} className="flex flex-wrap justify-between gap-2 rounded-control border border-line px-2 py-1.5">
                    <span>{text(offer.supplierName)} · {text(offer.productTitle ?? offer.description)}</span>
                    <span className="tabular">{money(offer.unitPrice, offer.currency)} · {offer.isEligible ? "eligible" : "not eligible"}</span>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}

          {evidenceLines.length > 0 ? (
            <div className="border-t border-line px-4 pb-4 pt-3">
              <p className="text-xs font-semibold text-soft">Source evidence</p>
              <ul className="mt-2 space-y-2 text-[11px] text-muted">
                {evidenceLines.map((entry, index) => (
                  <li key={index} className="rounded-control border border-line bg-bg/40 px-3 py-2 font-mono">
                    <p className="text-soft">Line {String(entry.lineNo ?? index + 1)} · {String(entry.description ?? "")}</p>
                    <p>Offer version: {String(entry.offerVersionId ?? "—")} · Batch: {String(entry.batchId ?? "—")} · Batch line: {String(entry.batchLineId ?? "—")}</p>
                    <p>Source reply: {String(entry.sourceReplyId ?? "—")} · Original: {String(entry.originalUnitPrice ?? "—")} · Final: {String(entry.finalUnitPrice ?? "—")}</p>
                    {entry.evidenceJson ? <details><summary className="cursor-pointer text-accent">Evidence JSON</summary><pre className="mt-1 overflow-x-auto whitespace-pre-wrap text-[10px]">{String(entry.evidenceJson)}</pre></details> : null}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </Card>

        <div className="space-y-4">
          <Card>
            <CardHeader title="Preview and evidence" description="Previews use the exact deterministic document builder." />
            <div className="space-y-2 px-4 pb-4 text-xs">
              {isCommercial ? (
                <>
                  <a className="block text-accent hover:underline" href={`/api/approvals/${approval.id}/preview`} target="_blank" rel="noreferrer">Open PDF preview</a>
                  <a className="block text-accent hover:underline" href={`/api/approvals/${approval.id}/preview?format=email`} target="_blank" rel="noreferrer">Open email preview</a>
                </>
              ) : (
                <p className="text-muted">No generated PDF for this approval type.</p>
              )}
              {approval.enquiryId ? <Link className="block text-accent hover:underline" href={`/enquiries/${approval.enquiryId}`}>Open enquiry {approval.enquiry?.publicRef ?? ""}</Link> : null}
              {po ? <Link className="block text-accent hover:underline" href={`/orders/${po.salesOrderId}`}>Open linked order</Link> : null}
              {quotation ? <Link className="block text-accent hover:underline" href={`/quotations/${quotation.id}`}>Edit quotation draft</Link> : null}
              {invoice ? <p className="text-muted">Invoice {invoice.invoiceNumber} · {invoice.status.toLowerCase()}{invoice.sentAt ? " · sent" : " · not sent"}</p> : null}
              {approval.contentHash ? (
                <details className="pt-1">
                  <summary className="cursor-pointer text-muted">Approval binding</summary>
                  <p className="mt-1 break-all font-mono text-[10px] text-muted">{approval.contentHash}</p>
                  <p className="mt-1 text-[10px] text-muted">Version: {approval.documentVersion ?? "—"} · Recipient: {approval.boundRecipient ?? "—"}</p>
                  <p className="mt-1 text-[10px] text-muted">From: {approval.boundSender ?? "—"} · Mailbox: {approval.boundMailboxRole ?? "single mailbox"}</p>
                  <p className="mt-1 text-[10px] text-muted">Attachment: {typeof (payload as Record<string, unknown>).attachmentFilename === "string" ? String((payload as Record<string, unknown>).attachmentFilename) : "—"}</p>
                </details>
              ) : null}
            </div>
          </Card>

          {approval.status === "PENDING" ? (
            <Card>
              <CardHeader title="Decision" description="Owner only. Actions are recorded in the audit trail." />
              <div className="space-y-3 px-4 pb-4">
                {releaseBlock ? <Notice tone="warn">{releaseBlock}</Notice> : isCommercial ? (
                  <form action={approveAndSendAction} className="space-y-2">
                    <input type="hidden" name="approvalId" value={approval.id} />
                    <label className="block text-[11px] text-muted">
                      Reason / margin exception (if needed)
                      <input name="reason" className="mt-1 block w-full rounded-control border border-line bg-bg px-2 py-1 text-xs text-ink" />
                    </label>
                    <Button type="submit" variant="primary" className="w-full">Approve &amp; Send</Button>
                  </form>
                ) : (
                  <form action={decideApprovalAction} className="space-y-2">
                    <input type="hidden" name="approvalId" value={approval.id} />
                    <input type="hidden" name="decision" value="APPROVED" />
                    <Button type="submit" variant="primary" className="w-full">Approve</Button>
                  </form>
                )}
                {isCommercial && !releaseBlock ? (
                  <form action={decideApprovalAction}>
                    <input type="hidden" name="approvalId" value={approval.id} />
                    <input type="hidden" name="decision" value="APPROVED" />
                    <input type="hidden" name="returnTo" value="list" />
                    <Button type="submit" variant="secondary" className="w-full">Approve without sending</Button>
                  </form>
                ) : null}
                {!rejectBlock ? <><form action={decideApprovalAction} className="space-y-2">
                  <input type="hidden" name="approvalId" value={approval.id} />
                  <input type="hidden" name="decision" value="REJECTED" />
                  <label className="block text-[11px] text-muted">
                    Rejection reason
                    <input name="reason" className="mt-1 block w-full rounded-control border border-line bg-bg px-2 py-1 text-xs text-ink" />
                  </label>
                  <Button type="submit" variant="secondary" className="w-full">Reject</Button>
                </form>
                <form action={decideApprovalAction}>
                  <input type="hidden" name="approvalId" value={approval.id} />
                  <input type="hidden" name="decision" value="CHANGES_REQUESTED" />
                  <input type="hidden" name="returnTo" value="list" />
                  <Button type="submit" variant="ghost" className="w-full">Request changes</Button>
                </form>
                </> : null}
                <ButtonLink href="/approvals" variant="ghost" size="sm">Back to approvals</ButtonLink>
              </div>
            </Card>
          ) : (
            <Card>
              <CardHeader title="Decision record" description={`Decided ${approval.decidedAt ? timeAgo(approval.decidedAt, tz) : "—"}`} />
              <div className="space-y-1 px-4 pb-4 text-xs">
                <p><span className="text-muted">Status: </span>{approval.status.replaceAll("_", " ").toLowerCase()}</p>
                <p><span className="text-muted">By: </span>{approval.decidedBy?.name ?? "Owner"}</p>
                {approval.reason ? <p><span className="text-muted">Reason: </span>{approval.reason}</p> : null}
                {approval.invalidatedReason ? <p className="text-warn">{approval.invalidatedReason}</p> : null}
                {canSendApproved && releaseBlock ? <Notice tone="warn">{releaseBlock}</Notice> : null}
                {canSendApproved && !releaseBlock ? (
                  <form action={approveAndSendAction} className="py-2">
                    <input type="hidden" name="approvalId" value={approval.id} />
                    <Button type="submit" variant="primary" className="w-full">Send approved document</Button>
                  </form>
                ) : null}
                <ButtonLink href="/approvals" variant="secondary" size="sm">Back to approvals</ButtonLink>
              </div>
            </Card>
          )}
        </div>
      </div>
    </div>
  );
}
