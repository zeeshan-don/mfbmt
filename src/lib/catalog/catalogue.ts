import { createHash } from "node:crypto";
import { db } from "../db";
import { requireTenantId } from "../tenant";
import { stringifyJson } from "../json";
import { inferCategoryFromDescription } from "./categories";
import { isFastenerCategory, parseFastenerSpec, type FastenerSpec } from "../fasteners/spec";
import type { CatalogEntry } from "../validation/extraction";

/**
 * Catalogue reading is not inventory import.
 *
 * A commercial catalogue describes products; it does not state what is on the
 * shelf. This module therefore never creates stock: a product with no stated
 * quantity simply has no `InventoryStock` row, which is different from a
 * confirmed zero-stock row. Specifications read from a catalogue are kept apart
 * from customer-confirmed ones, with their page/source recorded.
 */

export type CatalogueStockState = "UNKNOWN" | "STATED";

export type CatalogueProduct = {
  /** Deterministic key so a re-import updates instead of duplicating. */
  sku: string;
  name: string;
  category: string;
  brand: string | null;
  size: string | null;
  material: string | null;
  grade: string | null;
  pressureRating: string | null;
  schedule: string | null;
  standard: string | null;
  unit: string;
  /** Stated stock only. A catalogue normally has none, which is not zero. */
  stock: { state: CatalogueStockState; quantity: number | null };
  /** Free-form attributes, including the catalogue's own wording. */
  attributes: Record<string, string>;
  fastenerSpec: FastenerSpec | null;
  /** Where this product was read from (file, page, row). */
  source: string;
  /** True when the row's wording was kept exactly as printed. */
  originalWording: string;
};

type CatalogueSourceItem = {
  description: string;
  quantity?: number | null;
  unit?: string | null;
  category?: string | null;
  brand?: string | null;
  size?: string | null;
  material?: string | null;
  grade?: string | null;
  pressureRating?: string | null;
  schedule?: string | null;
  standard?: string | null;
  otherSpecs?: Record<string, string> | null;
  sourceRef?: string | null;
  catalogRowText?: string;
  fastenerSpec?: FastenerSpec | null;
  evidence?: Array<{ field: string; value: string; sourceRef: string; quote?: string }>;
};

const STOCK_HINT = /\b(?:stock|in stock|on hand|available)\b[^\d]{0,12}(\d[\d,]*)/i;

function catalogueSku(name: string, attributes: Record<string, string>): string {
  const digest = createHash("sha1")
    .update(
      [name, attributes.size ?? "", attributes.material ?? "", attributes.grade ?? "", attributes.finish ?? "",
        attributes.standard ?? "", attributes.length ?? "", attributes.thread ?? ""]
        .join("|")
        .toUpperCase(),
    )
    .digest("hex")
    .slice(0, 10)
    .toUpperCase();
  // A catalogue reference is distinguishable from the owner's own SKUs and is
  // stable across re-imports of the same catalogue page.
  return `CAT-${digest}`;
}

/**
 * Turns extracted catalogue lines into product rows.
 *
 * Nothing is invented: a missing quantity stays unknown (never zero), a missing
 * part number becomes a stable catalogue reference, and every attribute keeps
 * the source reference it was read from.
 */
