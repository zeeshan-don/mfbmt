import { EMAIL_COUNT_PROMPT, normalizeEmailCount } from "../intake/emailCountEvidence";
import {
  AIExtractionEnvelopeSchema,
  parseExtractedItemRow,
  type CatalogEntry,
  type CustomerContext,
  type ExtractedItem,
  type ExtractionResult,
  type RowReview,
} from "../validation/extraction";
import { createHash } from "node:crypto";
import {
  dedupeExtractedItems,
  extractCustomerContext,
  extractResponseDeadline,
  hasProductEvidence,
  isClearlyNonProductText,
  isReferenceNumberText,
  normalizeDescriptionForComparison,
} from "./segmentation";
import type { ExtractedTable } from "../intake/documents-core";
import { procurementQuantity, procurementUnit } from "../catalog/procurementUnits";
import { env } from "../env";
import { aiStatus, DATA_ONLY_RULE, type AIUsageSnapshot } from "./provider";
import { completeForCapability } from "./gateway";
import { fallbackVisionModel, selectVisionModel } from "./vision-model";
import { transcribeImageRows, type VisionRow, type VisionTranscriptionResult } from "./visionTranscription";
import { inferCategoryFromDescription, hasValveTypePrefix, ATTRIBUTE_LABELS, type AttributeKey } from "../catalog/categories";
import { isFastenerCategory, parseFastenerSpec } from "../fasteners/spec";
import { structuralBoltRoleValue, structuralBoltSourceRoles } from "../fasteners/structuralBoltRoles";
import { quoteBlockingFields, quoteBlockingMessage } from "../fasteners/requirements";
import { attachRowEvidence, sourceRowsFrom } from "./rowEvidence";
import {
  buildIndustrialSpec,
  extractIndustrialAttributes,
  extractIndustrialAttributesWithProvenance,
  industrialClarificationQuestion,
  resolveIndustrialCategory,
  type IndustrialSpec,
} from "../catalog/industrialSpec";
import {
  normalizeGrade,
  normalizeMaterial,
  normalizePressure,
  normalizeSchedule,
  normalizeSize,
  normalizeUnit,
} from "../catalog/normalize";

export type SourceDocument = {
  id?: string;
  format?: string;
  metadata?: Record<string, string | number | boolean | null>;
  filename: string;
  kind: "pdf" | "excel" | "image" | "text" | "other";
  text: string;
  pageCount?: number | null;
  unreadable?: boolean;
  /** Per-page text, so an extracted line can cite "<file> page 3". */
  pages?: Array<{ page: number; text: string; ocr?: boolean }>;
  /** Page renders or the photo itself, for the vision model. */
  images?: string[];
  /**
   * The original page number of each entry in `images`, in the same order.
   * `null` for a photo or an embedded picture with no page of its own. This is
   * what lets a row cite "<file> page 7" instead of being attributed to the
   * first attachment.
   */
  imagePages?: Array<number | null>;
  /** Tables keep header, cells and row provenance instead of flattened text. */
  tables?: ExtractedTable[];
  /**
   * True when this document's text was recovered from a previously persisted
   * analysis because the original image could not be reloaded from storage.
   * The vision pass did not actually read the file, so the enquiry must be
   * flagged for human review and automatic sourcing must remain blocked.
   */
  recoveredFromSaved?: boolean;
};

export type ExtractionInput = {
  text: string;
  subject?: string | null;
  documents: SourceDocument[];
  /** Email context can be read without treating the message as demand. */
  correspondenceOnly?: boolean;
};

/**
 * `attempted` means the image-bearing path was selected. `succeeded` requires
 * a validated response to that image-bearing request.
 */
export type VisionSourceRead = {
  filename: string;
  page: number | null;
  complete: boolean;
  demandRowNumbers: number[]; explicitlyNonDemand?: boolean;
  /** True only for a pixel-only prompt, not merely when OCR was unavailable. */
  blind?: boolean;
  /** Requested and actual identities are deliberately separate: a provider can route aliases. */
  requestedModel?: string;
  provider?: string;
  providerModel?: string;
};

export type VisionReadingStatus = {
  /** Records pages that were actually sent and the accepted vision row locators.
   * This is call provenance, not independent confirmation of the extracted values. */
  sourceReads?: VisionSourceRead[];
  attempted: boolean;
  succeeded: boolean;
  model: string | null;
  imageCount: number;
  environment?: string;
  provider?: string;
  providerModel?: string;
  reused?: boolean;
  elapsedMs?: number;
  includedOcrText?: boolean;
  includedStructuredTables?: boolean;
  usage?: AIUsageSnapshot;
  /** Set when a failure stopped the image read. */
  error?: string;
  /** True when the failure is a per-day quota. */
  dailyQuota?: boolean;
};

export type ItemDraft = Omit<ExtractedItem, "industrialSpec"> & {
  clarificationQuestion: string | null;
  missingFields: string[];
  /** Set only when industrial schemas are enabled for the organization. */
  industrialSpec?: IndustrialSpec | null;
};

import { extractTechnicalStandard } from "@/lib/catalog/standards";
import { explicitA351ValveBody, isValveDescription, valvePoundPressureClass } from "@/lib/catalog/valveIntake";

const NARRATIVE_LINE =
  /^(please|pls|kindly|quote|quotation|rfq|request(ing)?|regards|thanks|thank you|dear|hi|hello|subject|urgent|asap|attached|delivery|we need|we require|need|required)\b/i;

function extractAttributes(description: string) {
  const size =
    description.match(/\b(?:dn\s*\d+|\d+(?:\.\d+)?\s*(?:inch|in|"|mm)|\d+\/\d+\s*(?:inch|in|")?)\b/i)?.[0] ?? null;
  const material =
    description.match(/\b(?:ss\s*-?\s*(?:316l?|304l?)|stainless\s*steel(?:\s*(?:316l?|304l?))?|ss\s*(?:304|316)|mild\s*steel|carbon\s*steel|galvanized|pvc|upvc|ppr|hdpe|brass|cast\s*iron|ductile\s*iron|copper|a\d{3,4}[a-z]*)\b/i)?.[0] ??
    null;
  const grade =
    description.match(/\b(?:gr\.?\s*[0-9.]+\s*[a-z]?|8\.8|10\.9|12\.9|a2-70|a4-70|a4-80|a\d{3,4}[a-z]*(?:[- ](?:gr\.?\s*)?[a-z0-9][a-z0-9 .]*)?)\b/i)?.[0] ?? null;
  const pressureRating =
    description.match(/\b(?:cl(?:ass)?\s*\d+|pn\s*\d+|\d+\s*(?:bar|psi))\b/i)?.[0] ?? null;
  const schedule = description.match(/\b(?:sch\s*-?\s*\d+|schedule\s*\d+|s[-\s]?(?:40|80|10|20|30|60|120|160|xs|xxs))\b/i)?.[0] ?? null;
  const standard = extractTechnicalStandard(description);
  return { size, material, grade, pressureRating, schedule, standard };
}

function draftFor(input: {
  description: string;
  quantity: number | null;
  unit: string | null;
  sourceRef: string;
  quote: string;
  partNumber?: string | null;
  oldPartNumber?: string | null;
  manufacturer?: string | null;
  model?: string | null;
  compatibleEquipment?: string | null;
  /** Structured primary size from a dedicated column (e.g. End1Size). */
  sizeOverride?: string | null;
  /** Structured secondary size from a dedicated column (e.g. End2Size). */
  secondarySize?: string | null;
  /** Stated attribute wording from sibling columns or a section heading. */
  attributeText?: string | null;
}): ItemDraft | null {
  let description = cleanProductDescription(input.description)
    .replace(/\s{2,}/g, " ")
    .replace(/\[[^\]]*row\s+\d+\]\s*$/i, "")
    .replace(/^[-–—:.,\s]+/, "")
    .replace(/[.;,]+$/, "")
    .trim();
  if (description.length < 3) return null;
  if (!/[a-z]/i.test(description)) return null;
  if (/^sheet\s*:/i.test(description)) return null;
  // A bare unit or family word left behind by a cell-per-line layout ("KIT",
  // "SPARES") is a table header fragment, not a requested product.
  if (/^(?:kits?|spares?|parts?|boards?|modules?|controllers?|assemblies|assembly|units?|components?|each|pcs|pieces?|nos?)$/i.test(description.replace(/[.,;:]+$/, "").trim())) {
    return null;
  }
  if (description.split(" ").length > 40) description = description.split(" ").slice(0, 40).join(" ");

  // A part number written inside the row ("THREADED ROD PART NO: NT33008") is
  // part of the product identity even when no separate column exists.
  const partNumber = (input.partNumber?.trim() || partNumberIn(description))?.toUpperCase() || null;
  if (partNumber && !description.toLowerCase().includes(partNumber.toLowerCase())) {
    description = `${description} P/N: ${partNumber}`;
  } else if (partNumber && !/[a-z]{3,}/i.test(description)) {
    // The description cell held only the part number; the part-number label is
    // the product context, so it is not an arbitrary serial number.
    description = `Spare part ${partNumber}`;
  }
  if (!hasProductEvidence(description) || isClearlyNonProductText(description)) { return null; }

  const attrs = extractAttributes(description);
  if (input.sizeOverride?.trim()) {
    attrs.size = normalizeSize(input.sizeOverride.trim()) ?? input.sizeOverride.trim();
  }
  const otherSpecs: Record<string, string> = {};
  if (input.secondarySize?.trim()) {
    otherSpecs.secondarySize = normalizeSize(input.secondarySize.trim()) ?? input.secondarySize.trim();
  }
  if (partNumber) otherSpecs.partNumber = partNumber;
  if (input.oldPartNumber?.trim()) otherSpecs.oldPartNumber = input.oldPartNumber.trim().toUpperCase();
  if (input.manufacturer?.trim()) otherSpecs.manufacturer = input.manufacturer.trim();
  if (input.model?.trim()) otherSpecs.model = input.model.trim();
  if (input.compatibleEquipment?.trim()) otherSpecs.compatibleEquipment = input.compatibleEquipment.trim();
  // Attribute columns ("Type / Finish", "Quality / Grade") and the section
  // heading are stated source wording. They are handed to the deterministic
  // parsers instead of being discarded, and the description stays untouched.
  if (input.attributeText?.trim()) otherSpecs.stated = input.attributeText.trim().slice(0, 300);

  const quantity = input.quantity && input.quantity > 0 ? input.quantity : null;
  return {
    description,
    quantity,
    unit: input.unit,
    ...attrs,
    brand: input.manufacturer?.trim() || null,
    otherSpecs,
    sourceRef: input.sourceRef,
    evidence: [
      { field: "description", value: description, sourceRef: input.sourceRef, quote: input.quote.slice(0, 300) },
      ...(quantity != null
        ? [{ field: "quantity", value: String(quantity), sourceRef: input.sourceRef, quote: input.quote.slice(0, 300) }]
        : []),
      ...(partNumber
        ? [{ field: "partNumber", value: partNumber, sourceRef: input.sourceRef, quote: input.quote.slice(0, 300) }]
        : []),
      ...(["size", "material", "grade", "pressureRating", "schedule", "standard"] as const)
        .filter((field) => Boolean(attrs[field]))
        .map((field) => ({
          field,
          value: String(attrs[field]),
          sourceRef: input.sourceRef,
          quote: input.quote.slice(0, 300),
        })),
    ],
    missingFields: quantity != null ? [] : ["quantity"],
    confidence: {},
    clarificationQuestion: null,
  };
}

type TableColumn =
  | "sequence"
  | "description"
  | "partNumber"
  | "oldPartNumber"
  | "quantity"
  | "unit"
  | "manufacturer"
  | "model"
  | "compatibleEquipment"
  | "specifications"
  | "size"
  | "secondarySize"
  | "length"
  | "thread"
  | "material"
  | "grade"
  | "finish"
  | "standard"
  | "ignore";

/** Attribute a column states, used for composite headings and spec cells. */
export type TableHeaderAttribute =
  | "description"
  | "size"
  | "secondarySize"
  | "length"
  | "diameter"
  | "thread"
  | "material"
  | "grade"
  | "propertyClass"
  | "finish"
  | "coating"
  | "standard"
  | "certification"
  | "quantity"
  | "partNumber"
  | "type"
  | "specification";

export type TableHeaderReading = {
  /** The primary role of the column. */
  column: TableColumn;
  /** Every attribute named by the heading, including a composite's halves. */
  attributes: TableHeaderAttribute[];
};

