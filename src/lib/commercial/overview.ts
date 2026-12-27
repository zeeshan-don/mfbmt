import { currentFirstContactOfficeIds } from "../enquiries/current-first-contact-office";
import { firstOfficeTitle,readFirstContactOffice } from "../workflow/firstContactOffice";
import { currentWaImageIds } from "../enquiries/current-whatsapp-image";
import { readWaImage,waImageTitle } from "../workflow/whatsappImageReceipt";
import { currentUnknownImageIds } from "../enquiries/current-unknown-image";
import { currentFirstContactProducts,localProductsTitle } from "../workflow/firstContactLocalProducts";
import { readUnknownImageHold,unknownImageTitle } from "../workflow/unknownSenderImageHold";
import { currentPartialCardIds } from "../enquiries/current-partial-card";
import { currentIntegrityOnlyEnquiryIds } from "../enquiries/current-integrity-records";
import { attachmentIntegrityDetail, attachmentIntegrityTitle } from "../workflow/attachmentIntegrityDiagnostic";
import { hasPassiveImageIntake, passiveCardReason, passiveCardExceptionReason, passiveImageReason } from "../workflow/passiveImageIntake";
import { hasPassiveProductRouting, passiveProductReviewReason, passiveProductReadyReason, passiveWhatsAppFirstContactReason } from "../workflow/passiveProductRouting";
import { db } from "../db";
import { parseJson } from "../json";

export type BusinessOverview = {
  currency: string;
  quotedRevenue: number;
  expectedGrossProfit: number;
  confirmedOrderValue: number;
  estimatedOrderProfit: number | null;
  quotedReduction: number;
  realisedSavings: number;
  activeEnquiryCount: number;
  beingSourced: number;
  currencyComplete: boolean;
  hasData: {
    quoted: boolean;
    confirmed: boolean;
    reductions: boolean;
  };
};

export type ActiveEnquiryRow = {
  id: string;
  publicRef: string;
  customer: string;
  productSummary: string;
  itemCount: number;
  value: number | null;
  currency: string;
  stage: string;
  stageLabel: string;
  dueLabel: string;
};

export type ActivityRow = {
  id: string;
  text: string;
  detail: string;
  href: string;
  at: Date;
};

export type AttentionRow = {
  count: number;
  label: string;
  href: string;
  tone: "warn" | "danger" | "neutral";
};

