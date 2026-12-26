import Link from "next/link";
import { Suspense } from "react";
import { notFound } from "next/navigation";
import { currentInventoryCoverage } from "@/lib/inventory/currentCoverage";
import { supplierSearchEligibility } from "@/lib/workflow/supplierSearchEligibility";
import { db } from "@/lib/db";
import { getCurrentOrganization } from "@/lib/organization";
import { requirePermission, canSeeSupplierCosts } from "@/lib/auth";
import { parseJson } from "@/lib/json";
import { buildSpecSummary } from "@/lib/catalog/normalize";
import { INVENTORY_STATUS_LABELS, MATCH_STATUS_LABELS, SOURCING_STATUS_LABELS, label } from "@/lib/constants";
import { formatDate, formatDateTime, formatMoney, formatQty, timeAgo, truncate } from "@/lib/format";
import { Badge, ButtonLink, Card, CardHeader, Notice, PageHeader, statusTone } from "@/components/ui";

import { DeepResearchPanel } from "./research-panel";
import { priceMemoryForDescription } from "@/lib/pricing/memory";
import { CheckCircle2, ExternalLink, Info } from "lucide-react";
import { parseFastenerSpecJson } from "@/lib/fasteners/spec";
import { evaluateFastenerReadiness } from "@/lib/fasteners/requirements";
import type { CoverageEntry } from "@/lib/sourcing/types";

export const dynamic = "force-dynamic";

type Snapshot = {
  landed?: {
    currency?: string;
    effectiveQuantity?: number;
    productCost?: number | null;
    shipping?: number | null;
    otherCharges?: number | null;
    taxes?: number | null;
    total?: number | null;
    knownTotal?: number | null;
    complete?: boolean;
    missing?: string[];
    notes?: string[];
    fx?: { rate: number; source: string | null; at: string | null } | null;
  };
  evaluation?: { rank?: number | null; eligible?: boolean; blockers?: string[]; reasons?: string[] };
  requiredQuantity?: number;
  targetCurrency?: string;
};