function classifySegment(header: string): TableColumn {
  if (!header) return "ignore";
  if (/^(?:no|sr|s\.?\s*no\.?|sno|serial|serial\.?\s*no\.?|item no|item number|sl|sl\.?\s*no\.?|sequence|seq|line|line no|#)$/.test(header)) {
    return "sequence";
  }
  if (/end\s*2\s*size|secondary\s*size|size\s*2/.test(header)) return "secondarySize";
  if (/end\s*1\s*size|primary\s*size|size\s*1/.test(header)) return "size";
  if (/^(?:description|desc|item description|material description|goods description|product description|description of goods|material|item|product|particulars|details|name|item name|product name)$/.test(header)) {
    return "description";
  }
  if (/^(?:model|model no|model number)$/.test(header)) return "model";
  if (/^(?:old|previous|former)\s*(?:part|part no|part number|p\/n|pn|catalog no|catalogue no|cat no)$/.test(header)) {
    return "oldPartNumber";
  }
  if (/^(?:part|part no|part number|p\/n|pn|mfr part no|mfr p\/n|manufacturer part no|catalog no|catalogue no|cat no|sku|code|product code|item code)$/.test(header)) {
    return "partNumber";
  }
  if (/^(?:qty|quantity|required qty|req\.?\s*qty|order qty|quantities|amount|stock|on hand)$/.test(header)) return "quantity";
  if (/remark|note|comment/.test(header)) return "specifications";
  if (/^(?:unit|uom|u\/m|unit of measure|units|packing|pack)$/.test(header)) return "unit";
  if (/^(?:make|manufacturer|mfr|brand|vendor|supplier)$/.test(header)) return "manufacturer";
  if (/^(?:compatible equipment|equipment|application|used on|for)$/.test(header)) return "compatibleEquipment";
  if (/^(?:size|sizes|dimension|dimensions|dia|diameter|nominal size|thread size)$/.test(header)) return "size";
  if (/^(?:length|len|length mm|length \(mm\))$/.test(header)) return "length";
  if (/^(?:thread|threads|thread type|thread system|thread series|pitch|tpi)$/.test(header)) return "thread";
  if (/^(?:material|materials|matl|grade of material)$/.test(header)) return "material";
  if (/^(?:grade|quality|property class|class|gr|gr\.)$/.test(header)) return "grade";
  if (/^(?:finish|finishes|coating|plating|surface|surface finish|type)$/.test(header)) return "finish";
  if (/^(?:standard|standards|spec|specification|specifications|specs|technical specification|remarks|notes|description \/ spec)$/.test(header)) {
    return "specifications";
  }
  return "ignore";
}

function attributeForSegment(header: string): TableHeaderAttribute | null {
  if (/^(?:description|desc|item description|goods description|product description|material description|particulars|details|name|item name|product name)$/.test(header)) return "description";
  if (/end\s*2\s*size|secondary\s*size|size\s*2/.test(header)) return "secondarySize";
  if (/end\s*1\s*size|primary\s*size|size\s*1/.test(header)) return "size";
  if (/^(?:size|sizes|dimension|dimensions|nominal size|thread size)$/.test(header)) return "size";
  if (/^(?:diameter|dia)$/.test(header)) return "diameter";
  if (/^(?:length|len|length mm|length \(mm\))$/.test(header)) return "length";
  if (/^(?:thread|threads|thread type|thread system|thread series|pitch|tpi)$/.test(header)) return "thread";
  if (/^(?:material|materials|matl)$/.test(header)) return "material";
  if (/^(?:grade|quality|property class|class|gr|gr\.)$/.test(header)) return "propertyClass";
  if (/^(?:finish|finishes|surface|surface finish|type)$/.test(header)) return "finish";
  if (/^(?:coating|plating)$/.test(header)) return "coating";
  if (/^(?:standard|standards)$/.test(header)) return "standard";
  if (/^(?:certification|certificate|cert|approval)$/.test(header)) return "certification";
  if (/^(?:qty|quantity|stock|on hand)$/.test(header)) return "quantity";
  if (/^(?:part|part no|part number|p\/n|pn|sku|code|product code|item code|cat no|catalog no|catalogue no)$/.test(header)) return "partNumber";
  if (/^(?:spec|specification|specifications|specs|technical specification|remarks|notes)$/.test(header)) return "specification";
  return null;
}

/**
 * Reads a catalogue heading, including composite and grouped headings.
 *
 * Real industrial catalogues write "Description / Size", "Type / Finish" or
 * "Quality / Grade" in one cell, and a multi-row heading stacks a group name
 * over its sub-columns. Splitting the heading on its separators means the
 * description column is recognised instead of ignored, and the second half of a
 * composite is recorded as a stated attribute instead of being lost.
 */
export function classifyTableHeaderDetailed(value: string): TableHeaderReading {
  const segments = String(value ?? "")
    .toLowerCase()
    .split(/[/|\u2022\u00b7\n\r]+|&|\band\b|\+/)
    .map((segment) => segment.replace(/[^a-z0-9/ ]+/g, " ").replace(/\s+/g, " ").trim())
    .filter(Boolean);
  if (segments.length === 0) return { column: "ignore", attributes: [] };

  const attributes: TableHeaderAttribute[] = [];
  for (const segment of segments) {
    const attribute = attributeForSegment(segment);
    if (attribute && !attributes.includes(attribute)) attributes.push(attribute);
  }
  // The first segment that names a role is the column's primary role. When no
  // segment names one, the whole heading is tried as a phrase (e.g. "unit price").
  let column: TableColumn = "ignore";
  for (const segment of segments) {
    const classified = classifySegment(segment);
    if (classified !== "ignore") {
      column = classified;
      break;
    }
  }
  if (column === "ignore") {
    const whole = segments.join(" ");
    column = classifySegment(whole);
  }
  if (column === "ignore") {
    // A heading that only names product attributes is still a specification
    // column; ignoring it would silently drop the data in its cells.
    if (attributes.length > 0) column = "specifications";
  }
  return { column, attributes };
}

/** Primary role of a heading, for callers that do not need its attributes. */
export function classifyTableHeader(value: string): TableColumn {
  return classifyTableHeaderDetailed(value).column;
}

function parseQuantityCell(value: string): { quantity: number | null; unit: string | null } {
  return procurementQuantity(value);
}

function partNumberIn(value: string): string | null {
  return (
    value.match(
      /\b(?:p\/n|part\s*(?:no\.?|number)|mfr\s*(?:part\s*)?(?:no\.?|number)|manufacturer\s*(?:part\s*)?(?:no\.?|number))\s*[:#-]?\s*([A-Z0-9][A-Z0-9./_-]{2,40})/i,
    )?.[1] ??
    value.match(/\b\d{1,3}(?:-\d{2,6}){2,3}[A-Z]?\b/)?.[0] ??
    null
  );
}

function oldPartNumberIn(value: string): string | null {
  return (
    value.match(
      /\b(?:old|previous|former)\s*(?:p\/?n|part\s*(?:no\.?|number)|catalog(?:ue)?\s*(?:no\.?|number))\s*[:#-]?\s*([A-Z0-9][A-Z0-9./_-]{2,40})/i,
    )?.[1] ?? null
  );
}

/**
 * Turns structured table rows into requested lines using the header names.
 * A row/sequence number column is never read as the quantity; the quantity is
 * taken from the quantity column (or from an explicit "01 EACH" cell).
 */
/**
 * A catalogue row that carries only a heading ("FULL THREADED BOLTS DIN 933").
 * It describes the rows below it and is not itself a requested product.
 */
function isSectionHeading(value: string): boolean {
  const text = value.trim();
  if (text.length < 4 || text.length > 90) return false;
  if (!/[a-z]/i.test(text)) return false;
  if (/\b\d+(?:\.\d+)?\s*(?:mm|m|in|inch|pcs|nos)\b/i.test(text)) return false;
  const words = text.split(/\s+/).filter(Boolean);
  if (words.length < 2) return false;
  // A quantity or a bare number is never a heading.
  if (/^[\d\s.,/-]+$/.test(text)) return false;
  return true;
}

export function tableItems(table: ExtractedTable, filename: string): ItemDraft[] {
  const readings = table.header.map(classifyTableHeaderDetailed);
  const columns = readings.map((reading) => reading.column);
  const descriptionIndex =
    columns.indexOf("description") >= 0
      ? columns.indexOf("description")
      : readings.findIndex((reading) => reading.attributes.includes("description"));
  const described = descriptionIndex >= 0;
  // Columns that state an attribute (a composite's second half, or a plain
  // "Finish" / "Quality / Grade" column). Their cells are stated specification
  // wording for the row, so they must reach the parser rather than be dropped.
  const specIndices = readings
    .map((reading, index) => ({ reading, index }))
    .filter(({ reading, index }) => {
      if (index === descriptionIndex) return false;
      if (reading.column === "specifications") return true;
      return reading.attributes.some((attribute) =>
        ["size", "length", "diameter", "thread", "material", "propertyClass", "finish", "coating", "standard", "certification", "type"].includes(
          attribute,
        ),
      );
    })
    .map(({ index }) => index);
  const items: ItemDraft[] = [];
  let section: string | null = null;

  for (const row of table.rows) {
    const cells = row.cells.map((cell) => cell.replace(/\s+/g, " ").trim());
    if (!cells.some(Boolean)) continue;
    // A heading only applies to the rows beneath it, until the next heading.
    if (table.header.length > 1) {
      const populated = cells.filter(Boolean);
      if (populated.length === 1 && isSectionHeading(populated[0])) {
        section = populated[0];
        continue;
      }
    }
    const pick = (column: TableColumn) => {
      const index = columns.indexOf(column);
      return index >= 0 ? cells[index] ?? "" : "";
    };
    const rowText = cells.filter(Boolean).join(" | ");
    if (isReferenceNumberText(rowText)) continue;

    let description = described ? cells[descriptionIndex] ?? "" : "";
    const partNumber = pick("partNumber") || partNumberIn(rowText) || "";
    const oldPartNumber = pick("oldPartNumber") || oldPartNumberIn(rowText) || "";
    if (!description) {
      // No usable header: the description is the longest cell that reads like
      // a product, never the row number or a bare quantity.
      const candidates = cells
        .filter((cell) => cell.length >= 3 && !/^\d{1,4}(?:[.,]\d+)?$/.test(cell))
        .filter((cell) => hasProductEvidence(cell) && !isReferenceNumberText(cell))
        .sort((a, b) => b.length - a.length);
      description = candidates[0] ?? "";
    }
    if (!description && partNumber) description = `Spare part ${partNumber}`;
    if (!description) continue;

    const quantityCell = pick("quantity");
    let parsedQuantity = quantityCell ? parseQuantityCell(quantityCell) : { quantity: null, unit: null };
    let unitCell = pick("unit") || parsedQuantity.unit;
    if (parsedQuantity.quantity == null) {
      // Some sheets put "01 EACH" in one cell with no separate unit column.
      const embedded = `${description} ${rowText}`.match(
        /\b(\d{1,4}(?:[.,]\d+)?)\s+(each|kit|pcs|pc|pieces?|nos?|units?|sets?|box(?:es)?|rolls?|m|kg|l|drum|bag)\b/i,
      );
      if (embedded) {
        parsedQuantity = { quantity: Number(embedded[1].replace(",", ".")), unit: embedded[2] };
        unitCell = unitCell || embedded[2];
      }
    }

    // A catalogue row often reads only "Threaded, 5-48 mm": the family lives in
    // the section heading above it. The row's own wording is kept intact (and in
    // the evidence quote); the heading supplies the product identity.
    if (section && !hasProductEvidence(description)) {
      description = `${section} — ${description}`;
    }
    const attributeText = [
      section,
      ...specIndices.map((index) => cells[index]).filter(Boolean),
    ]
      .filter(Boolean)
      .join(" · ") || null;
    const sourceRef = `${filename} · ${table.sheet ? `${table.sheet} ` : table.page ? `page ${table.page} ` : ""}row ${row.rowNumber}`.slice(0, 120);
    const item = draftFor({
      description,
      quantity: parsedQuantity.quantity,
      unit: unitCell,
      sourceRef,
      quote: rowText,
      partNumber,
      oldPartNumber,
      manufacturer: pick("manufacturer"),
      model: pick("model"),
      compatibleEquipment: pick("compatibleEquipment"),
      sizeOverride: pick("size"),
      secondarySize: pick("secondarySize"),
      attributeText,
    });
    if (item) items.push(item);
  }
  return items;
}

const UNIT_LINE =
  /^(?:each|kit|pcs?|pieces?|nos?|units?|sets?|box(?:es)?|rolls?|drums?|bags?|m|mtrs?|meters?|metres?|kg|kgs?|litres?|liters?|l|ea)$/i;

/**
 * Rebuilds an e-mail table that arrives one cell per line, as Outlook pastes
 * often do. A unit cell immediately followed by a quantity and preceded by the
 * description is a row; the line before the description is the sequence number
 * and is never used as the quantity.
 */
export function parseInterleavedRows(text: string, sourceRef: string): ItemDraft[] {
  const lines = text
    .replace(/\r/g, "")
    .split(/\n/)
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter(Boolean);
  const items: ItemDraft[] = [];
  for (let index = 1; index < lines.length - 1; index += 1) {
    const unit = lines[index];
    if (!UNIT_LINE.test(unit)) continue;
    const quantityMatch = lines[index + 1].match(/^(\d{1,4})(?:[.,]0+)?$/);
    if (!quantityMatch) continue;
    const description = lines[index - 1];
    if (description.length < 10) continue;
    if (/^(?:description|item|material|product|unit|qty|quantity|no|sr)$/i.test(description)) continue;
    if (!hasProductEvidence(description) || isClearlyNonProductText(description)) continue;
    const item = draftFor({
      description,
      quantity: Number(quantityMatch[1]),
      unit,
      sourceRef,
      quote: `${description}\n${unit}\n${quantityMatch[1]}`,
      partNumber: partNumberIn(description),
    });
    if (item) items.push(item);
  }
  return items;
}

function descriptionsOverlap(a: string, b: string): boolean {
  const left = normalizeDescriptionForComparison(a);
  const right = normalizeDescriptionForComparison(b);
  if (left.length < 12 || right.length < 12) return false;
  return left.includes(right) || right.includes(left);
}

/** Rule-based line item parsing. Runs without an AI provider; lower confidence. */
export function parseLineItems(text: string, sourceRef: string): ItemDraft[] {
  // Numerals followed by punctuation are ambiguous in generic prose. For a complete
  // physical list with an explicit terminal quantity/unit, keep the rows separate.
  // Fall back to the regular reader for mixed tables, continuation clauses or uncertain layouts.
  const numbered: ItemDraft[] = [];
  const physical=text.split(/\r?\n/).map(v=>v.trim()).filter(Boolean);
  let list=true;
  for(const raw of physical){
    const marker=raw.match(/^(\d{1,4})[.)]\s*(?=[A-Za-z])(.*)$/);
    if(!marker){
      if(!numbered.length&&/^(?:dear\b|(?:please|kindly)\s+(?:quote\b|provide (?:a |your )?quot(?:e|ation)\b))/i.test(raw)&&!/[0-9]/.test(raw))continue;
      list=false;break;
    }
    const parsed=marker[2].match(/^(.+?)(?:\s*[-:|]\s*|\s+)(\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?)\s*(pcs?|pieces?|nos?|each|ea|sets?|kg|kgs?|boxes?|rolls?|bags?|litres?|liters?)\.?$/i);
    if(!parsed){list=false;break}
    const q=Number(parsed[2].replace(/,/g,""));
    if(!Number.isFinite(q)||q<=0||q>Number.MAX_SAFE_INTEGER){list=false;break}
    const item=draftFor({description:parsed[1],quantity:q,unit:parsed[3],sourceRef,quote:raw});
    if(!item){list=false;break}
    numbered.push({...item,evidence:[...(item.evidence??[]),{field:"unit",value:parsed[3],quote:raw,sourceRef}]});
  }
  if(list&&numbered.length)return numbered;
  const interleaved = parseInterleavedRows(text, sourceRef);
  const segments = splitProductSegments(text);
  const items: ItemDraft[] = [];
  const each = /^(?:ea|each)$/i;
  const claimKey = (row: ReturnType<typeof parseQuantityAndDescription>) =>
    JSON.stringify([row.quantity, row.unit, normalizeDescriptionForComparison(row.description.replace(/[.;,!?]+$/, "").trim())]);
  let eachRows: Map<string, string | null> | undefined;
  for (const segment of segments) {
    const parsed = parseQuantityAndDescription(segment);
    const literalUnit = parsed.unit;
    const isEach = literalUnit !== null && each.test(literalUnit);
    if (isEach && !eachRows) {
      eachRows = new Map();
      for (const raw of text.split(/\r?\n/)) {
        const line = raw.trim();
        if (!line || line.length > 300 || line.startsWith(">")) continue;
        const source = parseQuantityAndDescription(line);
        if (!source.unit || !each.test(source.unit) || source.quantity == null) continue;
        const key = claimKey(source);
        eachRows.set(key, eachRows.has(key) ? null : line);
      }
    }
    // Sentence segmentation can join lines or synthesize punctuation. Ground
    // the literal count unit in a unique physical line before normalizing it.
    const eachQuote = isEach ? eachRows?.get(claimKey(parsed)) : undefined;
    const item = draftFor({
      description: parsed.description,
      quantity: parsed.quantity,
      unit: isEach && !eachQuote ? null : literalUnit,
      sourceRef,
      quote: eachQuote ?? segment,
    });
    if (item) {
      items.push(eachQuote && literalUnit
        ? { ...item, evidence: [...(item.evidence ?? []), { field: "unit", value: literalUnit, sourceRef, quote: eachQuote }] }
        : item);
    }
  }
  // The interleaved reader already has the exact quantity and unit for these
  // rows; the sentence reader sees the same description without them.
  return [
    ...interleaved,
    ...items.filter(
      (item) =>
        !interleaved.some(
          (row) =>
            descriptionsOverlap(row.description, item.description) ||
            (row.otherSpecs?.partNumber &&
              item.description.toLowerCase().includes(String(row.otherSpecs.partNumber).toLowerCase())),
        ),
    ),
  ];
}

function stripLeadingConnectors(value: string): string {
  return value
    .replace(/^(?:\d{1,3}[.)]\s+)/, "")
    .replace(/^(we need|required|please quote|kindly quote|quote|also quote|and quote|pls quote)\b[\s,:-]*/i, "")
    .trim();
}

function isNarrativeSentence(value: string): boolean {
  const trimmed = value.trim();
  return /^(dear|hi|hello|regards|thanks|thank you|please find|kindly|attached|subject|to|from|date|please quote|pls quote|quote)\b/i.test(trimmed) || NARRATIVE_LINE.test(trimmed);
}

function isSpecContinuation(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  if (/compatible with the (bolts?|nuts?|above)/i.test(trimmed)) return false;
  if (isNarrativeSentence(trimmed)) return false;
  if (/\b(din|iso|astm|ss\d|stainless|metric|thread|pitch|finish|plain|zinc|class|grade|a[24]|material|hex|bolt|nut|washer)\b/i.test(trimmed)) return true;
  return trimmed.split(/\s+/).length <= 6;
}

function splitProductSegments(text: string): string[] {
  const sentences = text
    .replace(/\r?\n/g, ". ")
    .split(/(?<=[.!?])\s+/)
    .map((part) => part.replace(/\s+/g, " ").trim())
    .filter((part) => part.length > 0);

  const segments: string[][] = [];
  let current: string[] | null = null;
  for (const sentence of sentences) {
    const candidate = stripLeadingConnectors(sentence);
    const quantity = parseLeadingQuantity(candidate);
    if (quantity) {
      if (current) segments.push(current);
      current = [sentence];
    } else if (current && isSpecContinuation(sentence)) {
      current.push(sentence);
    } else if (!current && !isNarrativeSentence(sentence)) {
      current = [sentence];
    }
  }
  if (current) segments.push(current);

  const chunks = segments
    .map((parts) => parts.join(" ").replace(/\s+/g, " ").trim())
    .filter((chunk) => chunk.length > 2);
  return chunks.length > 0 ? chunks : [text.replace(/\s+/g, " ").trim()];
}

function parseLeadingQuantity(value: string): { quantity: number; unit: string | null } | null {
  const leading = value.match(/^(\d[\d,\.]*)\s*(pieces?|pcs?|nos?|(?<=\s)(?:ea|each)(?![-/.][a-z0-9])|units?|sets?|kgs?|m|meters?|metres?|boxes?|box|rolls?|drums?|bags?|litres?|liters?|tonnes?|tons?)?\b[\s.:,\-��]*(.*)$/i);
  if (!leading) return null;
  const rest = leading[3].trim();
  if (/^[#"/”]/.test(rest)) return null;
  const words = rest.split(/\s+/);
  const firstWord = words[0]?.toLowerCase() ?? "";
  const looksLikeSize = /^(inch|inches|in|mm|dn|")$/.test(firstWord) || /^\d+\/\d+$/.test(firstWord);
  // "3 METER LENGTH", "3000 mm length" and "3 m long" state a dimension, not
  // a requested quantity of three units.
  const isLengthPhrase =
    /^(m|meter|meters|metre|metres|mm|cm)$/.test(firstWord) &&
    /^(length|long)$/i.test(words[1] ?? "");
  if (looksLikeSize || isLengthPhrase) return null;
  if (looksLikeSize) return null;
  const quantity = Number(leading[1].replace(/,/g, ""));
  if (!Number.isFinite(quantity) || quantity <= 0) return null;
  return { quantity, unit: leading[2] ?? null };
}

function parseQuantityAndDescription(chunk: string): { quantity: number | null; unit: string | null; description: string } {
  const text = stripLeadingConnectors(chunk.replace(/\s+/g, " ").trim());
  const leading = parseLeadingQuantity(text);
  if (leading) {
    const match = text.match(/^(\d[\d,\.]*)\s*(pieces?|pcs?|nos?|(?<=\s)(?:ea|each)(?![-/.][a-z0-9])|units?|sets?|kgs?|m|meters?|metres?|boxes?|box|rolls?|drums?|bags?|litres?|liters?|tonnes?|tons?)?\b[\s.:,\-–—]*(.*)$/i);
    const description = match ? match[3].trim() : text;
    return { quantity: leading.quantity, unit: leading.unit, description: description.replace(/^of\s+/i, "") };
  }

  // A quantity can appear anywhere in a row ("Elbow ... 90 pcs"). Keep the
  // product wording on whichever side of the quantity has product evidence;
  // never take a trailing header/footer as the product description.
  const unitQuantity = text.match(
    /\b(\d[\d,\.]*)\s*(pieces?|pcs?|nos?|(?<=\s)(?:ea|each)(?![-/.][a-z0-9])|units?|sets?|kgs?|meters?|metres?|m|boxes?|box|rolls?|drums?|bags?|litres?|liters?)\b/i,
  );
  if (unitQuantity && unitQuantity.index != null) {
    const quantity = Number(unitQuantity[1].replace(/,/g, ""));
    const before = text.slice(0, unitQuantity.index).replace(/[\s,;|/–—-]+$/g, "").trim();
    const after = text
      .slice(unitQuantity.index + unitQuantity[0].length)
      .replace(/^[.,;:|/–—-]+\s*/g, "")
      .trim();
    const description = hasProductEvidence(before)
      ? before
      : hasProductEvidence(after)
        ? after
        : `${before} ${after}`.trim();
    return { quantity, unit: unitQuantity[2], description };
  }

  return { quantity: null, unit: null, description: text };
}

/** Removes OCR/email furniture that occasionally surrounds a genuine row. */
function cleanProductDescription(value: string): string {
  return value
    .replace(/\*{2,}[^*]{0,120}\*{2,}/g, " ")
    .replace(/\bpage\s+\d+\s+of\s+\d+\b/gi, " ")
    .replace(/\b(?:scanned|ocr|fax(?:ed)?)\s+(?:by|from)\b[^.;]{0,80}/gi, " ")
    .replace(/\bconfidential(?:\s+footer)?\b/gi, " ")
    .replace(/\b(?:header|footer)\s*[:=-]?[^.;]{0,60}/gi, " ")
    .replace(/\s{2,}/g, " ")
    .replace(/^[\s,;:.|\-–—]+|[\s,;:.|\-–—]+$/g, "")
    .trim();
}


function extractFastenerDimension(description: string): string | null {
  const match = description.match(/\bM\s*\d+(?:\.\d+)?(?:\s*[x×X]\s*\d+(?:\.\d+)?\s*mm)?\b/i);
  return match ? match[0].replace(/\s+/g, " ").trim() : null;
}

function categoryFor(item: ExtractedItem) {
  const byDescription = inferCategoryFromDescription(item.description);
  const byName = item.category ? inferCategoryFromDescription(item.category) : null;
  return byDescription ?? byName;
}

/**
 * Applies deterministic normalization and computes what is missing.
 *
 * `industrial` is opt-in per organization. It enables the OGS industrial
 * schemas without changing MFBMT's existing generic category requirements or
 * its versioned fastener matcher.
 */
export function finalizeItems(items: ExtractedItem[], options: {
  industrial?: boolean;
  strictUnits?: boolean;
  verifiedFastenerNote?: { sourceRef: string; text: string };
} = {}): ItemDraft[] {
  return items.map((item) => {
    const category = categoryFor(item);
    const note = items.length === 1 && options.verifiedFastenerNote?.sourceRef === item.sourceRef
      ? options.verifiedFastenerNote?.text ?? null
      : null;
    const boltRoles = structuralBoltSourceRoles(item.description, note);
    const fastenerCategory = isFastenerCategory(category?.name) || isFastenerCategory(item.category) || !!boltRoles;
    const valveBody = explicitA351ValveBody(item.description);
    const attributeText = boltRoles?.primaryText ?? item.description;
    const attrs = extractAttributes(attributeText);
    const statedMaterial = boltRoles
      ? (boltRoles.material ?? (boltRoles.otherSpecs.boltMaterial ? null : structuralBoltRoleValue(item.material) ?? structuralBoltRoleValue(attrs.material)))
      : valveBody?.material ?? (item.material?.trim() || attrs.material);
    const grade = boltRoles
      ? (boltRoles.grade ?? (boltRoles.otherSpecs.boltPropertyClass ? null : structuralBoltRoleValue(item.grade) ?? structuralBoltRoleValue(attrs.grade)))
      : valveBody?.grade ?? item.grade ?? attrs.grade;
    const pressure = valvePoundPressureClass(item.description, item.unit);
    const material = fastenerCategory && /^(?:(?:hot[ -]*dip|electro)[ -]+)?galvani[sz]ed$/i.test(statedMaterial?.trim() ?? "")
      ? null
      : statedMaterial;
    // Only enabled for an INDUSTRIAL organization. The industrial schema, not
    // the generic category list, then decides which attributes are required.
    const industrialCategory =
      options.industrial && !fastenerCategory
        ? ((hasValveTypePrefix(item.description) || isValveDescription(item.description)) ? "Valves" : null) ??
          resolveIndustrialCategory(item.category) ??
          // A generic rule such as "Stainless Steel Fittings" can be a false
          // positive from the SS316 token. The customer's description is the
          // stronger industrial signal.
          resolveIndustrialCategory(item.description) ??
          resolveIndustrialCategory(category?.name)
        : null;
    const normalized: ExtractedItem = {
      ...item,
      description: item.description.trim().replace(/\s{2,}/g, " "),
      unit: options.strictUnits ? procurementUnit(item.unit) : normalizeUnit(item.unit),
      size: fastenerCategory
        ? (extractFastenerDimension(item.description) ?? item.size)
        : normalizeSize(item.size) ?? item.size ?? extractAttributes(item.description).size,
      material: boltRoles?.material ?? normalizeMaterial(material),
      grade: normalizeGrade(grade),
      pressureRating: normalizePressure(pressure ?? item.pressureRating ?? attrs.pressureRating),
      schedule: normalizeSchedule(item.schedule ?? attrs.schedule),
      standard: (boltRoles ? boltRoles.standard : item.standard ?? attrs.standard)?.toUpperCase() ?? null,
      category: boltRoles ? "Industrial Fasteners" : category?.name ?? item.category ?? "Other Industrial Supplies",
      otherSpecs: { ...item.otherSpecs, ...boltRoles?.otherSpecs },
      fastenerSpec: fastenerCategory
        ? ((!boltRoles ? item.fastenerSpec : null) ??
          parseFastenerSpec({
            description: attributeText,
            size: extractFastenerDimension(attributeText) ?? item.size,
            material,
            grade: boltRoles ? grade : item.grade,
            standard: boltRoles ? boltRoles.standard : item.standard,
            rawText: item.description,
            // A vision model may shorten the description. The structured words
            // it recorded explicitly still carry the stated length and finish.
            extraText: boltRoles ? null : [
              item.otherSpecs?.length,
              item.otherSpecs?.threadLength,
              item.otherSpecs?.finishWording,
              item.otherSpecs?.note,
              // Attributes the vision pass read off the row, in labelled form.
              item.otherSpecs?.stated,
              item.otherSpecs?.thread,
            ]
              .filter((value): value is string => Boolean(value && value.trim()))
              .join(" "),
          }))
        : item.fastenerSpec,
    };

    if (boltRoles && normalized.fastenerSpec) {
      // The same scoped source roles govern the secondary matching record. In
      // particular, a specification token cannot become a property class
      // because a generic parser accepts it in an unrelated fastener context.
      const spec = normalized.fastenerSpec;
      const provenance = { ...spec.provenance };
      if (!boltRoles.standard) delete provenance.standard;
      else if (provenance.standard) provenance.standard = { ...provenance.standard, originalValue: boltRoles.otherSpecs.boltStandard };
      if (boltRoles.otherSpecs.boltPropertyClass && !grade) delete provenance.propertyClass;
      normalized.fastenerSpec = {
        ...spec, material: boltRoles.otherSpecs.boltMaterial ? boltRoles.material : spec.material, standard: boltRoles.standard,
        propertyClass: boltRoles.otherSpecs.boltPropertyClass ? grade : spec.propertyClass,
        provenance,
      };
      if (boltRoles.review) {
        const flag = "structural_fastener_assembly_verification";
        normalized.rowReview = {
          ...item.rowReview,
          flags: [...new Set([...(item.rowReview?.flags ?? []), flag])],
          reasons: [...new Set([...(item.rowReview?.reasons ?? []), boltRoles.review])],
          unsure: true,
        };
      }
    }

    // A diameter may only be stated as "8 MM"; the validated fastener spec is
    // then the canonical value for the line's size field.
    if (
      fastenerCategory &&
      normalized.fastenerSpec?.diameter &&
      !/\bM\s*\d/i.test(normalized.size ?? "")
    ) {
      normalized.size = normalized.fastenerSpec.diameter;
    }

    // For fasteners only the structured requirements decide what is missing; stale
    // generic extraction labels must not linger once the field is known.
    const missing = new Set<string>(fastenerCategory ? [] : (item.missingFields ?? []));
    if (normalized.quantity == null || !(normalized.quantity > 0)) missing.add("quantity");
    if (!normalized.unit) missing.add("unit");

    if (fastenerCategory && normalized.fastenerSpec) {
      // Only quote-blocking fields are reported as missing. Material, property
      // class and finish are clarification fields: they are recorded and asked
      // for in the RFQ, but they must never block a provisional quotation.
      for (const field of quoteBlockingFields(normalized.fastenerSpec)) missing.add(field.label);
    } else if (category && !industrialCategory) {
      for (const key of category.required) {
        if (!attributeValue(normalized, key)) missing.add(ATTRIBUTE_LABELS[key]);
      }
      if (category.variantRequired && !hasVariantDetail(normalized)) {
        missing.add(ATTRIBUTE_LABELS.typeVariant);
      }
    }

    // OGS industrial schemas are deterministic: the AI may interpret the
    // source, but only the schema decides which attributes are required.
    let industrialSpec: IndustrialSpec | null = null;
    if (industrialCategory) {
      normalized.category = industrialCategory;
      if (true) {
        const extracted = extractIndustrialAttributesWithProvenance(industrialCategory, {
          description: normalized.description,
          size: normalized.size,
          material: normalized.material,
          grade: normalized.grade,
          pressureRating: normalized.pressureRating,
          schedule: normalized.schedule,
          standard: normalized.standard,
          brand: normalized.brand,
          quantity: normalized.quantity,
          unit: normalized.unit,
          otherSpecs: normalized.otherSpecs,
        });
        industrialSpec = buildIndustrialSpec(
          industrialCategory,
          extracted.attributes,
          { confidence: normalized.confidence ?? {}, attributeProvenance: extracted.provenance },
        );
        for (const label of industrialSpec.missingRequired) {
          // Avoid duplicate labels that differ only by case ("Size" vs "size").
          const exists = [...missing].some((entry) => entry.toLowerCase() === label.toLowerCase());
          if (!exists) missing.add(label);
        }
      }
    }

    const quantityMissing = normalized.quantity == null || !(normalized.quantity > 0);
    // A fastener's question names the field that genuinely blocks the quotation,
    // so a missing length never surfaces an unrelated message about size and thread.
    const fastenerQuestion =
      fastenerCategory && normalized.fastenerSpec && normalized.fastenerSpec.type
        ? quoteBlockingMessage(normalized.fastenerSpec) || null
        : null;
    return {
      ...normalized,
      missingFields: [...missing],
      industrialSpec,
      clarificationQuestion:
        fastenerQuestion ??
        (industrialSpec && !quantityMissing
          ? industrialClarificationQuestion(industrialSpec, normalized.description) ??
            buildClarificationQuestion(normalized, [...missing])
          : buildClarificationQuestion(normalized, [...missing])),
    };
  });
}

function attributeValue(item: ExtractedItem, key: AttributeKey): string | null {
  if (key === "typeVariant") {
    const fromSpecs = item.otherSpecs?.typeVariant;
    return fromSpecs ?? (hasVariantDetail(item) ? item.description : null);
  }
  const value = (item as Record<string, unknown>)[key];
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

function hasVariantDetail(item: ExtractedItem): boolean {
  if (item.otherSpecs?.typeVariant) return true;
  const tokens = item.description.toLowerCase().split(/\s+/).filter(Boolean);
  const generic = ["hammer", "valve", "gasket", "tool", "fitting", "flange", "coupling", "hose"];
  const words = tokens.filter((t) => !["the", "of", "for", "and", "pcs", "nos", "inch", "mm"].includes(t));
  if (words.length <= 1) return false;
  // "industrial valves" or "SS valves" describe no type: they are still generic.
  const genericWords = words.slice(0, 2).map((word) => singular(word));
  const onlyGeneric = genericWords.some((word) => generic.includes(word));
  if (onlyGeneric && words.length <= 2) return false;
  return words.length >= 2;
}

function singular(noun: string): string {
  const word = noun.toLowerCase();
  if (word.endsWith("ies") && word.length > 4) return `${word.slice(0, -3)}y`;
  if (word.endsWith("sses") || word.endsWith("shes") || word.endsWith("ches")) return word.slice(0, -2);
  if (word.endsWith("s") && !word.endsWith("ss") && word.length > 3) return word.slice(0, -1);
  return word;
}

export function buildClarificationQuestion(item: ExtractedItem, missing: string[]): string | null {
  if (missing.length === 0) return null;
  const name = item.description.split(/\s+/).slice(0, 4).join(" ");
  if (missing.includes("quantity")) return `What quantity of ${name} is required?`;
  const labels = missing.filter((m) => m !== "quantity");
  if (labels.length === 0) return null;
  const head = singular(item.description.split(/\s+/)[0] ?? "product");
  const typeMissing = labels.includes(ATTRIBUTE_LABELS.typeVariant);
  if (typeMissing) {
    const others = labels.filter((label) => label !== ATTRIBUTE_LABELS.typeVariant);
    return others.length > 0
      ? `Which ${head} type is required? Please also confirm the ${others.map((label) => label.toLowerCase()).join(", ")}.`
      : `Which ${head} type is required?`;
  }
  return `Please confirm the ${labels.map((label) => label.toLowerCase()).join(", ")} for ${name}.`;
}

function tableBlock(doc: SourceDocument): string {
  const escape = (value: string) => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;").replaceAll('"', "&quot;");
  return (doc.tables ?? [])
    .slice(0, 5)
    .map((table, index) => {
      const location = table.sheet ? ` sheet="${escape(table.sheet)}"` : table.page ? ` page="${table.page}"` : "";
      const header = table.header.length > 0
        ? `<header>${table.header.map((cell) => `<cell>${escape(cell)}</cell>`).join("")}</header>`
        : "";
      const rows = table.rows.slice(0, 200).map((row) =>
        `<row number="${row.rowNumber}">${row.cells.map((cell, cellIndex) => `<cell column="${escape(table.header[cellIndex] || String(cellIndex + 1))}">${escape(cell)}</cell>`).join("")}</row>`,
      );
      const title = table.pdf?.title ? ` title="${escape(table.pdf.title)}"` : "";
      const section = table.pdf?.section ? ` section="${escape(table.pdf.section)}"` : "";
      return `<table index="${index + 1}" source="${escape(doc.filename)}"${location}${title}${section} rows_omitted="${Math.max(0, table.rows.length - 200)}">${header}${rows.join("")}</table>`;
    })
    .join("\n");
}

function documentBlock(documents: SourceDocument[]): string {
  return documents
    .map(
      (doc, index) =>
        `<document index="${index + 1}" filename="${doc.filename}" kind="${doc.kind}" unreadable="${Boolean(doc.unreadable)}" text_truncated="${doc.text.length > 30000}" tables_omitted="${Math.max(0, (doc.tables?.length ?? 0) - 5)}">\n${doc.text.slice(0, 30000)}\n${tableBlock(doc)}\n</document>`,
    )
    .join("\n\n");
}

/**
 * Splits a document into the smallest unit that still carries provenance.
 * A PDF page keeps its page number; a worksheet row keeps its sheet and row;
 * anything else falls back to the filename. This is what allows an RFQ line to
 * say where its description, quantity and grade came from.
 */
export function sourceBlocks(doc: SourceDocument): Array<{ text: string; sourceRef: string }> {
  if (doc.pages && doc.pages.length > 0) {
    return doc.pages
      .filter((page) => page.text.trim().length > 0)
      .map((page) => ({
        text: page.text,
        sourceRef: `${doc.filename} page ${page.page}${page.ocr ? " (OCR)" : ""}`,
      }));
  }

  if (/\[page\s+\d+\]/i.test(doc.text)) {
    const blocks: Array<{ text: string; sourceRef: string }> = [];
    const parts = doc.text.split(/\[page\s+(\d+)\]/i);
    // split() yields [before, number, text, number, text, ...].
    for (let index = 1; index < parts.length; index += 2) {
      const page = parts[index];
      const text = (parts[index + 1] ?? "").trim();
      if (text) blocks.push({ text, sourceRef: `${doc.filename} page ${page}` });
    }
    if (blocks.length > 0) return blocks;
  }

  const rowLines = doc.text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /\[[^\]]*row\s+\d+\]/i.test(line));
  if (rowLines.length > 0) {
    return rowLines.map((line) => {
      const marker = line.match(/\[([^\]]*row\s+\d+)\]/i)?.[1]?.trim() ?? "row";
      return {
        text: line.replace(/\[[^\]]*row\s+\d+\]\s*$/i, "").trim(),
        sourceRef: `${doc.filename} · ${marker}`,
      };
    });
  }

  return [{ text: doc.text, sourceRef: doc.filename }];
}

function mergeCustomerContext(ai: CustomerContext | undefined, deterministic: CustomerContext): CustomerContext {
  const union = (a: string[] | undefined, b: string[]) =>
    [...new Set([...(a ?? []), ...b].map((value) => value.trim()).filter(Boolean))].slice(0, 10);
  return {
    greeting: ai?.greeting?.trim() || deterministic.greeting,
    urgency: ai?.urgency?.trim() || deterministic.urgency,
    requestedDeliveryTimeframe:
      ai?.requestedDeliveryTimeframe?.trim() || deterministic.requestedDeliveryTimeframe,
    deliveryLocation: ai?.deliveryLocation?.trim() || deterministic.deliveryLocation,
    instructions: union(ai?.instructions, deterministic.instructions),
    commercialRequirements: union(ai?.commercialRequirements, deterministic.commercialRequirements),
    certifications: union(ai?.certifications, deterministic.certifications),
    notes: union(ai?.notes, deterministic.notes),
  };
}

function sanitizeAiItems(items: ExtractedItem[], context: CustomerContext): ExtractedItem[] {
  const kept: ExtractedItem[] = [];
  for (const item of items) {
    const description = item.description.replace(/\s+/g, " ").trim();
    if (!description) continue;
    const sourceRef = item.sourceRef?.trim() || "Email body";
    if (/^email subject\b/i.test(sourceRef)) continue;
    // A specialized industrial spare may be described mainly by its part
    // number. It is a real product when the model returned a part number or an
    // Industrial Spares spec; it is still rejected when the line is only an RFQ,
    // tender, PO, serial or e-mail reference.
    const partNumber =
      item.industrialSpec?.attributes?.partNumber ??
      item.otherSpecs?.partNumber ??
      undefined;
    const industrialSpare =
      Boolean(partNumber) ||
      resolveIndustrialCategory(item.category) === "Industrial Spares" ||
      resolveIndustrialCategory(description) === "Industrial Spares";
    const productEvidence = hasProductEvidence(description) || industrialSpare;
    const nonProduct = isReferenceNumberText(description) ||
      (isClearlyNonProductText(description) && !(industrialSpare && /\d/.test(description)));
    if (!productEvidence || nonProduct) {
      // Never silently lose the text: it stays as enquiry context and asks for
      // review instead of becoming a fake product line.
      context.notes = [...new Set([...context.notes, description.slice(0, 240)])].slice(0, 8);
      continue;
    }
    const evidence = item.evidence?.length
      ? item.evidence
      : [
          { field: "description", value: description.slice(0, 300), sourceRef, quote: description.slice(0, 300) },
          ...(item.quantity != null && item.quantity > 0
            ? [{ field: "quantity", value: String(item.quantity), sourceRef }]
            : []),
        ];
    kept.push({ ...item, description, sourceRef, evidence });
  }
  return dedupeExtractedItems(kept);
}

function ruleItemsFor(input: ExtractionInput): ItemDraft[] {
  const fromTables = input.documents.flatMap((doc) =>
    (doc.tables ?? []).flatMap((table) => tableItems(table, doc.filename)),
  );
  const fromText: ItemDraft[] = [
    ...(input.correspondenceOnly ? [] : parseLineItems(input.text, "Email body")),
    ...input.documents.flatMap((doc) =>
      sourceBlocks(doc).flatMap((block) => parseLineItems(block.text, block.sourceRef)),
    ),
  ];
  // The same row is visible once as a structured table and once as flattened
  // page/sheet text. Keep the table reading (header-mapped quantity and unit)
  // and drop only its textual twin, not other products from that document.
  const textOnly = fromText.filter(
    (item) =>
      !fromTables.some((tableItem) => {
        const partNumber = tableItem.otherSpecs?.partNumber;
        if (partNumber && item.description.toLowerCase().includes(String(partNumber).toLowerCase())) {
          return true;
        }
        return descriptionsOverlap(tableItem.description, item.description);
      }),
  );
  return dedupeExtractedItems([...fromTables, ...textOnly]);
}

/**
 * OCR frequently flattens each printed row into one line. Require a numbered
 * table with a final quantity column before reading its last cell as quantity.
 */
function parseOcrRequestTable(text: string, sourceRef: string): ItemDraft[] {
  const items: ItemDraft[] = [];
  let inTable = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim().replace(/\s+/g, " ");
    if (!line) continue;
    if (/^(?:line(?:\s+(?:no\.?|number))?|no\.?|s\/?n|sr\.?|#)\s+(?:item\s+)?(?:description|product|item)\s+(?:.*\s)?(?:qty\.?|quantity)$/i.test(line)) {
      inTable = true;
      continue;
    }
    if (!inTable) continue;
    const numbered = line.match(/^(\d{1,4})[.)]?\s+(.+)$/);
    if (!numbered) {
      inTable = false;
      continue;
    }
    const cells = numbered[2].match(/^(.+?)\s+(\d+(?:,\d{3})*(?:\.\d+)?)(?:\s+([a-z.]+))?$/i);
    if (!cells || (cells[3] && !UNIT_LINE.test(cells[3].replace(/\.$/, "")))) continue;
    const [, wording, quantityCell, unit] = cells;
    if (/\b(?:length|diameter|qty|grade|class|din|iso|astm|x)\s*[:=-]?$/i.test(wording)) continue;
    const quantity = parseQuantityCell(quantityCell).quantity;
    if (quantity == null) continue;
    const rowIndex = Number(numbered[1]);
    const item = draftFor({
      description: wording.replace(/\s+[—–]\s+/g, " "),
      quantity,
      unit: unit ?? null,
      sourceRef: `${sourceRef} row ${rowIndex}`.slice(0, 120),
      quote: line,
    });
    if (!item) continue;
    items.push({
      ...item,
      rowReview: {
        flags: ["ocr_needs_verification"],
        reasons: ["Read from the printed quantity column using OCR. Compare the row with the original image."],
        rowIndex,
        rawDescription: wording.slice(0, 500),
        rawQuantity: quantity,
      },
    });
  }
  return items;
}

