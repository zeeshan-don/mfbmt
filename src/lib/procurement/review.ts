import { db } from "@/lib/db";
import { requireTenantId } from "@/lib/tenant";
import { parseJson } from "@/lib/json";

export type BuyerOfferInput = {
  enquiryId: string;
  enquiryItemId?: string | null;
  supplierName: string;
  supplierId?: string | null;
  scope?: string | null;
  quantity?: number | null;
  quantityUnit?: string | null;
  price?: number | null;
  currency?: string | null;
  terms?: Record<string, unknown>;
  evidence?: Record<string, unknown>;
  source?: string;
  verbal?: boolean;
};

export async function recordBuyerOffer(input: BuyerOfferInput) {
  const organizationId = await requireTenantId();
  const offer = await db.buyerOffer.create({
    data: {
      organizationId,
      enquiryId: input.enquiryId,
      enquiryItemId: input.enquiryItemId ?? null,
      supplierId: input.supplierId ?? null,
      supplierName: input.supplierName,
      scope: input.scope ?? null,
      quantity: input.quantity ?? null,
      quantityUnit: input.quantityUnit ?? null,
      price: input.price ?? null,
      currency: input.currency ?? null,
      termsJson: JSON.stringify(input.terms ?? {}),
      evidenceJson: JSON.stringify(input.evidence ?? {}),
      source: input.source ?? (input.verbal ? "VERBAL" : "BUYER"),
      status: input.verbal ? "AWAITING_CONFIRMATION" : "RECORDED",
      awaitingConfirmation: Boolean(input.verbal),
    },
  });
  if (input.verbal) {
    try {
      const { requestVerbalConfirmation } = await import("./automation");
      await requestVerbalConfirmation({ buyerOfferId: offer.id });
    } catch (error) {
      console.error("verbal confirmation request failed", error);
    }
  }
  return offer;
}

export type OfferLike = {
  id?: string;
  quantity?: number | null;
  quantityUnit?: string | null;
  price?: number | null;
  currency?: string | null;
  scope?: string | null;
  priceBasis?: string | null;
  terms?: Record<string, unknown>;
};

export type ComparisonResult = {
  status: "PENDING" | "COMPARABLE" | "NOT_COMPARABLE" | "INSUFFICIENT";
  difference: number | null;
  currency: string | null;
  missing: string[];
  differences: string[];
};

export function compareOffers(buyer: OfferLike, independent: OfferLike): ComparisonResult {
  const missing: string[] = [];
  const differences: string[] = [];

  if (buyer.price == null) missing.push("Buyer offer price");
  if (independent.price == null) missing.push("Independent offer price");
  if (buyer.currency == null) missing.push("Buyer offer currency");
  if (independent.currency == null) missing.push("Independent offer currency");
  if (buyer.currency != null && independent.currency != null && buyer.currency !== independent.currency) {
    differences.push(`Currency differs (${buyer.currency} vs ${independent.currency})`);
  }
  if (buyer.quantity == null && independent.quantity != null) missing.push("Buyer offer quantity");
  if (independent.quantity == null && buyer.quantity != null) missing.push("Independent offer quantity");
  if (buyer.quantity != null && independent.quantity != null && buyer.quantity !== independent.quantity) {
    differences.push(`Quantity differs (${buyer.quantity} vs ${independent.quantity})`);
  }
  if (buyer.quantityUnit == null && independent.quantityUnit != null) missing.push("Buyer offer unit");
  if (independent.quantityUnit == null && buyer.quantityUnit != null) missing.push("Independent offer unit");
  if (buyer.quantityUnit != null && independent.quantityUnit != null && buyer.quantityUnit !== independent.quantityUnit) {
    differences.push(`Unit differs (${buyer.quantityUnit} vs ${independent.quantityUnit})`);
  }
  if (buyer.scope == null && independent.scope != null) missing.push("Buyer offer scope");
  if (independent.scope == null && buyer.scope != null) missing.push("Independent offer scope");
  if (buyer.scope != null && independent.scope != null && buyer.scope !== independent.scope) {
    differences.push(`Scope differs (${buyer.scope} vs ${independent.scope})`);
  }
  if (buyer.priceBasis == null) missing.push("Buyer offer price basis");
  if (independent.priceBasis == null) missing.push("Independent offer price basis");
  if (buyer.priceBasis != null && independent.priceBasis != null && buyer.priceBasis !== independent.priceBasis) {
    differences.push(`Price basis differs (${buyer.priceBasis} vs ${independent.priceBasis})`);
  }

  const buyerTerms = buyer.terms ?? {};
  const indTerms = independent.terms ?? {};
  for (const key of new Set([...Object.keys(buyerTerms), ...Object.keys(indTerms)])) {
    if (buyerTerms[key] != null && indTerms[key] != null && buyerTerms[key] !== indTerms[key]) {
      differences.push(`Term "${key}" differs (${String(buyerTerms[key])} vs ${String(indTerms[key])})`);
    }
  }

  if (missing.length > 0) {
    return { status: "INSUFFICIENT", difference: null, currency: buyer.currency ?? independent.currency ?? null, missing, differences };
  }
  if (differences.length > 0) {
    return { status: "NOT_COMPARABLE", difference: null, currency: buyer.currency ?? independent.currency ?? null, missing, differences };
  }
  const diff = (independent.price as number) - (buyer.price as number);
  return { status: "COMPARABLE", difference: diff, currency: buyer.currency ?? independent.currency ?? null, missing, differences };
}