function round2(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

const STAGE_LABELS: Record<string, string> = {
  NEW: "New enquiry",
  EXTRACTING: "Reading enquiry",
  NEEDS_REVIEW: "Needs attention",
  READY: "Ready to source",
  SOURCING: "Finding suppliers",
  AWAITING_APPROVAL: "Awaiting review",
  APPROVED: "Ready to quote",
  QUOTED: "Quoted",
  CLOSED: "Completed",
  REJECTED: "Declined",
  IGNORED: "Ignored",
};

export function businessStageLabel(status: string, quotation?: { status?: string | null; outcome?: string | null } | null, passiveProducts = false, passiveImage = false, attachmentIntegrity = false): string {
  if (quotation?.outcome === "WON") return "Customer confirmed";
  if (quotation && ["APPROVED", "SENT"].includes(quotation.status ?? "")) {
    return quotation.status === "SENT" ? "Quotation sent" : "Quotation ready";
  }
  if (passiveImage && status==="NEEDS_REVIEW") return passiveImageReason;
  if (attachmentIntegrity && status === "NEEDS_REVIEW") return attachmentIntegrityTitle;
  if (passiveProducts && ["READY","NEEDS_REVIEW"].includes(status)) return "Product details recorded";
  return STAGE_LABELS[status] ?? status.toLowerCase().replaceAll("_", " ");
}

/** Shared, tenant-scoped commercial summary. Never double-counts quotation revisions. */
export async function buildBusinessOverview(): Promise<BusinessOverview> {
  const [quotations, orders, plans, pos, activeCount, beingSourced] = await Promise.all([
    db.customerQuotation.findMany({
      where: { status: { in: ["APPROVED", "SENT"] }, outcome: null },
      orderBy: { version: "desc" },
      select: {
        id: true,
        enquiryId: true,
        version: true,
        status: true,
        currency: true,
        total: true,
        subtotal: true,
        internalCostTotal: true,
        internalCostComplete: true,
      },
    }),
    db.salesOrder.findMany({
      where: { status: { notIn: ["CLOSED", "CANCELLED"] } },
      select: { id: true, currency: true, total: true, subtotal: true },
    }),
    db.sourcingAllocationPlan.findMany({
      orderBy: { version: "desc" },
      select: {
        id: true,
        enquiryId: true,
        version: true,
        status: true,
        currency: true,
        quotedReduction: true,
        realizedSavings: true,
      },
    }),
    db.purchaseOrder.groupBy({
      by: ["salesOrderId", "currency"],
      where: { status: { notIn: ["CANCELLED", "REJECTED"] } },
      _sum: { total: true, subtotal: true },
    }),
    db.enquiry.count({ where: { archivedAt: null, status: { notIn: ["CLOSED", "IGNORED", "REJECTED"] } } }),
    db.enquiryItem.count({
      where: { sourcingStatus: { in: ["QUEUED", "SEARCHING"] }, enquiry: { archivedAt: null } },
    }),
  ]);

  // Latest quotation version per enquiry — a revision replaces its predecessor.
  const latestByEnquiry = new Map<string, (typeof quotations)[number]>();
  for (const quotation of quotations) {
    if (!latestByEnquiry.has(quotation.enquiryId)) latestByEnquiry.set(quotation.enquiryId, quotation);
  }
  const latestQuotations = [...latestByEnquiry.values()];
  const currency = latestQuotations[0]?.currency ?? orders[0]?.currency ?? "AED";

  const quotedRevenue = round2(latestQuotations.reduce((sum, q) => sum + (q.total ?? 0), 0));
  const expectedGrossProfit = round2(
    latestQuotations.reduce((sum, q) => {
      if (!q.internalCostComplete || q.internalCostTotal == null) return sum;
      return sum + ((q.subtotal ?? q.total) - q.internalCostTotal);
    }, 0),
  );
  const currencyComplete = latestQuotations.every((q) => q.currency === currency);

  // Confirmed sales and realised gross profit from placed purchase orders.
  const poCostByOrder = new Map<string, number>();
  for (const row of pos) {
    if (!row.salesOrderId) continue;
    poCostByOrder.set(row.salesOrderId, (poCostByOrder.get(row.salesOrderId) ?? 0) + Number(row._sum?.subtotal ?? row._sum?.total ?? 0));
  }
  const confirmedOrderValue = round2(orders.reduce((sum, order) => sum + Number(order.total), 0));
  let estimatedOrderProfit: number | null = 0;
  for (const order of orders) {
    const cost = poCostByOrder.get(order.id);
    if (cost == null || cost <= 0) {
      estimatedOrderProfit = null;
      break;
    }
    estimatedOrderProfit = round2((estimatedOrderProfit ?? 0) + (Number(order.subtotal) - cost));
  }
  if (orders.length === 0) estimatedOrderProfit = null;

  // Latest allocation plan per enquiry; only released plans have quoted reductions.
  const latestPlanByEnquiry = new Map<string, (typeof plans)[number]>();
  for (const plan of plans) {
    if (!latestPlanByEnquiry.has(plan.enquiryId)) latestPlanByEnquiry.set(plan.enquiryId, plan);
  }
  const latestPlans = [...latestPlanByEnquiry.values()];
  const quotedReduction = round2(
    latestPlans
      .filter((plan) => plan.status === "RELEASED")
      .reduce((sum, plan) => sum + Number(plan.quotedReduction ?? 0), 0),
  );
  const realisedSavings = round2(
    latestPlans.filter((plan) => plan.status === "RELEASED").reduce((sum, plan) => sum + Number(plan.realizedSavings ?? 0), 0),
  );

  return {
    currency,
    quotedRevenue,
    expectedGrossProfit,
    confirmedOrderValue,
    estimatedOrderProfit,
    quotedReduction,
    realisedSavings,
    activeEnquiryCount: activeCount,
    beingSourced,
    currencyComplete,
    hasData: {
      quoted: latestQuotations.length > 0,
      confirmed: orders.length > 0,
      reductions: quotedReduction > 0 || realisedSavings > 0,
    },
  };
}

export async function activeEnquiryRows(limit = 6): Promise<ActiveEnquiryRow[]> {
  const enquiries = await db.enquiry.findMany({
    where: { archivedAt: null, status: { notIn: ["CLOSED", "IGNORED", "REJECTED"] } },
    orderBy: { createdAt: "desc" },
    take: limit,
    select: {
      id: true,
      publicRef: true,
      customerName: true,
      customerPhone: true,
      customerEmail: true,
      reviewReason: true, extractedJson: true, status: true, channel: true, classification: true, contactId: true,
      currency: true,
      deliveryDate: true,
      items: { where: {retiredAt:null,reviewStatus:{not:"REJECTED"}}, select: { id: true, description: true }, take: 8 },
      _count: { select: { items: true } },
      quotations: {
        orderBy: { version: "desc" },
        take: 1,
        select: { status: true, outcome: true, total: true, currency: true },
      },
    },
  });

  const [integrityOnly,partialCards,unknownImage,office,waImages] = await Promise.all([currentIntegrityOnlyEnquiryIds(enquiries),currentPartialCardIds(enquiries),currentUnknownImageIds(enquiries),currentFirstContactOfficeIds(enquiries),currentWaImageIds(enquiries)]);
  return enquiries.map((enquiry) => {
    const quotation = enquiry.quotations[0] ?? null;
    const local=unknownImage.has(enquiry.id)?currentFirstContactProducts(enquiry.extractedJson,readUnknownImageHold(enquiry)):null;
    const officeProof=office.has(enquiry.id)?readFirstContactOffice(enquiry):null;
    const waProof=waImages.has(enquiry.id)?readWaImage(enquiry):null;
    const itemCount=officeProof?.rows.length??waProof?.products.rows.length??local?.rows.length??enquiry._count.items;
    const first = officeProof?.rows[0]?.description ?? waProof?.products.rows[0]?.description ?? local?.rows[0]?.description ?? enquiry.items[0]?.description ?? "Awaiting product lines";
    const summary = itemCount > 1 ? `${first} +${itemCount - 1} more` : first;
    return {
      id: enquiry.id,
      publicRef: enquiry.publicRef,
      customer: enquiry.customerName || enquiry.customerPhone || enquiry.customerEmail || "Unnamed customer",
      productSummary: summary,
      itemCount,
      value: quotation?.total ?? null,
      currency: quotation?.currency ?? enquiry.currency ?? "AED",
      stage: enquiry.status,
      stageLabel: officeProof?firstOfficeTitle:waProof?waImageTitle:local ? localProductsTitle : unknownImage.has(enquiry.id) ? unknownImageTitle : partialCards.has(enquiry.id) ? (enquiry.reviewReason===passiveCardExceptionReason?passiveCardExceptionReason:passiveCardReason) : businessStageLabel(enquiry.status, quotation, hasPassiveProductRouting(enquiry),
        hasPassiveImageIntake(enquiry, enquiry.items.length), integrityOnly.has(enquiry.id)),
      dueLabel: enquiry.deliveryDate
        ? enquiry.deliveryDate.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" })
        : "—",
    };
  });
}

const EVENT_TEXT: Record<string, { text: string; detail: string }> = {
  "customer_quote.queued": { text: "Quotation prepared for the customer", detail: "Customer quote" },
  "customer_quote.blocked": { text: "Quotation held for review", detail: "Customer quote" },
  "customer_acceptance.converted": { text: "Customer confirmed the order", detail: "Sales order created" },
  "customer_acceptance.blocked": { text: "Customer reply needs review", detail: "Acceptance" },
  "purchase_order.queued": { text: "Purchase order prepared for dispatch", detail: "Supplier order" },
  "purchase_order.blocked": { text: "Purchase order held for review", detail: "Supplier order" },
  "savings.recognized": { text: "Procurement savings realised", detail: "Savings" },
  "plan.released": { text: "Supplier allocation released", detail: "Sourcing" },
  "supplier_reply.received": { text: "Supplier responded", detail: "Supplier reply" },
};

export async function recentActivityRows(limit = 5): Promise<ActivityRow[]> {
  const events = await db.sourcingEvent.findMany({
    where:{type:{in:Object.keys(EVENT_TEXT)}},
    orderBy: { createdAt: "desc" },
    take: limit,
    select: { id: true, enquiryId: true, type: true, payloadJson: true, createdAt: true },
  });
  return events.map((event) => {
    const known = EVENT_TEXT[event.type];
    const payload = parseJson<Record<string, unknown>>(event.payloadJson, {});
    const detail =
      typeof payload.reason === "string" && payload.reason
        ? payload.reason
        : known?.detail ?? event.type.replaceAll("_", " ");
    return {
      id: event.id,
      text: known?.text ?? event.type.replaceAll("_", " ").replaceAll(".", " "),
      detail,
      href: event.enquiryId ? `/enquiries/${event.enquiryId}` : "/activity",
      at: event.createdAt,
    };
  });
}

export async function actionableProductCounts(excludedNativeIds:readonly string[]=[]){
  const nonNative=excludedNativeIds.length?{id:{notIn:[...excludedNativeIds]}}:{};
  const [reviewCount, clarificationCount] = await Promise.all([
    db.enquiry.count({ where: { archivedAt: null, status: "NEEDS_REVIEW",...nonNative } }),
    db.enquiryItem.count({
      where: { retiredAt: null, reviewStatus: "NEEDS_CLARIFICATION", enquiry: { archivedAt: null,...nonNative } },
    }),
  ]);
  let needsReview = reviewCount, clarifications = clarificationCount;
  // Read matching marker candidates in bounded pages. Fail open to human-visible
  // attention for malformed/older records; never suppress an operational finding.
  if (reviewCount || clarificationCount) {
    let cursor: string | undefined;
    for (;;) {
      const candidates: (Parameters<typeof currentIntegrityOnlyEnquiryIds>[0][number] & {_count:{items:number}})[] =
        await db.enquiry.findMany({ where: { archivedAt: null,...nonNative,
          OR: [{status:"NEEDS_REVIEW",reviewReason:{in:[passiveProductReviewReason,passiveWhatsAppFirstContactReason,passiveImageReason,passiveCardReason,passiveCardExceptionReason,attachmentIntegrityDetail,unknownImageTitle,firstOfficeTitle,waImageTitle]}},
            {status:"READY",reviewReason:passiveProductReadyReason,
              items:{some:{retiredAt:null, reviewStatus:"NEEDS_CLARIFICATION"}}}] },
          orderBy:{id:"asc"}, take:64, ...(cursor?{cursor:{id:cursor},skip:1}:{}),
          select: {id:true,status:true,reviewReason:true,extractedJson:true,channel:true,classification:true,contactId:true,items:{where:{retiredAt:null,reviewStatus:{not:"REJECTED"}},select:{id:true},take:1},
            _count:{select:{items:{where:{retiredAt:null,reviewStatus:"NEEDS_CLARIFICATION"}}}}} });
      const [integrityOnly,partialCards,unknownImage,office,waImages] = await Promise.all([currentIntegrityOnlyEnquiryIds(candidates),currentPartialCardIds(candidates),currentUnknownImageIds(candidates),currentFirstContactOfficeIds(candidates),currentWaImageIds(candidates)]);
      for (const candidate of candidates) {
        if (!hasPassiveProductRouting(candidate) &&
            !(Array.isArray(candidate.items) && hasPassiveImageIntake(candidate, candidate.items.length)) &&
            !integrityOnly.has(candidate.id) && !partialCards.has(candidate.id) && !unknownImage.has(candidate.id) && !office.has(candidate.id) && !waImages.has(candidate.id)) continue;
        if (candidate.status === "NEEDS_REVIEW") needsReview--;
        const count = candidate._count?.items;
        if (Number.isSafeInteger(count) && count >= 0) clarifications -= count;
      }
      if (candidates.length < 64) break;
      cursor = candidates[candidates.length - 1].id;
    }
  }
  return {needsReview: Math.max(0,needsReview), clarifications: Math.max(0,clarifications)};
}

export async function attentionRows(_overview: BusinessOverview,excludedNativeIds:readonly string[]=[]): Promise<AttentionRow[]> {
  const [{needsReview,clarifications},lateDeliveries,blockedFindings] = await Promise.all([
    actionableProductCounts(excludedNativeIds),
    db.purchaseOrder.count({
      where: { expectedDeliveryDate: { lt: new Date() }, status: { notIn: ["RECEIVED", "COMPLETED", "CANCELLED"] } },
    }),
    db.commercialFinding.count({ where: { status: "OPEN", comparison: { enquiry: { archivedAt: null } } } }),
  ]);
  const rows: AttentionRow[] = [];
  if (needsReview > 0) rows.push({ count: needsReview, label: "Enquir" + (needsReview === 1 ? "y needs" : "ies need") + " review", href: "/enquiries?status=NEEDS_REVIEW", tone: "warn" });
  if (clarifications > 0) rows.push({ count: clarifications, label: "Specification" + (clarifications === 1 ? "" : "s") + " unclear", href: "/enquiries?filter=clarify", tone: "warn" });
  if (lateDeliveries > 0) rows.push({ count: lateDeliveries, label: "Delivery risk" + (lateDeliveries === 1 ? "" : "s"), href: "/orders", tone: "danger" });
  if (blockedFindings > 0) rows.push({ count: blockedFindings, label: "Integrity check" + (blockedFindings === 1 ? "" : "s"), href: "/anti-commission", tone: "danger" });
  return rows;
}