export default async function SourcingDetailPage({
  params,
  searchParams,
}: {
  params: Promise<{ itemId: string }>;
  searchParams: Promise<{
    error?: string;
    saved?: string;
    approved?: string;
    queued?: string;
    requested?: string;
    deepQueued?: string;
    deepCancelled?: string;
    deepResumed?: string;
    allResearchCandidates?: string;
  }>;
}) {
  const user = await requirePermission("sourcing.view");
  const tz = user.organizationTimezone;
  const canViewCosts = canSeeSupplierCosts(user);
  const { itemId } = await params;
  const flags = await searchParams;

  const item = await db.enquiryItem.findUnique({
    where: { id: itemId },
    include: {
      enquiry: true,
      offers: { orderBy: { createdAt: "asc" } },
      searchSessions: {
        orderBy: { startedAt: "desc" },
        take: 2,
        include: { queries: true, results: { take: 20, orderBy: { confidence: "desc" } } },
      },
      supplierQuotes: { include: { supplier: true }, orderBy: { createdAt: "desc" } },
    },
  });
  if (!item || item.retiredAt || item.reviewStatus === "REJECTED") notFound();
  const [current] = await currentInventoryCoverage([item]);
  const supplierSearch = supplierSearchEligibility(current);

  const org = await getCurrentOrganization();
  const priceMemory = await priceMemoryForDescription(item.description, 6);

  const offers = item.offers
    .map((offer) => {
      const snapshot = parseJson<Snapshot>(offer.landedCostJson, {});
      return { offer, snapshot };
    })
    .sort((a, b) => {
      const rankA = a.snapshot.evaluation?.rank ?? 999;
      const rankB = b.snapshot.evaluation?.rank ?? 999;
      if (rankA !== rankB) return rankA - rankB;
      return (a.offer.unitPrice ?? Number.MAX_SAFE_INTEGER) - (b.offer.unitPrice ?? Number.MAX_SAFE_INTEGER);
    });

  const currency = offers[0]?.snapshot.targetCurrency ?? org?.defaultCurrency ?? "AED";
  const recommended = offers.find((entry) => entry.snapshot.evaluation?.rank === 1);
  const eligibleOffers = offers.filter((entry) => entry.snapshot.evaluation?.eligible);
  const approvedOffer = item.offers.find((offer) => offer.id === item.approvedOfferId);
  const fastenerSpec = parseFastenerSpecJson(item.fastenerSpecJson);
  const readiness = fastenerSpec ? evaluateFastenerReadiness(fastenerSpec) : null;
  const session = item.searchSessions[0];
  const coverage = parseJson<CoverageEntry[]>(
    session?.sourcesJson ?? "[]",
    [],
  );
  const summary = parseJson<{
    suppliers?: number;
    supplierCandidates?: number;
    suppliersWithEvidence?: number;
    existingSupplierRecords?: number;
    results?: number;
    uniqueResults?: number;
    offers?: number;
    exactMatches?: number;
    compatibleMatches?: number;
    possibleMatches?: number;
    noMatchResults?: number;
    unverifiedResults?: number;
    rankableOffers?: number;
  }>(session?.summaryJson ?? "{}", {});

  const isOwner = user.role === "OWNER";

  return (
    <div className="space-y-5">
      <PageHeader
        eyebrow={`${item.enquiry.publicRef} · ${item.enquiry.customerName ?? "Customer"}`}
        title={truncate(item.description, 90)}
        description={buildSpecSummary({
          description: "",
          size: item.size,
          material: item.material,
          grade: item.grade,
          pressureRating: item.pressureRating,
          schedule: item.schedule,
          standard: item.standard,
          brand: item.brand,
        }) || "No further specification recorded"}
        actions={
          <>
            <ButtonLink href={`/enquiries/${item.enquiryId}`} variant="ghost" size="sm">
              Back to enquiry
            </ButtonLink>
            <Badge tone={statusTone(item.sourcingStatus)} dot>
              {label(SOURCING_STATUS_LABELS, item.sourcingStatus)}
            </Badge>
          </>
        }
      />

      {flags.error ? <Notice tone="danger" title="Action not completed">{flags.error}</Notice> : null}
      {flags.saved ? <Notice tone="ok">Supplier offer recorded and compared.</Notice> : null}
      {flags.approved ? <Notice tone="ok">Supplier approved for this product. This is approval to use the option — no purchase order has been placed.</Notice> : null}
      {flags.queued ? <Notice tone="info">Another supplier search has been queued.</Notice> : null}
      {flags.requested ? <Notice tone="info">Supplier quotation request prepared. It will be sent once approved.</Notice> : null}
      {flags.deepQueued ? <Notice tone="info">Deep research has been queued. It will search, read supplier pages and save evidence as it goes.</Notice> : null}
      {flags.deepResumed ? <Notice tone="info">Deep research will resume from the saved work; completed searches and pages are not repeated.</Notice> : null}
      {flags.deepCancelled ? <Notice tone="info">Research cancelled. Any evidence already found has been kept.</Notice> : null}

      <Suspense fallback={<Card><CardHeader title="Supplier research" description="Loading search results and evidence…" /></Card>}>
        <DeepResearchPanel itemId={item.id} isOwner={user.role === "OWNER"} timeZone={tz} showAll={flags.allResearchCandidates === "1"} />
      </Suspense>

      <div className="grid gap-4 sm:grid-cols-3">
        <Card className="px-4 py-3">
          <p className="text-[11px] text-muted">Customer needs</p>
          <p className="text-lg font-semibold tabular text-ink">{formatQty(item.quantity, item.unit)}</p>
        </Card>
        <Card className="px-4 py-3">
          <p className="text-[11px] text-muted">Available from your stock</p>
          <p className="text-lg font-semibold tabular text-ink">{supplierSearch.stockKnown ? formatQty(supplierSearch.fromStock, item.unit) : "Unknown"}</p>
          <p className="text-[11px] text-muted">{label(INVENTORY_STATUS_LABELS, supplierSearch.displayStatus)}</p>
        </Card>
        <Card className="px-4 py-3">
          <p className="text-[11px] text-muted">Quantity to buy</p>
          <p className="text-lg font-semibold tabular text-ink">{supplierSearch.stockKnown ? formatQty(supplierSearch.toSource, item.unit) : "Not confirmed"}</p>
        </Card>
      </div>

      {readiness?.purchaseBlocked ? (
        <Notice tone="warn" title="Provisional quote only — confirm before ordering">
          A supplier can quote this line, but a purchase commitment waits until these details are confirmed{" "}
          {readiness.purchaseMissing.length > 0
            ? `: ${readiness.purchaseMissing.map((field) => field.label.toLowerCase()).join(", ")}`
            : "."}{" "}
          The supplier request asks for clarification instead of guessing.
        </Notice>
      ) : null}

      {approvedOffer ? (
        <div className="flex flex-wrap items-center gap-2 rounded-card border border-ok/30 bg-ok/5 px-4 py-3 text-sm">
          <CheckCircle2 size={15} className="text-ok" aria-hidden />
          <span className="text-ink">
            Approved sourcing option: <strong>{approvedOffer.supplierName}</strong>
            {canViewCosts && approvedOffer.unitPrice != null ? ` at ${formatMoney(approvedOffer.unitPrice, approvedOffer.currency ?? currency)} per ${item.unit}` : ""}.
          </span>
          <Link href={`/enquiries/${item.enquiryId}`} className="text-xs text-accent hover:underline">
            Prepare the customer quotation
          </Link>
        </div>
      ) : null}

      {offers.length === 0 ? (
        <Notice tone="warn" title="No supplier offer found yet">
          {session
            ? "The searches ran, but no verifiable offer matched this product. Nothing has been invented. You can ask a known supplier for a quote, record a price you receive, or search again."
            : "No supplier search has run for this product yet."}
        </Notice>
      ) : null}

      {recommended ? (
        <Card className="border-accent/30">
          <div className="flex flex-col gap-3 px-4 py-4 sm:flex-row sm:items-start sm:justify-between">
            <div>
              <p className="flex items-center gap-1.5 text-[11px] font-medium uppercase tracking-wide text-accent">
                <Info size={12} aria-hidden /> Recommended option
              </p>
              <p className="mt-1 text-base font-semibold text-ink">{recommended.offer.supplierName}</p>
              {canViewCosts ? (
                <p className="text-sm tabular text-ink">
                  {recommended.snapshot.landed?.total != null ? "Estimated total" : "Known cost"}{" "}
                  {formatMoney(
                    recommended.snapshot.landed?.total ?? recommended.snapshot.landed?.knownTotal ?? null,
                    currency,
                  )}
                  <span className="ml-1 text-xs font-normal text-muted">
                    {" "}for {recommended.snapshot.landed?.effectiveQuantity ?? item.quantityToSource} {item.unit}
                  </span>
                  {recommended.snapshot.landed?.total == null ? (
                    <span className="ml-1 text-xs text-warn">· final price after freight confirmation</span>
                  ) : null}
                </p>
              ) : (
                <p className="text-xs text-muted">Supplier costs are visible to the owner only.</p>
              )}
              <ul className="mt-2 space-y-1 text-xs text-soft">
                {(recommended.snapshot.evaluation?.reasons ?? []).slice(0, 3).map((reason) => (
                  <li key={reason} className="flex gap-1.5">
                    <span aria-hidden className="text-ok">•</span>
                    {reason}
                  </li>
                ))}
                {(recommended.snapshot.landed?.notes ?? []).map((note) => (
                  <li key={note} className="flex gap-1.5 text-muted">
                    <span aria-hidden>•</span>
                    {note}
                  </li>
                ))}
              </ul>
            </div>
            {isOwner && !readiness?.purchaseBlocked ? (
              <p className="text-xs text-muted">Historical record; continue in the native enquiry case.</p>
            ) : isOwner ? (
              <p className="max-w-[220px] text-[11px] text-muted">
                Confirm the unresolved specification details before approving a supplier for purchase.
              </p>
            ) : (
              <p className="text-[11px] text-muted">Only the owner can approve a supplier.</p>
            )}
          </div>
        </Card>
      ) : offers.length > 0 ? (
        <Notice tone="warn" title="No offer can be recommended yet">
          {eligibleOffers.length === 0
            ? "None of the offers meets the requested specification and quantity. Check the reasons below; you can request quotations from suppliers or search again."
            : "There are eligible offers, but their total cost is incomplete. Compare the known details and confirm shipping or taxes before approving."}
        </Notice>
      ) : null}

      <Card>
        <CardHeader
          title="Quick Search — supplier comparison"
          description="Quick Search compares listings by total estimated landed cost, not the advertised unit price. Use Deep Research above when you need specification evidence from supplier pages and catalogues."
          action={
            isOwner ? (
              <p className="text-xs text-muted">Historical record; continue in the native enquiry case.</p>
            ) : undefined
          }
        />
        {offers.length === 0 ? (
          <p className="px-4 py-6 text-sm text-muted">
            No offers to compare. Record a price from a supplier below, or ask a known supplier for a quotation.
          </p>
        ) : (
          <div className="scroll-x">
            <table className="w-full border-collapse text-sm" style={{ minWidth: 1040 }}>
              <thead>
                <tr>
                  <th scope="col" className="border-b border-line px-3 py-2 text-left text-[11px] uppercase tracking-wide text-muted">Supplier</th>
                  <th scope="col" className="border-b border-line px-3 py-2 text-left text-[11px] uppercase tracking-wide text-muted">Match</th>
                  {canViewCosts ? (
                    <>
                      <th scope="col" className="border-b border-line px-3 py-2 text-right text-[11px] uppercase tracking-wide text-muted">Unit price</th>
                      <th scope="col" className="border-b border-line px-3 py-2 text-right text-[11px] uppercase tracking-wide text-muted">MOQ</th>
                      <th scope="col" className="border-b border-line px-3 py-2 text-right text-[11px] uppercase tracking-wide text-muted">Shipping</th>
                      <th scope="col" className="border-b border-line px-3 py-2 text-right text-[11px] uppercase tracking-wide text-muted">Est. total</th>
                    </>
                  ) : null}
                  <th scope="col" className="border-b border-line px-3 py-2 text-left text-[11px] uppercase tracking-wide text-muted">Delivery</th>
                  <th scope="col" className="border-b border-line px-3 py-2 text-left text-[11px] uppercase tracking-wide text-muted">Price date</th>
                  <th scope="col" className="border-b border-line px-3 py-2 text-left text-[11px] uppercase tracking-wide text-muted">Status</th>
                  <th scope="col" className="border-b border-line px-3 py-2 text-left text-[11px] uppercase tracking-wide text-muted">Decision</th>
                </tr>
              </thead>
              <tbody>
                {offers.map(({ offer, snapshot }) => {
                  const evaluation = snapshot.evaluation;
                  const expired = offer.validityDate ? offer.validityDate.getTime() < Date.now() : false;
                  const isRecommended = evaluation?.rank === 1;
                  return (
                    <tr key={offer.id} className={isRecommended ? "bg-accent/[0.06]" : "hover:bg-elevated/50"}>
                      <td className="border-b border-line/70 px-3 py-2.5 align-top">
                        <div className="flex items-center gap-1.5">
                          <span className="font-medium text-ink">{offer.supplierName}</span>
                          {offer.isDemo ? <Badge tone="warn">Sample</Badge> : null}
                          {isRecommended ? <Badge tone="accent">Recommended</Badge> : null}
                        </div>
                        <span className="mt-0.5 block text-[11px] text-muted">
                          {offer.sourceType === "PUBLIC_WEB"
                            ? "Public listing"
                            : offer.sourceType === "SUPPLIER_QUOTE"
                              ? "Supplier quotation"
                              : offer.sourceType === "INTERNAL_DB"
                                ? "Your supplier records"
                                : "Entered by your company"}
                        </span>
                        {offer.sourceUrl ? (
                          <a
                            href={offer.sourceUrl}
                            target="_blank"
                            rel="noreferrer nofollow"
                            className="mt-0.5 inline-flex items-center gap-1 text-[11px] text-accent hover:underline"
                          >
                            View source <ExternalLink size={10} aria-hidden />
                          </a>
                        ) : null}
                      </td>
                      <td className="border-b border-line/70 px-3 py-2.5 align-top">
                        <Badge tone={offer.matchStatus === "EXACT" ? "ok" : offer.matchStatus === "NO_MATCH" ? "danger" : "warn"}>
                          {label(MATCH_STATUS_LABELS, offer.matchStatus)}
                        </Badge>
                        {offer.verificationStatus !== "VERIFIED" ? (
                          <span className="mt-1 block text-[11px] text-muted">
                            {offer.verificationStatus === "PARTIAL" ? "Specification partly verified" : "Not verified"}
                          </span>
                        ) : null}
                      </td>
                      {canViewCosts ? (
                        <>
                          <td className="border-b border-line/70 px-3 py-2.5 align-top text-right tabular whitespace-nowrap">
                            {offer.unitPrice != null ? formatMoney(offer.unitPrice, offer.currency ?? currency) : <span className="text-muted">Not listed</span>}
                          </td>
                          <td className="border-b border-line/70 px-3 py-2.5 align-top text-right tabular">{offer.moq ?? "—"}</td>
                          <td className="border-b border-line/70 px-3 py-2.5 align-top text-right tabular">
                            {offer.shippingCost != null ? formatMoney(offer.shippingCost, offer.currency ?? currency) : <span className="text-warn">Unknown</span>}
                          </td>
                          <td className="border-b border-line/70 px-3 py-2.5 align-top text-right tabular whitespace-nowrap">
                            <span className={snapshot.landed?.complete ? "font-medium text-ink" : "font-medium text-warn"}>
                              {snapshot.landed?.total != null
                                ? formatMoney(snapshot.landed.total, currency)
                                : snapshot.landed?.knownTotal != null
                                  ? `${formatMoney(snapshot.landed.knownTotal, currency)} known`
                                  : "No price stated"}
                            </span>
                            {!snapshot.landed?.complete ? (
                              <span className="mt-0.5 block text-[10px] text-muted">
                                {snapshot.landed?.knownTotal != null
                                  ? "Indicative; final price after freight is confirmed"
                                  : "Ask the supplier for a price"}
                              </span>
                            ) : null}
                          </td>
                        </>
                      ) : null}
                      <td className="border-b border-line/70 px-3 py-2.5 align-top text-xs text-soft">
                        {offer.leadTimeDays != null ? `${offer.leadTimeDays} day${offer.leadTimeDays === 1 ? "" : "s"}` : <span className="text-muted">Not stated</span>}
                        {offer.quantityAvailable != null ? <span className="block text-[11px] text-muted">{offer.quantityAvailable} available</span> : null}
                      </td>
                      <td className="border-b border-line/70 px-3 py-2.5 align-top text-xs text-soft">
                        {offer.quotedAt ? formatDate(offer.quotedAt, tz) : "—"}
                        {expired ? <span className="block text-[11px] text-danger">Expired</span> : offer.validityDate ? (
                          <span className="block text-[11px] text-muted">Valid to {formatDate(offer.validityDate, tz)}</span>
                        ) : null}
                      </td>
                      <td className="border-b border-line/70 px-3 py-2.5 align-top">
                        <Badge tone={statusTone(offer.status)}>{offer.status.replaceAll("_", " ").toLowerCase()}</Badge>
                        {offer.isEligible ? (
                          <span className="mt-1 block text-[11px] text-ok">Can be used</span>
                        ) : (
                          <span className="mt-1 block max-w-[190px] text-[11px] text-muted">{offer.ineligibilityReason ?? "Not eligible"}</span>
                        )}
                        {!offer.isEligible && offer.unitPrice != null && item.quantityToSource > 0 ? (
                          <span className="mt-1 block text-[11px] text-warn">Estimate, not approved</span>
                        ) : null}
                      </td>
                      <td className="border-b border-line/70 px-3 py-2.5 align-top">
                        {isOwner && offer.isEligible && !readiness?.purchaseBlocked ? (
                          <p className="text-xs text-muted">Historical record; continue in the native enquiry case.</p>
                        ) : (
                          <span className="text-[11px] text-muted">—</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        {offers.length > 0 ? (
          <details className="border-t border-line">
            <summary className="cursor-pointer list-none px-4 py-2.5 text-xs font-medium text-soft hover:text-ink">
              Show the evidence behind each offer
            </summary>
            <div className="space-y-3 border-t border-line px-4 py-3">
              {offers.map(({ offer, snapshot }) => {
                const evidence = parseJson<Record<string, unknown>>(offer.evidenceJson, {});
                const match = evidence.match as { reasons?: string[]; missing?: string[] } | undefined;
                return (
                  <div key={offer.id} className="rounded-card border border-line p-3">
                    <p className="text-xs font-medium text-ink">{offer.supplierName} — {offer.productTitle}</p>
                    <p className="mt-1 text-[11px] text-muted">
                      {offer.productTitle ? `Listed as: ${truncate(offer.productTitle, 160)}` : "No product title recorded"}
                    </p>
                    {match?.reasons?.length ? (
                      <ul className="mt-1 list-disc pl-4 text-[11px] text-soft">
                        {match.reasons.map((reason) => <li key={reason}>{reason}</li>)}
                      </ul>
                    ) : null}
                    {match?.missing?.length ? (
                      <p className="mt-1 text-[11px] text-warn">Not disclosed: {match.missing.join(", ")}.</p>
                    ) : null}
                    {snapshot.landed?.fx ? (
                      <p className="mt-1 text-[11px] text-muted">
                        Converted at {snapshot.landed.fx.rate} ({snapshot.landed.fx.source ?? "source not recorded"})
                        {snapshot.landed.fx.at ? ` on ${formatDate(snapshot.landed.fx.at, tz)}` : ""}.
                      </p>
                    ) : null}
                    {(snapshot.landed?.notes ?? []).map((note) => (
                      <p key={note} className="mt-1 text-[11px] text-muted">{note}</p>
                    ))}
                    <p className="mt-1 text-[11px] text-muted">
                      Retrieved {offer.quotedAt ? formatDateTime(offer.quotedAt, tz) : "unknown"}
                      {offer.quoteRef ? ` · reference ${offer.quoteRef}` : ""}
                    </p>
                  </div>
                );
              })}
            </div>
          </details>
        ) : null}
      </Card>

      {isOwner && priceMemory.length > 0 ? (
        <Card>
          <CardHeader
            title="Recorded price memory"
            description="Similar items your company has quoted or bought before. These are historical records, not current offers."
          />
          <div className="scroll-x">
            <table className="w-full border-collapse text-sm" style={{ minWidth: 680 }}>
              <thead>
                <tr>
                  <th scope="col" className="border-b border-line px-3 py-2 text-left text-[11px] uppercase tracking-wide text-muted">Source</th>
                  <th scope="col" className="border-b border-line px-3 py-2 text-left text-[11px] uppercase tracking-wide text-muted">Item</th>
                  <th scope="col" className="border-b border-line px-3 py-2 text-right text-[11px] uppercase tracking-wide text-muted">Price</th>
                  <th scope="col" className="border-b border-line px-3 py-2 text-left text-[11px] uppercase tracking-wide text-muted">Date</th>
                </tr>
              </thead>
              <tbody>
                {priceMemory.map((entry, index) => (
                  <tr key={`${entry.source}-${entry.reference ?? index}-${index}`}>
                    <td className="border-b border-line/70 px-3 py-2 align-top">
                      <span className="text-xs text-ink">{entry.supplier ?? "Unknown"}</span>
                      <span className="mt-0.5 block text-[10px] text-muted">
                        {entry.source === "CUSTOMER" ? "customer quotation" : entry.source === "QUOTE" ? "supplier RFQ reply" : "recorded supplier offer"}
                      </span>
                    </td>
                    <td className="border-b border-line/70 px-3 py-2 align-top text-xs text-soft">
                      {truncate(entry.description, 70)}
                      {entry.href ? <Link href={entry.href} className="ml-1 text-[10px] text-accent hover:underline">open</Link> : null}
                    </td>
                    <td className="border-b border-line/70 px-3 py-2 align-top text-right tabular text-xs text-ink">
                      {formatMoney(entry.unitPrice, entry.currency)}<span className="text-muted">/{entry.unit}</span>
                    </td>
                    <td className="border-b border-line/70 px-3 py-2 align-top text-xs text-muted">{formatDate(entry.quotedAt, tz)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="border-t border-line px-4 py-2 text-[11px] text-muted">
            Customer prices are sale prices; supplier prices are recorded costs. Check the source date and specification before reusing any price.
          </p>
        </Card>
      ) : null}

      <div className="grid gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader title="Where the search looked" description="Only connected sources are searched. Nothing is scraped past a block." />
          {!session ? (
            <p className="px-4 py-4 text-sm text-muted">No search has run yet.</p>
          ) : (
            <div className="space-y-3 px-4 py-3">
              <p className="text-xs text-soft">
                {summary.suppliersWithEvidence ?? summary.suppliers ?? 0} supplier candidate
                {(summary.suppliersWithEvidence ?? summary.suppliers ?? 0) === 1 ? "" : "s"} with relevant product evidence ·{" "}
                {summary.supplierCandidates ?? 0} unique supplier site
                {(summary.supplierCandidates ?? 0) === 1 ? "" : "s"} seen · {summary.results ?? 0} listing
                {(summary.results ?? 0) === 1 ? "" : "s"} checked
              </p>
              <p className="flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-muted">
                <span>{summary.exactMatches ?? 0} exact</span>
                <span>{summary.compatibleMatches ?? 0} compatible</span>
                <span>{summary.possibleMatches ?? 0} possible</span>
                <span>{summary.noMatchResults ?? 0} incompatible</span>
                <span>{summary.unverifiedResults ?? 0} unverified</span>
                {summary.existingSupplierRecords != null ? (
                  <span>{summary.existingSupplierRecords} listing(s) from your records</span>
                ) : null}
              </p>
              {(summary.suppliersWithEvidence ?? 0) === 0 && (summary.results ?? 0) > 0 ? (
                <p className="rounded-control border border-warn/30 bg-warn/5 px-3 py-2 text-[11px] text-soft">
                  The listings were checked but none contained enough verified evidence to call it a matching supplier
                  product. They are shown as possible leads only; confirm the specification with the supplier.
                </p>
              ) : null}
              {(summary.existingSupplierRecords ?? 0) === 0 && coverage.some((entry) => entry.adapter === "INTERNAL_SUPPLIERS") ? (
                <p className="text-[11px] text-muted">
                  Your supplier records returned no matching products. That means no matching supplier product is recorded
                  in your directory — not that no supplier exists. Add supplier products or rely on public search.
                </p>
              ) : null}
              {item.sourcingStatus === "LEADS_READY" ? (
                <ul className="space-y-2" aria-label="Supplier leads">
                  {session.results.map((result) => (
                    <li key={result.id} className="text-xs text-soft">
                      <strong>{result.supplierName}</strong> · {result.title}
                      {result.sourceUrl && /^https?:\/\//i.test(result.sourceUrl) ? (
                        <a className="ml-2 underline" href={result.sourceUrl} rel="noreferrer">Source</a>
                      ) : null}
                    </li>
                  ))}
                </ul>
              ) : null}
              <ul className="space-y-2">
                {coverage.map((entry) => (
                  <li key={entry.adapter} className="flex items-start justify-between gap-3 rounded-card border border-line px-3 py-2">
                    <div>
                      <p className="text-xs font-medium text-ink">{entry.label}</p>
                      <p className="text-[11px] text-muted">
                        {entry.queries} search{entry.queries === 1 ? "" : "es"} · {entry.results} result
                        {entry.results === 1 ? "" : "s"}
                        {entry.providerRequests !== undefined
                          ? ` · ${entry.providerRequests} live requests · ${entry.reusedProviderResponses ?? 0} reused`
                          : ""}
                        {entry.note ? ` · ${entry.note}` : ""}
                      </p>
                    </div>
                    <Badge tone={statusTone(entry.status)}>
                      {entry.status === "OK"
                        ? entry.providerRequests === 0 && entry.reusedProviderResponses ? "Reused" : "Searched"
                        : entry.status === "PARTIAL"
                          ? "Partly searched"
                          : entry.status === "NOT_CONFIGURED"
                            ? "Not connected"
                            : entry.status === "SKIPPED"
                              ? "Not run"
                              : entry.status.toLowerCase()}
                    </Badge>
                  </li>
                ))}
              </ul>
              <p className="text-[11px] text-muted">Last checked {timeAgo(session.startedAt, tz)}.</p>
            </div>
          )}
        </Card>

        <Card>
          <CardHeader title="Historical supplier requests" description="Current RFQs are handled by the native enquiry. Previous per-line requests are preserved here." />
          <div className="space-y-4 px-4 py-3">
            <p className="text-sm text-muted">Historical per-line supplier requests are read-only. <Link className="underline" href={"/enquiries/"+item.enquiryId}>Open enquiry</Link> for active procurement.</p>

            {item.supplierQuotes.length > 0 ? (
              <div className="space-y-1.5 border-t border-line pt-3">
                <p className="text-[11px] font-medium uppercase tracking-wide text-muted">Requests for this product</p>
                {item.supplierQuotes.map((quote) => (
                  <p key={quote.id} className="text-[11px] text-soft">
                    {quote.supplier.name} — {quote.status === "RESPONDED" ? "replied" : quote.status === "SENT" ? "sent, waiting" : quote.status === "DRAFT" ? "historical draft" : "historical request"}
                    {quote.expiresAt ? ` · link expires ${formatDate(quote.expiresAt, tz)}` : ""}
                  </p>
                ))}
                {item.supplierQuotes.some((quote) => quote.status === "AWAITING_APPROVAL") ? (
                  <Link href="/approvals" className="text-[11px] text-accent hover:underline">
                    View historical approvals
                  </Link>
                ) : null}
              </div>
            ) : null}
          </div>
        </Card>
      </div>

      {isOwner ? (
      <Card>
        <CardHeader title="Record a price you received" description="For prices confirmed by phone, WhatsApp or email. It is marked as entered by your company, not scraped." />
        <details className="group">
          <summary className="cursor-pointer list-none px-4 py-2.5 text-xs font-medium text-accent hover:underline">
            Add supplier offer
          </summary>
          <p className="text-xs text-muted">Historical record; continue in the native enquiry case.</p>
        </details>
      </Card>
      ) : null}
    </div>
  );
}