export async function ensureComparison(input: {
  organizationId: string;
  enquiryId: string;
  enquiryItemId?: string | null;
  buyerOfferId?: string | null;
  independentOfferId?: string | null;
}) {
  // Idempotent: reuse existing comparison for same offer pair
  const existing = await db.priceComparison.findFirst({
    where: {
      organizationId: input.organizationId,
      enquiryId: input.enquiryId,
      buyerOfferId: input.buyerOfferId ?? null,
      independentOfferId: input.independentOfferId ?? null,
    },
  });
  if (existing) return existing;
  return db.priceComparison.create({
    data: {
      organizationId: input.organizationId,
      enquiryId: input.enquiryId,
      enquiryItemId: input.enquiryItemId ?? null,
      buyerOfferId: input.buyerOfferId ?? null,
      independentOfferId: input.independentOfferId ?? null,
      status: "PENDING",
    },
  });
}

export async function applyComparisonResult(comparisonId: string, result: ComparisonResult) {
  return db.priceComparison.update({
    where: { id: comparisonId },
    data: {
      status: result.status,
      differenceJson: JSON.stringify({ difference: result.difference, currency: result.currency }),
      missingJson: JSON.stringify(result.missing),
      differencesJson: JSON.stringify(result.differences),
    },
  });
}

export async function createFindingIfThreshold(input: {
  comparisonId: string;
  organizationId: string;
  thresholdAmount?: number | null;
  thresholdPct?: number | null;
  buyerPrice: number;
  independentPrice: number;
  currency: string | null;
}) {
  const diff = input.independentPrice - input.buyerPrice;
  const pct = input.buyerPrice !== 0 ? (diff / input.buyerPrice) * 100 : 0;
  let triggered = false;
  let rule = "";
  if (input.thresholdAmount != null && Math.abs(diff) >= input.thresholdAmount) {
    triggered = true;
    rule = `Amount threshold ${input.thresholdAmount}`;
  }
  if (input.thresholdPct != null && Math.abs(pct) >= input.thresholdPct) {
    triggered = true;
    rule = rule ? `${rule}; Percentage threshold ${input.thresholdPct}%` : `Percentage threshold ${input.thresholdPct}%`;
  }
  if (!triggered) return null;
  // Idempotent: don't create duplicate open finding for same comparison+rule
  const existing = await db.commercialFinding.findFirst({
    where: { comparisonId: input.comparisonId, rule, status: "OPEN" },
  });
  if (existing) return existing;
  return db.commercialFinding.create({
    data: {
      organizationId: input.organizationId,
      comparisonId: input.comparisonId,
      rule,
      difference: diff,
      currency: input.currency,
      status: "OPEN",
      evidenceJson: JSON.stringify({ buyerPrice: input.buyerPrice, independentPrice: input.independentPrice, pct }),
    },
  });
}

