import { db } from "../db";
import { parseJson, stringifyJson } from "../json";
import { sourcingNow } from "./clock";

/**
 * Permanent product-specific supplier price memory and performance.
 * Customer selling prices are never written here.
 */
export async function recordOfferPriceHistory(input: {
  organizationId: string;
  canonicalKey: string;
  description: string;
  specsJson?: string;
  supplierId: string;
  supplierName: string;
  contactEmail?: string | null;
  sourceOfferVersionId: string;
  batchId?: string | null;
  batchLineId?: string | null;
  enquiryId?: string | null;
  enquiryItemId?: string | null;
  unitPrice: number | null;
  previousPrice?: number | null;
  currency: string | null;
  quantity?: number | null;
  moq?: number | null;
  freightPerShipment?: number | null;
  validityDate?: Date | null;
  receivedAt: Date;
  evidence: Record<string, unknown>;
  negotiationRound?: number;
  fxEvidence?: Record<string, unknown>;
}): Promise<void> {
  if (input.unitPrice == null) return;
  const price = input.unitPrice;
  const prior = await db.supplierPriceHistory.count({ where: { organizationId: input.organizationId, canonicalKey: input.canonicalKey } });
  const landed = price + (input.freightPerShipment && input.quantity ? input.freightPerShipment / Math.max(1, input.quantity) : 0);
  await db.supplierPriceHistory.create({
    data: {
      organizationId: input.organizationId,
      canonicalKey: input.canonicalKey,
      description: input.description,
      specsJson: input.specsJson ?? "{}",
      supplierId: input.supplierId,
      supplierName: input.supplierName,
      contactEmail: input.contactEmail ?? null,
      sourceOfferVersionId: input.sourceOfferVersionId,
      batchId: input.batchId ?? null,
      batchLineId: input.batchLineId ?? null,
      enquiryId: input.enquiryId ?? null,
      enquiryItemId: input.enquiryItemId ?? null,
      originalPrice: prior === 0 ? price : input.previousPrice ?? null,
      revisedPrice: prior > 0 ? price : null,
      finalQuotedPrice: price,
      quantity: input.quantity ?? null,
      priceTierQty: input.quantity ?? null,
      moq: input.moq ?? null,
      currency: input.currency,
      fxEvidenceJson: stringifyJson(input.fxEvidence ?? { baseCurrency: "AED", evidence: "supplier quote currency as stated" }),
      freightPerShipment: input.freightPerShipment ?? null,
      landedCost: landed,
      taxTreatment: "AS_QUOTED",
      quotedAt: input.receivedAt,
      expiresAt: input.validityDate ?? null,
      evidenceJson: stringifyJson({ ...input.evidence, negotiationRound: input.negotiationRound ?? 0 }),
    },
  });
}

export async function recordPurchasePriceHistory(input: {
  organizationId: string;
  purchaseOrderId: string;
}): Promise<number> {
  const po = await db.purchaseOrder.findUnique({
    where: { id: input.purchaseOrderId },
    include: { lines: true, supplier: true, salesOrder: true },
  });
  if (!po) return 0;
  let updated = 0;
  for (const line of po.lines) {
    const offer = line.supplierOfferId
      ? await db.supplierOffer.findUnique({ where: { id: line.supplierOfferId } })
      : null;
    const version = offer?.sourcingOfferVersionId
      ? await db.sourcingOfferVersion.findUnique({ where: { id: offer.sourcingOfferVersionId } })
      : null;
    if (!version) continue;
    const canonical = await canonicalKeyForItemVersion(version.enquiryItemId);
    const existing = await db.supplierPriceHistory.findFirst({
      where: { organizationId: po.organizationId, sourceOfferVersionId: version.id },
      orderBy: { createdAt: "desc" },
    });
    if (existing) {
      await db.supplierPriceHistory.update({
        where: { id: existing.id },
        data: {
          approvedPurchasePrice: Number(line.unitPrice),
          actualPurchasedPrice: Number(line.unitPrice),
          purchaseOrderId: po.id,
        },
      });
    } else {
      await db.supplierPriceHistory.create({
        data: {
          organizationId: po.organizationId,
          canonicalKey: canonical.key,
          description: canonical.description,
          specsJson: stringifyJson(canonical.spec),
          supplierId: po.supplierId,
          supplierName: po.supplier.name,
          sourceOfferVersionId: version.id,
          batchId: version.batchId,
          batchLineId: version.batchLineId,
          enquiryId: version.enquiryId,
          enquiryItemId: version.enquiryItemId,
          finalQuotedPrice: version.unitPrice,
          approvedPurchasePrice: Number(line.unitPrice),
          actualPurchasedPrice: Number(line.unitPrice),
          quantity: Number(line.quantity),
          currency: po.currency,
          quotedAt: version.receivedAt,
          expiresAt: version.validityDate,
          promisedDeliveryDate: po.expectedDeliveryDate,
          evidenceJson: stringifyJson({ purchaseOrderId: po.id, poNumber: po.poNumber }),
        },
      });
    }
    updated += 1;
  }
  return updated;
}

