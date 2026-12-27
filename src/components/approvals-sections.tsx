"use client";

import Link from "next/link";
import { useMemo, useState } from "react";
import { Badge, Button, Card, CardHeader, EmptyState } from "@/components/ui";
import { BadgeCheck, ChevronDown } from "lucide-react";
import { bulkApprovalsAction } from "@/app/actions/approvals";

export type ApprovalItemView = {
  id: string;
  type: string;
  category: string;
  createdAtLabel: string;
  enquiryId: string | null;
  enquiryRef: string | null;
  payload: Record<string, unknown>;
  excludedReason?: string | null;
};

function money(value: unknown, currency: unknown): string {
  if(value==null||value==="")return "-";
  const amount = typeof value === "number" ? value : Number(value);
  const code = typeof currency === "string" && currency ? currency : "AED";
  if (!Number.isFinite(amount)) return "—";
  return `${code} ${amount.toFixed(2)}`;
}

function text(value: unknown): string {
  if (value == null) return "—";
  if (typeof value === "string") return value;
  if (typeof value === "number") return String(value);
  return JSON.stringify(value);
}

function itemsOf(payload: Record<string, unknown>): Array<Record<string, unknown>> {
  const raw = payload.items;
  return Array.isArray(raw) ? (raw as Array<Record<string, unknown>>) : [];
}

function Summary({ item }: { item: ApprovalItemView }) {
  const p = item.payload;
  if (item.category === "CUSTOMER_QUOTATION") {
    return (
      <div className="grid gap-x-5 gap-y-1 text-xs sm:grid-cols-2 lg:grid-cols-3">
        <span><span className="text-muted">Customer: </span>{text(p.customerName)}</span><span className="break-words"><span className="text-muted">Recipient: </span>{text(p.recipient)}</span>
        <span><span className="text-muted">Enquiry: </span>{text(p.enquiryRef)}</span>
        <span><span className="text-muted">Items: </span>{text(p.itemCount)}</span>
        <span><span className="text-muted">Recommended selling price: </span>{money(p.recommendedSellingPrice, p.currency)}</span>
        <span><span className="text-muted">Internal purchasing cost: </span>{money(p.internalPurchasingCost, p.currency)}</span>
        <span><span className="text-muted">Expected gross profit: </span>{money(p.expectedGrossProfit, p.currency)}</span>
        <span><span className="text-muted">Gross margin: </span>{p.grossMarginPct == null ? "—" : `${Number(p.grossMarginPct).toFixed(2)}%`}</span>
        <span><span className="text-muted">Delivery: </span>{text(p.delivery)}</span>
        <span><span className="text-muted">Validity: </span>{text(p.validity)}</span>
      </div>
    );
  }
  if (item.category === "SUPPLIER_PURCHASE") {
    return (
      <div className="grid gap-x-5 gap-y-1 text-xs sm:grid-cols-2 lg:grid-cols-3">
        <span><span className="text-muted">Supplier: </span>{text(p.supplierName)}</span><span className="break-words"><span className="text-muted">Recipient: </span>{text(p.recipient)}</span>
        <span><span className="text-muted">Related customer orders: </span>{Array.isArray(p.relatedCustomerOrders) ? (p.relatedCustomerOrders as string[]).join(", ") : "—"}</span>
        <span><span className="text-muted">Items: </span>{text(p.itemCount)}</span>
        <span><span className="text-muted">Original comparable quotation: </span>{money(p.originalComparableQuotation, p.currency)}</span>
        <span><span className="text-muted">Final negotiated cost: </span>{money(p.finalNegotiatedPurchasingCost, p.currency)}</span>
        <span><span className="text-muted">Negotiated reduction: </span>{money(p.negotiatedReduction, p.currency)}</span>
        <span><span className="text-muted">Delivery commitment: </span>{text(p.deliveryCommitment)}</span>
        <span><span className="text-muted">Specification: </span>{text(p.specificationVerification)}</span>
        <span><span className="text-muted">Customer acceptance: </span>{text(p.customerAcceptanceStatus)}</span>
      </div>
    );
  }
  if (item.category === "CUSTOMER_INVOICE") {
    return (
      <div className="grid gap-x-5 gap-y-1 text-xs sm:grid-cols-2 lg:grid-cols-3">
        <span><span className="text-muted">Invoice: </span>{text(p.invoiceNumber)}</span>
        <span><span className="text-muted">Customer: </span>{text(p.customerName)}</span><span className="break-words"><span className="text-muted">Recipient: </span>{text(p.recipient)}</span>
        <span><span className="text-muted">Order: </span>{text(p.salesOrderNumber)}</span>
        <span><span className="text-muted">Items: </span>{text(p.itemCount)}</span>
        <span><span className="text-muted">Total: </span>{money(p.total, p.currency)}</span>
        <span><span className="text-muted">Invoice date: </span>{text(p.invoiceDate)}</span>
        <span><span className="text-muted">Due date: </span>{text(p.dueDate)}</span>
      </div>
    );
  }
  return (
    <div className="grid gap-x-5 gap-y-1 text-xs sm:grid-cols-2">
      <span><span className="text-muted">Subject: </span>{text(p.description ?? p.quoteNumber ?? p.body ?? item.type)}</span>
      {p.supplierName ? <><span><span className="text-muted">Supplier: </span>{text(p.supplierName)}</span><span className="break-words"><span className="text-muted">Recipient: </span>{text(p.recipient)}</span></> : null}
    </div>
  );
}

