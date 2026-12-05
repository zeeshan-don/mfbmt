import Link from "next/link";
import { requireOwner } from "@/lib/auth";
import { db } from "@/lib/db";
import { parseJson } from "@/lib/json";
import { getSettingJson } from "@/lib/settings";
import { formatDateTime } from "@/lib/format";
import { Button, ButtonLink, Card, CardHeader, inputClass, Notice, PageHeader } from "@/components/ui";
import { HISTORY_SETTING } from "@/lib/pricing/whatsAppHistory";
import { priceReplyMode, priceReplyReviewKey } from "@/lib/pricing/customerPriceReply";
import {
  addHistoricalPriceExcerptAction, disableApprovedSellingPrice, queuePriceHistoryReview, refreshPriceReplyAction, replyWithApprovedPrice, replyWithApprovedPriceEmail, requestPriceHistoryAction,
  reviewPriceHistoryAction, saveApprovedSellingPrice, savePriceReplySettings,
} from "@/app/actions/priceReplies";

export const dynamic = "force-dynamic";

type Observation = { product: string; priceText: string; currency: string | null; unit: string | null; quantity: string | null; basis: string; quote: string };

export default async function InventoryPriceRepliesPage({ searchParams }: {
  searchParams: Promise<{ saved?: string; error?: string; sku?: string }>;
}) {
  const owner = await requireOwner();
  const params = await searchParams;
  const [mode, history, prices, replies, historyRows] = await Promise.all([
    priceReplyMode(),
    getSettingJson(HISTORY_SETTING, false),
    db.approvedSellingPrice.findMany({ include: { product: true }, orderBy: [{ active: "desc" }, { updatedAt: "desc" }], take: 40 }),
    db.customerPriceReply.findMany({
      include: { message: { select: { body: true, enquiryId: true, receivedAt: true, channel: true, subject: true } } },
      orderBy: { createdAt: "desc" }, take: 30,
    }),
    db.whatsAppPriceMessage.findMany({
      where: { direction: "OUTBOUND", body: { not: null } }, orderBy: { occurredAt: "desc" }, take: 30,
    }),
  ]);
  return (
    <div className="space-y-5">
      <PageHeader title="WhatsApp price replies" description="Approve selling prices, review historical quotes and control which replies go to customers."
        actions={<ButtonLink href="/inventory" size="sm" variant="ghost">Back to inventory</ButtonLink>} />
      {params.error && <Notice tone="warn">{params.error}</Notice>}
      {params.saved && <Notice tone="ok">{params.saved}</Notice>}

      <Card>
        <CardHeader title="Reply settings" description="Start in draft mode. Automatic replies require an exact request, an approved SKU and enough recently checked stock." />
        <form action={savePriceReplySettings} className="space-y-3 px-4 py-4">
          <label className="block text-sm">Reply mode
            <select name="mode" defaultValue={mode} className={`${inputClass} ml-3`}>
              <option value="OFF">Off</option><option value="DRAFT">Draft for owner review</option><option value="AUTO">Auto-send for approved SKUs</option>
            </select>
          </label>
          <label className="block text-sm"><input type="checkbox" name="confirmAuto" /> Allow live customer replies for SKUs marked for auto-send</label>
          <label className="block text-sm"><input type="checkbox" name="history" defaultChecked={history} /> Capture eligible WhatsApp text for price review</label>
          <Button>Save settings</Button>
        </form>
      </Card>

      <Card>
        <CardHeader title="Approve a selling price" description="Prices are in AED and follow the inventory unit for the SKU. Expiry is the end of the selected day in UAE time." />
        <form action={saveApprovedSellingPrice} className="grid gap-3 px-4 py-4 sm:grid-cols-3">
          <label className="text-sm">Exact SKU<input className={`${inputClass} mt-1 w-full`} name="sku" maxLength={180} required defaultValue={params.sku} /></label>
          <label className="text-sm">Unit price (AED)<input className={`${inputClass} mt-1 w-full`} name="amount" inputMode="decimal" placeholder="2.30" required /></label>
          <label className="text-sm">VAT treatment
            <select name="tax" className={`${inputClass} mt-1 w-full`} required defaultValue="">
              <option value="" disabled>Select VAT treatment</option><option value="EXCLUDED">Excludes VAT</option><option value="INCLUDED">Includes VAT</option>
            </select>
          </label>
          <label className="text-sm">Valid through<input className={`${inputClass} mt-1 w-full`} name="expiry" type="date" required /></label>
          <label className="text-sm">Maximum quantity<input className={`${inputClass} mt-1 w-full`} name="limit" type="number" min="1" max="100000" step="1" placeholder="Required for auto-send" /></label>
          <label className="self-end py-2 text-sm"><input type="checkbox" name="autoReply" /> Allow this price in auto-replies</label>
          <div><Button variant="primary">Approve selling price</Button></div>
        </form>
        <ul className="divide-y divide-line px-4">
          {prices.map((price) => (
            <li key={price.id} className="flex flex-wrap items-center justify-between gap-2 py-2 text-sm">
              <span>{price.product.sku} · {price.product.name} · AED {(price.amountFils / 100).toFixed(2)} / {price.unit} · {price.active ? "Approved" : "Disabled"} · {price.autoReply ? "Auto-send" : "Review"}</span>
              {price.active && <form action={disableApprovedSellingPrice}>
                <input type="hidden" name="id" value={price.id} /><Button size="sm" variant="ghost">Disable</Button>
              </form>}
            </li>
          ))}
        </ul>
      </Card>

      <Card>
        <CardHeader title="Recent price replies" description="Drafts appear here automatically after a customer price request. Review the original request and the exact outgoing text, then click Approve and send (WhatsApp) or Send price reply by email. A staff reply or newer request can block sending." />
        <div className="space-y-4 px-4 py-4">
          {replies.length === 0 && <p className="text-sm text-soft">No price replies have been prepared yet.</p>}
          {replies.map((draft) => (
            <article key={draft.id} className="space-y-2 rounded-card border border-line p-3">
              <p className="text-sm font-medium">{draft.status.replaceAll("_", " ")} · {formatDateTime(draft.message.receivedAt, owner.organizationTimezone)}
                {draft.message.enquiryId && <> · <Link className="underline" href={`/enquiries/${draft.message.enquiryId}`}>Open enquiry</Link></>}
              </p>
              <p className="whitespace-pre-wrap break-words text-sm text-soft">{draft.message.body}</p>
              {draft.quotationRequestedAt && <p className="text-sm font-medium">Customer requested a formal quotation.</p>}
              <pre className="whitespace-pre-wrap break-words rounded-control bg-bg p-3 font-sans text-sm">{draft.body}</pre>
              {draft.lastDetail && <p className="text-sm text-soft">{draft.lastDetail}</p>}
              {draft.status === "DRAFT" && <div className="space-y-2">
                <p className="text-[11px] text-muted">Sending uses the exact text shown above. The draft is never sent automatically; you must click the button below.</p>
                <div className="flex flex-wrap gap-2">
                {draft.message.channel === "EMAIL" ? (
                  <form action={replyWithApprovedPriceEmail}>
                    <input type="hidden" name="id" value={draft.id} />
                    <input type="hidden" name="reviewKey" value={priceReplyReviewKey(draft)} />
                    <Button size="sm" variant="primary">Send price reply by email</Button>
                  </form>
                ) : (
                  <form action={replyWithApprovedPrice}>
                    <input type="hidden" name="id" value={draft.id} />
                    <input type="hidden" name="reviewKey" value={priceReplyReviewKey(draft)} />
                    <Button size="sm" variant="primary">Approve and send</Button>
                  </form>
                )}
                <form action={refreshPriceReplyAction}>
                  <input type="hidden" name="id" value={draft.id} /><Button size="sm" variant="ghost">Refresh approved price</Button>
                </form>
              </div>
              </div>}
            </article>
          ))}
        </div>
      </Card>

      <Card>
        <CardHeader title="Review historical prices" description="Past quotes are internal observations. Review them before approving a current selling price."
          action={<div className="flex flex-wrap gap-2">
            {history && <form action={queuePriceHistoryReview}><Button size="sm">Review latest 10</Button></form>}
            <form action={requestPriceHistoryAction}><Button size="sm">Request Coexistence history</Button></form>
          </div>} />
        <div className="space-y-3 px-4 py-4">
          {history && <details className="rounded-card border border-line p-3">
            <summary className="cursor-pointer text-sm font-medium">Add a selected historical exchange</summary>
            <form action={addHistoricalPriceExcerptAction} className="mt-3 space-y-2">
              <label className="block text-sm">Original reply date (UAE)<input type="date" name="date" required className={`${inputClass} ml-2`} /></label>
              <label className="block text-sm">Customer request<textarea name="context" maxLength={4000} className={`${inputClass} block w-full`} /></label>
              <label className="block text-sm">Staff price reply<textarea name="quote" maxLength={4000} required className={`${inputClass} block w-full`} /></label>
              <Button size="sm">Add for review</Button>
            </form>
          </details>}
          {historyRows.length === 0 && <p className="text-sm text-soft">No historical staff quotes have arrived. The import requires history sharing and a recent Meta onboarding.</p>}
          {historyRows.map((row) => (
            <article key={row.id} className="space-y-2 rounded-card border border-line p-3">
              <p className="text-xs text-muted">{row.origin === "APP_ECHO" ? "Staff reply" : row.origin === "MANUAL" ? "Staff excerpt" : "Imported message"} · {formatDateTime(row.occurredAt, owner.organizationTimezone)}</p>
              <p className="whitespace-pre-wrap break-words text-sm">{row.body}</p>
              {row.reviewStatus === "UNREVIEWED" ? <form action={reviewPriceHistoryAction}>
                <input type="hidden" name="id" value={row.id} /><Button size="sm">Extract price observations</Button>
              </form> : <ul className="space-y-1 text-sm text-soft">
                {parseJson<Observation[]>(row.observationsJson, []).map((entry, i) => <li key={i}>
                  {entry.product} · {entry.priceText} {entry.currency ?? ""} · {entry.basis.replaceAll("_", " ").toLowerCase()}
                  {entry.unit && ` · ${entry.unit}`}{entry.quantity && ` · quantity ${entry.quantity}`}
                  <blockquote className="text-xs text-muted">{entry.quote}</blockquote>
                </li>)}
              </ul>}
            </article>
          ))}
        </div>
      </Card>
    </div>
  );
}