async function canonicalKeyForItemVersion(enquiryItemId: string): Promise<{ key: string; description: string; spec: Record<string, unknown> }> {
  const item = await db.enquiryItem.findUnique({ where: { id: enquiryItemId } });
  if (!item) return { key: `unknown:${enquiryItemId}`, description: "Unknown item", spec: {} };
  const { canonicalKeyForItem } = await import("../sourcing/consolidation");
  const result = canonicalKeyForItem({
    description: item.description,
    category: item.category,
    brand: item.brand,
    size: item.size,
    material: item.material,
    grade: item.grade,
    pressureRating: item.pressureRating,
    schedule: item.schedule,
    standard: item.standard,
    unit: item.unit,
    industrialSpecJson: item.industrialSpecJson,
    fastenerSpecJson: item.fastenerSpecJson,
  });
  return { key: result.key, description: item.description, spec: result.spec as unknown as Record<string, unknown> };
}

export async function recordReceiptPerformance(input: {
  organizationId: string;
  goodsReceiptId: string;
}): Promise<number> {
  const receipt = await db.goodsReceipt.findUnique({
    where: { id: input.goodsReceiptId },
    include: { lines: { include: { purchaseOrderLine: true } }, purchaseOrder: true },
  });
  if (!receipt) return 0;
  let updated = 0;
  for (const line of receipt.lines) {
    const poLine = line.purchaseOrderLine;
    const offer = poLine.supplierOfferId
      ? await db.supplierOffer.findUnique({ where: { id: poLine.supplierOfferId } })
      : null;
    if (!offer?.sourcingOfferVersionId) continue;
    const history = await db.supplierPriceHistory.findFirst({
      where: { organizationId: input.organizationId, sourceOfferVersionId: offer.sourcingOfferVersionId },
      orderBy: { createdAt: "desc" },
    });
    if (!history) continue;
    const rejected = Number(line.quantityRejected ?? 0);
    await db.supplierPriceHistory.update({
      where: { id: history.id },
      data: {
        actualDeliveryDate: receipt.receivedAt,
        qualityStatus: rejected > 0 ? "REJECTED" : "ACCEPTED",
        returnsCount: rejected > 0 ? { increment: 1 } : undefined,
        discrepancyNote: rejected > 0 ? `${rejected} rejected on receipt ${receipt.receiptNumber}` : null,
      },
    });
    updated += 1;
  }
  return updated;
}

export type SupplierPriceMetrics = {
  lowestHistoricalQuote: number | null;
  lowestActualPurchase: number | null;
  lowestCurrentValidOffer: number | null;
  mostRecentPurchase: { supplierName: string; price: number; at: Date | null } | null;
  fastestReliableSupplier: { supplierName: string; avgLeadDays: number; onTimeRate: number } | null;
  negotiationPerformance: Array<{ supplierName: string; avgReductionPct: number; samples: number }>;
  onTimeDelivery: Array<{ supplierName: string; delivered: number; onTime: number; rate: number }>;
};

