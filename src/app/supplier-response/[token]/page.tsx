import {confirmedParkedPublicSupplierReceipt} from "@/lib/procurement/retiredManualEvidence";
import { rawDb } from "@/lib/db-base";
import { formatQty } from "@/lib/format";
import { submitSupplierResponseAction } from "@/app/actions/intake";
import { Notice, inputClass, textareaClass } from "@/components/ui";

export const dynamic = "force-dynamic";

export default async function SupplierResponsePage({
  params,
  searchParams,
}: {
  params: Promise<{ token: string }>;
  searchParams: Promise<{ submitted?: string; error?: string;retained?:string }>;
}) {
  const { token } = await params;
  const flags = await searchParams;

  // The unguessable token is a capability. Look it up unscoped, then use only
  // the owning organization's branding; no other tenant's data is read.
  const quote = await rawDb.supplierQuote.findFirst({
    where: { token },
    include: { supplier: true, items: true },
  });
  const organization = quote
    ? await rawDb.organization.findUnique({ where: { id: quote.organizationId }, select: { name: true } })
    : null;
  const companyName = organization?.name ?? "the company";

  const expired = quote ? quote.expiresAt.getTime() < Date.now() : false;
  const already = quote?.status === "RESPONDED";
  const retained=!!quote&&!!flags.retained&&await confirmedParkedPublicSupplierReceipt(token,flags.retained);

  return (
    <main className="mx-auto flex min-h-screen max-w-2xl flex-col justify-center px-4 py-10">
      <div className="mb-6">
        <p className="text-[11px] font-semibold uppercase tracking-[0.16em] text-accent">{companyName}</p>
        <h1 className="mt-1 text-xl font-semibold text-ink">Submit your quotation</h1>
      </div>

      {!quote ? (
        <Notice tone="danger" title="This link is not valid">
          Please contact {companyName} procurement for a new quotation request link.
        </Notice>
      ) : retained ? (
        <Notice tone="ok" title="Your submitted evidence was retained">
          Your original response is saved for {companyName}. No quotation was accepted, purchase order committed, or email dispatched by this submission.
        </Notice>
      ) : expired ? (
        <Notice tone="warn" title="This link has expired">
          Please contact {companyName} procurement and we will send a fresh request.
        </Notice>
      ) : already ? (
        <Notice tone="ok" title="Thank you — your quotation was received">
          {companyName} procurement will review your price and contact you if anything needs clarification.
        </Notice>
      ) : quote.items.length > 1 ? (
        <Notice tone="warn" title="This RFQ has multiple items">
          Reply to the RFQ email with a separate price for each line. A single price cannot be assigned to this group.
        </Notice>
      ) : (
        <>
          {flags.error ? <Notice tone="danger" title="Could not submit">{flags.error}</Notice> : null}
          <Notice tone="warn" title="Historical response link">This form retains your submitted evidence only. It does not confirm pricing, create an order, or send a message.</Notice>
          <div className="mb-4 rounded-card border border-line bg-surface px-4 py-3 text-sm">
            <p className="text-xs text-muted">Requested by {companyName} · kindly quote:</p>
            {quote.items.map((item) => (
              <div key={item.id} className="mt-1">
                <p className="font-medium text-ink">{item.description}</p>
                <p className="text-xs text-soft">
                  {formatQty(item.quantity, item.unit)}
                  {item.notes ? ` · ${item.notes}` : ""}
                </p>
              </div>
            ))}
          </div>

          <form action={submitSupplierResponseAction} className="panel space-y-4 p-5">
            <input type="hidden" name="token" value={token} />
            <div className="grid gap-3 sm:grid-cols-3">
              <label className="block text-xs text-soft">
                Unit price *
                <input name="unitPrice" required inputMode="decimal" className={`${inputClass} mt-1 tabular`} />
              </label>
              <label className="block text-xs text-soft">
                Currency *
                <input name="currency" placeholder="e.g. AED" maxLength={3} required className={`${inputClass} mt-1`} />
              </label>
              <label className="block text-xs text-soft">
                Minimum order quantity
                <input name="moq" inputMode="decimal" className={`${inputClass} mt-1 tabular`} />
              </label>
              <label className="block text-xs text-soft">
                Lead time (days)
                <input name="leadTimeDays" inputMode="numeric" className={`${inputClass} mt-1 tabular`} />
              </label>
              <label className="block text-xs text-soft">
                Does your price include delivery? *
                <select name="priceBasis" required defaultValue="" className={`${inputClass} mt-1`}>
                  <option value="" disabled>Choose delivery basis</option>
                  <option value="DELIVERED">Yes — the unit price includes delivery</option>
                  <option value="EX_WORKS">No — freight is extra / not stated</option>
                </select>
              </label>
              <label className="block text-xs text-soft">
                Shipping charges (leave blank when included)
                <input name="shippingCost" inputMode="decimal" className={`${inputClass} mt-1 tabular`} />
              </label>
              <label className="block text-xs text-soft">
                Quote valid for (days)
                <input name="validityDays" inputMode="numeric" placeholder="Days from submission" className={`${inputClass} mt-1 tabular`} />
              </label>
            </div>
            <div className="rounded-control border border-line bg-elevated/40 px-3 py-3">
              <p className="mb-2 text-[11px] font-medium uppercase tracking-wide text-muted">What you are offering</p>
              <div className="grid gap-3 sm:grid-cols-2">
                <label className="block text-xs text-soft sm:col-span-2">
                  Product description
                  <input name="offeredDescription" className={`${inputClass} mt-1`} placeholder="Exact product you are quoting" />
                </label>
                <label className="block text-xs text-soft">
                  Size
                  <input name="size" className={`${inputClass} mt-1`} placeholder="e.g. 1 inch" />
                </label>
                <label className="block text-xs text-soft">
                  Material / grade
                  <input name="material" className={`${inputClass} mt-1`} placeholder="e.g. SS316, SS316L" />
                </label>
                <label className="block text-xs text-soft">
                  Pressure rating
                  <input name="pressureRating" className={`${inputClass} mt-1`} placeholder="e.g. Class 150, PN16" />
                </label>
                <label className="block text-xs text-soft">
                  Standard
                  <input name="standard" className={`${inputClass} mt-1`} placeholder="e.g. ASME B16.34" />
                </label>
                <label className="block text-xs text-soft">
                  Grade / schedule (if different)
                  <input name="grade" className={`${inputClass} mt-1`} />
                </label>
                <label className="block text-xs text-soft">
                  Fastener type (bolts, nuts, washers only)
                  <input name="fastenerType" className={`${inputClass} mt-1`} placeholder="e.g. HEX_BOLT, HEX_NUT" />
                </label>
                <label className="block text-xs text-soft">
                  Thread system
                  <input name="threadSeries" className={`${inputClass} mt-1`} placeholder="METRIC_COARSE, UNC, UNF" />
                </label>
                <label className="block text-xs text-soft">
                  Thread pitch (mm)
                  <input name="pitchMm" inputMode="decimal" className={`${inputClass} mt-1 tabular`} />
                </label>
                <label className="block text-xs text-soft">
                  Length (mm)
                  <input name="lengthMm" inputMode="decimal" className={`${inputClass} mt-1 tabular`} />
                </label>
                <label className="block text-xs text-soft">
                  Property class
                  <input name="propertyClass" className={`${inputClass} mt-1`} placeholder="8.8, 10.9, A2-70" />
                </label>
                <label className="block text-xs text-soft">
                  Finish / coating
                  <input name="finish" className={`${inputClass} mt-1`} placeholder="ZINC_PLATED, HOT_DIP_GALVANIZED" />
                </label>
              </div>
            </div>

            <div className="grid gap-3 sm:grid-cols-3">
              <label className="block text-xs text-soft">
                Quantity available
                <input name="quantityAvailable" inputMode="decimal" className={`${inputClass} mt-1 tabular`} />
              </label>
              <label className="block text-xs text-soft">
                Other charges (enter 0 if none or included)
                <input name="otherCharges" inputMode="decimal" className={`${inputClass} mt-1 tabular`} />
              </label>
              <label className="block text-xs text-soft">
                Additional taxes / VAT (enter 0 if none or included)
                <input name="taxes" inputMode="decimal" className={`${inputClass} mt-1 tabular`} />
              </label>
              <label className="block text-xs text-soft">
                Delivery location
                <input name="deliveryLocation" className={`${inputClass} mt-1`} placeholder="Where this price delivers to" />
              </label>
              <label className="block text-xs text-soft">
                Payment terms
                <input name="paymentTerms" className={`${inputClass} mt-1`} placeholder="e.g. 30 days" />
              </label>
              <label className="block text-xs text-soft">
                Availability
                <input name="availability" className={`${inputClass} mt-1`} placeholder="e.g. ex-stock" />
              </label>
            </div>
            <label className="block text-xs text-soft">
              Notes (remarks, freight exclusions)
              <textarea name="notes" rows={3} className={`${textareaClass} mt-1`} />
            </label>
            <div className="flex items-center justify-between gap-3">
              <p className="text-[11px] text-muted">
                Your price is used only to prepare a {companyName} customer quotation. This is not a purchase order.
              </p>
              <button className="h-9 rounded-control bg-accent px-4 text-sm font-medium text-white hover:opacity-90">
                Submit quotation
              </button>
            </div>
          </form>
          <p className="mt-4 text-[11px] text-muted">
            This secure link expires automatically and cannot be used to access {companyName}&apos;s internal system.
          </p>
        </>
      )}
    </main>
  );
}