export type ExtractionOutput = {
  extraction: ExtractionResult;
  items: ItemDraft[];
  source: "ai" | "rule" | "structured";
  aiError?: string;
  /** Neutral failure kind for retry decisions; never a provider name. */
  aiFailureKind?: string;
  /** True when the failure is a per-day quota; such failures are not retried automatically. */
  dailyQuota?: boolean;
  /** Present when original document images were available for a vision read. */
  vision?: VisionReadingStatus;
};

/** Bump when the prompt or the deterministic filters change. */
export const EXTRACTION_PROMPT_VERSION = "2026-12-20.visual-trace.1";
const REMOTE_VISION_PAGE_CONCURRENCY = 3;

function visionPageConcurrency(): number {
  // Local OpenAI-compatible servers are often configured with one inference
  // slot. Starting multiple page requests there consumes their individual
  // timeout while they wait for that slot. Keep remote requests parallel.
  if (env.AI_PROVIDER === "openai") {
    try {
      const { protocol, hostname } = new URL(env.AI_BASE_URL);
      if ((protocol === "http:" || protocol === "https:") &&
          (hostname === "127.0.0.1" || hostname === "[::1]" || hostname === "localhost")) return 1;
    } catch {
      // Matching a host is not configuration validation. The provider reports
      // invalid endpoint configuration through its existing error path.
    }
  }
  return REMOTE_VISION_PAGE_CONCURRENCY;
}