export function catalogueProductsFromItems(
  items: CatalogueSourceItem[],
  entries: CatalogEntry[] = [],
): CatalogueProduct[] {
  const referenceItems = entries.map((entry): CatalogueSourceItem => {
    const attributes = Object.fromEntries(Object.entries(entry.attributes).map(([key, entry]) => [key, entry.value]));
    return {
      description: [entry.heading, entry.description].filter(Boolean).join(" — "),
      catalogRowText: entry.rowText,
      size: attributes.size,
      material: attributes.material,
      grade: attributes.grade,
      standard: attributes.standard,
      unit: attributes.unit,
      otherSpecs: attributes,
      sourceRef: entry.sourceRef,
    };
  });
  const products: CatalogueProduct[] = [];
  const seen = new Set<string>();

  for (const item of [...referenceItems, ...items]) {
    const name = item.description.replace(/\s+/g, " ").trim();
    if (name.length < 3) continue;
    const attributes: Record<string, string> = {};
    for (const [key, value] of Object.entries(item.otherSpecs ?? {})) {
      const text = String(value ?? "").trim();
      if (!text) continue;
      if (key === "stated") {
        // Split the vision pass's labelled wording back into attributes.
        for (const part of text.split(";")) {
          // Non-greedy: the label is the shortest leading words, so "finish Zinc
          // Plated" becomes finish=Zinc Plated and not "finish zinc"=Plated.
          const match = part.trim().match(/^([a-z ]{3,30}?)\s+(.+)$/i);
          if (match) attributes[match[1].trim().toLowerCase()] = match[2].trim();
        }
        continue;
      }
      attributes[key.slice(0, 40)] = text.slice(0, 200);
    }
    if (item.size) attributes.size = item.size;
    if (item.material) attributes.material = item.material;
    if (item.grade) attributes.grade = item.grade;
    if (item.standard) attributes.standard = item.standard;
    if (item.pressureRating) attributes.pressureRating = item.pressureRating;
    if (item.schedule) attributes.schedule = item.schedule;

    const partNumber = item.otherSpecs?.partNumber?.trim().toUpperCase();
    const sku = partNumber && partNumber.length >= 3 ? partNumber : catalogueSku(name, attributes);
    if (seen.has(sku)) continue;
    seen.add(sku);

    const stockHint = item.catalogRowText == null ? name.match(STOCK_HINT) : null;
    const statedStock = stockHint ? Number(stockHint[1].replace(/,/g, "")) : null;
    const stock: CatalogueProduct["stock"] =
      statedStock != null && Number.isFinite(statedStock) && statedStock > 0
        ? { state: "STATED", quantity: statedStock }
        : { state: "UNKNOWN", quantity: null };

    const category =
      item.category && item.category !== "Other Industrial Supplies"
        ? item.category
        : inferCategoryFromDescription(name)?.name ?? item.category ?? "Other Industrial Supplies";

    products.push({
      sku,
      name,
      category,
      brand: item.brand?.trim() || null,
      size: item.size?.trim() || null,
      material: item.material?.trim() || null,
      grade: item.grade?.trim() || null,
      pressureRating: item.pressureRating?.trim() || null,
      schedule: item.schedule?.trim() || null,
      standard: item.standard?.trim() || null,
      unit: item.unit?.trim() || "pcs",
      stock,
      attributes,
      fastenerSpec:
        item.fastenerSpec ??
        (item.catalogRowText == null && isFastenerCategory(category) ? parseFastenerSpec({ description: name }) : null),
      source: item.sourceRef?.trim() || "Catalogue",
      originalWording: item.catalogRowText ?? name,
    });
  }

  return products;
}

export type CatalogueImportReport = {
  created: number;
  updated: number;
  skipped: number;
  /** Products imported without any stock row: stock is unknown, not zero. */
  stockUnknown: number;
  errors: Array<{ sku: string; message: string }>;
};

/**
 * Creates or updates catalogue products for the active organization.
 *
 * It deliberately never writes an InventoryStock row. Stock is only created by
 * an inventory import or a manual adjustment, so "not stated in the catalogue"
 * can never be mistaken for "confirmed zero on hand".
 */
export async function importCatalogueProducts(
  products: CatalogueProduct[],
  options: { catalogueName: string; userId: string },
): Promise<CatalogueImportReport> {
  const organizationId = await requireTenantId();
  const report: CatalogueImportReport = { created: 0, updated: 0, skipped: 0, stockUnknown: 0, errors: [] };

  for (const product of products) {
    if (!product.name.trim() || !product.sku.trim()) {
      report.skipped += 1;
      continue;
    }
    try {
      const specs = {
        ...product.attributes,
        catalogue: {
          name: options.catalogueName,
          source: product.source,
          originalWording: product.originalWording,
          importedAt: new Date().toISOString(),
          importedById: options.userId,
          // Catalogue wording is not a customer confirmation.
          specificationStatus: "CATALOGUE",
          stockState: product.stock.state,
        },
      };
      const existing = await db.product.findUnique({
        where: { organizationId_sku: { organizationId, sku: product.sku } },
      });
      const data = {
        name: product.name,
        category: product.category,
        brand: product.brand,
        material: product.material,
        grade: product.grade,
        size: product.size,
        pressureRating: product.pressureRating,
        schedule: product.schedule,
        standard: product.standard,
        unit: product.unit,
        specs: stringifyJson(specs),
        fastenerSpecJson: product.fastenerSpec ? stringifyJson(product.fastenerSpec) : null,
        notes: existing?.notes ?? `Read from ${options.catalogueName}. Specifications are catalogue wording, not customer-confirmed.`,
      };
      if (existing) {
        await db.product.update({ where: { id: existing.id }, data });
        report.updated += 1;
      } else {
        await db.product.create({ data: { organizationId, sku: product.sku, ...data } });
        report.created += 1;
      }
      if (product.stock.state === "UNKNOWN") report.stockUnknown += 1;
    } catch (error) {
      report.errors.push({
        sku: product.sku,
        message: error instanceof Error ? error.message.slice(0, 160) : "Could not import this product",
      });
    }
  }

  return report;
}
