/**
 * Deterministic delivered-cost basket solver.
 *
 * Pure functions only: no database or provider calls. The solver uses a
 * bounded branch-and-bound search with a conservative lower bound. When the
 * node budget is exhausted it reports HEURISTIC and never claims optimality.
 */
import {ordinaryFullQuantityCompatible,ordinaryQuantityValue,exactOrdinaryLineMinor} from "../procurement/ordinaryQuantity";

export type SolverLine = {
  enquiryItemId: string;
  lineNo: number;
  quantity: number;
  stockCovered?: number;
  currency: string;
  /** When set, silent EQUIVALENT brand substitution is blocked; only EXACT matches are eligible. */
  mandatoryBrand?: string | null;
  /** The caller has independently verified original native full-demand evidence.
   * Exact dimensional quantity, never a rounded stock-share or surplus request. */
  exactNativeUnit?: string;
};

export type SolverOffer = {
  id: string;
  enquiryItemId: string;
  supplierId: string;
  supplierName: string;
  /** Unit price in minor units of the offer currency. */
  unitPriceMinor: number;
  currency: string;
  moq?: number | null;
  packSize?: number | null;
  quantityAvailable?: number | null;
  /** Only the base price is in the offer; quotes must state delivered terms. */
  priceBasis: string;
  leadTimeDays?: number | null;
  expressLeadTimeDays?: number | null;
  /** Per-shipment express surcharge in the policy currency, only after evidenced conversion. */
  expressSurchargeMinor?: number | null;
  expressFeeReason?: string | null;
  /** Per-shipment freight for EX_WORKS offers in policy currency, after any evidenced conversion. */
  freightPerShipmentMinor?: number | null;
  standardFreightShipmentKey?: string | null;
  standardFreightReason?: string | null;
  validityDate?: Date | null;
  eligible: boolean;
  matchStatus?: string | null;
  exclusionReason?: string | null;
  /** Revalidated independently authenticated native offer for this exact demand. */
  exactNativeAuthority?: boolean;
};

export type SolverPolicy = {
  currency: string;
  requiredDate?: Date | null;
  allowSplitFulfilment: boolean;
  allowSurplusPurchases: boolean;
  /** Shared freight per supplier per shipment, in minor units. */
  shipmentFreightMinor?: number;
  /** Optional minimum basket value per supplier (minor units), conditioned on selected lines. */
  minBasketValueMinor?: Record<string, number>;
  /** Optional discounts: supplierId -> list of { minValueMinor, discountMinor }. Best applicable once. */
  basketDiscounts?: Record<string, Array<{ minValueMinor: number; discountMinor: number }>>;
  maxNodes?: number;
  /** FX rate to policy currency: offer currency -> units of policy currency per 1 offer currency. */
  fxRates?: Record<string, number>;
  /** Allow a supplier only if all selected lines can arrive by this deadline mode. */
  requiredDeadline?: Date | null;
  /** Owner-pinned exact offer version per enquiry line: { enquiryItemId: offerVersionId }. */
  requiredOfferByLine?: Record<string, string>;
};

export type SolverChoice = {
  enquiryItemId: string;
  offerId: string;
  supplierId: string;
  supplierName: string;
  purchaseQty: number;
  surplusQty: number;
  unitPriceMinor: number;
  lineTotalMinor: number;
  leadTimeDays: number;
  deliveryDate: string | null;
  option: "STANDARD" | "EXPRESS";
  expressSurchargeMinor: number;
};