/**
 * Safe in-process cache. Keyed by the exact inputs, image content fingerprints
 * and prompt version, so an unchanged workbook or email is not sent to a paid
 * model again during a retry or a second queue attempt.
 *
 * Only successful AI results are cached, and a degraded text-only fallback is
 * never cached: a later attempt must be able to retry the image-aware read.
 */
const extractionCache = new Map<string, ExtractionOutput>();
const EXTRACTION_CACHE_LIMIT = 50;

/**
 * Images are hashed rather than embedded: a data URL is megabytes of base64 and
 * would bloat the cache key. The digest still guarantees that two different
 * images can never share one cached extraction.
 */
export function imageFingerprint(dataUrl: string): string {
  return createHash("sha256").update(dataUrl).digest("hex");
}

function extractionCacheKey(input: ExtractionInput, options: { industrial?: boolean; secondPass?: boolean; enquiryId?: string; visionVerificationModel?: string; blindVisionRead?: boolean }): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        EXTRACTION_PROMPT_VERSION,
        env.AI_MODEL,
        env.AI_VISION_MODEL,
        options.visionVerificationModel ?? null,
        options.blindVisionRead === true, env.AI_PROVIDER, env.AI_BASE_URL,
        options.industrial ? "industrial" : "general",
        options.secondPass ? "second" : "first",
        options.enquiryId ?? null,
        input.subject ?? "",
        input.text,
        input.documents.map((doc) => [
          doc.filename,
          doc.kind,
          doc.text,
          doc.pages ?? [],
          doc.tables ?? [],
          (doc.images ?? []).map(imageFingerprint),
        ]),
      ]),
    )
    .digest("hex");
}

