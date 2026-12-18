import { db } from "@/lib/db";
import { parseJson } from "@/lib/json";
import { getSourcingPolicy } from "@/lib/unattended/policy";
import { isSimulatedClock, sourcingNow } from "@/lib/unattended/clock";
import {
  ArgusSourcingTabs,
  type ArgusBasketView,
  type ArgusLineOption,
  type ArgusLineView,
  type ArgusMessageView,
  type ArgusOfferVersionView,
  type ArgusOverviewView,
  type ArgusPolicyView,
  type ArgusOfferStateView,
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

type SolverLinesJson = {
  status?: string;
  total?: number | null;
  lines?: Array<{
    enquiryItemId: string;
    offerId: string;
    supplierId: string;
    supplierName: string;
    purchaseQty: number;
    unitPriceMinor: number;
    lineTotalMinor: number;
    leadTimeDays: number;
    deliveryDate: string | null;
    option: string;
    expressSurchargeMinor?: number;
  }>;
  supplierTotals?: Array<{
    supplierId: string;
    supplierName: string;
    subtotalMinor: number;
    freightMinor: number;
    discountMinor: number;
    totalMinor: number;
    lineCount: number;
    latestDeliveryDate: string | null;
    expressSurchargeMinor?: number;
  }>;
};

type SolverSnapshot = {
  standard?: SolverLinesJson;
  faster?: SolverLinesJson | null;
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
    complete?: boolean;
    totalLines?: number;
    awardedLines?: number;
    stockCoveredLines?: number;
    unresolvedLines?: number;
    purchaseQtyTotal?: number;
    stockQtyTotal?: number;
  }>(plan?.coverageJson ?? "{}", {});
  const exclusions = parseJson<ExclusionJson[]>(plan?.exclusionsJson ?? "[]", []);
  const solverSnapshot = parseJson<SolverSnapshot>(plan?.solverJson ?? "{}", {});
  const currency = plan?.currency ?? "AED";

  // Latest offer per supplier/line is enough for the line option comparison.
  const offersForSelection = new Map<string, (typeof offerVersions)[number]>();
  for (const version of offerVersions) {
    const key = `${version.threadId}:${version.enquiryItemId}`;
    if (version.status === "VALID" || !offersForSelection.has(key)) offersForSelection.set(key, version);
  }
  const currentOffers = [...offersForSelection.values()];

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
      recipient: canViewCosts ? message.recipient : "Restricted",
      subject: canViewCosts ? (message.subject ?? "(no subject)") : `${message.kind} message`,
      body: canViewCosts ? message.body : "Supplier message contents are restricted to the workspace owner.",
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
    quantityAvailable: offer.quantityAvailable,
    moq: offer.moq,
    packSize: offer.packSize,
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

  // Latest version per supplier thread and line, plus the first verified version
  // for original-vs-latest rate comparison.
  const latestByThreadItem = new Map<string, (typeof offerVersions)[number]>();
  const initialByThreadItem = new Map<string, (typeof offerVersions)[number]>();
  for (const version of offerVersions) {
    const key = `${version.threadId}:${version.enquiryItemId}`;
    const latest = latestByThreadItem.get(key);
    if (!latest || version.version > latest.version) latestByThreadItem.set(key, version);
    const initial = initialByThreadItem.get(key);
    if (!initial || version.version < initial.version) initialByThreadItem.set(key, version);
  }
  const latestOffers = [...latestByThreadItem.values()];

  const buildBasket = (
    kind: "STANDARD" | "FASTER",
    snapshot: SolverLinesJson | null | undefined,
    deadline: Date | null,
  ): ArgusBasketView => {
    const feasible = Boolean(snapshot && Array.isArray(snapshot.lines) && snapshot.lines.length > 0 && snapshot.status !== "INFEASIBLE" && snapshot.status !== "TIMEOUT");
    const basketLines = feasible
      ? (snapshot?.lines ?? []).map((entry) => ({
          lineNo: itemById.get(entry.enquiryItemId)?.lineNo ?? 0,
          supplierName: entry.supplierName,
          purchaseQty: entry.purchaseQty,
          unitPrice: canViewCosts ? entry.unitPriceMinor / 100 : null,
          lineTotal: canViewCosts ? entry.lineTotalMinor / 100 : null,
          leadTimeDays: entry.leadTimeDays,
          deliveryDate: entry.deliveryDate,
          option: entry.option,
        }))
      : [];
    const suppliers = feasible
      ? (snapshot?.supplierTotals ?? []).map((entry) => ({
          supplierId: entry.supplierId,
          supplierName: entry.supplierName,
          subtotal: canViewCosts ? entry.subtotalMinor / 100 : null,
          freight: canViewCosts ? entry.freightMinor / 100 : null,
          discount: canViewCosts ? entry.discountMinor / 100 : null,
          express: canViewCosts ? (entry.expressSurchargeMinor ?? 0) / 100 : null,
          total: canViewCosts ? entry.totalMinor / 100 : null,
          lineCount: entry.lineCount,
          latestDeliveryDate: entry.latestDeliveryDate,
        }))
      : [];
    const total =
      canViewCosts && snapshot && typeof snapshot.total === "number" && Number.isFinite(snapshot.total)
        ? snapshot.total
        : null;
    return {
      kind,
      label: kind === "STANDARD" ? "Recommended compliant basket" : "Fastest compliant basket",
      feasible,
      solverStatus: snapshot?.status ?? (deadline ? "UNAVAILABLE" : "NOT_REQUESTED"),
      total: canViewCosts ? total : null,
      deadline: deadline ? deadline.toISOString() : null,
      lines: basketLines,
      suppliers,
    };
  };

  const standardBasket = buildBasket("STANDARD", solverSnapshot.standard, requiredDate);
  const fasterBasket = fasterDeadline || solverSnapshot.faster
    ? buildBasket("FASTER", solverSnapshot.faster, fasterDeadline)
    : null;

  const lines: ArgusLineView[] = planLines.map((line) => {
    const item = itemById.get(line.enquiryItemId);
    const expiryCutoff = now.getTime();
    const states: ArgusOfferStateView[] = latestOffers
      .filter((offer) => offer.enquiryItemId === line.enquiryItemId)
      .map((offer) => {
        const original = initialByThreadItem.get(`${offer.threadId}:${offer.enquiryItemId}`);
        const expired = Boolean(offer.validityDate && offer.validityDate.getTime() < expiryCutoff);
        const mismatch = /MISMATCH|OFF_SPEC|NON_COMPLIANT/i.test(offer.matchStatus ?? "");
        let state = "valid";
        let reason: string | null = offer.exclusionReason ?? null;
        if (offer.responseStatus === "DECLINED" || offer.responseStatus === "NO_BID") {
          state = "declined";
          reason = "Supplier declined or did not bid.";
        } else if (offer.responseStatus !== "QUOTED") {
          state = "awaiting_reply";
          reason = "Awaiting supplier reply.";
        } else if (expired || offer.status === "EXPIRED") {
          state = "expired";
          reason = reason ?? "Offer validity date has passed.";
        } else if (!offer.eligible || offer.status !== "VALID") {
          state = "excluded";
          reason = reason ?? "Offer is excluded from selection.";
        } else if (mismatch) {
          state = "excluded";
          reason = reason ?? "Offer does not meet the required specification.";
        }
        return {
          offerVersionId: offer.id,
          supplierName: offer.supplierName,
          version: offer.version,
          status: state,
          reason,
          eligible: state === "valid",
          unitPrice: canViewCosts && offer.unitPrice != null ? Number(offer.unitPrice) : null,
          originalUnitPrice: canViewCosts && original?.unitPrice != null ? Number(original.unitPrice) : null,
          latestUnitPrice: canViewCosts && offer.unitPrice != null ? Number(offer.unitPrice) : null,
          currency: offer.currency,
          quantityAvailable: offer.quantityAvailable,
          moq: offer.moq,
          packSize: offer.packSize,
          validityDate: offer.validityDate ? offer.validityDate.toISOString() : null,
          matchStatus: offer.matchStatus,
          leadTimeDays: offer.leadTimeDays,
          sourceReplyId: canViewCosts ? (offer.sourceReplyId ?? null) : null,
        };
      });
    const options: ArgusLineOption[] = states
      .filter((state) => state.eligible && state.latestUnitPrice != null)
      .map((state) => ({
        offerVersionId: state.offerVersionId,
        supplierName: state.supplierName,
        unitPrice: canViewCosts ? Number(state.latestUnitPrice ?? 0) : 0,
        currency: state.currency,
        leadDays: state.leadTimeDays,
        deliveryDate:
          state.leadTimeDays != null
            ? new Date((plan?.createdAt ?? now).getTime() + state.leadTimeDays * 24 * 60 * 60 * 1000).toISOString()
            : null,
        eligible: true,
        exclusionReason: null,
        originalUnitPrice: state.originalUnitPrice,
        latestUnitPrice: state.latestUnitPrice,
        validityDate: state.validityDate,
        matchStatus: state.matchStatus,
        version: state.version,
        sourceReplyId: state.sourceReplyId,
      }));
    return {
      lineNo: line.lineNo,
      description: item?.description ?? `Line ${line.lineNo}`,
      quantity: item?.quantity ?? line.requestedQty,
      unit: line.unit,
      status: line.status,
      stockQty: line.stockQty,
      purchaseQty: line.purchaseQty,
      supplierName: canViewCosts ? line.supplierName : null,
      unitPrice: canViewCosts ? toMoney(line.unitPrice) : null,
      lineTotal: canViewCosts ? toMoney(line.lineTotal) : null,
      deliveryDate: line.deliveryDate ? line.deliveryDate.toISOString() : null,
      leadTimeDays: line.leadTimeDays,
      reason: line.reason,
      options,
      offerStates: states,
      currency,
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
  const unresolvedCount = coverage.unresolvedLines ?? missingLines.length;
  const provisional = !plan || coverage.complete === false || unresolvedCount > 0 || planLines.length === 0;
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
    currency: canViewCosts ? currency : "AED",
    provisional,
    standardBasket,
    fasterBasket,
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
