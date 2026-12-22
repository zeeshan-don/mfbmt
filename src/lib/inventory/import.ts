import {recordOwnerInventoryValuation} from "./valuation";
import { db } from "../db";
import { loadExcelWorkbook } from "../exceljs";
import { sniffType } from "../storage";
import { normalizeGrade, normalizeMaterial, normalizePressure, normalizeSchedule, normalizeSize, normalizeUnit } from "../catalog/normalize";
import { inferCategoryFromDescription } from "../catalog/categories";
import { isFastenerCategory, parseFastenerSpec } from "../fasteners/spec";
import { stringifyJson } from "../json";
import { requireTenantId } from "../tenant";

export const MAPPABLE_FIELDS = [
  { key: "sku", label: "Product code / SKU", required: false },
  { key: "name", label: "Product name", required: true },
  { key: "category", label: "Category", required: false },
  { key: "brand", label: "Brand", required: false },
  { key: "size", label: "Size", required: false },
  { key: "material", label: "Material", required: false },
  { key: "grade", label: "Grade", required: false },
  { key: "pressureRating", label: "Pressure rating", required: false },
  { key: "schedule", label: "Schedule", required: false },
  { key: "standard", label: "Standard", required: false },
  { key: "fastenerType", label: "Fastener type", required: false },
  { key: "diameter", label: "Fastener diameter", required: false },
  { key: "threadSeries", label: "Thread system", required: false },
  { key: "pitch", label: "Thread pitch (mm)", required: false },
  { key: "length", label: "Length (mm)", required: false },
  { key: "propertyClass", label: "Property class", required: false },
  { key: "finish", label: "Finish / coating", required: false },
  { key: "packMultiple", label: "Pack multiple", required: false },
  { key: "unit", label: "Unit", required: false },
  { key: "quantity", label: "Quantity on hand", required: true },
  { key: "reserved", label: "Reserved quantity", required: false },
  { key: "location", label: "Location", required: false },
  {key:"landedUnitCost",label:"Landed unit cost",required:false},
  {key:"valuationCurrency",label:"Valuation currency",required:false},
  {key:"valuationBasis",label:"Valuation basis",required:false},
  {key:"valuationRef",label:"Valuation source reference",required:false},
  {key:"valuationUntil",label:"Valuation valid until",required:false},
] as const;

export type MappingField = (typeof MAPPABLE_FIELDS)[number]["key"];
export type ColumnMapping = Partial<Record<MappingField, number>>;

export type TabularData = { headers: string[]; rows: string[][]; sheetName: string };

function cellToString(value: unknown): string {
  if (value == null) return "";
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  if (typeof value === "object") {
    const obj = value as Record<string, unknown>;
    if (typeof obj.text === "string") return obj.text;
    if (obj.result != null) return String(obj.result);
    if (Array.isArray(obj.richText)) return obj.richText.map((r) => (r as { text?: string }).text ?? "").join("");
    if (obj.formula) return "";
    return "";
  }
  return String(value);
}

const GUESS: Record<MappingField, RegExp> = {
  landedUnitCost:/^landed unit cost$/i,valuationCurrency:/^valuation currency$/i,valuationBasis:/^valuation basis$/i,valuationRef:/^valuation source reference$/i,valuationUntil:/^valuation valid until$/i,
  sku: /(sku|code|item ?code|part ?no|product ?code)/i,
  name: /(name|description|product|item|particular)/i,
  category: /(category|group|family|type)/i,
  brand: /(brand|make|manufacturer)/i,
  size: /(size|dimension|dia)/i,
  material: /(material)/i,
  grade: /(grade|class)/i,
  pressureRating: /(pressure|rating|pn)/i,
  schedule: /(schedule|sch)/i,
  standard: /(standard|spec)/i,
  fastenerType: /(fastener ?type|bolt ?type|product ?type)/i,
  diameter: /(diameter|\bdia\b|thread ?size)/i,
  threadSeries: /(thread ?(?:system|series|type)|unc|unf|bsp|npt)/i,
  pitch: /(pitch)/i,
  length: /(length|\blen\b)/i,
  propertyClass: /(property ?class|grade|class)/i,
  finish: /(finish|coating|plating)/i,
  packMultiple: /(pack ?(?:multiple|size|qty)|units per)/i,
  unit: /(unit|uom)/i,
  quantity: /(qty|quantity|on ?hand|stock)/i,
  reserved: /(reserved|allocated)/i,
  location: /(location|warehouse|store|bin)/i,
};

/**
 * Spreadsheets often carry a title, a disclaimer or a blank row above the real
 * table. Treat the first row of the first ten that looks like column names as
 * the header, and fall back to the first row when nothing matches.
 */
function findHeaderRow(rows: string[][]): number {
  const limit = Math.min(rows.length, 10);
  for (let index = 0; index < limit; index += 1) {
    const cells = rows[index].filter((cell) => cell.trim() !== "");
    if (cells.length < 2) continue;
    const matches = cells.filter((cell) => Object.values(GUESS).some((pattern) => pattern.test(cell))).length;
    if (matches >= 2) return index;
  }
  return 0;
}

