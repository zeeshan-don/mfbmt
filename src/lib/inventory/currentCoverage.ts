import type { Prisma } from "@prisma/client";
import { procurementUnit } from "../catalog/procurementUnits";
import { convertQuantity } from "../catalog/units";
import { db } from "../db";
import { parseJson } from "../json";
import { inventoryCoverage } from "./coverage";
import { availableQuantity, isStockStale } from "./matching";

type StoredCoverage = Parameters<typeof inventoryCoverage>[0] & { id: string; unit: string | null };

/** Rechecks a stock plan against current physical counts and reservations. */
export async function currentInventoryCoverage<T extends StoredCoverage>(
  items: T[],
  client: Pick<Prisma.TransactionClient, "inventoryStock" | "stockReservation"> = db,
): Promise<T[]> {
  const now = new Date();
  const candidates = items.map((item) => {
    const coverage = inventoryCoverage(item, now);
    const checked = coverage.status === "CLARIFY" && (item.quantityFromStock > 0 || item.matchedProductId || item.stockMatchStatus)
      ? { ...item, inventoryStatus: "CLARIFY", quantityFromStock: 0, matchedProductId: null, stockMatchStatus: null }
      : item;
    return { checked, coverage };
  });
  const planned = candidates.filter(({ coverage }) => coverage.fromStock > 0).map(({ checked }) => checked);
  if (!planned.length) return candidates.map(({ checked }) => checked);
  const productIds = [...new Set(planned.flatMap((item) => item.matchedProductId ? [item.matchedProductId] : []))];
  const [stocks, reservations] = await Promise.all([
    client.inventoryStock.findMany({
      where: { productId: { in: productIds } },
      select: { productId: true, locationId: true, quantityOnHand: true, quantityReserved: true,
        lastUpdatedAt: true, product: { select: { unit: true } } },
    }),
    client.stockReservation.findMany({
      where: { enquiryItemId: { in: planned.map((item) => item.id) }, productId: { in: productIds },
        OR: [{ status: "COMMITTED" }, { status: "ACTIVE", expiresAt: { gt: now } }] },
      select: { enquiryItemId: true, productId: true, allocationsJson: true },
    }),
  ]);
  const byProduct = new Map<string, typeof stocks>();
  for (const row of stocks) {
    const grouped = byProduct.get(row.productId) ?? [];
    grouped.push(row);
    byProduct.set(row.productId, grouped);
  }
  const holds = new Map<string, number>();
  for (const reservation of reservations) {
    for (const entry of parseJson<Array<{ locationId: string; quantity: number }>>(reservation.allocationsJson, [])) {
      if (!Number.isFinite(entry.quantity) || entry.quantity <= 0) continue;
      const key = JSON.stringify([reservation.enquiryItemId, reservation.productId, entry.locationId]);
      holds.set(key, (holds.get(key) ?? 0) + entry.quantity);
    }
  }
  const plannedIds = new Set(planned.map((item) => item.id));
  return candidates.map(({ checked: item }) => {
    if (!item.matchedProductId || !plannedIds.has(item.id)) return item;
    const rows = (byProduct.get(item.matchedProductId) ?? []).filter((row) => !isStockStale(row.lastUpdatedAt, now));
    const unit = procurementUnit(item.unit);
    const physicalUnit = procurementUnit(rows[0]?.product.unit);
    if (!rows.length || !unit || !physicalUnit) {
      return { ...item, quantityFromStock: 0, inventoryStatus: "UNCHECKED", stockIsStale: true };
    }
    const available = rows.reduce((total, row) => {
      const own = holds.get(JSON.stringify([item.id, row.productId, row.locationId])) ?? 0;
      return total + availableQuantity(row.quantityOnHand, row.quantityReserved - Math.min(row.quantityReserved, own));
    }, 0);
    const convertedAvailable = convertQuantity(available, physicalUnit, unit);
    if (convertedAvailable == null) {
      return { ...item, quantityFromStock: 0, inventoryStatus: "UNCHECKED" };
    }
    const current = Math.min(item.quantityFromStock, convertedAvailable);
    return { ...item, quantityFromStock: current, inventoryStatus: current === 0 ? "NONE" : current < (item.quantity ?? Infinity) ? "PARTIAL" : "AVAILABLE" };
  });
}