export async function supplierPriceMetrics(canonicalKey: string): Promise<SupplierPriceMetrics> {
  const now = sourcingNow();
  const rows = await db.supplierPriceHistory.findMany({
    where: { canonicalKey },
    orderBy: { quotedAt: "desc" },
  });
  const prices = rows
    .map((row) => (row.finalQuotedPrice == null ? null : Number(row.finalQuotedPrice)))
    .filter((value): value is number => value != null && Number.isFinite(value));
  const actual = rows
    .map((row) => (row.actualPurchasedPrice == null ? null : Number(row.actualPurchasedPrice)))
    .filter((value): value is number => value != null && Number.isFinite(value));
  const validOfferVersions = await db.sourcingOfferVersion.findMany({
    where: {
      status: "VALID",
      responseStatus: "QUOTED",
      eligible: true,
      OR: [{ validityDate: null }, { validityDate: { gte: now } }],
      enquiryItemId: {
        in: (
          await db.sourcingDemand.findMany({
            where: { canonicalKey },
            select: { enquiryItemId: true },
          })
        ).map((row) => row.enquiryItemId),
      },
    },
    select: { unitPrice: true },
  });
  const validPrices = validOfferVersions
    .map((row) => (row.unitPrice == null ? null : Number(row.unitPrice)))
    .filter((value): value is number => value != null && Number.isFinite(value));

  const bySupplier = new Map<string, { reduction: number[]; history: typeof rows }>();
  for (const row of rows) {
    const entry = bySupplier.get(row.supplierName) ?? { reduction: [], history: [] };
    if (row.originalPrice != null && row.finalQuotedPrice != null) {
      const orig = Number(row.originalPrice);
      const fin = Number(row.finalQuotedPrice);
      if (orig > 0 && fin < orig) entry.reduction.push(((orig - fin) / orig) * 100);
    }
    entry.history.push(row);
    bySupplier.set(row.supplierName, entry);
  }

  const onTimeDelivery: SupplierPriceMetrics["onTimeDelivery"] = [];
  const reliable: Array<{ supplierName: string; avgLeadDays: number; onTimeRate: number }> = [];
  for (const [supplierName, entry] of bySupplier) {
    const delivered = entry.history.filter((row) => row.actualDeliveryDate != null);
    const onTime = delivered.filter(
      (row) => !row.promisedDeliveryDate || (row.actualDeliveryDate as Date) <= row.promisedDeliveryDate,
    );
    if (delivered.length > 0) {
      const rate = onTime.length / delivered.length;
      onTimeDelivery.push({ supplierName, delivered: delivered.length, onTime: onTime.length, rate });
      const leadDays =
        delivered.reduce((sum, row) => {
          const quote = row.quotedAt ? new Date(row.quotedAt).getTime() : null;
          const actual = row.actualDeliveryDate ? new Date(row.actualDeliveryDate).getTime() : null;
          return sum + (quote && actual ? Math.max(0, (actual - quote) / 86_400_000) : 0);
        }, 0) / delivered.length;
      if (entry.history.every((row) => row.qualityStatus !== "REJECTED")) {
        reliable.push({ supplierName, avgLeadDays: leadDays, onTimeRate: rate });
      }
    }
  }
  reliable.sort((a, b) => b.onTimeRate - a.onTimeRate || a.avgLeadDays - b.avgLeadDays);

  const mostRecent = rows.find((row) => row.actualPurchasedPrice != null || row.approvedPurchasePrice != null) ?? null;
  return {
    lowestHistoricalQuote: prices.length > 0 ? Math.min(...prices) : null,
    lowestActualPurchase: actual.length > 0 ? Math.min(...actual) : null,
    lowestCurrentValidOffer: validPrices.length > 0 ? Math.min(...validPrices) : null,
    mostRecentPurchase: mostRecent
      ? {
          supplierName: mostRecent.supplierName,
          price: Number(mostRecent.actualPurchasedPrice ?? mostRecent.approvedPurchasePrice ?? mostRecent.finalQuotedPrice ?? 0),
          at: mostRecent.actualDeliveryDate ?? mostRecent.quotedAt ?? null,
        }
      : null,
    fastestReliableSupplier: reliable[0] ?? null,
    negotiationPerformance: [...bySupplier.entries()]
      .filter(([, entry]) => entry.reduction.length > 0)
      .map(([supplierName, entry]) => ({
        supplierName,
        avgReductionPct: entry.reduction.reduce((sum, value) => sum + value, 0) / entry.reduction.length,
        samples: entry.reduction.length,
      }))
      .sort((a, b) => b.avgReductionPct - a.avgReductionPct),
    onTimeDelivery,
  };
}

export function historyEvidence(row: { evidenceJson: string }): Record<string, unknown> {
  return parseJson<Record<string, unknown>>(row.evidenceJson, {});
}