function splitHeaderRow(rows: string[][]): { headers: string[]; dataRows: string[][] } {
  const headerIndex = findHeaderRow(rows);
  return { headers: rows[headerIndex] ?? [], dataRows: rows.slice(headerIndex + 1) };
}

export async function readTabular(buffer: Buffer): Promise<TabularData> {
  const { family } = sniffType(buffer);
  if (family === "csv" || family === "text") {
    const { parse } = await import("csv-parse/sync");
    const raw = buffer.toString("utf8").replace(/^\uFEFF/, "");
    const rows = parse(raw, { relaxColumnCount: true, skipEmptyLines: true, bom: true }) as string[][];
    const normalized = rows.map((row) => row.map((cell) => String(cell ?? "").trim()));
    const { headers, dataRows } = splitHeaderRow(normalized);
    return { headers, rows: dataRows, sheetName: "CSV" };
  }
  if (family === "excel") {
    const workbook = await loadExcelWorkbook(buffer);
    if (workbook.worksheets.length === 0) throw new Error("The spreadsheet has no worksheets.");

    // Stock is often split across several worksheets (one per category, store
    // or month). Read every worksheet, detect its header row independently,
    // and combine the ones that share the same header layout so a single
    // column mapping covers the whole workbook. Sheets with a different
    // layout are skipped rather than corrupting the combined mapping.
    const sheets: Array<{ name: string; headers: string[]; rows: string[][] }> = [];
    for (const sheet of workbook.worksheets) {
      const rows: string[][] = [];
      sheet.eachRow({ includeEmpty: false }, (row) => {
        const values: string[] = [];
        row.eachCell({ includeEmpty: true }, (cell) => values.push(cellToString(cell.value).trim()));
        rows.push(values);
      });
      if (rows.length === 0) continue;
      const { headers, dataRows } = splitHeaderRow(rows);
      if (headers.length === 0 || dataRows.length === 0) continue;
      sheets.push({ name: sheet.name, headers, rows: dataRows });
    }
    if (sheets.length === 0) throw new Error("The spreadsheet has no readable worksheets.");

    const primary = sheets[0];
    const combinedRows: string[][] = [...primary.rows];
    const combinedNames: string[] = [primary.name];
    for (const sheet of sheets.slice(1)) {
      if (sheet.headers.length !== primary.headers.length) continue;
      if (!sheet.headers.every((h, i) => h === primary.headers[i])) continue;
      combinedRows.push(...sheet.rows);
      combinedNames.push(sheet.name);
    }
    const sheetName =
      combinedNames.length > 1
        ? `${combinedNames[0]} (+${combinedNames.length - 1} more)`
        : combinedNames[0];
    return { headers: primary.headers, rows: combinedRows, sheetName };
  }
  throw new Error("Upload an Excel (.xlsx) or CSV file for inventory import.");
}

export function guessMapping(headers: string[]): ColumnMapping {
  const mapping: ColumnMapping = {};
  headers.forEach((header, index) => {
    for (const field of MAPPABLE_FIELDS) {
      if (mapping[field.key] != null) continue;
      if(/^(?:landed unit cost|valuation .+)$/i.test(header.trim())&&!["landedUnitCost","valuationCurrency","valuationBasis","valuationRef","valuationUntil"].includes(field.key))continue;
      // "Product family" and "Item group" describe the category, not the
      // product name, so leave the name column for the item/description header.
      if (field.key === "name" && /(family|group|categor|type)/i.test(header)) continue;
      if (GUESS[field.key].test(header)) mapping[field.key] = index;
    }
  });
  return mapping;
}

export type ImportReport = {
  created: number;
  updated: number;
  skipped: number;
  errors: Array<{ row: number; message: string }>;
};

