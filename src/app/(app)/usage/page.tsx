import { requirePlatformAdmin } from "@/lib/auth";
import { getMonthlyUsage } from "@/lib/usage";
import { getOrgLimits, aiBudgetStatus, enquiryAllowanceStatus } from "@/lib/limits";
import { Badge, Card, CardHeader, PageHeader, Notice } from "@/components/ui";
import { nativeSpendTrackOnly,mfbmtTrackOnly } from "@/lib/procurement/nativeSpend";
import { db } from "@/lib/db";
import { formatMoney } from "@/lib/format";

export const dynamic = "force-dynamic";

function money(value: number | null, currency = "AED") {
  return value == null ? "Not fully measured" : formatMoney(value, currency);
}

export default async function UsagePage({ searchParams }: { searchParams: Promise<{ month?: string }> }) {
  const actor=await requirePlatformAdmin();
  const nativeMeteredOnly=nativeSpendTrackOnly(actor.organizationId)||await mfbmtTrackOnly(db,actor.organizationId);
  const { month } = await searchParams;
  const [usage, limits, budget, allowance] = await Promise.all([
    getMonthlyUsage(month),
    getOrgLimits(),
    aiBudgetStatus(),
    enquiryAllowanceStatus(),
  ]);
  return (
    <div className="space-y-6">
      <PageHeader
        title="Usage and cost evidence"
        description="The monthly record for the invoice conversation. Tokens and search counts are recorded by deterministic code."
      />
      <form className="flex flex-wrap items-end gap-2" method="get">
        <label className="block text-xs text-soft">
          Month
          <input type="month" name="month" defaultValue={usage.month} className="mt-1 rounded-control border border-line bg-surface px-2.5 py-2 text-sm text-ink" />
        </label>
        <button className="h-9 rounded-control border border-line bg-surface px-3 text-xs text-ink hover:bg-elevated">Show month</button>
        <a className="h-9 rounded-control border border-line bg-surface px-3 pt-2 text-xs text-ink hover:bg-elevated" href={`/api/usage/export?month=${usage.month}&format=csv`}>Export CSV</a>
        <a className="h-9 rounded-control border border-line bg-surface px-3 pt-2 text-xs text-ink hover:bg-elevated" href={`/api/usage/export?month=${usage.month}&format=pdf`}>Export PDF</a>
      </form>

      {budget.warning !== "NONE" && (!nativeMeteredOnly||budget.spentAed==null) ? (
        <Notice tone={budget.warning === "100" ? "danger" : "warn"} title={budget.spentAed == null ? "AI spend could not be verified" : budget.warning === "100" ? "Monthly AI budget reached" : "80% of monthly AI budget used"}>
          {budget.warning === "100"
            ? "Metered AI is paused. The built-in parser remains available."
            : "Review the remaining budget before the end of the month."}
        </Notice>
      ) : null}
      {allowance.warning !== "NONE" ? (
        <Notice tone={allowance.warning === "100" ? "danger" : "warn"} title={allowance.warning === "100" ? "Monthly enquiry allowance reached" : "80% of enquiry allowance used"}>
          {allowance.used} of {allowance.allowance} enquiries recorded this month. Intake is not silently dropped; review the allowance in Settings.
        </Notice>
      ) : null}

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        {[
          ["Enquiries received", usage.enquiriesReceived],
          ["Billable demand enquiries", usage.billableEnquiries],
          ["Supplier RFQs created", usage.rfqsCreated],
          ["Quotations sent", usage.quotationsSent],
          ["Search queries logged", usage.searchQueries],
          ["AI calls / retries", `${usage.aiCalls} / ${usage.aiRetryCount}`],
          ["Input / cached tokens", `${usage.aiInputTokens.toLocaleString("en-GB")} / ${usage.aiCachedInputTokens.toLocaleString("en-GB")}`],
          ["Output tokens", usage.aiOutputTokens.toLocaleString("en-GB")],
          ["Estimated AI cost", money(usage.aiCostAed)],
          ["Research provider cost", money(usage.researchCostAed)],
          ["Total estimated cost", money(usage.totalEstimatedCostAed)],
        ].map(([label, value]) => (
          <Card key={label} className="p-4">
            <p className="text-[11px] font-medium uppercase tracking-wide text-muted">{label}</p>
            <p className="mt-2 text-2xl font-semibold tabular text-ink">{value}</p>
          </Card>
        ))}
      </div>

      {usage.perEnquiryCosts.length > 0 ? (
        <Card>
          <CardHeader title="Per-enquiry cost rollup" description="Combined AI model, cached token, retry, and search provider cost per enquiry." />
          <div className="overflow-x-auto px-4 py-3">
            <table className="w-full text-left text-xs text-soft">
              <thead>
                <tr className="border-b border-line text-[11px] uppercase text-muted">
                  <th className="py-2 pr-3">Enquiry</th>
                  <th className="py-2 pr-3">AI calls (retries)</th>
                  <th className="py-2 pr-3">Tokens (in / cached / out)</th>
                  <th className="py-2 pr-3">Search calls</th>
                  <th className="py-2 pr-3">Total (AED)</th>
                  <th className="py-2">Export</th>
                </tr>
              </thead>
              <tbody>
                {usage.perEnquiryCosts.map((row) => (
                  <tr key={row.enquiryId} className="border-b border-line/60">
                    <td className="py-2 pr-3 font-medium text-ink">{row.publicRef ?? row.enquiryId}</td>
                    <td className="py-2 pr-3 tabular">{row.aiCalls} ({row.aiRetries})</td>
                    <td className="py-2 pr-3 tabular">{row.aiInputTokens.toLocaleString("en-GB")} / {row.aiCachedInputTokens.toLocaleString("en-GB")} / {row.aiOutputTokens.toLocaleString("en-GB")}</td>
                    <td className="py-2 pr-3 tabular">{row.researchProviderCalls}</td>
                    <td className="py-2 pr-3 tabular">{money(row.totalEstimatedCostAed)}</td>
                    <td className="py-2"><a className="underline hover:text-ink" href={`/api/usage/export?enquiryId=${row.enquiryId}`}>CSV</a></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      ) : null}

      <Card>
        <CardHeader title="Supplier options search" description="Recorded provider requests and cache reuse. These are counts, not provider charges." />
        <div className="space-y-1 px-4 py-4 text-xs text-soft">
          {usage.optionProviderUsage?.providerRequests != null ? (
            <p>{usage.optionProviderUsage.providerRequests.toLocaleString("en-GB")} provider requests recorded ({usage.optionProviderUsage.recoveryProviderRequests} on recovery); {usage.optionProviderUsage.reusedProviderResponses?.toLocaleString("en-GB")} provider responses reused.</p>
          ) : <p>No measured supplier options requests were recorded for this month.</p>}
          {usage.optionProviderUsage?.incomplete ? <p>Some activity could not be measured or verified. Recorded counts are not a total.</p> : null}
        </div>
      </Card>

      <Card>
        <CardHeader title="How this is calculated" description="Every number below is queryable from the organization's own records." />
        <div className="grid gap-3 px-4 py-4 text-xs text-soft sm:grid-cols-2">
          <p>AI estimates use recorded token counts and configured rates; they are not provider invoices. {usage.aiCostUnvaluedCalls > 0 ? `${usage.aiCostUnvaluedCalls} recorded calls lack an estimate. The known subtotal is USD ${usage.aiCostKnownSubtotalUsd.toFixed(4)}, not the total.` : "All recorded calls have an estimate."}</p>
          <p>FX: {usage.fxRate ? `1 USD = ${usage.fxRate.toFixed(6)} AED, recorded with the rate source.` : "No USD/AED rate is available, so the AED total is marked incomplete."}</p>
          <p>{nativeMeteredOnly ? <>Native procurement spend: {money(budget.spentAed)} recorded. Monthly amount is not a native procurement cutoff.</> : <>AI budget: {money(budget.spentAed)} of {money(budget.budgetAed)} used.</>}</p>
          <p>Enquiry allowance: {allowance.used} of {allowance.allowance} used. Limits: {limits.maxItemsPerEnquiry} items/enquiry, {limits.maxSearchQueriesPerItem} searches/item, web search {limits.webSearchEnabled ? "on" : "off"}.</p>
        </div>
      </Card>
      <p className="text-[11px] text-muted">
        <Badge tone="neutral">Evidence</Badge> This page is generated from the current organization only. Switch organizations and the records disappear.
      </p>
    </div>
  );
}
