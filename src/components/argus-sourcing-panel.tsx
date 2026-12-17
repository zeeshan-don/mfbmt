import { db } from "@/lib/db";
import { parseJson } from "@/lib/json";
import { getSourcingPolicy } from "@/lib/unattended/policy";
import { isSimulatedClock, sourcingNow } from "@/lib/unattended/clock";
import {
  ArgusSourcingTabs,
  type ArgusLineOption,
  type ArgusLineView,
  type ArgusMessageView,
  type ArgusOfferVersionView,
  type ArgusOverviewView,
  type ArgusPolicyView,
  type ArgusSupplierView,
} from "./argus-sourcing-tabs";

type PlanSupplierJson = {
  supplierId: string;
  supplierName: string;
  lineCount?: number;
  totalMinor?: number;
};

type ExclusionJson = {
  enquiryItemId?: string | null;
  supplierName?: string;
  reason?: string;
};

function toMoney(value: unknown): number | null {
  if (value == null) return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

export async function ArgusSourcingPanel({
  enquiryId,
  canViewCosts,
  canManage,
  returnTo,
}: {
  enquiryId: string;
  canViewCosts: boolean;
  canManage: boolean;
  returnTo: string;
}) {
  const policyRow = await getSourcingPolicy();
  if (!policyRow) return null;

  const [plan, threads, messages, offerVersions, enquiry] = await Promise.all([
    db.sourcingAllocationPlan.findFirst({
      where: { enquiryId },
      orderBy: { version: "desc" },
      include: { lines: { orderBy: { lineNo: "asc" } } },
    }),
    db.supplierThread.findMany({
      where: { enquiryId },
      include: { lines: true },
      orderBy: { createdAt: "asc" },
    }),
    db.sourcingMessage.findMany({
      where: { enquiryId },
      orderBy: { createdAt: "asc" },
    }),
    db.sourcingOfferVersion.findMany({
      where: { enquiryId },
      orderBy: [{ enquiryItemId: "asc" }, { version: "asc" }],
    }),
    db.enquiry.findUnique({
      where: { id: enquiryId },
      select: {
        id: true,
        createdAt: true,
        deliveryDate: true,
        deliveryLocation: true,
        items: { where: { retiredAt: null }, select: { id: true, lineNo: true, description: true, unit: true, quantity: true } },
      },
    }),
  ]);

  if (!plan && threads.length === 0) return null;

  const now = sourcingNow();
  const nowIso = now.toISOString();
  const itemById = new Map((enquiry?.items ?? []).map((item) => [item.id, item]));
  const requiredDate = plan?.requiredDate ?? enquiry?.deliveryDate ?? null;
  const fasterDeadline = plan?.fasterDeadline ?? null;
  const planLines = plan?.lines ?? [];

  const suppliersJson = parseJson<PlanSupplierJson[]>(plan?.suppliersJson ?? "[]", []);
  const coverage = parseJson<{
    totalLines?: number;
    awardedLines?: number;
    stockCoveredLines?: number;
    unresolvedLines?: number;
    purchaseQtyTotal?: number;
    stockQtyTotal?: number;
  }>(plan?.coverageJson ?? "{}", {});
  const exclusions = parseJson<ExclusionJson[]>(plan?.exclusionsJson ?? "[]", []);

  // Latest offer per supplier/line is enough for the line option comparison.
  const latestByThreadItem = new Map<string, (typeof offerVersions)[number]>();
  for (const version of offerVersions) {
    const key = `${version.threadId}:${version.enquiryItemId}`;
    if (version.status === "VALID" || !latestByThreadItem.has(key)) latestByThreadItem.set(key, version);
  }
  const currentOffers = [...latestByThreadItem.values()];

  const supplierNameById = new Map<string, string>();
  const supplierEmailById = new Map<string, string>();
  for (const thread of threads) {
    supplierNameById.set(thread.supplierId, currentOffers.find((offer) => offer.supplierId === thread.supplierId)?.supplierName ?? thread.supplierEmail);
    supplierEmailById.set(thread.supplierId, thread.supplierEmail);
  }

  const messageViews = messages.map<ArgusMessageView & { threadId: string | null }>((message) => {
    const decision = parseJson<{ round?: number; targetPriceStated?: boolean }>(message.decisionJson, {});
    return {
      id: message.id,
      threadId: message.threadId,
      kind: message.kind,
      status: message.status,
      recipient: message.recipient,
      subject: message.subject ?? "(no subject)",
      body: message.body,
      error: message.error ?? null,
      createdAt: message.createdAt.toISOString(),
      sentAt: message.sentAt ? message.sentAt.toISOString() : null,
      round: decision.round ?? message.round,
      targetPriceStated: decision.targetPriceStated === true,
    };
  });

  const offerView = (offer: (typeof offerVersions)[number]): ArgusOfferVersionView => ({
    id: offer.id,
    lineNo: itemById.get(offer.enquiryItemId)?.lineNo ?? 0,
    supplierName: offer.supplierName,
    version: offer.version,
    unitPrice: canViewCosts ? toMoney(offer.unitPrice) : null,
    currency: offer.currency,
    priceBasis: offer.priceBasis,
    leadTimeDays: offer.leadTimeDays,
    validityDate: offer.validityDate ? offer.validityDate.toISOString() : null,
    responseStatus: offer.responseStatus,
    matchStatus: offer.matchStatus,
    eligible: offer.eligible,
    exclusionReason: offer.exclusionReason,
    receivedAt: offer.receivedAt.toISOString(),
  });

  const suppliers: ArgusSupplierView[] = threads.map((thread) => {
    const supplierPlan = suppliersJson.find((entry) => entry.supplierId === thread.supplierId);
    const awarded = planLines.filter((line) => line.supplierId === thread.supplierId && line.status === "AWARDED");
    const arrival =
      awarded
        .map((line) => line.deliveryDate)
        .filter((date): date is Date => Boolean(date))
        .sort((a, b) => b.getTime() - a.getTime())[0] ?? null;
    const supplierTotal = supplierPlan?.totalMinor != null ? supplierPlan.totalMinor / 100 : null;
    return {
      id: thread.supplierId,
      name: supplierNameById.get(thread.supplierId) ?? thread.supplierEmail,
      email: thread.supplierEmail,
      threadStatus: thread.status,
      requestedCount: thread.lines.filter((line) => line.state === "ACTIVE").length,
      selectedCount: awarded.length,
      arrival: arrival
        ? arrival.toLocaleDateString("en-GB", { weekday: "short", day: "2-digit", month: "short", timeZone: "UTC" })
        : null,
      total: canViewCosts ? supplierTotal : null,
      messages: messageViews.filter((message) => message.threadId === thread.id).map(({ threadId: _threadId, ...rest }) => rest),
      evidence: offerVersions.filter((offer) => offer.threadId === thread.id).map(offerView),
    };
  });

  const lines: ArgusLineView[] = planLines.map((line) => {
    const item = itemById.get(line.enquiryItemId);
    const options: ArgusLineOption[] = currentOffers
      .filter((offer) => offer.enquiryItemId === line.enquiryItemId && offer.eligible && offer.unitPrice != null)
      .map((offer) => ({
        supplierName: offer.supplierName,
        unitPrice: canViewCosts ? Number(offer.unitPrice) || 0 : 0,
        leadDays: offer.leadTimeDays,
        deliveryDate:
          offer.leadTimeDays != null
            ? new Date((plan?.createdAt ?? now).getTime() + offer.leadTimeDays * 24 * 60 * 60 * 1000).toISOString()
            : null,
        eligible: offer.eligible,
        exclusionReason: offer.exclusionReason,
      }));
    return {
      lineNo: line.lineNo,
      description: item?.description ?? `Line ${line.lineNo}`,
      quantity: item?.quantity ?? line.requestedQty,
      unit: line.unit,
      status: line.status,
      stockQty: line.stockQty,
      purchaseQty: line.purchaseQty,
      supplierName: line.supplierName,
      unitPrice: canViewCosts ? toMoney(line.unitPrice) : null,
      lineTotal: canViewCosts ? toMoney(line.lineTotal) : null,
      deliveryDate: line.deliveryDate ? line.deliveryDate.toISOString() : null,
      leadTimeDays: line.leadTimeDays,
      reason: line.reason,
      options,
    };
  });

  const lineNoByItemId = new Map(planLines.map((line) => [line.enquiryItemId, line.lineNo]));
  const excludedAlternatives = exclusions.map((entry) => ({
    lineNo: entry.enquiryItemId ? lineNoByItemId.get(entry.enquiryItemId) ?? null : null,
    supplierName: entry.supplierName ?? "Supplier",
    reason: entry.reason ?? "Excluded by the delivered-cost solver.",
  }));

  const [customerQuote, salesOrders, purchaseOrders, deliveredEvents] = await Promise.all([
    db.customerQuotation.findFirst({ where: { enquiryId }, orderBy: { version: "desc" } }),
    db.salesOrder.count({ where: { enquiryId } }),
    db.purchaseOrder.count({ where: { salesOrder: { enquiryId } } }),
    db.delivery.count({ where: { salesOrder: { enquiryId }, status: "DELIVERED" } }),
  ]);

  const missingLines = planLines
    .filter((line) => line.status !== "AWARDED" && line.status !== "STOCK")
    .map((line) => ({
      lineNo: line.lineNo,
      description: itemById.get(line.enquiryItemId)?.description ?? `Line ${line.lineNo}`,
      reason: line.reason ?? "No compliant delivered offer covers this line.",
    }));

  const exceptions: Array<{ title: string; detail: string }> = [];
  for (const message of messageViews) {
    if (message.status === "UNCERTAIN") {
      exceptions.push({
        title: "Uncertain email delivery",
        detail: `${message.subject} to ${message.recipient} has an unknown provider outcome and will not be resent automatically.`,
      });
    } else if (message.status === "FAILED_SAFE") {
      exceptions.push({
        title: "Email failed before acceptance",
        detail: `${message.subject} to ${message.recipient} failed safely. It can be retried by the owner.`,
      });
    }
  }
  if (policyRow.pausedAt) {
    exceptions.push({ title: "Automation paused", detail: `Paused by ${policyRow.pausedBy ?? "owner"} on ${policyRow.pausedAt.toISOString().slice(0, 10)}.` });
  }

  const standardTotal = canViewCosts ? toMoney(plan?.standardTotal) : null;
  const fasterTotal = canViewCosts ? toMoney(plan?.fasterTotal) : null;
  const firstComparableTotal = canViewCosts ? toMoney(plan?.firstComparableTotal) : null;
  const quotedReduction = canViewCosts ? toMoney(plan?.quotedReduction) ?? 0 : null;
  const realizedSavings = canViewCosts ? toMoney(plan?.realizedSavings) ?? 0 : null;

  const overview: ArgusOverviewView = {
    planStatus: plan?.status ?? "COLLECTING",
    planVersion: plan?.version ?? 0,
    deliveryDate: requiredDate ? requiredDate.toISOString() : null,
    fasterDeliveryDate: fasterDeadline ? fasterDeadline.toISOString() : null,
    plannedAt: plan?.createdAt ? plan.createdAt.toISOString() : null,
    invalidatedReason: plan?.invalidatedReason ?? null,
    timeToSourceHours: requiredDate ? Math.round(((requiredDate.getTime() - now.getTime()) / 36e5) * 10) / 10 : null,
    stockCoveredLines: coverage.stockCoveredLines ?? planLines.filter((line) => line.status === "STOCK").length,
    awardedLines: coverage.awardedLines ?? planLines.filter((line) => line.status === "AWARDED").length,
    unresolvedLines: coverage.unresolvedLines ?? missingLines.length,
    totalLines: coverage.totalLines ?? planLines.length,
    purchaseQty: coverage.purchaseQtyTotal ?? planLines.reduce((sum, line) => sum + line.purchaseQty, 0),
    stockQty: coverage.stockQtyTotal ?? planLines.reduce((sum, line) => sum + line.stockQty, 0),
    standardTotal,
    fasterTotal,
    firstComparableTotal,
    quotedReduction,
    realizedSavings,
    fasterIncremental: fasterTotal != null && standardTotal != null ? Math.round((fasterTotal - standardTotal) * 100) / 100 : null,
    missingLines,
    exceptions,
    customerQuote: customerQuote
      ? {
          quoteNumber: customerQuote.quoteNumber,
          status: customerQuote.status,
          total: canViewCosts ? customerQuote.total : 0,
          pdfPath: customerQuote.pdfPath,
        }
      : null,
    salesOrders,
    purchaseOrders,
    deliveredEvents,
  };

  const policy: ArgusPolicyView = {
    version: policyRow.version,
    outreachEnabled: policyRow.outreachEnabled,
    followUpEnabled: policyRow.followUpEnabled,
    negotiationEnabled: policyRow.negotiationEnabled,
    customerQuotingEnabled: policyRow.customerQuotingEnabled,
    purchasingEnabled: policyRow.purchasingEnabled,
    resaleMode: policyRow.resaleMode,
    maxItemsPerEnquiry: policyRow.maxItemsPerEnquiry,
    maxNegotiationRounds: policyRow.maxNegotiationRounds,
    maxOrderValueAed: policyRow.maxOrderValueAed,
    maxEnquiryExposureAed: policyRow.maxEnquiryExposureAed,
    maxOrdersPerSupplier: policyRow.maxOrdersPerSupplier,
    allowSplitFulfilment: policyRow.allowSplitFulfilment,
    allowSurplusPurchases: policyRow.allowSurplusPurchases,
    planningDeadlineHours: policyRow.planningDeadlineHours,
    quoteValidityDays: policyRow.quoteValidityDays,
    markupPct: policyRow.markupPct,
    marginFloorPct: policyRow.marginFloorPct,
    paused: Boolean(policyRow.pausedAt),
    pausedBy: policyRow.pausedBy,
  };

  return (
    <div className="mb-6">
      <ArgusSourcingTabs
        enquiryId={enquiryId}
        returnTo={returnTo}
        canViewCosts={canViewCosts}
        canManage={canManage}
        simulatedClock={isSimulatedClock()}
        clockLabel={nowIso}
        policy={policy}
        overview={overview}
        suppliers={suppliers}
        lines={lines}
        excludedAlternatives={excludedAlternatives}
      />
    </div>
  );
}