export async function importInventory(options: {
  rows: string[][];
  mapping: ColumnMapping;
  defaultLocationCode: string;
  defaultLocationName: string;
  userId: string;
  sourceDigest?: string;
}): Promise<ImportReport> {
  const { rows, mapping, userId } = options;
  if (mapping.name == null || mapping.quantity == null) {
    throw new Error("Map both the product name and quantity columns before importing.");
  }

  const report: ImportReport = { created: 0, updated: 0, skipped: 0, errors: [] };
  const locations = new Map<string, string>();

  const getLocation = async (code: string, name: string) => {
    const key = code.trim().toUpperCase();
    const cached = locations.get(key);
    if (cached) return cached;
    const organizationId = await requireTenantId();
    const location = await db.inventoryLocation.upsert({
      where: { organizationId_code: { organizationId, code: key } },
      update: {},
      create: { organizationId, code: key, name: name.trim() || key },
    });
    locations.set(key, location.id);
    return location.id;
  };

  const seenSkus = new Set<string>();

  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index];
    const rowNumber = index + 2;
    if (!row || row.every((cell) => !cell)) {
      report.skipped += 1;
      continue;
    }
    const pick = (field: MappingField) => {
      const col = mapping[field];
      if (col == null) return "";
      return (row[col] ?? "").toString().trim();
    };

    const name = pick("name");
    if (!name) {
      report.errors.push({ row: rowNumber, message: "Missing product name." });
      report.skipped += 1;
      continue;
    }
    const quantityRaw = pick("quantity").replace(/,/g, "");
    const quantity = Number(quantityRaw);
    if (!Number.isFinite(quantity) || quantity < 0) {
      report.errors.push({ row: rowNumber, message: `Quantity "${pick("quantity")}" is not a valid number.` });
      report.skipped += 1;
      continue;
    }
    const reservedRaw = pick("reserved").replace(/,/g, "");
    const reserved = reservedRaw ? Number(reservedRaw) : 0;
    if (!Number.isFinite(reserved) || reserved < 0) {
      report.errors.push({ row: rowNumber, message: `Reserved quantity "${reservedRaw}" is not valid.` });
      report.skipped += 1;
      continue;
    }
    if (reserved > quantity) {
      report.errors.push({ row: rowNumber, message: "Reserved quantity is larger than the quantity on hand." });
      report.skipped += 1;
      continue;
    }

    const categoryName =
      inferCategoryFromDescription(pick("category") || name)?.name ||
      pick("category") ||
      "Other Industrial Supplies";

    let sku = pick("sku");
    if (!sku) sku = `IMP-${name.toUpperCase().replace(/[^A-Z0-9]+/g, "-").slice(0, 24)}`;
    if (seenSkus.has(sku)) {
      report.errors.push({ row: rowNumber, message: `Duplicate product code ${sku} in this file.` });
      report.skipped += 1;
      continue;
    }
    seenSkus.add(sku);

    const attributes = {
      name,
      category: categoryName,
      brand: pick("brand") || null,
      size: normalizeSize(pick("size")),
      material: normalizeMaterial(pick("material")),
      grade: normalizeGrade(pick("grade")),
      pressureRating: normalizePressure(pick("pressureRating")),
      schedule: normalizeSchedule(pick("schedule")),
      standard: pick("standard").toUpperCase() || null,
      unit: normalizeUnit(pick("unit")),
    };

    // Fastener rows get a validated structured specification, built from the
    // mapped columns first and the description only for what is still absent.
    const fastenerSpec = isFastenerCategory(categoryName)
      ? parseFastenerSpec({
          description:
            [name, pick("fastenerType"), pick("threadSeries"), pick("propertyClass"), pick("finish")]
              .filter(Boolean)
              .join(" ") || name,
          size: pick("diameter") || attributes.size,
          material: attributes.material,
          grade: pick("propertyClass") || attributes.grade,
          standard: attributes.standard,
          packMultiple: pick("packMultiple") ? Number(pick("packMultiple")) : null,
          packagingUnit: pick("unit") || null,
        })
      : null;
    if (fastenerSpec) {
      const pitch = Number(pick("pitch"));
      const length = Number(pick("length"));
      if (Number.isFinite(pitch) && pitch > 0) fastenerSpec.pitchMm = pitch;
      if (Number.isFinite(length) && length > 0) fastenerSpec.lengthMm = length;
    }

    const existing = await db.product.findFirst({ where: { sku } });
    const product = existing
      ? await db.product.update({
          where: { id: existing.id },
          data: { ...attributes, ...(fastenerSpec ? { fastenerSpecJson: stringifyJson(fastenerSpec) } : {}) },
        })
      : await db.product.create({
          data: { sku, ...attributes, ...(fastenerSpec ? { fastenerSpecJson: stringifyJson(fastenerSpec) } : {}) },
        });
    if (existing) report.updated += 1;
    else report.created += 1;

    const locationId = await getLocation(
      pick("location") || options.defaultLocationCode,
      pick("location") || options.defaultLocationName,
    );

    const previous = await db.inventoryStock.findUnique({
      where: { productId_locationId: { productId: product.id, locationId } },
    });
    const stock=await db.inventoryStock.upsert({
      where: { productId_locationId: { productId: product.id, locationId } },
      update: {
        quantityOnHand: quantity,
        quantityReserved: reserved,
        source: "IMPORT",
        lastUpdatedAt: new Date(),
      },
      create: {
        productId: product.id,
        locationId,
        quantityOnHand: quantity,
        quantityReserved: reserved,
        source: "IMPORT",
      },
    });
    const hasValue=["landedUnitCost","valuationCurrency","valuationBasis","valuationRef","valuationUntil"].some(k=>mapping[k as MappingField]!=null);
    if(hasValue){const verified=await recordOwnerInventoryValuation(userId,stock,{sku:pick("sku"),unit:pick("unit"),sourceDigest:options.sourceDigest??"",rowNumber,unitCost:pick("landedUnitCost"),currency:pick("valuationCurrency"),sourceRef:pick("valuationRef"),basis:pick("valuationBasis"),validUntil:pick("valuationUntil")});if(!verified)report.errors.push({row:rowNumber,message:"Stock imported without a verified landed valuation; cost remains unknown."});}
    const delta = quantity - (previous?.quantityOnHand ?? 0);
    if (delta !== 0 || !previous) {
      await db.inventoryMovement.create({
        data: {
          productId: product.id,
          locationId,
          delta,
          reason: "Inventory import",
          refType: "IMPORT",
          userId,
        },
      });
    }
  }

  return report;
}