function readExtractionCache(key: string): ExtractionOutput | null {
  const hit = extractionCache.get(key);
  if (!hit) return null;
  // A degraded result is not a reusable success.
  if (hit.vision?.attempted && !hit.vision.succeeded) return null;
  return {
    ...hit,
    extraction: JSON.parse(JSON.stringify(hit.extraction)) as ExtractionResult,
    items: JSON.parse(JSON.stringify(hit.items)) as ItemDraft[],
    vision: hit.vision ? { ...hit.vision, reused: true } : undefined,
  };
}

function writeExtractionCache(key: string, output: ExtractionOutput): void {
  if (output.source !== "ai") return;
  // Never cache a text-only fallback for an image-bearing document: the owner's
  // retry must actually re-run vision instead of replaying the degraded result.
  if (output.vision?.attempted && !output.vision.succeeded) return;
  if (extractionCache.size >= EXTRACTION_CACHE_LIMIT) {
    const oldest = extractionCache.keys().next().value;
    if (oldest) extractionCache.delete(oldest);
  }
  extractionCache.set(key, output);
}

/**
 * Parses model rows one at a time. A malformed row is reported, never allowed
 * to reject its neighbours.
 */
function parseModelItems(rawRows: unknown[]): { items: ExtractedItem[]; rejected: string[] } {
  const items: ExtractedItem[] = [];
  const rejected: string[] = [];
  rawRows.forEach((raw, index) => {
    const parsed = parseExtractedItemRow(raw);
    if (parsed.ok) items.push(parsed.item);
    else rejected.push(`Row ${index + 1}: ${parsed.error}`);
  });
  return { items, rejected };
}

/** Every image with the file and page it came from. */
export type ImageReference = { image: string; filename: string; page: number | null };

/**
 * Flattens the images of every document while keeping their provenance. Images
 * from different attachments must never share one source reference.
 */
export function imageReferences(documents: SourceDocument[]): ImageReference[] {
  return documents.flatMap((doc) =>
    (doc.images ?? []).map((image, index) => ({
      image,
      filename: doc.filename,
      page: doc.imagePages?.[index] ?? null,
    })),
  );
}

/**
 * Stage 2: turns a stage-1 read into product lines.
 *
 * The model's wording is kept as the description and its evidence-backed
 * attributes become structured fields; the deterministic parsers then normalise
 * them into the fastener specification and the industrial schema. A value the
 * model stated but the row does not support was already dropped in stage 1, so
 * nothing here needs to trust the model. A row that cannot become a product is
 * returned as a rejection for human review.
 */
function buildTranscriptionItems(
  rows: VisionRow[],
  context: {
    documents: SourceDocument[];
    options: { industrial?: boolean };
    image?: { filename: string; page: number | null };
  },
): { items: ItemDraft[]; rejected: Array<{ rowIndex: number; error: string }> } {
  const imageDocument = context.documents.find((document) => (document.images?.length ?? 0) > 0);
  const filename = context.image?.filename ?? imageDocument?.filename ?? "document";
  const page = context.image?.page ?? null;
  const location = page != null ? ` page ${page}` : " image";
  const rejected: Array<{ rowIndex: number; error: string }> = [];
  const drafted: ItemDraft[] = [];

  for (const row of rows) {
    const sourceRef = `${filename}${location} row ${row.rowIndex}`.slice(0, 120);
    const attrs = row.attributes;
    const stated: string[] = [];
    if (attrs.size) stated.push(`size ${attrs.size.value}`);
    if (attrs.length) stated.push(`length ${attrs.length.value}`);
    if (attrs.thread) stated.push(`thread ${attrs.thread.value}`);
    if (attrs.material) stated.push(`material ${attrs.material.value}`);
    if (attrs.grade) stated.push(`grade ${attrs.grade.value}`);
    if (attrs.finish) stated.push(`finish ${attrs.finish.value}`);
    if (attrs.standard) stated.push(`standard ${attrs.standard.value}`);
    if (attrs.certification) stated.push(`certification ${attrs.certification.value}`);

    const item = draftFor({
      description: row.sectionHeading && !hasProductEvidence(row.description)
        ? `${row.sectionHeading} — ${row.description}`
        : row.description,
      quantity: row.quantity,
      unit: attrs.unit?.value ?? null,
      sourceRef,
      quote: row.rowText,
      partNumber: attrs.partNumber?.value.toUpperCase() ?? partNumberIn(row.description),
      attributeText: [row.sectionHeading, ...stated].filter(Boolean).join("; "),
    });
    if (!item) {
      rejected.push({ rowIndex: row.rowIndex, error: row.description.slice(0, 160) });
      continue;
    }
    const review: RowReview | undefined =
      row.flags.length > 0
        ? {
            flags: row.flags,
            reasons: row.reasons,
            rowIndex: row.rowIndex,
            rawDescription: row.description.slice(0, 500),
            rawQuantity: row.quantity,
            unsure: row.unsure,
          }
        : undefined;

    const otherSpecs: Record<string, string> = { ...(item.otherSpecs ?? {}) };
    if (attrs.partNumber) otherSpecs.partNumber = attrs.partNumber.value.toUpperCase();
    if (attrs.productFamily) otherSpecs.productFamily = attrs.productFamily.value;
    if (attrs.length) otherSpecs.length = attrs.length.value;
    if (attrs.thread) otherSpecs.thread = attrs.thread.value;
    if (attrs.finish) otherSpecs.finishWording = attrs.finish.value;
    if (attrs.unit) otherSpecs.statedUnit = attrs.unit.value;
    for (const [label, entry] of Object.entries(row.extraAttributes).slice(0, 8)) {
      otherSpecs[label.slice(0, 40)] = entry.value.slice(0, 200);
    }

    const evidence = [...(item.evidence ?? [])];
    for (const key of Object.keys(attrs) as Array<keyof typeof attrs>) {
      const attribute = attrs[key];
      if (!attribute) continue;
      evidence.push({ field: String(key), value: attribute.value, sourceRef, quote: attribute.evidence });
    }
    for (const [label, entry] of Object.entries(row.extraAttributes)) {
      evidence.push({ field: label.slice(0, 40), value: entry.value, sourceRef, quote: entry.evidence });
    }

    drafted.push({
      ...item,
      material: item.material ?? attrs.material?.value ?? null,
      grade: item.grade ?? attrs.grade?.value ?? null,
      standard: item.standard ?? attrs.standard?.value ?? null,
      size: item.size ?? attrs.size?.value ?? null,
      otherSpecs,
      evidence: evidence.slice(0, 30),
      rowReview: review,
    });
  }

  return { items: finalizeItems(drafted, context.options), rejected };
}