export type SolverResult =
  | {
      status: "OPTIMAL" | "HEURISTIC";
      feasible: boolean;
      currency: string;
      totalMinor: number;
      lines: SolverChoice[];
      supplierTotals: Array<{
        supplierId: string;
        supplierName: string;
        subtotalMinor: number;
        freightMinor: number;
        discountMinor: number;
        totalMinor: number;
        lineCount: number;
        latestDeliveryDate: string | null;
        orderValueBaseMinor: number;
        expressSurchargeMinor: number;
      }>;
      uncoveredLines: Array<{ enquiryItemId: string; reason: string }>;
      nodes: number;
      tieBreak: string;
    }
  | {
      status: "INFEASIBLE" | "TIMEOUT";
      feasible: false;
      currency: string;
      totalMinor: null;
      lines: [];
      supplierTotals: [];
      uncoveredLines: Array<{ enquiryItemId: string; reason: string }>;
      nodes: number;
      tieBreak: string;
    };

export function toMinor(value: number | string | { toString(): string } | null | undefined): number {
  if (value == null) return 0;
  const num = typeof value === "number" ? value : Number(value.toString());
  if (!Number.isFinite(num)) return 0;
  return Math.round((num + Number.EPSILON) * 100);
}

export function fromMinor(minor: number): number {
  return Math.round(minor) / 100;
}

