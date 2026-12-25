import type { Prisma } from "@prisma/client";
import { parseIndustrialSpecJson } from "../catalog/industrialSpec";
import { parseJson } from "../json";

/**
 * Deterministic manufacturer segregation for supplier outreach.
 *
 * A supplier that declares the manufacturers/brands it carries (Supplier.brands)
 * may only be asked to quote a line whose mandatory manufacturer is one of those
 * declared brands. Suppliers without a declared brand list (for example newly
 * web-discovered first-party suppliers) are not restricted here; their line
 * eligibility stays governed by the existing qualified evidence checks.
 *
 * No manufacturer names are hardcoded: the vocabulary is the tenant's own
 * declared supplier brands, recorded product brands and line manufacturers.
 */

export type ManufacturerLine = {
  brand?: string | null;
  industrialSpecJson?: string | null;
  description?: string | null;
  matchedStockJson?: string | null;
};

const norm = (value: string) => " " + value.toUpperCase().replace(/[^A-Z0-9]+/g, " ").trim() + " ";

export function declaredSupplierBrands(brandsJson: string | null | undefined): string[] {
  const parsed = parseJson<unknown>(brandsJson ?? "[]", []);
  if (!Array.isArray(parsed)) return [];
  return [...new Set(parsed.filter((b): b is string => typeof b === "string").map((b) => b.trim()).filter(Boolean))];
}

function explicitLineManufacturer(line: ManufacturerLine): string | null {
  const fromSpec = parseIndustrialSpecJson(line.industrialSpecJson)?.attributes.manufacturer?.trim();
  const fromBrand = line.brand?.trim();
  return fromSpec || fromBrand || null;
}

/** Manufacturer vocabulary known to this tenant, normalized for whole-phrase matching. */
export async function knownManufacturerLabels(client: Prisma.TransactionClient): Promise<string[]> {
  const [suppliers, products] = await Promise.all([
    client.supplier.findMany({ select: { brands: true } }),
    client.product.findMany({ where: { brand: { not: null } }, select: { brand: true } }),
  ]);
  const labels = new Set<string>();
  for (const s of suppliers) for (const b of declaredSupplierBrands(s.brands)) if (norm(b).trim()) labels.add(norm(b));
  for (const p of products) if (p.brand?.trim() && norm(p.brand).trim()) labels.add(norm(p.brand));
  return [...labels];
}

/**
 * The line's mandatory manufacturer: the recorded line manufacturer/brand when
 * present, otherwise the single known manufacturer named in the line
 * description, otherwise the brand of the exactly matched stock product.
 * Returns null when no mandatory manufacturer can be established.
 */
export async function mandatoryLineManufacturer(client: Prisma.TransactionClient, line: ManufacturerLine, labels?: string[]): Promise<string | null> {
  const explicit = explicitLineManufacturer(line);
  if (explicit) return explicit;
  const description = line.description ?? "";
  if (description.trim()) {
    const text = norm(description);
    const vocabulary = labels ?? (await knownManufacturerLabels(client));
    const hits = vocabulary.filter((label) => text.includes(label));
    // Prefer the most specific label when one known label contains another.
    const specific = hits.filter((h) => !hits.some((o) => o !== h && o.includes(h)));
    if (specific.length === 1) return specific[0].trim();
    if (specific.length > 1) return null;
  }
  const productId = parseJson<{ coverage?: { productId?: unknown; match?: unknown } }>(line.matchedStockJson ?? null, {}).coverage;
  if (productId && typeof productId.productId === "string" && productId.match === "EXACT") {
    const product = await client.product.findFirst({ where: { id: productId.productId }, select: { brand: true } });
    if (product?.brand?.trim()) return product.brand.trim();
  }
  return null;
}

/** True when the supplier may be asked to quote a line of this mandatory manufacturer. */
export function supplierCoversManufacturer(brandsJson: string | null | undefined, manufacturer: string | null): boolean {
  const declared = declaredSupplierBrands(brandsJson);
  if (!declared.length || !manufacturer?.trim()) return true;
  const wanted = norm(manufacturer);
  return declared.some((b) => norm(b) === wanted);
}

export const MANUFACTURER_NOT_COVERED_REASON =
  "Supplier declares specific manufacturers/brands that do not include this line's mandatory manufacturer.";