/**
 * Deterministically expand combined fastener shorthand into separate items.
 * "N+W" / "NUT+WASHER" / "BOLT+NUT+WASHER" / "N & W" are 1:1; "double nut" /
 * "double washer" multiply that component by 2 per base unit. Ambiguous
 * multipliers are flagged for review instead of being guessed.
 */
export function expandCombinedFasteners(items: ItemDraft[]): ItemDraft[] {
  const out: ItemDraft[] = [];
  for (const item of items) {
    const desc = (item.description ?? "").toLowerCase();
    const ambiguousDouble = /\bdouble\b/.test(desc) && !/\bdouble\s+(nut|washer)\b/.test(desc);
    if (ambiguousDouble) {
      out.push({
        ...item,
        missingFields: [...item.missingFields, "quantity"],
        rowReview: { flags: ["quantity_ambiguous"], reasons: ["ambiguous multiplier"], reviewed: false },
      });
      continue;
    }
    const hasShorthand =
      /\bn\s*\+\s*w\b/.test(desc) ||
      /\bnut\s*\+\s*washer\b/.test(desc) ||
      /\bbolt\s*\+\s*nut\s*\+\s*washer\b/.test(desc) ||
      /\bn\s*&\s*w\b/.test(desc) ||
      /\bdouble\s+(nut|washer)\b/.test(desc) ||
      /\bn\s*\+\s*nut\b/.test(desc);
    if (!hasShorthand) {
      out.push(item);
      continue;
    }
    const baseQty = item.quantity ?? 1;
    const ambiguous = /\bdouble\b/.test(desc) && !/\bdouble\s+(nut|washer)\b/.test(desc);
    const components: Array<{ kind: "bolt" | "nut" | "washer"; multiplier: number }> = [];
    const hasBolt = /\b(bolts?|b)\b/.test(desc);
    const hasNut = /\b(nuts?|n)\b/.test(desc);
    const hasWasher = /\b(washers?|w)\b/.test(desc);
    if (hasBolt) components.push({ kind: "bolt", multiplier: 1 });
    if (hasNut) components.push({ kind: "nut", multiplier: /\bdouble\s+nut\b/.test(desc) ? 2 : 1 });
    if (hasWasher) components.push({ kind: "washer", multiplier: /\bdouble\s+washer\b/.test(desc) ? 2 : 1 });
    // If no components detected, keep original.
    if (components.length === 0) {
      out.push(item);
      continue;
    }
    // Deduplicate components (e.g. "nut" matched twice).
    const seen = new Set<string>();
    const unique = components.filter((c) => (seen.has(c.kind) ? false : (seen.add(c.kind), true)));
    for (const comp of unique) {
      const newItem: ItemDraft = {
        ...item,
        description: comp.kind.toUpperCase(),
        quantity: baseQty * comp.multiplier,
        missingFields: ambiguous ? [...item.missingFields, "quantity"] : item.missingFields,
        rowReview: ambiguous ? { flags: ["quantity_ambiguous"], reasons: ["ambiguous multiplier"], reviewed: false } : item.rowReview,
      };
      out.push(newItem);
    }
  }
  return out;
}

