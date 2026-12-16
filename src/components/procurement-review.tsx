"use client";

import Link from "next/link";
import { useRef, useState, useTransition } from "react";
import { ArrowUpRight, CalendarClock, Check, ChevronDown, Circle, FileText, Scale } from "lucide-react";
import type { Attachment, BuyerOffer, CommercialFinding, DecisionPackage, PriceComparison, SupplierOffer } from "@prisma/client";
import type { ReactNode } from "react";
import { recordDecisionAction } from "@/app/actions/procurementReview";
import { Badge, Button, Notice, inputClass } from "@/components/ui";
import { formatDate, formatMoney, formatQty } from "@/lib/format";
import { parseJson, parseStringArray } from "@/lib/json";
import { supplierReplyEvidenceId } from "@/lib/procurement/evidence";

export type ProcurementEvidenceFile = Pick<Attachment, "id" | "filename">;
export type ProcurementReplyEvidence = {
  id: string;
  subject: string | null;
  fromAddress: string;
  bodySummary: string | null;
  receivedAt: Date;
  attachments: readonly ProcurementEvidenceFile[];
};

type Comparison = PriceComparison & { findings: CommercialFinding[] };
type ReviewProps = {
  timeZone: string;
  buyerOffers: readonly BuyerOffer[];
  comparisons: readonly Comparison[];
  independentOffers: readonly SupplierOffer[];
  supplierOffers?: readonly SupplierOffer[];
  packages: readonly DecisionPackage[];
  requestFiles: readonly ProcurementEvidenceFile[];
  supplierReplies: readonly ProcurementReplyEvidence[];
};

const decisionLabels: Record<string, string> = {
  PENDING: "Awaiting decision",
  APPROVED: "Approved",
  REJECTED: "Rejected",
  STALE: "Superseded",
  CLARIFICATION_REQUESTED: "Clarification requested",
};