export async function orchestrateProcurementReview(enquiryId: string) {
  const organizationId = await requireTenantId();
  const enquiry = await db.enquiry.findUnique({ where: { id: enquiryId }, include: { items: true } });
  if (!enquiry) return { status: "missing" };

  const buyerOffers = await db.buyerOffer.findMany({
    where: { enquiryId, status: { not: "SUPERSEDED" } },
    orderBy: { createdAt: "asc" },
  });
  const itemIds = enquiry.items.map((i) => i.id);
  const itemUnitById = new Map(enquiry.items.map((item) => [item.id, item.unit]));
  const independentOffers = itemIds.length
    ? await db.supplierOffer.findMany({ where: { enquiryItemId: { in: itemIds } }, orderBy: { createdAt: "asc" } })
    : [];
  // Only independently sourced offers with a complete, matching commercial
  // basis can support a trustworthy comparison. A deterministic exact/equiv
  // match from a supplier email still stays UNVERIFIED for owner review, but it
  // can enter the comparison when price and delivery basis are stated.
  const eligibleIndependentOffers = independentOffers.filter((offer) => {
    if (offer.offerSource !== "INDEPENDENT") return false;
    let evidence: { priceBasis?: unknown } = {};
    try {
      evidence = JSON.parse(offer.evidenceJson || "{}") as { priceBasis?: unknown };
    } catch {
      evidence = {};
    }
    const complete =
      offer.unitPrice != null &&
      Boolean(offer.currency) &&
      typeof evidence.priceBasis === "string" &&
      evidence.priceBasis.length > 0;
    return offer.isEligible === true || (complete && ["EXACT", "EQUIVALENT"].includes(offer.matchStatus));
  });

  let comparisons = 0;
  for (const buyer of buyerOffers) {
    if (buyer.awaitingConfirmation) continue;
    const candidates = eligibleIndependentOffers.filter((o) => !buyer.enquiryItemId || o.enquiryItemId === buyer.enquiryItemId).sort((a, b) => (b.unitPrice ?? 0) - (a.unitPrice ?? 0));
    if (candidates.length === 0) continue;
    const buyerTerms = (() => {
      try {
        return JSON.parse(buyer.termsJson || "{}") as Record<string, unknown>;
      } catch {
        return {};
      }
    })();
    for (const ind of candidates) {
      const cmp = await ensureComparison({
        organizationId,
        enquiryId,
        enquiryItemId: buyer.enquiryItemId ?? ind.enquiryItemId,
        buyerOfferId: buyer.id,
        independentOfferId: ind.id,
      });
      let indEvidence: Record<string, unknown> = {};
      try {
        indEvidence = JSON.parse(ind.evidenceJson || "{}") as Record<string, unknown>;
      } catch {
        indEvidence = {};
      }
      const indTerms: Record<string, unknown> = { paymentTerms: ind.paymentTerms, leadTimeDays: ind.leadTimeDays };
      if (indEvidence.priceBasis != null) indTerms.priceBasis = indEvidence.priceBasis;
      const result = compareOffers(
        {
          id: buyer.id,
          price: buyer.price,
          currency: buyer.currency,
          quantity: buyer.quantity,
          quantityUnit: buyer.quantityUnit,
          scope: buyer.scope,
          priceBasis: (buyerTerms.priceBasis as string | null | undefined) ?? null,
          terms: buyerTerms,
        },
        {
          id: ind.id,
          price: ind.unitPrice,
          currency: ind.currency,
          quantity: ind.procurementQuantity ?? ind.quantityAvailable,
          quantityUnit: itemUnitById.get(ind.enquiryItemId) ?? null,
          scope: ind.productTitle?.replace(/^\s*(?:we can offer|our offer|our quotation|we are pleased to offer|please find our (?:offer|quotation)|offer)[:\s-]*/i, "").trim() || ind.productTitle,
          priceBasis: (indEvidence.priceBasis as string | null | undefined) ?? null,
          terms: indTerms,
        },
      );
      await applyComparisonResult(cmp.id, result);
      comparisons += 1;
      if (result.status === "COMPARABLE" && buyer.price != null && ind.unitPrice != null) {
        await createFindingIfThreshold({
          comparisonId: cmp.id,
          organizationId,
          thresholdAmount: 1000,
          thresholdPct: 10,
          buyerPrice: buyer.price,
          independentPrice: ind.unitPrice,
          currency: buyer.currency,
        });
      }
      if (result.status === "COMPARABLE") {
        await refreshDecisionPackage(organizationId, enquiryId, cmp.id, buyer.id, ind.id, result, buyer.version, ind.version);
      }
    }
  }
  return { status: "ok", comparisons };
}