function PriceDetails({ item }: { item: ApprovalItemView }) {
  const p = item.payload;
  const rows = itemsOf(p);
  const evidence = Array.isArray(p.evidenceLines) ? (p.evidenceLines as Array<Record<string, unknown>>) : [];
  const warnings = Array.isArray(p.warnings) ? (p.warnings as string[]) : [];
  return (
    <details className="mt-2 rounded-control border border-line bg-bg/40">
      <summary className="flex cursor-pointer list-none items-center gap-1.5 px-3 py-2 text-[11px] font-medium text-soft">
        <ChevronDown size={13} aria-hidden /> Item prices, email and document preview
      </summary>
      <div className="space-y-3 border-t border-line px-3 py-3 text-xs">
        {warnings.length > 0 ? (
          <div className="rounded-control border border-warn/40 bg-warn/10 px-3 py-2 text-warn">
            {warnings.map((warning, index) => <p key={index}>{warning}</p>)}
          </div>
        ) : null}
        {rows.length > 0 ? (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[520px] text-left">
              <thead className="text-[10px] uppercase tracking-wide text-muted">
                <tr><th className="py-1 pr-3">Item</th><th className="py-1 pr-3">Qty</th><th className="py-1 pr-3">Unit price</th><th className="py-1 pr-3">Line total</th></tr>
              </thead>
              <tbody className="divide-y divide-line">
                {rows.map((row, index) => (
                  <tr key={index}>
                    <td className="py-1.5 pr-3 text-soft">{text(row.description)}</td>
                    <td className="py-1.5 pr-3 tabular">{text(row.quantity)} {text(row.unit)}</td>
                    <td className="py-1.5 pr-3 tabular">{money(row.unitPrice, p.currency)}</td>
                    <td className="py-1.5 pr-3 tabular">{money(row.lineTotal, p.currency)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : null}
        {evidence.length > 0 ? (
          <div className="space-y-2">
            <p className="text-[11px] font-semibold uppercase tracking-wide text-muted">Source evidence</p>
            {evidence.map((entry, index) => (
              <div key={index} className="rounded-control border border-line px-3 py-2 font-mono text-[10px] text-muted">
                <p className="text-soft">Line {String(entry.lineNo ?? index + 1)} · {String(entry.description ?? "")}</p>
                <p>Offer version: {String(entry.offerVersionId ?? "—")} · Batch: {String(entry.batchId ?? "—")} · Reply: {String(entry.sourceReplyId ?? "—")}</p>
                <p>Original unit: {String(entry.originalUnitPrice ?? "—")} · Final unit: {String(entry.finalUnitPrice ?? "—")}</p>
              </div>
            ))}
          </div>
        ) : null}
        <div className="rounded-control border border-line bg-surface px-3 py-2 text-[11px] text-soft">
          <p className="font-medium text-ink">Email preview</p>
          <p>To: {text(p.recipient)} · From: {text(p.sender)}</p>
          <p className="mt-1 text-muted">
            {item.category === "CUSTOMER_QUOTATION"
              ? `Quotation ${text(p.quoteNumber)} attached${p.attachmentFilename ? ` (${String(p.attachmentFilename)})` : ""}.`
              : item.category === "SUPPLIER_PURCHASE"
                ? `Purchase order ${text(p.poNumber)} attached${p.attachmentFilename ? ` (${String(p.attachmentFilename)})` : ""}.`
                : `Invoice ${text(p.invoiceNumber)} attached${p.attachmentFilename ? ` (${String(p.attachmentFilename)})` : ""}.`}
          </p>
        </div>
        {["CUSTOMER_QUOTATION", "SUPPLIER_PURCHASE", "CUSTOMER_INVOICE"].includes(item.category) ? (
          <div className="flex flex-wrap gap-3 text-xs">
            <a className="text-accent hover:underline" href={`/api/approvals/${item.id}/preview`} target="_blank" rel="noreferrer">
              Open secure PDF preview
            </a>
            <a className="text-accent hover:underline" href={`/api/approvals/${item.id}/preview?format=email`} target="_blank" rel="noreferrer">
              Open email preview
            </a>
            {item.category === "CUSTOMER_QUOTATION" && p.quotationId ? (
              <Link className="text-accent hover:underline" href={`/quotations/${String(p.quotationId)}`}>Edit draft</Link>
            ) : null}
            {item.category === "SUPPLIER_PURCHASE" && p.purchaseOrderId ? (
              <Link className="text-accent hover:underline" href={`/orders/${String(p.purchaseOrderId)}`}>Open order</Link>
            ) : null}
            {item.category === "CUSTOMER_INVOICE" && p.invoiceId ? (
              <Link className="text-accent hover:underline" href={`/approvals/${item.id}`}>Review invoice</Link>
            ) : null}
          </div>
        ) : null}
      </div>
    </details>
  );
}

function Section({
  title,
  description,
  category,
  items,
}: {
  title: string;
  description: string;
  category: string;
  items: ApprovalItemView[];
}) {
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const selectable = useMemo(() => items.filter((item) => !item.excludedReason), [items]);
  const totals = useMemo(() => {
    const selectedItems = items.filter((item) => selected.has(item.id));
    return {
      count: selectedItems.length,
      recipients: new Set(selectedItems.map((item) => String(item.payload.recipient ?? "")).filter(Boolean)).size,
      value: selectedItems.reduce((sum, item) => {
        const raw = item.category === "CUSTOMER_QUOTATION"
          ? item.payload.recommendedSellingPrice
          : item.category === "SUPPLIER_PURCHASE"
            ? item.payload.finalNegotiatedPurchasingCost
            : item.payload.total;
        return sum + (Number(raw) || 0);
      }, 0),
    };
  }, [items, selected]);

  function toggle(id: string) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  return (
    <Card>
      <CardHeader title={`${title} (${items.length})`} description={description} />
      {items.length === 0 ? (
        <EmptyState icon={<BadgeCheck size={18} aria-hidden />} title={`No pending ${title.toLowerCase()}`} description="Nothing is waiting in this section." />
      ) : (
        <div className="space-y-3 px-4 pb-4">
          <details className="rounded-control border border-line p-2"><summary className="cursor-pointer text-xs font-medium">Optional bulk approval controls</summary><div className="mt-2 space-y-2">
          {selectable.length > 0 ? (
            <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted">
              <label className="inline-flex items-center gap-1.5">
                <input
                  type="checkbox"
                  checked={selected.size > 0 && selected.size === selectable.length}
                  onChange={(event) => setSelected(event.target.checked ? new Set(selectable.map((item) => item.id)) : new Set())}
                />
                Select all eligible
              </label>
              <span>· {selected.size} selected · {totals.recipients} recipient(s) · aggregate {money(totals.value, "AED")}</span>
            </div>
          ) : (
            <p className="text-[11px] text-muted">No items in this section are eligible for bulk action.</p>
          )}
          <form action={bulkApprovalsAction} className="flex flex-wrap items-end gap-2">
            <input type="hidden" name="category" value={category} />
            <input type="hidden" name="approvalIds" value={[...selected].join(",")} />
            <input type="hidden" name="decision" value="APPROVED" />
            <label className="flex-1 text-[11px] text-muted">
              Bulk reason (required for exceptions)
              <input name="reason" placeholder="Optional bulk approval reason" className="mt-1 block w-full rounded-control border border-line bg-bg px-2 py-1 text-xs text-ink" />
            </label>
            <Button type="submit" size="sm" disabled={selected.size === 0}>
              Approve &amp; Send selected ({selected.size})
            </Button>
          </form>
</div></details>
          <ul className="space-y-2">
            {items.map((item) => {
              const eligible = !item.excludedReason && selectable.some((row) => row.id === item.id);
              return (
                <li key={item.id} className="rounded-control border border-line bg-surface/60 p-3">
                  <div className="flex items-start gap-3">
                    <input
                      type="checkbox"
                      aria-label={`Select approval ${item.id}`}
                      checked={selected.has(item.id)}
                      disabled={!eligible}
                      onChange={() => toggle(item.id)}
                      className="mt-1"
                    />
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-2">
                          <Badge tone="accent">{item.type.replaceAll("_", " ").toLowerCase()}</Badge>
                          {item.enquiryRef && item.enquiryId ? (
                            <Link href={`/enquiries/${item.enquiryId}`} className="text-xs text-soft hover:text-accent">{item.enquiryRef}</Link>
                          ) : null}
                          <span className="text-[11px] text-muted">{item.createdAtLabel}</span>
                        </div>
                        <div className="flex items-center gap-2">
                          <a href={`/api/approvals/${item.id}/preview`} target="_blank" rel="noreferrer" className="text-[11px] text-accent hover:underline">PDF</a>
                          <Link href={`/approvals/${item.id}`} className="rounded-control border border-line px-2 py-1 text-[11px] text-soft hover:bg-elevated">Review and decide</Link>
                        </div>
                      </div>
                      <Summary item={item} />
                      {item.excludedReason ? <p className="mt-1 text-[11px] text-warn">Not ready to send: {item.excludedReason}</p> : null}
                      <PriceDetails item={item} />
                    </div>
                  </div>
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </Card>
  );
}

export function ApprovalSections({ items }: { items: ApprovalItemView[] }) {
  return (
    <div className="space-y-4">
      <Section title="Customer quotations" description="Recommended selling prices, purchasing cost, profit and margin." category="CUSTOMER_QUOTATION" items={items.filter((item) => item.category === "CUSTOMER_QUOTATION")} />
      <Section title="Supplier purchases" description="Purchase commitments after verified customer acceptance." category="SUPPLIER_PURCHASE" items={items.filter((item) => item.category === "SUPPLIER_PURCHASE")} />
      <details className="rounded-card border border-line bg-surface p-3"><summary className="cursor-pointer text-sm font-medium">Other accounting and exceptional decisions ({items.filter(i=>!["CUSTOMER_QUOTATION","SUPPLIER_PURCHASE"].includes(i.category)).length})</summary><div className="mt-3 space-y-3"><Section title="Customer invoices" description="Eligible invoice drafts for transmission." category="CUSTOMER_INVOICE" items={items.filter((item) => item.category === "CUSTOMER_INVOICE")} /><Section title="Exceptions" description="Policy-blocked or exceptional decisions." category="EXCEPTION" items={items.filter((item) => item.category === "EXCEPTION")} /></div></details>
    </div>
  );
}