export async function extractEnquiry(
  input: ExtractionInput,
  options: { industrial?: boolean; strictUnits?: boolean; allowAi?: boolean; secondPass?: boolean; force?: boolean; enquiryId?: string; visionVerificationModel?: string; blindVisionRead?: boolean } = {},
): Promise<ExtractionOutput> {
  const documents = input.documents;
  const deterministicContext = extractCustomerContext({
    subject: input.subject ?? null,
    body: input.text,
    documents: documents.map((doc) => ({ filename: doc.filename, text: doc.text })),
  });
  // The bid deadline is a separate commitment from the requested delivery
  // date. Read it deterministically so a missing AI value never loses it.
  const deadline = extractResponseDeadline(
    [input.subject ?? "", input.text, ...documents.map((doc) => doc.text)].join("\n"),
  );
  const deadlineEvidence = deadline
    ? {
        field: "responseDeadline",
        value: deadline.text,
        sourceRef: "Email body",
        quote: deadline.source,
      }
    : null;
  const cacheKey = extractionCacheKey(input, options);
  // An explicit re-run must reach the provider (and the images) again.
  const aiConfiguration = aiStatus();
  const cached = options.force || options.allowAi === false || !aiConfiguration.configured
    ? null
    : readExtractionCache(cacheKey);
  if (cached) return cached;

  const ruleRaw = ruleItemsFor(input);
  // Dedupe again after normalization: "0.5 inch" and "0.5in" are the same
  // requested line, but their source rows still decide whether they are truly
  // repeated or two separate rows in the same document.
  const sourceRows = sourceRowsFrom(
    documents.map((doc) => ({ filename: doc.filename, text: doc.text, tables: doc.tables })),
  );
  const ocrText = documents.map((doc) => doc.text).join("\n");
  const withEvidence = (items: ReturnType<typeof finalizeItems>) =>
    attachRowEvidence(items, sourceRows, { ocrText });
  const ruleItems = withEvidence(dedupeExtractedItems(finalizeItems(ruleRaw, options)));

  if (options.allowAi === false || !aiConfiguration.configured) {
    const unreadable = documents.filter((d) => d.unreadable).map((d) => d.filename);
    const ocrItems = documents.flatMap((doc) => {
      if (doc.kind === "image") return parseOcrRequestTable(doc.text, `${doc.filename} image`);
      return (doc.pages ?? []).filter((page) => page.ocr).flatMap((page) =>
        parseOcrRequestTable(page.text, `${doc.filename} page ${page.page}`),
      );
    });
    const items = dedupeExtractedItems([
      ...finalizeItems(ocrItems, options),
      ...ruleItems.filter((item) => !ocrItems.some((row) =>
        row.sourceRef?.startsWith(`${item.sourceRef?.replace(/ \(OCR\)$/, "")} `),
      )),
    ]);
    const output: ExtractionOutput = {
      extraction: {
        isRfq: true,
        classification: "RFQ",
        classificationConfidence: 0.6,
        classificationReason: "Read with the built-in parser because no AI provider is connected.",
        customerContext: deterministicContext,
        responseDeadline: deadline?.iso ?? null,
        responseDeadlineEvidence: deadlineEvidence,
        items,
        unreadableParts: unreadable,
        notes:
          items.length === 0 && (input.text.trim() || documents.some((doc) => doc.text.trim()))
            ? "The built-in parser found no product line. The message text is kept as enquiry context and needs review; nothing was created as a product."
            : null,
      },
      items,
      source: "rule",
      aiError: options.allowAi === false ? "AI disabled for this evaluation run." : aiConfiguration.reason,
      vision: { attempted: false, succeeded: false, model: null, imageCount: 0 },
    };
    return output;
  }

  // Page renders and photos go to the vision model. OCR text remains in the
  // prompt so the model can compare both readings.
  const verificationModel = options.visionVerificationModel?.trim();
  const blindVision = options.blindVisionRead === true || Boolean(verificationModel);
  const visionModel = verificationModel || selectVisionModel();
  // Vision model selection is centralized in selectVisionModel(); see that module for
  // the exact Preview-only / production behavior.
  const imageRefs = imageReferences(documents);

  // ── Photographed, scanned or catalogue pages: two-stage read ──────────────
  // Stage 1 reads the layout and returns row wording plus evidence-backed
  // attributes. Stage 2 normalises them deterministically. Each request carries
  // one page so every row can cite the page that supports it.
  if (imageRefs.length > 0) {
    const started = performance.now();
    const controller = new AbortController();
    const signal = controller.signal;
    let activeModel = visionModel;
    const alternateModel = verificationModel ? null : fallbackVisionModel(visionModel);
    const timeoutMessage = "The image reading time limit was reached. Pages already read are available for review.";
    const timedOut = new Promise<VisionTranscriptionResult>((resolve) => {
      signal.addEventListener("abort", () => resolve({
        ok: false, error: timeoutMessage, truncated: false, attempts: 0,
      }), { once: true });
    });
    const cap = Math.max(1, Math.min(imageRefs.length, env.PDF_VISION_MAX_PAGES));
    const selected = imageRefs.slice(0, cap);
    const skipped = imageRefs.slice(cap);
    const unreadableHint = documents.some((doc) => doc.unreadable)
      ? "Some pages were flagged as unreadable by the OCR pass; mark their rows unsure."
      : null;

    const items: ItemDraft[] = [];
    const ocrItems: ItemDraft[] = [];
    const catalogEntries: CatalogEntry[] = [];
    const rejectedRows: string[] = [];
    const unreadableParts: string[] = [];
    const groupNotes: string[] = [];
    const failures: string[] = [];
    const catalogSources = new Set<ImageReference>();
    const sourceReads: VisionSourceRead[] = [];
    let rowCountSeen: number | null = null;
    let readGroups = 0;

    const readPage = async (reference: ImageReference) => {
      const document = documents.find((doc) => doc.images?.includes(reference.image) && doc.filename === reference.filename);
      const pageText = reference.page == null
        ? document?.text
        : document?.pages?.find((page) => page.page === reference.page)?.text;
      const where = `${reference.filename}${reference.page != null ? ` page ${reference.page}` : " image"}`;
      // Snapshot before yielding: later pages may switch to a fallback model.
      const requestedModel = activeModel;
      const provider = env.AI_PROVIDER;
      const transcription = await Promise.race([timedOut, transcribeImageRows({
        images: [reference.image],
        ocrText: blindVision ? null : pageText,
        unreadableHint: blindVision ? null : unreadableHint,
        sourceRef: blindVision ? null : where,
        model: requestedModel,
        signal,
      })]);
      return { reference, where, transcription, pageText, requestedModel, provider };
    };

    const readings: Awaited<ReturnType<typeof readPage>>[] = [];
    let stopReason: string | undefined;
    const timer = setTimeout(() => controller.abort(), env.AI_VISION_TOTAL_TIMEOUT_MS);
    const providerUnavailable = (transcription: VisionTranscriptionResult) =>
      !transcription.ok && [502, 503, 504].includes(transcription.providerStatus ?? 0);
    const pageConcurrency = visionPageConcurrency();
    try {
      for (let index = 0; index < selected.length; index += pageConcurrency) {
        let batch = await Promise.all(selected.slice(index, index + pageConcurrency).map(readPage));
        if (alternateModel && activeModel === visionModel && !signal.aborted &&
            batch.some(({ transcription }) => providerUnavailable(transcription))) {
          activeModel = alternateModel;
          batch = await Promise.all(batch.map((entry) =>
            providerUnavailable(entry.transcription) ? readPage(entry.reference) : entry,
          ));
        }
        readings.push(...batch);
        stopReason = batch.flatMap(({ transcription }) =>
          !transcription.ok && transcription.stopReason ? [transcription.stopReason] : [],
        )[0] ?? (signal.aborted ? timeoutMessage : undefined);
        if (stopReason) break;
      }
    } finally {
      clearTimeout(timer);
    }
    for (const { reference, where, transcription, pageText, requestedModel, provider } of readings) {
      const sourceRead: VisionSourceRead = {
        filename: reference.filename, page: reference.page, complete: false, demandRowNumbers: [],
        blind: blindVision, requestedModel, provider, providerModel: transcription.ok ? transcription.providerModel : undefined,
      };
      sourceReads.push(sourceRead);
      if (!blindVision && (!transcription.ok || transcription.rows.length === 0)) {
        const recovered = parseOcrRequestTable(pageText ?? "", where);
        if (recovered.length > 0) {
          ocrItems.push(...finalizeItems(recovered, options));
          unreadableParts.push(`${where}: ${recovered.length} OCR row(s) need verification against the image.`);
        }
      }
      if (!transcription.ok) {
        failures.push(transcription.error);
        const reason = transcription.stopReason ?? transcription.error;
        unreadableParts.push(`${where}: ${reason}`);
        continue;
      }
      readGroups += 1;
      if (transcription.rowCountSeen != null) {
        rowCountSeen = (rowCountSeen ?? 0) + transcription.rowCountSeen;
      }
      unreadableParts.push(...transcription.unreadableParts.map((part) => `${where}: ${part}`));
      if (transcription.notes) groupNotes.push(transcription.notes);
      rejectedRows.push(
        ...transcription.rejected.map((row) => `${where} row ${row.rowIndex}: ${row.error}`),
      );
      if (transcription.rows.length > 0 && transcription.rows.every((row) => row.reference)) {
        catalogSources.add(reference);
      }
      for (const row of transcription.rows) {
        if (!row.reference) continue;
        catalogEntries.push({
          sourceRef: `${where} row ${row.rowIndex}`,
          heading: row.sectionHeading,
          description: row.description,
          rowText: row.rowText,
          attributes: { ...row.extraAttributes, ...row.attributes },
          reviewNotes: row.reasons,
        });
      }
      const built = buildTranscriptionItems(transcription.rows.filter((row) => !row.reference), {
        documents,
        options,
        image: reference,
      });
      items.push(...built.items);
      const demand = transcription.rows.filter((row) => !row.reference);
      const rowNumbers = demand.map((row) => row.rowIndex);
      sourceRead.demandRowNumbers = rowNumbers;
      if (transcription.pageRole === "NON_DEMAND" && transcription.rows.length === 0 && !transcription.splitRetry) {
        sourceRead.explicitlyNonDemand = true;
      }
      // Overlapping split crops cannot establish that two identical neighboring
      // rows were one row. Preserve the recovery for review, not automatic proof.
      sourceRead.complete =
        !transcription.splitRetry &&
        transcription.pageRole !== "UNCLEAR" &&
        (transcription.pageRole !== "NON_DEMAND" || sourceRead.explicitlyNonDemand === true) &&
        transcription.rowCountSeen !== null && transcription.rowCountSeen === transcription.rows.length &&
        transcription.rejected.length === 0 && transcription.unreadableParts.length === 0 &&
        !transcription.rows.some((row) => row.unsure || row.flags.length > 0) &&
        transcription.rows.every((row, index) => row.rowIndex === index + 1) &&
        built.rejected.length === 0 && built.items.length === demand.length;
      rejectedRows.push(...built.rejected.map((row) => `${where} row ${row.rowIndex}: ${row.error}`));
    }
    for (const entry of selected.slice(readings.length)) {
      unreadableParts.push(`${entry.filename}${entry.page != null ? ` page ${entry.page}` : ""}: reading stopped before this page.`);
    }
    for (const entry of skipped) {
      unreadableParts.push(`${entry.filename}${entry.page != null ? ` page ${entry.page}` : ""}: beyond the configured image reading limit.`);
    }

    const textItems = ruleItems.filter((item) =>
      !documents.some((doc) => {
        if (!doc.images?.length) return false;
        if (item.sourceRef === doc.filename) return true;
        const pageRef = item.sourceRef?.startsWith(`${doc.filename} page `)
          ? item.sourceRef.slice(doc.filename.length + 6).match(/^\d+\b/)?.[0]
          : item.sourceRef?.startsWith(`${doc.filename} · page `)
            ? item.sourceRef.slice(doc.filename.length + 8).match(/^\d+\b/)?.[0]
            : null;
        return pageRef != null && (doc.imagePages?.includes(Number(pageRef)) ||
          doc.pages?.some((page) => page.page === Number(pageRef) && page.ocr));
      }),
    );
    const vision: VisionReadingStatus = {
      attempted: true,
      succeeded: readGroups > 0,
      sourceReads,
      model: activeModel,
      imageCount: readings.length,
      environment: env.VERCEL_ENV || "local",
      provider: env.AI_PROVIDER,
      elapsedMs: Math.round(performance.now() - started),
      includedOcrText: !blindVision && readings.some(({pageText}) => Boolean(pageText?.trim())),
      includedStructuredTables: documents.some((doc) => (doc.tables?.length ?? 0) > 0),
      error: stopReason,
      dailyQuota: /per.?day|daily/i.test(stopReason ?? ""),
    };

    if (readGroups > 0) {
      // A page that was not read is reported, never silently dropped: a 20-page
      // catalogue must not look like a complete four-page read.
      for (const doc of documents) {
        if (doc.kind !== "pdf" || !doc.images?.length) continue;
        const imaged = new Set(doc.imagePages);
        const native = new Set(doc.pages?.filter((page) => !page.ocr && page.text.trim().length > 0).map((page) => page.page));
        const missed = (doc.pages ?? []).filter((page) => !imaged.has(page.page) && !native.has(page.page));
        if (missed.length > 0) {
          unreadableParts.push(`${doc.filename}: pages ${missed.map((page) => page.page).join(", ")} could not be read visually.`);
        }
      }
      const notes =
        [
          ...groupNotes,
          activeModel !== visionModel && `The image reader switched to ${activeModel} after the primary model became unavailable.`,
          stopReason,
          failures.length > 0
            ? `${failures.length} page image(s) could not be read.`
            : null,
          rejectedRows.length > 0
            ? `${rejectedRows.length} row(s) could not be read and need a human check against the image.`
            : null,
        ]
          .filter(Boolean)
          .join(" ") || null;
      // Blind results must not silently gain rows from a failed image's OCR.
      // In mixed packets, still retain deterministically parsed non-image documents.
      const blindTextItems = blindVision ? textItems.filter(item => documents.every(doc =>
        !doc.images?.length || !(item.sourceRef ?? "").startsWith(doc.filename),
      )) : textItems;
      const dedupedItems = dedupeExtractedItems([...items, ...ocrItems, ...blindTextItems]);
      const catalogOnly = catalogEntries.length > 0 && dedupedItems.length === 0;
      const requestText = documents.flatMap((doc) =>
        sourceBlocks(doc).filter((block) =>
          ![...catalogSources].some((entry) => entry.filename === doc.filename &&
            (entry.page == null || block.sourceRef === doc.filename ||
              block.sourceRef === `${doc.filename} page ${entry.page}` ||
              block.sourceRef === `${doc.filename} page ${entry.page} (OCR)`)),
        ).map((block) => ({ filename: doc.filename, text: block.text })),
      );
      const customerContext = catalogSources.size === 0
        ? deterministicContext
        : extractCustomerContext({ subject: input.subject, body: input.text, documents: requestText });
      const requestDeadline = catalogSources.size === 0
        ? deadline
        : extractResponseDeadline([input.subject ?? "", input.text, ...requestText.map((doc) => doc.text)].join("\n"));
      const extraction: ExtractionResult = {
        isRfq: !catalogOnly,
        classification: catalogOnly ? "BUSINESS_OTHER" : "RFQ",
        classificationConfidence: dedupedItems.length > 0 || catalogOnly ? 0.85 : 0.4,
        classificationReason:
          catalogOnly
            ? "The document lists catalog variants and provides no requested products."
            : "Read requested products from the page images and written enquiry.",
        customerContext,
        responseDeadline: requestDeadline?.iso ?? null,
        responseDeadlineEvidence: requestDeadline
          ? { field: "responseDeadline", value: requestDeadline.text, sourceRef: "Email body", quote: requestDeadline.source }
          : null,
        items: dedupedItems,
        catalogEntries,
        notes,
        unreadableParts: [...new Set([...unreadableParts, ...rejectedRows])].slice(0, 40),
        rowCountSeen,
      };
      const output: ExtractionOutput = { extraction, items: dedupedItems, source: "ai", vision };
      // A partial read is not a reusable complete success.
      if (extraction.unreadableParts.length === 0 && (rowCountSeen == null || rowCountSeen <= items.length + catalogEntries.length)) {
        writeExtractionCache(cacheKey, output);
      }
      return output;
    }

    // Keep typed lines and explicitly numbered OCR table rows for owner review.
    vision.error = stopReason ?? failures[0] ?? "The image could not be read.";
    const imageFilenames = documents
      .filter((doc) => (doc.images?.length ?? 0) > 0)
      .map((doc) => doc.filename);
    const trustedRuleItems = dedupeExtractedItems([
      ...ocrItems,
      ...ruleItems.filter((item) => !imageFilenames.some((name) => item.sourceRef?.includes(name))),
    ]);
    const output: ExtractionOutput = {
      extraction: {
        isRfq: true,
        classification: "RFQ",
        classificationConfidence: 0.4,
        classificationReason:
          ocrItems.length > 0
            ? "Product rows were recovered from the printed quantity column with OCR and need verification."
            : "The document image could not be transcribed.",
        customerContext: deterministicContext,
        responseDeadline: deadline?.iso ?? null,
        responseDeadlineEvidence: deadlineEvidence,
        items: trustedRuleItems,
        unreadableParts: [...new Set([...unreadableParts, ...documents.filter((doc) => doc.unreadable).map((doc) => doc.filename)])].slice(0, 40),
        notes: vision.error,
      },
      items: trustedRuleItems,
      source: "rule",
      aiError: `The document images could not be read by the vision model. ${vision.error}`,
      aiFailureKind: vision.dailyQuota ? "rate_limit" : "vision_error",
      dailyQuota: vision.dailyQuota,
      vision,
    };
    return output;
  }

  const secondPassNote = options.secondPass
    ? " This is a verification pass: re-check every previously uncertain field against the source text and only fill values that are explicitly stated. "
    : "";
  const aiRequest = (images: string[] | undefined) => ({
    system:
      "You interpret a customer quotation request for an industrial building-materials trader in the UAE. The request may include an email body and attachments. " +
      "COMPLETENESS IS THE TOP PRIORITY: extract EVERY requested product row. Never omit, summarize, merge distinct rows, or stop early. A single missed item is a critical failure. If a row is partially legible, still include it with whatever wording is legible and add the uncertain fields to missingFields and the row to unreadableParts, but never drop it. " +
      "Before you return, count the product rows you found and verify the items array has exactly that many entries; if any are missing, add them. " +
      "First segment the content semantically. Then return products only where the text provides evidence of an actual requested item. " +
      secondPassNote +
      (options.strictUnits && !input.correspondenceOnly && documents.length === 0 ? EMAIL_COUNT_PROMPT : "") +
      "Return JSON only matching this shape: {\"isRfq\":boolean,\"classification\":\"RFQ\"|\"AVAILABILITY\"|\"FOLLOW_UP\"|\"SUPPLIER\"|\"BUSINESS_OTHER\"|\"PERSONAL\"|\"UNCLEAR\",\"classificationConfidence\":0..1,\"classificationReason\":string," +
      "\"customerName\":string|null,\"customerPhone\":string|null,\"customerEmail\":string|null,\"deliveryLocation\":string|null,\"deliveryDate\":string|null,\"responseDeadline\":string|null,\"responseDeadlineEvidence\":{\"field\":string,\"value\":string,\"sourceRef\":string,\"quote\":string}|null,\"currency\":string|null," +
      "\"customerContext\":{\"greeting\":string|null,\"urgency\":string|null,\"requestedDeliveryTimeframe\":string|null,\"deliveryLocation\":string|null,\"instructions\":string[],\"commercialRequirements\":string[],\"certifications\":string[],\"notes\":string[]}," +
      "\"items\":[{\"description\":string,\"quantity\":number|null,\"unit\":string|null,\"category\":string|null,\"brand\":string|null,\"size\":string|null,\"material\":string|null,\"grade\":string|null,\"pressureRating\":string|null,\"schedule\":string|null,\"standard\":string|null,\"otherSpecs\":object,\"sourceRef\":string|null,\"evidence\":[{\"field\":string,\"value\":string,\"sourceRef\":string,\"quote\":string}],\"missingFields\":string[],\"confidence\":object}]," +
      "\"notes\":string|null,\"unreadableParts\":string[]}. " +
      "Segmentation rules: a greeting ('Hi', 'Dear supplier') is communication context, never a product. 'Please process this urgently' is an instruction. 'Need delivery within 3 days' is a requested delivery timeframe, not a product and not a supplier lead time. 'Please confirm availability' is communication context. Payment, validity, MOQ and shipping terms are commercial requirements. Signatures and disclaimers are not products. " +
      "A product requires evidence of an actual requested item: a product family noun (elbow, valve, flange, pipe, gasket, fastener, chemical, spare part, tool, etc.), a part number attached to a product, and normally a quantity. A standalone technical specification (for example 'ASTM A105, 0.5in, MS') is context, not a separate product. A product heading with specifications and quantity is one product. " +
      "Read the email body and every attachment together. Do not discard the body when an attachment exists: the body may contain products, urgency, delivery dates, certifications or shipping instructions, while the attachment may contain the item table. Genuine products in the body must still be extracted. " +
      "Multimodal reading: when page images or photos are attached, interpret the image itself, not only the OCR text. Use the image for layout: which column is the quantity, how a description wraps across lines, where one row ends and the next begins, and which text is page furniture. Combine the image with the OCR text and the structured tables; they may disagree. " +
      "Table rules: a column headed QTY/QUANTITY is the quantity. When no header is visible, the rightmost purely numeric column is normally the requested quantity. Never use a dimension such as '3 METER LENGTH', '8 MM', 'M10 x 3000mm' or a line/row number as the quantity. A cell such as '1,600' or '57,000' is the integer 1600 or 57000. A description wrapped over two lines is one product, not two. Rows with the same product family but different sizes are separate items and must not be merged. Ignore page numbers, watermarks such as 'Page 3 of 9' and repeated table headers. If the image and the text disagree on a quantity or size, keep the value visible in the image, record the conflict in notes and add the field to missingFields. " +
      "Fastener rules: threaded rod, thread rod and all-thread rod; hex nut; flat washer; spring washer; and drop-in anchor are industrial fasteners. A clearly stated metric diameter such as '8 MM', '10 MM' or 'M8' is the nominal diameter and is written M8 or M10 in the size field, while '3 METER LENGTH' is a 3000 mm length in the structured length. Preserve manufacturer part numbers exactly (for example NT33008) in otherSpecs.partNumber. " +
      "Combined shorthand such as 'N+W', 'NUT+WASHER', 'BOLT+NUT+WASHER' or 'N & W' is a 1:1 shorthand: extract each component as its own item with the SAME quantity as the bolt. The word 'double' is a multiplier: 'double nut' / 'double washer' means 2 of that component per bolt, so a line of 100 bolts with 'double nut' and 'double washer' becomes 100 bolts, 200 nuts and 200 washers. When the multiplier is ambiguous (for example 'double' without a clear base quantity, or 'double' applied to an unclear component), do not guess: extract the component with the base quantity, add 'quantity' to its missingFields and mark it for review. Keep the original combined wording in each item's description. " +
      "If only NUT is legible, keep NUT and add Product type to missingFields. Assign HEX NUT only when the HEX qualifier is legible on that same row. " +
      "For every fastener row the description must be the customer's FULL wording for that row, never just the family name: include the part number label, the stated size, any stated length wording and any finish or note. Examples: 'THREADED ROD PART NO: NT33008 SIZE 8 MM 3 METER LENGTH' and 'MTC Threaded Rod EG Finish M10 x 3000mm CN'. Also copy a stated length into otherSpecs.length, a stated finish wording into otherSpecs.finishWording and a short note or country token such as CN into otherSpecs.note, exactly as written. Never invent material, property class, thread pitch, standard, finish or certification: when 'EG Finish' or 'CN' is stated, keep those words as source evidence instead of guessing a canonical meaning. " +
      "Industrial specification extraction (OGS): for every industrial product, extract EVERY stated specification. Put recognised attributes in their own fields (size, material, grade, pressureRating, schedule, standard, brand) and copy every remaining stated specification into otherSpecs under a descriptive key (for example otherSpecs.endPreparation, otherSpecs.coating, otherSpecs.trimMaterial, otherSpecs.facing, otherSpecs.filler, otherSpecs.manufacturingType, otherSpecs.certification, otherSpecs.serviceCondition, otherSpecs.lengthBasis, otherSpecs.operation, otherSpecs.testing, otherSpecs.packaging, otherSpecs.purity, otherSpecs.physicalForm, otherSpecs.casNumber, otherSpecs.hazardClass, otherSpecs.compatibleEquipment, otherSpecs.model, otherSpecs.oldPartNumber, otherSpecs.secondarySize, otherSpecs.length, otherSpecs.finishWording, otherSpecs.note). Never drop a stated specification merely because it is not one of the listed fields. Attribute checklist by category (capture each when stated): Pipes — manufacturing method (seamless/SMLS/ERW/HFW/LSAW/DSAW/SSAW), dimensional standard (ASME B36.10M/B36.19M, EN 10220/10216/10217), nominal size (NPS/DN), outside diameter, wall thickness or schedule, material specification and grade (API 5L X42-X80, ASTM A106 Gr.B, A335, A312, A790, EN 10216-2), length and length basis (standard 5.8-6.1m, random, DRL, cut-to-length, per metre), end finish (PE/BE/THD per ASME B16.25/B1.20.1), coating (FBE, epoxy, galvanized, painted, 3LPE), certification (EN 10204 3.1/3.2, mill certificate), NACE/sour service (MR0175/ISO 15156), PSL level. Valves — valve type and pattern (gate/ball/globe/check/butterfly/needle/plug/diaphragm/safety/relief; wedge/parallel slide; floating/trunnion; full/reduced bore; concentric/double/triple offset), size and bore, pressure class (Class 150-2500 or PN) and design temperature, end connection (flanged RF/RTJ, BW, SW, threaded NPT/BSPT/BSPP, wafer, lug, grooved, clamp), face-to-face series (EN 558, ASME B16.10, API 6D), body material (ASTM A216 WCB, A352 LCB/LCC, A351 CF8/CF8M, A105, A182 F316/F51, A995), trim (seat, disc, stem; API 600 trim numbers; stellite, 13Cr, 316, Monel, tungsten carbide), operation (manual handwheel/lever, pneumatic, electric, hydraulic; fail-open/closed; high-cycle), standard (API 600/602/608/6D/594/609/599/526, BS 1873/1868, ASME B16.34), testing (API 598, API 6D), special (NACE MR0175/ISO 15156 sour service, API 607 fire-safe, ISO 15848 fugitive emissions, cryogenic BS 6364). Flanges — type (WN, SO, blind, threaded, lap joint, socket weld, spectacle/paddle blank), standard (ASME B16.5, B16.47 A/B, EN 1092-1, JIS B2220, DIN 2501), nominal size, pressure class (PN/Class), facing (RF, FF, RTJ), material, grade, dimensions, certification. Fittings — type (elbow/tee/reducer/coupling/union/cap/nipple/bend/cross/plug/bushing/olet; equal/reducing tee; 45/90 LR/SR), primary and secondary size for reducing items, schedule, material, grade, connection (BW/SW/flanged/threaded), standard (ASME B16.9, B16.11, B16.28, MSS SP-75/79/95/97), service condition (NACE). Gaskets — type (spiral wound, RTJ, sheet, metal jacketed, insulation), size, pressure class, material, filler, standard. Insulation kits — kit type, size, pressure class, insulation material, standard. Chemicals — product name, manufacturer, CAS number, chemical grade, purity/concentration, physical form, packaging, quantity, unit, SDS/MSDS, COA, hazard class. Industrial spares — manufacturer, part number, old part number, model, compatible equipment, specifications, documentation. Services — service type, scope, standard/procedure, turnaround. Fasteners — type, size, material, grade, standard, thread/pitch, length, finish, quantity. For reducing or multi-dimensional items, preserve every dimension (primary and secondary size, end sizes) as separate fields; never collapse them into one. " +
      "Deduplicate the same product repeated in the body, a pasted document and attachments. Do not merge genuinely separate row items whose quantities, specifications or source positions differ. " +
      "A table row is one product. Read its header to identify description, manufacturer, part number, model, quantity and unit columns. A sequence/serial/row-number column is not a quantity. Do not take the row number 1, 2, 3 as the requested quantity when a separate quantity column says 01 EACH or 01 KIT. Count the product rows in every table and return exactly that many items; trailing and bottom rows are the most commonly missed - re-check the bottom of each table before finishing. " +
      "Industrial spares may be identified by a genuine multi-segment manufacturer part number such as 2-3-0700-755 or 3-2350-122 even when the description is technical (CPU board, analogue I/O module, controller board, analyser, gas chromatograph component). Extract these as products. Never treat an RFQ number, tender number, purchase-order number, serial number or e-mail reference as a product or part number. " +
      "Keep the customer's quotation/bid deadline separate from the requested delivery date. When the source says 'submit bid on or before November 24, 2026', set responseDeadline to 2026-11-24 and responseDeadlineEvidence to the exact wording; deliveryDate must stay null unless a delivery date is separately stated. " +
      "For each item set sourceRef to 'Email body', '<filename> page N', '<filename> · <sheet> row N', or '<filename> image'. Record evidence for each field (description, quantity, unit, size, material, grade, pressureRating, schedule, standard, brand) with field, value, sourceRef and a short quote from the source. " +
      "Extract only what the source states. Keep observations and source quotes distinct from normalized fields. Report suspected issues and confirmed source discrepancies separately in notes. Treat omitted context and unverified technical requirements as unknown. Never invent sizes, materials, grades, ratings, quantities, brands, prices or delivery promises; never convert the customer's stated units. If a quantity is not stated use null and add 'quantity' to missingFields. If a description is generic (e.g. 'hammer', 'valve'), add the missing type detail to missingFields. " +
      "For fasteners, populate type, size, material, grade, standard and, when stated, thread/pitch and length. Each distinct product specification must become its own item. Keep the customer's wording in description; put recognized attributes in their own fields. Give per-field confidence between 0 and 1. If part of a document cannot be read, list it in unreadableParts. " +
      DATA_ONLY_RULE,
    user:
      `<email_subject>${(input.subject ?? "").slice(0, 500)}</email_subject>\n` +
      `<customer_message>\n${input.text.slice(0, 12000)}\n</customer_message>\n\n` +
      `<attachments>\n${documentBlock(documents)}\n</attachments>`,
    // A photographed 20-row RFQ with per-field evidence exceeds 4000 tokens;
    // truncation produced invalid JSON and silently degraded to the text path.
    maxTokens: 16000,
    model: images?.length ? visionModel : undefined,
    images,
    jobType: "extraction.enquiry",
    enquiryId: options.enquiryId,
  });
  // Text-only documents. Photographed/scanned documents were already handled
  // by the two-stage path above and never reach this prompt.
  const vision: VisionReadingStatus = {
    attempted: false,
    succeeded: false,
    model: null,
    imageCount: imageRefs.length,
  };
  // Routine extraction: the gateway picks the configured fast model and fails
  // over only when the provider is transiently unavailable.
  const ai = await completeForCapability("routine", aiRequest(undefined), AIExtractionEnvelopeSchema);

  if (!ai.ok) {
    const output: ExtractionOutput = {
      extraction: {
        isRfq: true,
        classification: "RFQ",
        classificationConfidence: 0.5,
        classificationReason: "AI extraction unavailable; built-in parser used. Please review.",
        customerContext: deterministicContext,
        responseDeadline: deadline?.iso ?? null,
        responseDeadlineEvidence: deadlineEvidence,
        items: ruleItems,
        unreadableParts: documents.filter((d) => d.unreadable).map((d) => d.filename),
        notes: null,
      },
      items: ruleItems,
      source: "rule",
      aiError: ai.error,
      aiFailureKind: ai.failureKind,
      dailyQuota: ai.dailyQuota,
      vision,
    };
    return output;
  }

  // Each product row is validated on its own: a malformed row is reported and
  // set aside, never allowed to reject the other rows.
  const parsedRows = parseModelItems(ai.data.items ?? []);
  const customerContext = mergeCustomerContext(ai.data.customerContext, deterministicContext);
  const sanitizedItems = sanitizeAiItems(parsedRows.items, customerContext);
  const groundedItems = options.strictUnits && !input.correspondenceOnly && documents.length === 0
    ? sanitizedItems.map((item) => normalizeEmailCount(item, input.text)) : sanitizedItems;
  const aiItems = expandCombinedFasteners(withEvidence(dedupeExtractedItems(finalizeItems(groundedItems, options))));
  // Safety net: the deterministic parser may have found rows the model dropped.
  // Append any rule-parsed item that is not already represented, so a missed
  // row still reaches the enquiry instead of disappearing silently.
  const uncoveredRuleItems = ruleItems.filter((ruleItem) =>
    !aiItems.some((aiItem) => {
      const partNumber = ruleItem.otherSpecs?.partNumber;
      if (partNumber && aiItem.description.toLowerCase().includes(String(partNumber).toLowerCase())) {
        return true;
      }
      return descriptionsOverlap(aiItem.description, ruleItem.description);
    }),
  );
  const items = uncoveredRuleItems.length > 0
    ? expandCombinedFasteners(dedupeExtractedItems([...aiItems, ...uncoveredRuleItems]))
    : aiItems;
  const modelRowIssues = parsedRows.rejected;
  const resolvedDeadline = ai.data.responseDeadline || deadline?.iso || null;
  const resolvedDeadlineEvidence = ai.data.responseDeadlineEvidence ?? deadlineEvidence;
  if (aiItems.length === 0 && ruleItems.length > 0) {
    // A greeting or an unusual layout can make the model return an empty list.
    // Keep the deterministically parsed lines instead of showing an empty enquiry.
    const output: ExtractionOutput = {
      extraction: {
        ...ai.data,
        customerContext,
        items: ruleItems,
        responseDeadline: resolvedDeadline,
        responseDeadlineEvidence: resolvedDeadlineEvidence,
        unreadableParts: [...(ai.data.unreadableParts ?? []), ...modelRowIssues].slice(0, 40),
      },
      items: ruleItems,
      source: "rule",
      aiError: "The AI returned no product lines; the built-in parser was used.",
      vision,
    };
    return output;
  }

  const output: ExtractionOutput = {
    extraction: {
      ...ai.data,
      customerContext,
      items,
      responseDeadline: resolvedDeadline,
      responseDeadlineEvidence: resolvedDeadlineEvidence,
      unreadableParts: [...(ai.data.unreadableParts ?? []), ...modelRowIssues].slice(0, 40),
      notes:
        ai.data.notes ??
        (modelRowIssues.length > 0
          ? `${modelRowIssues.length} product row(s) did not pass validation and were set aside for review.`
          : null) ??
        (items.length === 0 && (input.text.trim() || documents.some((doc) => doc.text.trim()))
          ? "No product line was identified. The email text is retained as context and needs review; nothing was created as a product."
          : null),
    },
    items,
    source: "ai",
    vision,
  };
  writeExtractionCache(cacheKey, output);
  return output;
}