function displayAmount(value: number | null, currency: string | null) {
  if (value == null) return "Price unavailable";
  return currency
    ? formatMoney(value, currency)
    : value.toLocaleString("en-AE", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function moneyDifference(comparison: Comparison) {
  const result = parseJson<{ difference?: number; currency?: string | null } | null>(comparison.differenceJson, null);
  return comparison.status === "COMPARABLE" && typeof result?.difference === "number" && Number.isFinite(result.difference)
    ? { value: result.difference, currency: typeof result.currency === "string" ? result.currency : null }
    : null;
}

function ReviewProgress({ buyerOffer, independentOffer, comparison, decision }: {
  buyerOffer: BuyerOffer | undefined;
  independentOffer: SupplierOffer | undefined;
  comparison: Comparison | undefined;
  decision: DecisionPackage | undefined;
}) {
  const steps = [
    { name: "Buyer offer", state: !buyerOffer ? "Waiting" : buyerOffer.awaitingConfirmation ? "Needs confirmation" : "Recorded", done: Boolean(buyerOffer && !buyerOffer.awaitingConfirmation) },
    { name: "Supplier offer", state: independentOffer ? "On file" : "Waiting", done: Boolean(independentOffer) },
    { name: "Price review", state: !comparison ? "Waiting" : comparison.status === "COMPARABLE" ? "Compared" : "Needs review", done: comparison?.status === "COMPARABLE" },
    { name: "Decision", state: decision ? decisionLabels[decision.status] ?? decision.status : "Waiting", done: decision?.status === "APPROVED" || decision?.status === "REJECTED" },
  ];

  return (
    <ol aria-label="Procurement review progress" className="grid grid-cols-2 divide-y divide-line border-y border-line bg-elevated/55 sm:grid-cols-4 sm:divide-x sm:divide-y-0 max-sm:[&>li:nth-child(-n+2)]:border-t-0 max-sm:[&>li:nth-child(even)]:border-l">
      {steps.map(({ name, state, done }) => (
        <li key={name} className="flex min-w-0 items-start gap-2.5 px-4 py-3 sm:px-5">
          <span className={`mt-0.5 grid size-5 shrink-0 place-items-center rounded-full border ${done ? "border-ok/25 bg-ok/10 text-ok" : "border-line bg-surface text-muted"}`}>
            {done ? <Check size={12} aria-hidden /> : <Circle size={8} aria-hidden />}
          </span>
          <div className="min-w-0">
            <p className="text-xs font-semibold text-ink">{name}</p>
            <p className="mt-0.5 text-xs leading-snug text-muted">{state}</p>
          </div>
        </li>
      ))}
    </ol>
  );
}

function OfferPanel({ label, supplier, value, priceLabel, currency, scope, quantity, terms, revision, pending, empty }: {
  label: string;
  supplier?: string;
  value?: number | null;
  priceLabel?: string;
  currency?: string | null;
  scope?: string | null;
  quantity?: string;
  terms?: string | null;
  revision?: number;
  pending?: boolean;
  empty: string;
}) {
  return (
    <section aria-label={label} className="min-w-0 px-4 py-5 sm:px-5">
      <div className="flex flex-wrap items-start justify-between gap-1.5">
        <h4 className="text-xs font-semibold text-ink">{label}</h4>
        {revision != null ? <span className="rounded border border-line px-1.5 py-0.5 text-[10px] font-medium text-muted">Version {revision}</span> : null}
      </div>
      {supplier ? (
        <>
          <p className="mt-2 break-words text-xs text-soft">{supplier}</p>
          <p className="mt-1 break-words text-xl font-semibold tracking-tight text-ink tabular sm:text-2xl">
            {displayAmount(value ?? null, currency ?? null)}
          </p>
          {priceLabel && value != null ? <p className="mt-0.5 text-xs text-muted">{priceLabel}</p> : null}
          {value != null && !currency ? <p className="mt-1 text-xs text-warn">Currency not recorded</p> : null}
          {scope ? <p className="mt-2 break-words text-xs leading-relaxed text-soft">{scope}</p> : null}
          {quantity || terms ? (
            <dl className="mt-3 space-y-1 border-t border-line pt-2 text-xs">
              {quantity ? <div className="flex flex-wrap gap-x-2"><dt className="text-muted">Quantity</dt><dd className="break-words text-ink">{quantity}</dd></div> : null}
              {terms ? <div className="flex flex-wrap gap-x-2"><dt className="text-muted">Payment</dt><dd className="break-words text-ink">{terms}</dd></div> : null}
            </dl>
          ) : null}
          {pending ? <p className="mt-3 flex items-start gap-1.5 text-xs text-warn"><CalendarClock size={14} className="shrink-0" aria-hidden /> Awaiting written confirmation</p> : null}
        </>
      ) : <p className="mt-3 max-w-44 text-xs leading-relaxed text-muted">{empty}</p>}
    </section>
  );
}

function ComparisonDetails({ comparison }: { comparison: Comparison }) {
  const difference = moneyDifference(comparison);
  const missing = parseStringArray(comparison.missingJson);
  const differences = parseStringArray(comparison.differencesJson);
  return (
    <div className="min-w-0">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold text-ink">Price review</h3>
        <Badge tone={comparison.status === "COMPARABLE" ? "ok" : comparison.status === "PENDING" ? "neutral" : "warn"}>
          {comparison.status === "NOT_COMPARABLE" ? "Not comparable" : comparison.status === "INSUFFICIENT" ? "Insufficient evidence" : comparison.status === "COMPARABLE" ? "Comparable" : "Pending"}
        </Badge>
      </div>
      {difference ? (
        <dl className="mt-3 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
          <dt className="text-sm text-soft">{difference.value < 0 ? "Independent offer lower by" : difference.value > 0 ? "Independent offer higher by" : "Price difference"}</dt>
          <dd className="break-words text-xl font-semibold tracking-tight text-ink tabular">
            {displayAmount(Math.abs(difference.value), difference.currency)}
          </dd>
          {!difference.currency ? <dd className="w-full text-xs text-warn">Currency not recorded</dd> : null}
        </dl>
      ) : null}
      {missing.length > 0 ? <p className="mt-2 break-words text-xs leading-relaxed text-warn">Missing evidence · {missing.join(", ")}</p> : null}
      {differences.length > 0 ? (
        <ul className="mt-2 list-disc space-y-1 break-words ps-4 text-xs leading-relaxed text-soft">
          {differences.map((item) => <li key={item}>{item}</li>)}
        </ul>
      ) : null}
      {comparison.findings.length > 0 ? (
        <ul className="mt-3 space-y-2 border-t border-line pt-3 text-xs">
          {comparison.findings.map((finding) => (
            <li key={finding.id} className="flex flex-wrap items-start justify-between gap-2">
              <Link href="/anti-commission" className="break-words font-medium text-accent hover:underline">{finding.rule}</Link>
              <span className="text-muted">{finding.status.replaceAll("_", " ").toLowerCase()}</span>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

function EvidenceList({ files }: { files: readonly ProcurementEvidenceFile[] }) {
  return (
    <ul className="divide-y divide-line">
      {files.map((file) => (
        <li key={file.id}>
          <a href={`/api/files/${file.id}`} target="_blank" rel="noreferrer" className="group flex items-start gap-2.5 rounded-sm py-2.5 text-xs leading-relaxed text-soft hover:text-accent">
            <FileText size={15} className="mt-0.5 shrink-0 text-muted" aria-hidden />
            <span className="min-w-0 flex-1 break-words group-hover:underline">{file.filename}</span>
            <ArrowUpRight size={14} className="mt-0.5 shrink-0 text-muted" aria-hidden />
          </a>
        </li>
      ))}
    </ul>
  );
}

function DecisionCard({ decision, timeZone }: { decision: DecisionPackage; timeZone: string }) {
  const statusTone = decision.status === "APPROVED" ? "ok" : decision.status === "REJECTED" ? "danger" : decision.status === "PENDING" ? "warn" : "neutral";
  const formRef = useRef<HTMLFormElement>(null);
  const [active, setActive] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  const [state, setState] = useState<{ status: "idle" | "pending" | "success" | "error"; message: string }>({ status: "idle", message: "" });

  function decide(decisionValue: string) {
    if (!formRef.current) return;
    setActive(decisionValue);
    setState({ status: "pending", message: "" });
    startTransition(async () => {
      try {
        const formData = new FormData(formRef.current!);
        formData.set("decision", decisionValue);
        await recordDecisionAction(formData);
        setState({
          status: "success",
          message:
            decisionValue === "approve"
              ? "Decision approved."
              : decisionValue === "reject"
                ? "Decision rejected."
                : "Clarification requested.",
        });
        formRef.current?.reset();
      } catch (error) {
        setState({
          status: "error",
          message: error instanceof Error && error.message ? `Could not record the decision. ${error.message}` : "Could not record the decision.",
        });
      } finally {
        setActive(null);
      }
    });
  }

  return (
    <div className="min-w-0 border-t border-line px-4 py-4 sm:px-5">
      <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
        <p className="text-xs font-semibold text-ink">{decisionLabels[decision.status] ?? "Decision package"}</p>
        <Badge tone={statusTone}>{decision.status}</Badge>
      </div>
      <p className="mt-1 text-xs text-muted">{formatDate(decision.decidedAt ?? decision.createdAt, timeZone)}</p>
      {decision.status === "PENDING" ? (
        <form ref={formRef} onSubmit={(event) => event.preventDefault()} className="mt-3 space-y-3">
          <input type="hidden" name="packageId" value={decision.id} />
          <label className="block text-xs font-medium text-soft">
            Decision notes
            <input name="reason" placeholder="Reason" className={`${inputClass} mt-1.5 w-full`} />
          </label>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="primary" type="button" disabled={pending} aria-busy={pending} onClick={() => decide("approve")}>
              {pending && active === "approve" ? "Approving…" : "Approve"}
            </Button>
            <Button size="sm" variant="secondary" type="button" disabled={pending} aria-busy={pending} onClick={() => decide("clarify")}>
              {pending && active === "clarify" ? "Requesting clarification…" : "Request clarification"}
            </Button>
            <Button size="sm" variant="danger" type="button" disabled={pending} aria-busy={pending} onClick={() => decide("reject")}>
              {pending && active === "reject" ? "Rejecting…" : "Reject"}
            </Button>
          </div>
          {state.status === "success" ? <Notice tone="ok">{state.message}</Notice> : null}
          {state.status === "error" ? <Notice tone="danger">{state.message}</Notice> : null}
        </form>
      ) : decision.decisionReason ? <p className="mt-2 break-words text-xs leading-relaxed text-soft">{decision.decisionReason}</p> : null}
    </div>
  );
}

function ReviewHistory({ label, children }: { label: string; children: ReactNode }) {
  return (
    <details className="group min-w-0 border-t border-line">
      <summary className="flex cursor-pointer list-none items-center justify-between gap-2 px-4 py-3 text-xs font-medium text-soft hover:text-accent [&::-webkit-details-marker]:hidden sm:px-5">
        {label}
        <ChevronDown size={14} className="shrink-0 group-open:rotate-180" aria-hidden />
      </summary>
      {children}
    </details>
  );
}

export function ProcurementReview({ timeZone, buyerOffers, comparisons, independentOffers, supplierOffers, packages, requestFiles, supplierReplies }: ReviewProps) {
  const allSupplierOffers = supplierOffers ?? [];
  const provenanceOf = (offer: SupplierOffer) =>
    parseJson<{ provenance?: unknown; revisedFromOfferId?: unknown } | null>(offer.evidenceJson, null);
  const revisedOffer =
    allSupplierOffers.find((offer) => {
      const provenance = provenanceOf(offer)?.provenance;
      return (
        provenance === "SAME_SUPPLIER_REVISION" ||
        offer.offerSource === "NEGOTIATED" ||
        Boolean(offer.parentOfferId) ||
        typeof provenanceOf(offer)?.revisedFromOfferId === "string"
      );
    }) ?? null;
  const revisedFromId =
    revisedOffer?.parentOfferId ??
    (typeof provenanceOf(revisedOffer ?? ({} as SupplierOffer))?.revisedFromOfferId === "string"
      ? (provenanceOf(revisedOffer ?? ({} as SupplierOffer))?.revisedFromOfferId as string)
      : null);
  const originalOffer =
    (revisedFromId ? allSupplierOffers.find((offer) => offer.id === revisedFromId) : null) ??
    allSupplierOffers.find((offer) => provenanceOf(offer)?.provenance === "FIRST_SUPPLIER_QUOTE") ??
    allSupplierOffers.find((offer) => offer.id !== revisedOffer?.id && offer.supplierName === revisedOffer?.supplierName) ??
    allSupplierOffers.find((offer) => offer.id !== revisedOffer?.id) ??
    null;
  const currentDecision = packages.find(({ status }) => status === "PENDING") ?? packages[0];
  const currentComparison = comparisons.find(({ id }) => id === currentDecision?.comparisonId) ?? comparisons[0];
  const buyerOffer = currentComparison ? buyerOffers.find(({ id }) => id === currentComparison.buyerOfferId) : buyerOffers[0];
  const excludedOfferIds = new Set([originalOffer?.id, revisedOffer?.id].filter((id): id is string => Boolean(id)));
  const comparisonIndependentId = currentComparison?.independentOfferId ?? null;
  const independentOfferForTimeline =
    (comparisonIndependentId
      ? allSupplierOffers.find((offer) => offer.id === comparisonIndependentId) ??
        independentOffers.find((offer) => offer.id === comparisonIndependentId) ??
        null
      : null) ??
    allSupplierOffers.find(
      (offer) =>
        !excludedOfferIds.has(offer.id) &&
        provenanceOf(offer)?.provenance === "INDEPENDENT_ALTERNATIVE",
    ) ??
    allSupplierOffers.find(
      (offer) =>
        !excludedOfferIds.has(offer.id) &&
        offer.supplierName !== (originalOffer?.supplierName ?? revisedOffer?.supplierName),
    ) ??
    independentOffers.find((offer) => !excludedOfferIds.has(offer.id)) ??
    null;
  const independentOffer = independentOffers.find(({ id }) => id === currentComparison?.independentOfferId);
  const latestIndependent = independentOffer ?? (!currentComparison ? independentOffers[0] : undefined);
  const replyId = latestIndependent ? supplierReplyEvidenceId(latestIndependent) : null;
  const currentReply = supplierReplies.find(({ id }) => id === replyId);
  const earlierReplies = supplierReplies.filter(({ id }) => id !== replyId);
  const historicalComparisons = comparisons.filter(({ id }) => id !== currentComparison?.id);
  const historicalPackages = packages.filter(({ id, status }) => id !== currentDecision?.id && status !== "PENDING");
  const additionalPendingPackages = packages.filter(({ id, status }) => id !== currentDecision?.id && status === "PENDING");
  const buyerOfferHistory = buyerOffers.filter(({ id }) => id !== buyerOffer?.id);
  const buyerTerms = parseJson<{ paymentTerms?: unknown } | null>(buyerOffer?.termsJson, null);
  const buyerEvidence = parseJson<{ note?: unknown } | null>(buyerOffer?.evidenceJson, null);

  return (
    <section id="procurement-review" aria-labelledby="procurement-review-title" className="min-w-0 scroll-mt-24 overflow-hidden rounded-card border border-line bg-surface">
      <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-5 sm:px-5">
        <div className="flex min-w-0 items-center gap-3">
          <span className="grid size-10 shrink-0 place-items-center rounded-control border border-accent/20 bg-accent/10 text-accent"><Scale size={18} aria-hidden /></span>
          <div className="min-w-0">
            <h2 id="procurement-review-title" className="argus-display text-[1.9rem] leading-none text-ink">Procurement review</h2>
            <p className="mt-0.5 text-xs text-muted">Offers, evidence and purchase decision</p>
          </div>
        </div>
        {!buyerOffer ? <Link href="/quote-tracking" className="inline-flex min-h-9 items-center gap-1.5 rounded-control border border-line px-3 text-xs font-semibold text-ink hover:bg-elevated">Record buyer offer <ArrowUpRight size={14} aria-hidden /></Link> : null}
      </div>
      <ReviewProgress buyerOffer={buyerOffer} independentOffer={latestIndependent} comparison={currentComparison} decision={currentDecision} />

      <section aria-labelledby="evidence-timeline-heading" className="border-t border-line px-4 py-4 sm:px-5">
        <h3 id="evidence-timeline-heading" className="text-sm font-semibold text-ink">Evidence timeline</h3>
        <ul className="mt-3 space-y-3 text-xs">
          {buyerOffer ? (
            <li className="rounded-control border border-line bg-elevated/40 px-3 py-2">
              <p className="font-medium text-ink">Buyer target (buyer target price)</p>
              <p className="mt-0.5 text-soft">{buyerOffer.supplierName} · {displayAmount(buyerOffer.price, buyerOffer.currency)}</p>
            </li>
          ) : null}
          {originalOffer ? (
            <li className="rounded-control border border-line bg-elevated/40 px-3 py-2">
              <p className="font-medium text-ink">Original supplier quote (original quote)</p>
              <p className="mt-0.5 text-soft">{originalOffer.supplierName} · {displayAmount(originalOffer.unitPrice, originalOffer.currency)}</p>
              {(() => {
                const reply = supplierReplies.find(({ id }) => id === supplierReplyEvidenceId(originalOffer));
                return reply ? (
                  <div className="mt-1 space-y-1 text-muted">
                    <p>Source reply: {reply.subject || "Supplier reply"} · {reply.fromAddress} · {formatDate(reply.receivedAt, timeZone)} <span className="ml-1 text-[10px]">({reply.id})</span></p>
                    {reply.bodySummary ? <p className="whitespace-pre-wrap text-soft">{reply.bodySummary}</p> : null}
                  </div>
                ) : (
                  <p className="mt-1 text-muted">No source reply linked.</p>
                );
              })()}
            </li>
          ) : null}
          {revisedOffer ? (
            <li className="rounded-control border border-line bg-elevated/40 px-3 py-2">
              <p className="font-medium text-ink">Revised supplier quote (revised quote)</p>
              <p className="mt-0.5 text-soft">{revisedOffer.supplierName} · {displayAmount(revisedOffer.unitPrice, revisedOffer.currency)}</p>
              {(() => {
                const reply = supplierReplies.find(({ id }) => id === supplierReplyEvidenceId(revisedOffer));
                return reply ? (
                  <div className="mt-1 space-y-1 text-muted">
                    <p>Source reply: {reply.subject || "Supplier reply"} · {reply.fromAddress} · {formatDate(reply.receivedAt, timeZone)} <span className="ml-1 text-[10px]">({reply.id})</span></p>
                    {reply.bodySummary ? <p className="whitespace-pre-wrap text-soft">{reply.bodySummary}</p> : null}
                  </div>
                ) : (
                  <p className="mt-1 text-muted">No source reply linked.</p>
                );
              })()}
            </li>
          ) : null}
          {independentOfferForTimeline ? (
            <li className="rounded-control border border-line bg-elevated/40 px-3 py-2">
              <p className="font-medium text-ink">Independent supplier quote (independent quote)</p>
              <p className="mt-0.5 text-soft">{independentOfferForTimeline.supplierName} · {displayAmount(independentOfferForTimeline.unitPrice, independentOfferForTimeline.currency)}</p>
              {(() => {
                const reply = supplierReplies.find(({ id }) => id === supplierReplyEvidenceId(independentOfferForTimeline));
                return reply ? (
                  <div className="mt-1 space-y-1 text-muted">
                    <p>Source reply: {reply.subject || "Supplier reply"} · {reply.fromAddress} · {formatDate(reply.receivedAt, timeZone)} <span className="ml-1 text-[10px]">({reply.id})</span></p>
                    {reply.bodySummary ? <p className="whitespace-pre-wrap text-soft">{reply.bodySummary}</p> : null}
                  </div>
                ) : (
                  <p className="mt-1 text-muted">No source reply linked.</p>
                );
              })()}
            </li>
          ) : null}
        </ul>
      </section>

      <div className="grid min-w-0 xl:grid-cols-[minmax(0,1.55fr)_minmax(0,1fr)] xl:divide-x xl:divide-line">
        <div className="min-w-0">
          <div className="grid min-w-0 divide-y divide-line sm:grid-cols-2 sm:divide-x sm:divide-y-0">
            <OfferPanel label="Buyer offer" supplier={buyerOffer?.supplierName} value={buyerOffer?.price} priceLabel="Recorded price" currency={buyerOffer?.currency}
              scope={buyerOffer?.scope} quantity={buyerOffer?.quantity != null ? formatQty(buyerOffer.quantity, buyerOffer.quantityUnit) : undefined}
              terms={typeof buyerTerms?.paymentTerms === "string" ? buyerTerms.paymentTerms : null}
              revision={buyerOffer?.version} pending={buyerOffer?.awaitingConfirmation} empty="Record the buyer’s offer to begin the comparison." />
            <OfferPanel label="Independent offer" supplier={latestIndependent?.supplierName} value={latestIndependent?.unitPrice} priceLabel={latestIndependent?.sourceType === "PUBLIC_WEB" ? "Listed unit price" : "Unit price"} currency={latestIndependent?.currency}
              scope={latestIndependent?.productTitle}
              quantity={latestIndependent?.procurementQuantity != null || latestIndependent?.quantityAvailable != null ? formatQty(latestIndependent?.procurementQuantity ?? latestIndependent?.quantityAvailable, null) : undefined}
              terms={latestIndependent?.paymentTerms} revision={latestIndependent?.version} empty="Independent quotes pending." />
          </div>
          {currentComparison ? <div className="border-t border-line bg-elevated/55 px-4 py-4 sm:px-5"><ComparisonDetails comparison={currentComparison} /></div> : null}
          {historicalComparisons.length > 0 ? (
            <ReviewHistory label={`Other comparisons (${historicalComparisons.length})`}>
              <div className="divide-y divide-line">
                {historicalComparisons.map((comparison) => <div key={comparison.id} className="px-4 py-4 sm:px-5"><p className="mb-2 text-xs text-muted">{formatDate(comparison.createdAt, timeZone)}</p><ComparisonDetails comparison={comparison} /></div>)}
              </div>
            </ReviewHistory>
          ) : null}
          {buyerOfferHistory.length > 0 ? (
            <ReviewHistory label={`Other buyer offers (${buyerOfferHistory.length})`}>
              <ul className="divide-y divide-line px-4 sm:px-5">
                {buyerOfferHistory.map((offer) => (
                  <li key={offer.id} className="flex flex-wrap items-baseline justify-between gap-2 py-3 text-xs text-soft">
                    <div className="min-w-0 break-words">
                      <p className="font-medium text-ink">{offer.supplierName} · Version {offer.version}</p>
                      <p className="mt-0.5">{offer.awaitingConfirmation ? "Awaiting written confirmation" : formatDate(offer.createdAt, timeZone)}</p>
                    </div>
                    <p className="break-words tabular">{displayAmount(offer.price, offer.currency)}</p>
                  </li>
                ))}
              </ul>
            </ReviewHistory>
          ) : null}
        </div>
        <div className="min-w-0 border-t border-line xl:border-t-0">
          <section aria-labelledby="review-evidence-heading" className="min-w-0 px-4 py-4 sm:px-5">
            <h3 id="review-evidence-heading" className="text-sm font-semibold text-ink">Evidence</h3>
            {typeof buyerEvidence?.note === "string" && buyerEvidence.note.trim() ? (
              <div className="mt-3 min-w-0">
                <p className="text-xs font-medium text-ink">Buyer’s note</p>
                <p className="mt-1 whitespace-pre-wrap break-words text-xs leading-relaxed text-soft">{buyerEvidence.note}</p>
              </div>
            ) : null}
            {currentReply || earlierReplies.length ? (
              <div className="mt-3 space-y-3">
                {(currentReply ? [currentReply, ...earlierReplies] : earlierReplies).map((reply) => (
                  <div key={reply.id} className="min-w-0">
                    <p className="break-words text-xs font-medium text-ink">{reply.subject || "Supplier reply"}</p>
                    <p className="mt-0.5 break-words text-xs text-muted">{reply.fromAddress} · {formatDate(reply.receivedAt, timeZone)}</p>
                    {reply.bodySummary ? (
                      <details className="mt-2 rounded-control border border-line bg-elevated/55">
                        <summary className="cursor-pointer px-3 py-2 text-xs font-medium text-ink hover:text-accent">Read supplier reply</summary>
                        <p className="whitespace-pre-wrap break-words border-t border-line px-3 py-2 text-xs leading-relaxed text-soft">{reply.bodySummary}</p>
                      </details>
                    ) : null}
                    <EvidenceList files={reply.attachments} />
                  </div>
                ))}
              </div>
            ) : null}
            {requestFiles.length > 0 ? (
              <div className="mt-3">
                <p className="text-xs font-medium text-ink">Enquiry files</p>
                <EvidenceList files={requestFiles} />
              </div>
            ) : null}
            {!supplierReplies.length && !requestFiles.length && !(typeof buyerEvidence?.note === "string" && buyerEvidence.note.trim()) ? (
              <p className="mt-1.5 text-xs leading-relaxed text-muted">No supporting files or supplier replies on this review yet.</p>
            ) : null}
          </section>
          <section aria-labelledby="review-decision-heading" className="border-t border-line bg-elevated/45">
            <h3 id="review-decision-heading" className="px-4 py-3 text-sm font-semibold text-ink sm:px-5">Decision package</h3>
            {currentDecision ? (
              <>
                <DecisionCard decision={currentDecision} timeZone={timeZone} />
                {additionalPendingPackages.map((decision) => <DecisionCard key={decision.id} decision={decision} timeZone={timeZone} />)}
                {historicalPackages.length > 0 ? (
                  <div className="border-t border-line">
                    <p className="px-4 pt-3 text-xs font-semibold text-muted sm:px-5">Decision history</p>
                    <div className="mt-2">
                      {historicalPackages.map((decision) => <DecisionCard key={decision.id} decision={decision} timeZone={timeZone} />)}
                    </div>
                  </div>
                ) : null}
              </>
            ) : <p className="px-4 pb-4 text-xs leading-relaxed text-muted sm:px-5">The decision package appears here once a review is prepared.</p>}
          </section>
        </div>
      </div>
    </section>
  );
}