async function refreshDecisionPackage(
  organizationId: string,
  enquiryId: string,
  comparisonId: string,
  buyerOfferId: string,
  independentOfferId: string,
  result: unknown,
  buyerOfferVersion: number,
  independentOfferVersion: number,
) {
  const comparison = await db.priceComparison.findUnique({ where: { id: comparisonId } });
  const comparisonUpdatedAt = comparison?.updatedAt?.toISOString() ?? null;
  const signature = JSON.stringify({ buyerOfferId, buyerOfferVersion, independentOfferId, independentOfferVersion, comparisonUpdatedAt, result });
  const snapshot = JSON.stringify({
    buyerOfferId,
    buyerOfferVersion,
    independentOfferId,
    independentOfferVersion,
    comparisonUpdatedAt,
    result,
    signature,
  });

  const latest = await db.decisionPackage.findFirst({
    where: { enquiryId, comparisonId },
    orderBy: { createdAt: "desc" },
  });

  if (!latest) {
    await db.decisionPackage.updateMany({
      where: { enquiryId, status: "PENDING" },
      data: { status: "STALE" },
    });
    await db.decisionPackage.create({
      data: { organizationId, enquiryId, comparisonId, status: "PENDING", snapshotJson: snapshot },
    });
    return;
  }

  let latestSnapshot: { signature?: string | null } = {};
  try {
    latestSnapshot = JSON.parse(latest.snapshotJson || "{}");
  } catch {
    latestSnapshot = {};
  }

  if (latestSnapshot.signature === signature) {
    await db.decisionPackage.update({ where: { id: latest.id }, data: { snapshotJson: snapshot } });
    return;
  }

  await db.decisionPackage.updateMany({
    where: { enquiryId, status: "PENDING" },
    data: { status: "STALE" },
  });
  await db.decisionPackage.create({
    data: { organizationId, enquiryId, comparisonId, status: "PENDING", snapshotJson: snapshot },
  });
}

export async function confirmBuyerOffer(input: { offerId: string }) {
  const organizationId = await requireTenantId();
  const offer = await db.buyerOffer.findFirst({
    where: { id: input.offerId, organizationId },
  });
  if (!offer) throw new Error("Buyer offer not found");
  if (offer.status === "AWAITING_CONFIRMATION") {
    const evidence = parseJson<Record<string, unknown>>(offer.evidenceJson ?? "{}", {});
    const hasEvidence = Boolean(evidence.supplierQuoteId || evidence.supplierReplyId);
    if (!hasEvidence) throw new Error("Linked evidence is required to confirm this offer.");
  }
  if (offer.status !== "AWAITING_CONFIRMATION") return offer;
  return db.buyerOffer.update({
    where: { id: offer.id },
    data: { status: "CONFIRMED", awaitingConfirmation: false },
  });
}