function round2(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

function addDays(date: Date, days: number): Date {
  return new Date(date.getTime() + days * 24 * 60 * 60 * 1000);
}

function isoDate(date: Date | null): string | null {
  return date ? date.toISOString() : null;
}

type PreparedOffer = {
  offer: SolverOffer;
  variableMinor: number;
  purchaseQty: number;
  surplusQty: number;
  leadTimeDays: number;
  deliveryDate: Date | null;
  standardDeliveryDate: Date | null;
  option: "STANDARD" | "EXPRESS";
  expressSurchargeMinor: number;
  standardUnitMinor: number;
  fixedAllocationKey: string;
};

function prepareOffer(
  offer: SolverOffer,
  line: SolverLine,
  requiredQty: number,
  now: Date,
  policy: SolverPolicy,
  deadline: Date | null,
): PreparedOffer | { excluded: string } {
  if (!offer.eligible) return { excluded: offer.exclusionReason ?? "Offer is not eligible." };
  if (!/^[A-Z]{3}$/i.test(offer.currency) || !Number.isFinite(offer.unitPriceMinor) || offer.unitPriceMinor <= 0) {
    return { excluded: "No comparable supplier price and currency." };
  }
  if (offer.matchStatus != null && !["EXACT","EQUIVALENT"].includes(offer.matchStatus))
    return { excluded: "No verified exact or approved-equivalent specification." };
  if (line.mandatoryBrand?.trim() && offer.matchStatus === "EQUIVALENT") {
    return { excluded: `Mandatory manufacturer/brand (${line.mandatoryBrand.trim()}) specified; equivalent substitution is not permitted.` };
  }
  if (offer.priceBasis === "EX_WORKS") {
    if (offer.freightPerShipmentMinor == null || offer.freightPerShipmentMinor <= 0) {
      return { excluded: offer.standardFreightReason ?? "Ex-works offer has no stated freight per shipment." };
    }
  } else if (offer.priceBasis !== "DELIVERED") {
    return { excluded: "Price basis is not delivered." };
  }
  if (offer.currency.toUpperCase() !== policy.currency.toUpperCase()) {
    const rate = policy.fxRates?.[offer.currency.toUpperCase()];
    if (!policy.fxRates || !Number.isFinite(rate) || (rate ?? 0) <= 0) {
      return { excluded: "Missing FX rate for offer currency." };
    }
  }
  if (offer.validityDate && offer.validityDate.getTime() < now.getTime()) {
    return { excluded: "Offer has expired." };
  }
  const fx = offer.currency.toUpperCase() === policy.currency.toUpperCase()
    ? 1
    : policy.fxRates?.[offer.currency.toUpperCase()] ?? 0;
  const pack = offer.packSize ?? null;
  const moq = offer.moq ?? 0;
  if ((pack != null && (!Number.isFinite(pack) || pack <= 0)) || !Number.isFinite(moq) || moq < 0) {
    return { excluded: "Supplier did not state a usable pack size or minimum order." };
  }
  // Apply the MOQ first, then round up to whole packs. Rounding in the
  // opposite order could create an unsellable quantity such as 13 in packs of 6.
  if(line.exactNativeUnit&&(!offer.exactNativeAuthority||line.stockCovered!==0||requiredQty!==line.quantity||pack==null||offer.quantityAvailable==null||!ordinaryFullQuantityCompatible(requiredQty,offer.quantityAvailable,moq,pack,line.exactNativeUnit)))return {excluded:"The verified native order quantity must match stated availability, minimum and pack exactly."};
  const minPurchase = Math.max(requiredQty, moq);
  const purchaseQty = line.exactNativeUnit ? requiredQty : pack == null ? minPurchase : Math.ceil(minPurchase / pack - 1e-9) * pack;
  if (!Number.isFinite(purchaseQty) || purchaseQty <= 0) return { excluded: "Purchase quantity could not be established." };
  const surplusQty = Math.max(0, round2(purchaseQty - requiredQty));
  if (surplusQty > 0 && !policy.allowSurplusPurchases) {
    return { excluded: `Purchase would create surplus (${surplusQty}) without permission.` };
  }
  if (offer.quantityAvailable != null && (!Number.isFinite(offer.quantityAvailable) || offer.quantityAvailable < purchaseQty - 1e-9)) {
    return { excluded: "Supplier cannot provide the required quantity." };
  }
  const unitMinor = Math.round(offer.unitPriceMinor * fx);
  const lineTotalMinor = line.exactNativeUnit?exactOrdinaryLineMinor(unitMinor,purchaseQty):Math.round(unitMinor * purchaseQty);
  if(line.exactNativeUnit&&!Number.isSafeInteger(lineTotalMinor))return {excluded:"The exact native line total exceeds safe commercial limits."};
  const lead = offer.leadTimeDays;
  if (lead == null || !Number.isFinite(lead) || lead < 0) return { excluded: "Delivery lead time is unknown." };
  const standardDate = addDays(now, lead);
  const base = {
    offer,
    purchaseQty,
    surplusQty,
    standardUnitMinor: unitMinor,
    standardDeliveryDate: standardDate,
  };
  const standardOk = !deadline || standardDate.getTime() <= deadline.getTime();
  if (standardOk) {
    return {
      ...base,
      variableMinor: lineTotalMinor,
      leadTimeDays: lead,
      deliveryDate: standardDate,
      option: "STANDARD",
      expressSurchargeMinor: 0,
      fixedAllocationKey: "",
    };
  }
  const expressLead = offer.expressLeadTimeDays;
  const expressSurcharge = offer.expressSurchargeMinor ?? null;
  if (expressLead != null && Number.isFinite(expressLead) && expressLead >= 0 && expressSurcharge != null && Number.isFinite(expressSurcharge) && expressSurcharge >= 0) {
    const expressDate = addDays(now, expressLead);
    if (!deadline || expressDate.getTime() <= deadline.getTime()) {
      return {
        ...base,
        variableMinor: lineTotalMinor,
        leadTimeDays: expressLead,
        deliveryDate: expressDate,
        option: "EXPRESS",
        expressSurchargeMinor: expressSurcharge,
        fixedAllocationKey: "",
      };
    }
  }
  return { excluded: expressLead != null && expressLead >= 0 && deadline && addDays(now, expressLead)<=deadline && offer.expressFeeReason
    ? offer.expressFeeReason : "Cannot meet the required delivery date." };
}

type SupplierGroupTotals = {
  subtotal: number;
  freight: number;
  discount: number;
  express: number;
  total: number;
};

function supplierTotals(
  supplierId: string,
  chosen: Array<{ offer: SolverOffer; purchaseQty: number; variableMinor: number; expressSurchargeMinor: number }>,
  policy: SolverPolicy,
  currency: string,
): SupplierGroupTotals {
  const subtotal = chosen.reduce((sum, entry) => sum + entry.variableMinor, 0);
  // Express is a per-shipment surcharge, charged once per supplier shipment,
  // not once per line. Several express lines on one combined shipment pay it once.
  const express = Math.max(0, ...chosen.map((entry) => entry.expressSurchargeMinor));
  const shipments = new Set(chosen.map((entry) => groupKey(entry.offer))).size;
  const quotedShipment=chosen.find(({offer})=>offer.standardFreightShipmentKey)?.offer;
  if(quotedShipment && (new Set(chosen.map(row=>row.expressSurchargeMinor>0)).size>1 || chosen.some(({offer})=>offer.priceBasis!=="EX_WORKS" ||
      offer.standardFreightShipmentKey!==quotedShipment.standardFreightShipmentKey ||
      offer.freightPerShipmentMinor!==quotedShipment.freightPerShipmentMinor))){
    // Same supplier does not prove the same shipment. An unbound additional charge
    // is neither zero nor the maximum of two different quoted fees.
    return {subtotal,freight:0,discount:0,express,total:Number.POSITIVE_INFINITY};
  }
  const offerFreight = Math.max(
    0,
    ...chosen.map((entry) =>
      entry.offer.priceBasis === "EX_WORKS" ? entry.offer.freightPerShipmentMinor ?? 0 : 0,
    ),
  );
  const freight = Math.max(policy.shipmentFreightMinor ?? 0, offerFreight) * Math.max(1, shipments);
  const minBasket = policy.minBasketValueMinor?.[supplierId] ?? 0;
  if (minBasket > 0 && subtotal < minBasket) {
    return { subtotal, freight, discount: 0, express, total: Number.POSITIVE_INFINITY };
  }
  const rule = (policy.basketDiscounts?.[supplierId] ?? [])
    .filter((entry) => subtotal >= entry.minValueMinor)
    .sort((a, b) => b.discountMinor - a.discountMinor)[0];
  const discount = rule?.discountMinor ?? 0;
  void currency;
  return { subtotal, freight, discount, express, total: subtotal + freight + express - discount };
}

function groupKey(offer: SolverOffer): string {
  // Offer column names are not part of the pure solver input; the supplier is
  // the shipment group. Shared freight is charged once per supplier.
  return offer.supplierId;
}

export function solveDeliveredBasket(input: {
  lines: SolverLine[];
  offers: SolverOffer[];
  policy: SolverPolicy;
  now: Date;
  /** Optional tighter deadline for the faster option. */
  deadline?: Date | null;
}): SolverResult {
  const { lines, offers, policy, now } = input;
  const currency = policy.currency.toUpperCase();
  const linesById = new Map(lines.map((line) => [line.enquiryItemId, line]));

  // Stock-covered portion reduces sourcing demand. The caller passes already
  // reduced lines; stockCovered is kept for explicitness in the result.
  const sourcingLines = lines.filter((line) => {
    const requested = Math.max(0, line.quantity);
    const stock = Math.min(requested, Math.max(0, line.stockCovered ?? 0));
    return requested - stock > 1e-9;
  });
  const requiredQtyByLine = new Map(
    sourcingLines.map((line) => [
      line.enquiryItemId,
      line.exactNativeUnit&&line.stockCovered===0&&ordinaryQuantityValue(line.quantity,line.exactNativeUnit)?line.quantity:Math.max(0, round2(line.quantity - Math.min(line.quantity, Math.max(0, line.stockCovered ?? 0)))),
    ]),
  );

  const deadline = input.deadline ?? policy.requiredDate ?? policy.requiredDeadline ?? null;
  const uncovered: Array<{ enquiryItemId: string; reason: string }> = [];
  const preparedByLine = new Map<string, PreparedOffer[]>();
  const exclusions: Array<{ enquiryItemId: string; offerId: string; reason: string }> = [];

  for (const line of sourcingLines) {
    const requiredQty = requiredQtyByLine.get(line.enquiryItemId) ?? 0;
    const candidates: PreparedOffer[] = [];
    const requiredOfferId = policy.requiredOfferByLine?.[line.enquiryItemId];
    for (const offer of offers) {
      if (offer.enquiryItemId !== line.enquiryItemId) continue;
      if (requiredOfferId && offer.id !== requiredOfferId) continue;
      const prepared = prepareOffer(offer, line, requiredQty, now, policy, deadline);
      if ("excluded" in prepared) {
        exclusions.push({ enquiryItemId: line.enquiryItemId, offerId: offer.id, reason: prepared.excluded });
        continue;
      }
      if (policy.allowSplitFulfilment === false && candidates.length > 0) {
        // Without split fulfilment only a single supplier may serve the whole line.
        // The search itself never mixes suppliers per line, so candidates remain.
      }
      candidates.push(prepared);
    }
    candidates.sort(
      (a, b) =>
        a.variableMinor + a.expressSurchargeMinor - (b.variableMinor + b.expressSurchargeMinor) ||
        a.offer.supplierId.localeCompare(b.offer.supplierId) ||
        a.offer.id.localeCompare(b.offer.id),
    );
    if (candidates.length === 0) {
      const availableFrom = offers.filter((offer) => offer.enquiryItemId === line.enquiryItemId);
      const pinnedReasons = requiredOfferId
        ? exclusions
            .filter((entry) => entry.enquiryItemId === line.enquiryItemId && entry.offerId === requiredOfferId)
            .map((entry) => entry.reason)
        : [];
      uncovered.push({
        enquiryItemId: line.enquiryItemId,
        reason:
          requiredOfferId
            ? `The selected offer version ${requiredOfferId} is not feasible for this line: ${
                pinnedReasons.join("; ") ||
                (availableFrom.some((offer) => offer.id === requiredOfferId)
                  ? "it was excluded or is not eligible."
                  : "it is not available as the current valid offer.")
              }`
            : availableFrom.length === 0
              ? "No supplier quotation was received for this line."
              : availableFrom.every((offer) => !offer.eligible)
                ? availableFrom.map((offer) => offer.exclusionReason).filter(Boolean).join("; ") || "All offers were excluded."
                : exclusions
                    .filter((entry) => entry.enquiryItemId === line.enquiryItemId)
                    .map((entry) => entry.reason)
                    .join("; ") || "No feasible offer meets the delivery requirement.",
      });
    } else {
      preparedByLine.set(line.enquiryItemId, candidates);
    }
  }

  if (uncovered.length > 0) {
    return {
      status: "INFEASIBLE",
      feasible: false,
      currency,
      totalMinor: null,
      lines: [],
      supplierTotals: [],
      uncoveredLines: uncovered,
      nodes: 0,
      tieBreak: "incomplete-scope",
    };
  }

  // Fixed supplier effects: opening a supplier adds shared freight and may unlock
  // a basket discount / minimum basket value. We keep all supplier effects in the
  // full cost evaluation, and use a safe lower bound for pruning.
  const orderedLines = [...sourcingLines].sort((a, b) => {
    const ac = preparedByLine.get(a.enquiryItemId)?.length ?? 0;
    const bc = preparedByLine.get(b.enquiryItemId)?.length ?? 0;
    return ac - bc || a.lineNo - b.lineNo;
  });
  const maxNodes = Math.max(1_000, policy.maxNodes ?? 250_000);
  // A basket discount can make the true total lower than the sum of variable
  // costs, so the lower bound subtracts the largest possible total discount.
  const maxTotalDiscount = Object.values(policy.basketDiscounts ?? {}).reduce(
    (sum, rules) => sum + Math.max(0, ...rules.map((rule) => rule.discountMinor)),
    0,
  );
  let nodes = 0;
  let exhausted = false;

  type Chosen = { prepared: PreparedOffer; line: SolverLine };
  // Cost is primary amongst verified feasible offers. For equal delivered cost,
  // prefer exact specification, then earliest complete delivery, then stable ID.
  type BasketScore = { total: number; equivalentLines: number; lastLeadDays: number; sumLeadDays: number; tie: string };
  let best: (BasketScore & { chosen: Chosen[] }) | null = null;

  // A prospective item's express charge may be included in an already open
  // supplier shipment. Only its goods cost is an unconditional lower bound.
  const minimumGoodsSuffix = new Array<number>(orderedLines.length + 1).fill(0);
  for (let index = orderedLines.length - 1; index >= 0; index--) {
    const options = preparedByLine.get(orderedLines[index].enquiryItemId) ?? [];
    minimumGoodsSuffix[index] = minimumGoodsSuffix[index + 1] + Math.min(...options.map(entry => entry.variableMinor));
  }

  const evaluate = (chosen: Chosen[]): BasketScore => {
    const grouped = new Map<string, { offer: SolverOffer; purchaseQty: number; variableMinor: number; expressSurchargeMinor: number }[]>();
    for (const entry of chosen) {
      const key = entry.prepared.offer.supplierId;
      const list = grouped.get(key) ?? [];
      list.push({
        offer: entry.prepared.offer,
        purchaseQty: entry.prepared.purchaseQty,
        variableMinor: entry.prepared.variableMinor,
        expressSurchargeMinor: entry.prepared.expressSurchargeMinor,
      });
      grouped.set(key, list);
    }
    let total = 0;
    for (const [supplierId, list] of grouped) {
      total += supplierTotals(supplierId, list, policy, currency).total;
    }
    const equivalentLines = chosen.filter(x=>x.prepared.offer.matchStatus==="EQUIVALENT").length;
    const lastLeadDays = Math.max(0,...chosen.map(x=>x.prepared.leadTimeDays));
    const sumLeadDays = chosen.reduce((sum,x)=>sum+x.prepared.leadTimeDays,0);
    if (!Number.isFinite(total)) return { total, equivalentLines, lastLeadDays, sumLeadDays, tie: "" };
    const tie = chosen
      .map((entry) => `${entry.line.lineNo}:${entry.prepared.offer.id}`)
      .sort()
      .join("|");
    return { total, equivalentLines, lastLeadDays, sumLeadDays, tie };
  };

  const chosen: Chosen[] = [];
  const expressBySupplier = new Map<string, number>();
  const search = (index: number, goodsMinor: number, knownExpressMinor: number) => {
    if (exhausted) return;
    if (nodes >= maxNodes) {
      exhausted = true;
      return;
    }
    nodes += 1;
    if (index === orderedLines.length) {
      const evaluated = evaluate(chosen);
      if (!Number.isFinite(evaluated.total)) return;
      if (
        !best ||
        evaluated.total < best.total - 1e-6 ||
        (Math.abs(evaluated.total - best.total) <= 1e-6 && (
          evaluated.equivalentLines - best.equivalentLines ||
          evaluated.lastLeadDays - best.lastLeadDays ||
          evaluated.sumLeadDays - best.sumLeadDays ||
          (evaluated.tie < best.tie ? -1 : evaluated.tie > best.tie ? 1 : 0)
        ) < 0)
      ) {
        best = { ...evaluated, chosen: [...chosen] };
      }
      return;
    }
    const line = orderedLines[index];
    const options = preparedByLine.get(line.enquiryItemId) ?? [];

    const lockedSupplier =
      policy.allowSplitFulfilment === false ? (chosen[0]?.prepared.offer.supplierId ?? null) : null;
    // A shipment's existing surcharge is monotone: adding another line
    // can raise the supplier maximum, never charge that maximum twice.
    // Omitted freight and additional future express charges are non-negative.
    for (const prepared of options) {
      const supplier = prepared.offer.supplierId;
      if (lockedSupplier && supplier !== lockedSupplier) continue;
      const priorExpress = expressBySupplier.get(supplier) ?? 0;
      const nextSupplierExpress = Math.max(priorExpress, prepared.expressSurchargeMinor);
      const nextExpress = knownExpressMinor + nextSupplierExpress - priorExpress;
      const nextGoods = goodsMinor + prepared.variableMinor;
      const lowerBound = nextGoods + nextExpress + minimumGoodsSuffix[index + 1] - maxTotalDiscount;
      if (best && lowerBound > best.total + 1e-6) continue;

      chosen.push({ prepared, line });
      if (nextSupplierExpress > 0) expressBySupplier.set(supplier, nextSupplierExpress);
      search(index + 1, nextGoods, nextExpress);
      chosen.pop();
      if (priorExpress > 0) expressBySupplier.set(supplier, priorExpress);
      else expressBySupplier.delete(supplier);
      if (exhausted) return;
    }
  };
  search(0, 0, 0);

  if (exhausted && !best) {
    return {
      status: "TIMEOUT",
      feasible: false,
      currency,
      totalMinor: null,
      lines: [],
      supplierTotals: [],
      uncoveredLines: [],
      nodes,
      tieBreak: "node-budget-exhausted",
    };
  }
  if (!best) {
    return {
      status: "INFEASIBLE",
      feasible: false,
      currency,
      totalMinor: null,
      lines: [],
      supplierTotals: [],
      uncoveredLines: sourcingLines.map((line) => ({
        enquiryItemId: line.enquiryItemId,
        reason: "Supplier basket conditions could not be met.",
      })),
      nodes,
      tieBreak: "basket-constraints",
    };
  }

  const winning: { total: number; chosen: Chosen[]; tie: string } = best;
  const supplierGroups = new Map<string, Chosen[]>();
  for (const entry of winning.chosen) {
    const key = entry.prepared.offer.supplierId;
    const list = supplierGroups.get(key) ?? [];
    list.push(entry);
    supplierGroups.set(key, list);
  }
  const supplierTotalsOut = [...supplierGroups.entries()]
    .map(([supplierId, entries]) => {
      const totals = supplierTotals(
        supplierId,
        entries.map((entry) => ({
          offer: entry.prepared.offer,
          purchaseQty: entry.prepared.purchaseQty,
          variableMinor: entry.prepared.variableMinor,
          expressSurchargeMinor: entry.prepared.expressSurchargeMinor,
        })),
        policy,
        currency,
      );
      const latest = entries
        .map((entry) => entry.prepared.deliveryDate)
        .filter((date): date is Date => Boolean(date))
        .sort((a, b) => b.getTime() - a.getTime())[0] ?? null;
      return {
        supplierId,
        supplierName: entries[0].prepared.offer.supplierName,
        subtotalMinor: totals.subtotal,
        freightMinor: totals.freight,
        discountMinor: totals.discount,
        totalMinor: totals.total,
        lineCount: entries.length,
        latestDeliveryDate: isoDate(latest),
        orderValueBaseMinor: totals.subtotal + totals.freight,
        expressSurchargeMinor: totals.express,
      };
    })
    .sort((a, b) => a.supplierId.localeCompare(b.supplierId));

  const expressRemaining = new Map(
    supplierTotalsOut.map((supplier) => [supplier.supplierId, supplier.expressSurchargeMinor]),
  );
  const linesOut: SolverChoice[] = winning.chosen
    .map((entry) => {
      const supplierId = entry.prepared.offer.supplierId;
      const remainingExpress = expressRemaining.get(supplierId) ?? 0;
      const allocatedExpress =
        entry.prepared.option === "EXPRESS" && remainingExpress > 0 ? remainingExpress : 0;
      if (allocatedExpress > 0) expressRemaining.set(supplierId, 0);
      return {
        enquiryItemId: entry.line.enquiryItemId,
        offerId: entry.prepared.offer.id,
        supplierId,
        supplierName: entry.prepared.offer.supplierName,
        purchaseQty: entry.prepared.purchaseQty,
        surplusQty: entry.prepared.surplusQty,
        unitPriceMinor: entry.prepared.standardUnitMinor,
        lineTotalMinor: entry.prepared.variableMinor,
        leadTimeDays: entry.prepared.leadTimeDays,
        deliveryDate: isoDate(entry.prepared.deliveryDate),
        option: entry.prepared.option,
        expressSurchargeMinor: allocatedExpress,
      };
    })
    .sort((a, b) => (linesById.get(a.enquiryItemId)?.lineNo ?? 0) - (linesById.get(b.enquiryItemId)?.lineNo ?? 0));

  return {
    status: exhausted ? "HEURISTIC" : "OPTIMAL",
    feasible: true,
    currency,
    totalMinor: winning.total,
    lines: linesOut,
    supplierTotals: supplierTotalsOut,
    uncoveredLines: [],
    nodes,
    tieBreak: winning.tie,
  };
}

/**
 * Independent verification by exhaustive enumeration for small instances.
 * Used by tests and by the final release guard when the instance is small
 * enough that exhaustive enumeration is cheap.
 */
export function verifyByEnumeration(input: {
  lines: SolverLine[];
  offers: SolverOffer[];
  policy: SolverPolicy;
  now: Date;
  deadline?: Date | null;
}): { totalMinor: number | null; assignments: number; optimalityProven: boolean } {
  const preparedByLine = new Map<string, PreparedOffer[]>();
  const linesById = new Map(input.lines.map((line) => [line.enquiryItemId, line]));
  const sourcing = input.lines.filter((line) => line.quantity - Math.min(line.quantity, line.stockCovered ?? 0) > 1e-9);
  const deadline = input.deadline ?? input.policy.requiredDate ?? input.policy.requiredDeadline ?? null;
  for (const line of sourcing) {
    const requiredQty = line.quantity - Math.min(line.quantity, line.stockCovered ?? 0);
    const options: PreparedOffer[] = [];
    const requiredOfferId = input.policy.requiredOfferByLine?.[line.enquiryItemId];
    for (const offer of input.offers) {
      if (offer.enquiryItemId !== line.enquiryItemId) continue;
      if (requiredOfferId && offer.id !== requiredOfferId) continue;
      const prepared = prepareOffer(offer, line, requiredQty, input.now, input.policy, deadline);
      if (!("excluded" in prepared)) options.push(prepared);
    }
    if (options.length === 0) return { totalMinor: null, assignments: 0, optimalityProven: true };
    preparedByLine.set(line.enquiryItemId, options);
  }
  let best: number | null = null;
  let assignments = 0;
  const chosen: Array<{ prepared: PreparedOffer; line: SolverLine }> = [];
  const walk = (index: number) => {
    if (index === sourcing.length) {
      assignments += 1;
      const groups = new Map<string, Array<{ offer: SolverOffer; purchaseQty: number; variableMinor: number; expressSurchargeMinor: number }>>();
      for (const entry of chosen) {
        const key = entry.prepared.offer.supplierId;
        const list = groups.get(key) ?? [];
        list.push({
          offer: entry.prepared.offer,
          purchaseQty: entry.prepared.purchaseQty,
          variableMinor: entry.prepared.variableMinor,
          expressSurchargeMinor: entry.prepared.expressSurchargeMinor,
        });
        groups.set(key, list);
      }
      let total = 0;
      for (const [supplierId, list] of groups) {
        total += supplierTotals(supplierId, list, input.policy, input.policy.currency).total;
      }
      if (Number.isFinite(total) && (best == null || total < best)) best = total;
      return;
    }
    const line = sourcing[index];
    const lockedSupplier =
      input.policy.allowSplitFulfilment === false ? (chosen[0]?.prepared.offer.supplierId ?? null) : null;
    for (const prepared of preparedByLine.get(line.enquiryItemId) ?? []) {
      if (lockedSupplier && prepared.offer.supplierId !== lockedSupplier) continue;
      chosen.push({ prepared, line });
      walk(index + 1);
      chosen.pop();
    }
  };
  walk(0);
  void linesById;
  return { totalMinor: best, assignments, optimalityProven: true };
}
