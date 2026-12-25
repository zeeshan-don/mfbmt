import { tableQuoteBasis, textQuoteBasis, type QuoteBasisEvidence } from "./quoted-quantity-basis";
import { loadExcelJs } from "../exceljs";
import { parseInboundBody } from "../email/inboundBody";
import { combineExpressFees, readExpressFee, withoutExpressTerms, type ExpressFee } from "./expressFee";
import { combineStandardChargeEvidence, readStandardChargeEvidence, withoutStandardChargeTerms, type StandardChargeEvidence } from "./standardChargeEvidence";
import { readQuoteWideExw, readSingleShipmentDeclaration } from "./standardFreight";

/**
 * Deterministic document/reply parsing for the unattended flow.
 *
 * Extraction keeps every source row distinct and records the source locator
 * (sheet/row or message line). It never invents quantities or prices.
 */

export type CustomerDemandRow = {
  customerLineNo: number | null;
  sku: string | null;
  description: string;
  quantity: number | null;
  unit: string | null;
  material: string | null;
  grade: string | null;
  size: string | null;
  standard: string | null;
  brand: string | null;
  deliveryLocation: string | null;
  deliveryDate: string | null;
  sourceRef: string;
  raw: string;
};

const HEADER_PATTERNS: Array<{ field: keyof CustomerDemandRow | "ignore"; pattern: RegExp }> = [
  { field: "customerLineNo", pattern: /^(?:line|item|sr|sl|no|#|line no|item no|line number|item number)$/i },
  { field: "sku", pattern: /^(?:sku|part no|part number|material code|catalogue(?: no)?|catalog(?: no)?|code)$/i },
  { field: "description", pattern: /^(?:description|item|product|material|particulars|product description|item description|description of goods)$/i },
  { field: "quantity", pattern: /^(?:qty|quantity|required qty|required quantity)$/i },
  { field: "unit", pattern: /^(?:unit|uom|units)$/i },
  { field: "material", pattern: /^(?:material|body material|moc)$/i },
  { field: "grade", pattern: /^(?:grade|material grade)$/i },
  { field: "size", pattern: /^(?:size|dn|nps|nb|dimensions?)$/i },
  { field: "standard", pattern: /^(?:standard|spec|specification)$/i },
  { field: "brand", pattern: /^(?:brand|manufacturer|make)$/i },
  { field: "deliveryLocation", pattern: /^(?:delivery location|deliver to|location|destination)$/i },
  { field: "deliveryDate", pattern: /^(?:delivery date|required date|delivery by|required by)$/i },
];

function headerField(value: string): keyof CustomerDemandRow | null {
  const cleaned = value.toLowerCase().replace(/[._]/g, " ").replace(/\s+/g, " ").trim();
  for (const entry of HEADER_PATTERNS) {
    if (entry.pattern.test(cleaned)) return entry.field as keyof CustomerDemandRow;
  }
  return null;
}

function cellText(value: unknown): string {
  if (value == null) return "";
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    if (typeof record.text === "string") return record.text.trim();
    if (typeof record.result === "number" || typeof record.result === "string") return String(record.result);
    if (Array.isArray(record.richText)) return record.richText.map((part) => String((part as { text?: string }).text ?? "")).join("").trim();
  }
  return String(value).replace(/\s+/g, " ").trim();
}

function parseNumber(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) && value > 0 ? value : null;
  const text = cellText(value).replace(/,/g, "");
  if (!text) return null;
  const match = text.match(/(\d+(?:\.\d+)?)/);
  if (!match) return null;
  const parsed = Number(match[1]);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function parseUnitFromCell(value: unknown): { quantity: number | null; unit: string | null } {
  const text = cellText(value);
  const match = text.match(/(\d+(?:\.\d+)?)/);
  const quantity = match ? Number(match[1]) : null;
  const unitMatch = text.match(/\d+(?:\.\d+)?\s*([A-Za-z]+)/);
  return {
    quantity: quantity != null && Number.isFinite(quantity) && quantity > 0 ? quantity : null,
    unit: unitMatch ? unitMatch[1].toLowerCase() : null,
  };
}

function normalizeUnit(unit: string | null | undefined): string | null {
  if (!unit) return null;
  const value = unit.trim().toLowerCase();
  if (["pc", "pcs", "piece", "pieces", "ea", "each", "nos", "no"].includes(value)) return "pcs";
  if (["m", "meter", "metre", "meters", "metres"].includes(value)) return "m";
  if (["kg", "kgs", "kilogram", "kilograms"].includes(value)) return "kg";
  if (["set", "sets"].includes(value)) return "set";
  if (["box", "boxes"].includes(value)) return "box";
  if (["l", "ltr", "liter", "litre"].includes(value)) return "l";
  return value;
}

function findHeaderRow(rows: string[][]): { index: number; map: Map<number, keyof CustomerDemandRow> } | null {
  for (let index = 0; index < Math.min(rows.length, 15); index += 1) {
    const map = new Map<number, keyof CustomerDemandRow>();
    rows[index].forEach((cell, col) => {
      const field = headerField(cell);
      if (field && field !== "sourceRef" && field !== "raw" && field !== "customerLineNo") {
        if (![...map.values()].includes(field)) map.set(col, field);
      }
    });
    const hasDescription = [...map.values()].includes("description");
    const hasQuantity = [...map.values()].includes("quantity");
    if (hasDescription && hasQuantity) return { index, map };
  }
  return null;
}

export function demandRowsFromTable(rows: string[][], sourcePrefix: string, rowOffset = 0): CustomerDemandRow[] {
  const header = findHeaderRow(rows);
  if (!header) return [];
  const out: CustomerDemandRow[] = [];
  for (let index = header.index + 1; index < rows.length; index += 1) {
    const row = rows[index];
    const record: Record<string, unknown> = {};
    let lineNo: number | null = null;
    for (const [col, field] of header.map) {
      const value = row[col] ?? "";
      if (field === "quantity") {
        const { quantity, unit } = parseUnitFromCell(value);
        record.quantity = quantity;
        if (unit && !record.unit) record.unit = normalizeUnit(unit);
      } else if (field === "customerLineNo") {
        lineNo = parseNumber(value);
      } else if (field === "deliveryDate") {
        const text = cellText(value);
        record.deliveryDate = text || null;
      } else {
        record[field] = cellText(value) || null;
      }
    }
    const description = String(record.description ?? "").trim();
    if (!description) {
      lineNo = null;
      // A row with only a line number is not a product.
      continue;
    }
    if (/^(?:total|subtotal|grand total|notes?|remarks?)$/i.test(description)) continue;
    const quantity = parseNumber(record.quantity);
    const rowNumber = rowOffset + index + 1;
    out.push({
      customerLineNo: lineNo ?? out.length + 1,
      sku: (record.sku as string) ?? null,
      description,
      quantity,
      unit: normalizeUnit(record.unit as string) ?? "pcs",
      material: (record.material as string) ?? null,
      grade: (record.grade as string) ?? null,
      size: (record.size as string) ?? null,
      standard: (record.standard as string) ?? null,
      brand: (record.brand as string) ?? null,
      deliveryLocation: (record.deliveryLocation as string) ?? null,
      deliveryDate: (record.deliveryDate as string) ?? null,
      sourceRef: `${sourcePrefix} row ${rowNumber}`,
      raw: row.filter((cell) => cell.trim()).join(" | "),
    });
  }
  return out;
}

export function parseCustomerTextDemand(text: string, sourcePrefix = "Email body"): CustomerDemandRow[] {
  const lines = text.split(/\r?\n/).map((line) => line.trim());
  // Pipe/tab/comma table first.
  const tables: string[][][] = [];
  let current: string[][] = [];
  for (const line of lines) {
    if (/[|\t]/.test(line)) {
      const cells = (line.includes("|") ? line.split("|") : line.split("\t"))
        .map((cell) => cell.trim())
        .filter((cell, idx, arr) => !(idx === 0 && cell === "" && line.startsWith("|")) && !(idx === arr.length - 1 && cell === "" && line.endsWith("|")));
      current.push(cells);
    } else if (current.length > 0) {
      tables.push(current);
      current = [];
    }
  }
  if (current.length > 0) tables.push(current);
  const rows: CustomerDemandRow[] = [];
  for (const [tableIndex, table] of tables.entries()) {
    const parsed = demandRowsFromTable(table, `${sourcePrefix} table ${tableIndex + 1}`, 0);
    if (parsed.length > 0) rows.push(...parsed);
  }
  if (rows.length > 0) return rows;
  // Numbered plain-text lines (only when quantity is stated).
  for (const [index, line] of lines.entries()) {
    const match = line.match(/^(?:line\s*)?(\d{1,3})[.)\-:]\s*(.+)$/i);
    if (!match) continue;
    const quantityMatch = match[2].match(/(\d+(?:\.\d+)?)\s*(pcs|pieces?|nos|units?|m|kg|sets?|boxes?)\b/i);
    if (!quantityMatch) continue;
    const description = match[2].split(/[—–]|,\s*(?:qty|quantity)/i)[0].trim();
    rows.push({
      customerLineNo: Number(match[1]),
      sku: null,
      description,
      quantity: Number(quantityMatch[1]),
      unit: normalizeUnit(quantityMatch[2]) ?? "pcs",
      material: null,
      grade: null,
      size: null,
      standard: null,
      brand: null,
      deliveryLocation: null,
      deliveryDate: null,
      sourceRef: `${sourcePrefix} line ${index + 1}`,
      raw: line,
    });
  }
  return rows;
}

export async function parseCustomerWorkbook(buffer: Buffer): Promise<CustomerDemandRow[]> {
  const ExcelJS = await loadExcelJs();
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(buffer as unknown as import("exceljs").Buffer);
  const rows: CustomerDemandRow[] = [];
  for (const worksheet of workbook.worksheets) {
    if (worksheet.state === "hidden" || worksheet.state === "veryHidden") continue;
    const grid: string[][] = [];
    const maxCol = Math.min(worksheet.columnCount || 30, 40);
    const maxRow = Math.min(worksheet.rowCount || 0, 2000);
    for (let rowNumber = 1; rowNumber <= maxRow; rowNumber += 1) {
      const row = worksheet.getRow(rowNumber);
      const cells: string[] = [];
      for (let col = 1; col <= maxCol; col += 1) cells.push(cellText(row.getCell(col).value));
      grid.push(cells);
    }
    const parsed = demandRowsFromTable(grid, `Workbook ${worksheet.name}`, 0);
    rows.push(...parsed);
  }
  return rows;
}

export async function parseCustomerDocument(
  file: { filename: string; buffer: Buffer },
): Promise<CustomerDemandRow[]> {
  const name = file.filename.toLowerCase();
  if (name.endsWith(".xlsx") || name.endsWith(".xlsm")) return parseCustomerWorkbook(file.buffer);
  if (name.endsWith(".csv") || name.endsWith(".tsv")) {
    const delimiter = name.endsWith(".tsv") ? "\t" : ",";
    const text = file.buffer.toString("utf8");
    const rows = splitCsv(text, delimiter);
    return demandRowsFromTable(rows, `${file.filename}`, 0);
  }
  if (name.endsWith(".pdf")) {
    try {
      const pdfParse = (await import("pdf-parse")).default as unknown as (buffer: Buffer) => Promise<{ text: string }>;
      const parsed = await pdfParse(file.buffer);
      const fromTable = parseCustomerTextDemand(parsed.text, file.filename);
      if (fromTable.length > 0) return fromTable;
    } catch {
      return [];
    }
    return [];
  }
  if (/\.(txt|md)$/i.test(name)) return parseCustomerTextDemand(file.buffer.toString("utf8"), file.filename);
  return [];
}

function splitCsv(text: string, delimiter: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (quoted) {
      if (char === '"' && text[i + 1] === '"') {
        cell += '"';
        i += 1;
      } else if (char === '"') quoted = false;
      else cell += char;
    } else if (char === '"') quoted = true;
    else if (char === delimiter) {
      row.push(cell.trim());
      cell = "";
    } else if (char === "\n") {
      row.push(cell.trim());
      rows.push(row);
      row = [];
      cell = "";
    } else if (char !== "\r") cell += char;
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell.trim());
    rows.push(row);
  }
  return rows;
}

// ── Supplier reply extraction ───────────────────────────────────────────────

export type SupplierReplyRow = {
  quoteWideExw?: string | null;
  quoteWideSingleShipment?: string | null;
  standardCharges?: StandardChargeEvidence[];
  expressFee?: ExpressFee | null;
  /** Current authored quote row only. Availability, MOQ, pack and defaulted units are never price-basis evidence. */
  quoteBasisEvidence?: QuoteBasisEvidence;
  lineNo: number | null;
  sku: string | null;
  description: string | null;
  quantity: number | null;
  unit: string | null;
  unitPrice: number | null;
  currency: string | null;
  availability: number | null;
  leadTimeDays: number | null;
  expressLeadTimeDays: number | null;
  expressSurcharge: number | null;
  freightPerShipment: number | null;
  validityDate: string | null;
  validityIssue?: string;
  moq: number | null;
  packSize: number | null;
  material: string | null;
  grade: string | null;
  size: string | null;
  standard: string | null;
  priceBasis: "DELIVERED" | "EX_WORKS" | "UNKNOWN";
  declined: boolean;
  ambiguous: boolean;
  notes: string | null;
  sourceRef: string;
};

export type SupplierReplyParsed = {
  standardCharges?: StandardChargeEvidence[];
  expressFee?: ExpressFee | null;
  rows: SupplierReplyRow[];
  currency: string | null;
  validityDate: string | null;
  leadTimeDays: number | null;
  expressLeadTimeDays: number | null;
  expressSurcharge: number | null;
  freightPerShipment: number | null;
  replaceAll: boolean;
  declaredLineCount: number | null;
  source: "TEXT" | "HTML_TABLE" | "DOCUMENT" | "MIXED";
};

const CURRENCY = /\b(AED|USD|EUR|GBP|SAR|QAR|OMR|KWD|BHD)\b/i;

function inferCurrency(text: string | null | undefined): string | null {
  const match = (text ?? "").match(/\b(?:currency|all prices?(?: are)?(?: in)?|prices?(?: are)?(?: in)?)\s*[:\-]?\s*(AED|USD|EUR|GBP|SAR|QAR|OMR|KWD|BHD)\b/i)
    ?? (text ?? "").match(CURRENCY);
  return match ? match[1].toUpperCase() : null;
}

const invalidValidityReason = "The stated offer validity date is not a real calendar date.";
const isoCalendarDate = /\b(\d{4}-\d{2}-\d{2})(?!\d)/;

function endOfIsoCalendarDate(iso: string): string | null {
  const value = new Date(`${iso}T23:59:59.000Z`);
  if (!Number.isFinite(value.getTime())) return null;
  const proof = value.toISOString();
  return proof.startsWith(`${iso}T`) ? proof : null;
}

function parseIsoOrDaysDate(text: string | null | undefined, base: Date): string | null {
  if (!text) return null;
  const raw = text.trim();
  const iso = raw.match(isoCalendarDate);
  if (iso) return endOfIsoCalendarDate(iso[1]);
  const days = raw.match(/(\d{1,3})\s*(?:days?|d)\b/i);
  if (days) return new Date(base.getTime() + Number(days[1]) * 24 * 60 * 60 * 1000).toISOString();
  const parsed = Date.parse(raw);
  if (!Number.isNaN(parsed)) return new Date(parsed).toISOString();
  return null;
}

function parseLeadDays(text: string | null | undefined): number | null {
  if (!text) return null;
  const value = text.trim();
  if (/^(?:same day|today)$/i.test(value)) return 0;
  if (/^tomorrow$/i.test(value)) return 1;
  const weekday = value.match(/\b(monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/i);
  if (weekday) {
    const names = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
    const target = names.indexOf(weekday[1].toLowerCase());
    const current = new Date(2026, 0, 1).getUTCDay();
    void current;
    return target >= 0 ? target : null; // resolved by caller with clock weekday when needed
  }
  const days = value.match(/(\d+(?:\.\d+)?)\s*(?:business\s+|working\s+)?days?/i);
  if (days) return Math.round(Number(days[1]));
  const num = value.match(/^(\d+(?:\.\d+)?)$/);
  return num ? Math.round(Number(num[1])) : null;
}

const WEEKDAY_NAMES = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];

function weekdayLeadDays(value: string | null | undefined, now: Date): number | null {
  if (!value) return null;
  const weekday = value.match(/\b(sunday|monday|tuesday|wednesday|thursday|friday|saturday)\b/i);
  if (weekday) {
    const target = WEEKDAY_NAMES.indexOf(weekday[1].toLowerCase());
    const current = now.getUTCDay();
    let diff = (target - current + 7) % 7;
    if (diff === 0) diff = 0;
    return diff;
  }
  return parseLeadDays(value);
}

function parsePrice(value: string): number | null {
  const cleaned = value.replace(/,/g, "");
  const match = cleaned.match(/\d+(?:\.\d+)?/);
  if (!match) return null;
  const num = Number(match[0]);
  return Number.isFinite(num) && num > 0 ? num : null;
}

type PriceBasis = SupplierReplyRow["priceBasis"];

function statedPriceBasis(text: string): PriceBasis | null {
  let covered = false;
  let separate = false;
  let unresolvedBasis = false;
  for (const clause of text.split(/[\n|;]/).map((part) => part.trim())) {
    // A restated buyer instruction or an open question is not a quote term.
    if (!clause || /\?|\b(?:please|kindly|requested?|asking)\b/i.test(clause)) continue;
    if (/\b(?:not|no|without)\s+(?:EXW|DDP|DAP|ex[- ]?works|delivered)\b|\b(?:EXW|DDP|DAP|delivery)\s+(?:terms?\s+)?(?:not\s+confirmed|pending|to\s+be\s+confirmed)\b/i.test(clause)) {
      unresolvedBasis = true;
      continue;
    }
    if (/\b(?:EXW|ex[- ]?works|ex[- ]?warehouse)\b|\b(?:delivery|shipping|freight)\s+(?:(?:is|are)\s+)?(?:extra|separate(?:ly)?|excluded|not\s+included)\b|\b(?:excludes?|excluding|exclusive\s+of)\s+(?:the\s+)?(?:delivery|shipping|freight)\b/i.test(clause)) {
      separate = true;
      continue;
    }
    if (/^(?:delivered|ddp|dap)(?:\s+to\b.*)?$/i.test(clause) ||
        /\b(?:DDP|DAP)\b/i.test(clause) ||
        /\b(?:delivered\s+(?:unit\s+)?price|(?:unit\s+)?prices?\s+(?:are\s+)?delivered|delivered\s+to|(?:freight|shipping|delivery)\s+(?:(?:is|are)\s+)?included|(?:includes?|including|inclusive\s+of)\s+(?:the\s+)?(?:freight|shipping|delivery))\b/i.test(clause) ||
        /\b(?:per\s+(?:pcs?|pieces?|units?|sets?|kg|m)|\d[\d,.]*)\s+delivered\b/i.test(clause) ||
        /\b(?:price basis|delivery terms|incoterms?)\s*[:=]\s*delivered\b/i.test(clause)) {
      covered = true;
    }
  }
  if (unresolvedBasis || (covered && separate)) return "UNKNOWN";
  return covered ? "DELIVERED" : separate ? "EX_WORKS" : null;
}

function readFreightPerShipment(text: string): number | null {
  const amount = text.match(/\b(?:freight|shipping)\s*(?:cost\s*)?(?:per\s+shipment|\/\s*shipment)\s*[:=-]?\s*(?:AED|USD|EUR|GBP|SAR|QAR)?\s*([\d,]+(?:\.\d+)?)(?![\d.%])/i)?.[1]
    ?? text.match(/\b(?:freight|shipping)\s*(?:extra\s*|cost\s*)?[:=-]?\s*(?:AED|USD|EUR|GBP|SAR|QAR)?\s*([\d,]+(?:\.\d+)?)\s*(?:per\s+|\/\s*)shipment\b/i)?.[1];
  return amount ? parsePrice(amount) : null;
}

export function parseSupplierReplyText(
  text: string,
  options: { now: Date; sourceRef?: string; bodyTables?: Array<{ header?: string[]; rows?: Array<{ cells?: string[] }> }> } = { now: new Date() },
): SupplierReplyParsed {
  const now = options.now;
  const sourceRef = options.sourceRef ?? "Reply body";
  const standardTerms = withoutExpressTerms(text);
  const currency = inferCurrency(withoutStandardChargeTerms(standardTerms));
  const replaceAll = /\b(?:replaces? (?:the )?(?:entire|whole|all)|full revised (?:offer|quotation)|supersedes? (?:all|previous))\b/i.test(text);
  const declaredLineCount = (() => {
    const match = text.match(/\b(?:all|total)\s+(\d{1,3})\s+(?:lines?|items?)\b/i);
    return match ? Number(match[1]) : null;
  })();

  // A row's validity is not a reply-wide default for sibling lines. Only
  // text before the first item/table can supply the shared expiry.
  const rowStart = /^[-*•]?\s*(?:line\s*#?|item\s*#?|row\s*#?)?\s*(\d{1,3})\s*(?:[.):|\-–—]|\s(?:sku|part)\b)\s*(.*)$/i;
  const sourceLines = text.split(/\r?\n/);
  const firstItem = sourceLines.findIndex((line) => {
    const trimmed = line.trim();
    return rowStart.test(trimmed) || (/(?:line|item|sku|description)/i.test(trimmed) &&
      /(?:unit price|currency|validity)/i.test(trimmed) && /[|\t]/.test(trimmed));
  });
  const headerText = sourceLines.slice(0, firstItem === -1 ? sourceLines.length : firstItem).join("\n");
  const headerIso = headerText.match(/\b(?:valid until|validity(?: date)?|expires?)\s*[:\-]?\s*(\d{4}-\d{2}-\d{2})/i);
  const validityFromText = (() => {
    if (headerIso) return endOfIsoCalendarDate(headerIso[1]);
    const days = headerText.match(/\bvalid(?:ity)?\s*(?:for)?\s*[:\-]?\s*(\d{1,3})\s*days?/i);
    if (days) return new Date(now.getTime() + Number(days[1]) * 24 * 60 * 60 * 1000).toISOString();
    return null;
  })();
  const invalidHeaderDate = Boolean(headerIso && !validityFromText);
  const leadFromText = (() => {
    const days = standardTerms.match(/\b(?:standard\s+)?(?:lead time|delivery(?: within)?)\s*[:\-]?\s*(\d{1,3})\s*(?:business\s+|working\s+)?days?/i);
    if (days) return Number(days[1]);
    const weekday = standardTerms.match(/\b(?:standard\s+)?delivery\s*(?:on|by)?\s*(monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/i);
    if (weekday) return weekdayLeadDays(weekday[1], now);
    return null;
  })();
  // Reply-wide defaults are permitted only in the preamble, or in an
  // explicit all-lines declaration. Never copy a row's freight/basis to its
  // siblings just because it is the first occurrence in the message.
  const messageLines = text.split(/\r?\n/);
  const firstRow = messageLines.findIndex((line) =>
    /^\s*(?:(?:line|item|row)\s*#?\s*\d+\b|\d+\s*(?:[.):|\-–—]|\t)|(?:line|item|row)(?:\s+no\.?)?\s*\t)/i.test(line),
  );
  const preamble = messageLines.slice(0, firstRow < 0 ? undefined : firstRow);
  const allLinesTerms = messageLines.filter((line) => /^\s*(?:all\s+(?:quoted\s+)?(?:unit\s+)?prices|(?:freight|shipping)\s+for\s+all(?:\s+lines?)?)\b/i.test(line));
  const commercialHeader = [...new Set([...preamble, ...allLinesTerms])].join("\n");
  const expressFromText = readExpressFee(commercialHeader, `${sourceRef} express shipment terms`, (day) => weekdayLeadDays(day, now));
  const standardCharges=readStandardChargeEvidence(commercialHeader,sourceRef+" standard shipment terms");
  const replyBasis = statedPriceBasis(commercialHeader);
  const quoteWideExw=replyBasis==="EX_WORKS"?readQuoteWideExw(commercialHeader):null;
  const quoteWideSingleShipment=quoteWideExw?readSingleShipmentDeclaration(commercialHeader,text):null;
  const freightFromText = readFreightPerShipment(commercialHeader);

  const rows: SupplierReplyRow[] = [];

  const pushRow = (row: SupplierReplyRow) => {
    rows.push(row);
  };

  // HTML tables (or pre-extracted tables) first: they preserve columns.
  const tables: Array<{ header: string[]; body: string[][] }> = [];
  for (const table of options.bodyTables ?? []) {
    const header = (table.header ?? []).map((cell) => String(cell ?? "").trim());
    const body = (table.rows ?? []).map((row) => (row.cells ?? []).map((cell) => String(cell ?? "").trim()));
    if (header.length > 0 && body.length > 0) tables.push({ header, body });
  }
  for (const [tableIndex, table] of tables.entries()) {
    const colMap = new Map<string, number>();
    table.header.forEach((cell, index) => {
      const lower = cell.toLowerCase();
      if (/^(?:line|item|row|no|#|line no|item no)\b/.test(lower)) colMap.set("lineNo", index);
      else if (/^(?:sku|part|code|catalogue)\b/.test(lower)) colMap.set("sku", index);
      else if (/description|item|product/.test(lower)) colMap.set("description", index);
      else if (/qty|quantity/.test(lower) && !/avail/.test(lower)) colMap.set("quantity", index);
      else if (/available|availability|stock/.test(lower)) colMap.set("availability", index);
      else if (/\b(?:price basis|incoterms?|delivery terms|freight terms)\b/.test(lower)) colMap.set("priceBasis", index);
      else if (/\b(?:freight|shipping)\b.*(?:per\s+shipment|\/\s*shipment)/.test(lower)) colMap.set("freight", index);
      else if (/unit price|price|rate/.test(lower)) colMap.set("unitPrice", index);
      else if (/currency/.test(lower)) colMap.set("currency", index);
      else if (/lead|delivery|days/.test(lower)) colMap.set("leadTimeDays", index);
      else if (/validity|valid until|expiry/.test(lower)) colMap.set("validityDate", index);
      else if (/moq|minimum/.test(lower)) colMap.set("moq", index);
      else if (/pack/.test(lower)) colMap.set("packSize", index);
      else if (/unit|uom/.test(lower)) colMap.set("unit", index);
      else if (/material/.test(lower)) colMap.set("material", index);
      else if (/grade/.test(lower)) colMap.set("grade", index);
      else if (/size|dn|nps/.test(lower)) colMap.set("size", index);
      else if (/standard|spec/.test(lower)) colMap.set("standard", index);
      else if (/notes?|remark|comment/.test(lower)) colMap.set("notes", index);
      else if (/decline|no bid|status/.test(lower)) colMap.set("status", index);
    });
    for (const [rowIndex, cells] of table.body.entries()) {
      const get = (key: string) => {
        const index = colMap.get(key);
        return index == null ? "" : (cells[index] ?? "").trim();
      };
      const lineText = get("lineNo");
      const lineMatch = lineText.match(/(\d{1,3})/);
      const description = get("description") || null;
      if (!description && !lineMatch) continue;
      const statusText = `${get("status")} ${get("notes")}`;
      const declined = /\b(?:no bid|decline|declined|unable to supply|cannot supply|not available|not quoted|no quote)\b/i.test(statusText);
      if (lineMatch && /\b(?:decline|no bid|not quoted|unable)\b/i.test(description ?? "")) {
        // e.g. "Lines 17-25 | declined"
        const range = lineText.match(/(\d{1,3})\s*[-–]\s*(\d{1,3})/);
        if (range) {
          for (let n = Number(range[1]); n <= Number(range[2]); n += 1) {
            pushRow(makeDeclineRow(n, `${sourceRef} table ${tableIndex + 1} row ${rowIndex + 2}`));
          }
          continue;
        }
      }
      const quotedPrice = get("unitPrice");
      const unitPrice = parsePrice(quotedPrice);
      const priceHeader = colMap.get("unitPrice");
      const rowBasis = statedPriceBasis(
        [quotedPrice, quotedPrice && priceHeader != null ? table.header[priceHeader] : "", get("priceBasis"), get("notes")].join("|"),
      ) ?? replyBasis ?? "UNKNOWN";
      const rowCurrency = (get("currency").match(CURRENCY)?.[1] ?? currency ?? null)?.toUpperCase() ?? null;
      const quantity = parseNumber(get("quantity"));
      const availability = parseNumber(get("availability"));
      const rawValidity = get("validityDate");
      const validityDate = parseIsoOrDaysDate(rawValidity, now);
      const validityIssue = !validityDate && isoCalendarDate.test(rawValidity) ? invalidValidityReason : undefined;
      const row: SupplierReplyRow = {
        lineNo: lineMatch ? Number(lineMatch[1]) : null,
        quoteBasisEvidence: tableQuoteBasis(table.header, cells),
        sku: get("sku") || null,
        description,
        quantity,
        unit: normalizeUnit(get("unit")) ?? "pcs",
        unitPrice: declined ? null : unitPrice,
        currency: rowCurrency,
        availability,
        leadTimeDays: weekdayLeadDays(get("leadTimeDays"), now),
        expressLeadTimeDays: null,
        expressSurcharge: null,
        freightPerShipment: parsePrice(get("freight")),
        standardCharges: readStandardChargeEvidence([get("notes"),quotedPrice,get("freight")?"Freight per shipment: "+get("freight"):""].join("\n"),sourceRef+" table "+(tableIndex+1)+" row "+(rowIndex+2)),
        validityDate,
        validityIssue,
        moq: parseNumber(get("moq")),
        packSize: parseNumber(get("packSize")),
        material: get("material") || null,
        grade: get("grade") || null,
        size: get("size") || null,
        standard: get("standard") || null,
        priceBasis: rowBasis,
        declined,
        ambiguous: !declined && (unitPrice == null || !lineMatch || Boolean(validityIssue)),
        notes: get("notes") || null,
        sourceRef: `${sourceRef} table ${tableIndex + 1} row ${rowIndex + 2}`,
      };
      pushRow(row);
    }
  }

  if (rows.length === 0) {
    // Decline ranges: "Lines 17-25: unable to supply" / "C declines 17–25".
    const declineRanges: Array<{ start: number; end: number }> = [];
    for (const match of text.matchAll(/\b(?:lines?|items?)?\s*(\d{1,3})\s*[-–to]+\s*(\d{1,3})\b[^\n]{0,120}?\b(?:decline|declined|no bid|unable to supply|cannot supply|not available|not quoted|no quote)\b/gi)) {
      declineRanges.push({ start: Number(match[1]), end: Number(match[2]) });
    }
    for (const match of text.matchAll(/\b(?:decline|declined|no bid|unable to supply|cannot supply)\b[^\n]{0,60}?\b(?:lines?|items?)?\s*(\d{1,3})\s*[-–]+\s*(\d{1,3})\b/gi)) {
      declineRanges.push({ start: Number(match[1]), end: Number(match[2]) });
    }

    // Row-based blocks. Split at each occurrence of a line reference at the
    // start of a line or after a bullet.
    const lines = text.split(/\r?\n/);
    let block: { lineNo: number | null; text: string; lineIndex: number } | null = null;
    const blocks: Array<{ lineNo: number | null; text: string; lineIndex: number }> = [];
    for (const [lineIndex, rawLine] of lines.entries()) {
      const line = rawLine.trim();
      if (!line) {
        if (block) {
          blocks.push(block);
          block = null;
        }
        continue;
      }
      const refMatch = line.match(rowStart);
      const isMetadata = /^(?:currency|validity|valid until|delivery|lead time|payment|terms|regards|dear|thank|hello|hi\b|best|offer|quotation|revised|replaces|all prices|express)/i.test(line);
      if (refMatch && !isMetadata) {
        if (block) blocks.push(block);
        block = { lineNo: Number(refMatch[1]), text: line, lineIndex };
      } else if (block) {
        block.text += `\n${line}`;
      }
    }
    if (block) blocks.push(block);

    for (const entry of blocks) {
      const blockText = entry.text;
      const firstLine = blockText.split(/\r?\n/)[0];
      const rest = blockText.slice(firstLine.length).trim();
      const sku = firstLine.match(/\b(?:SKU|Part(?:\s*(?:no|number|code))?)\s*[:#]?\s*([A-Z0-9][A-Z0-9._/-]{2,})\b/i)?.[1] ?? null;
      const parts = firstLine.split(/\s*[|—–]\s*/).map((part) => part.trim()).filter(Boolean);
      const description =
        parts
          .map((part) =>
            part
              .replace(/^[-*•]?\s*(?:line\s*#?|item\s*#?|row\s*#?)?\s*\d{1,3}\s*(?:[.):]|\s)\s*/i, "")
              .trim(),
          )
          .filter(
            (part) =>
              part.length > 0 &&
              !/^SKU\b/i.test(part) &&
              part !== sku &&
              !/^(?:AED|USD|EUR|GBP|SAR|QAR)\b/i.test(part) &&
              !/^\d+(?:\.\d+)?\s*(?:pcs|pieces?|units?|nos|m|kg|sets?)\b/i.test(part) &&
              !/^(?:lead\s*time|delivery|valid|availability|available|qty|quantity|moq|pack)/i.test(part),
          )
          .sort((a, b) => b.length - a.length)[0] ?? null;
      const combined = blockText;
      const declined = /\b(?:decline|declined|no bid|unable to supply|cannot supply|not available|no quote|not quoted)\b/i.test(combined);
      // Simpler explicit: look for currency before or after a number on the first line.
      let unitPrice: number | null = null;
      let rowCurrency: string | null = null;
      const goodsFirstLine = withoutStandardChargeTerms(firstLine);
      const firstLinePrice = goodsFirstLine.match(/\b(?:unit\s*price|price|rate)?\s*[:\-]?\s*(AED|USD|EUR|GBP|SAR|QAR)\s*([\d,]+(?:\.\d+)?)/i)
        ?? goodsFirstLine.match(/(?:unit\s*price|price|rate)\s*[:\-]?\s*([\d,]+(?:\.\d+)?)\s*(AED|USD|EUR|GBP|SAR|QAR)?/i);
      if (firstLinePrice) {
        if (CURRENCY.test(firstLinePrice[1])) {
          rowCurrency = firstLinePrice[1].toUpperCase();
          unitPrice = parsePrice(firstLinePrice[2]);
        } else {
          unitPrice = parsePrice(firstLinePrice[1]);
          rowCurrency = (firstLinePrice[2] ?? currency ?? "").toUpperCase() || null;
        }
      } else {
        const explicit = withoutStandardChargeTerms(combined).match(/\b(?:unit\s*price|price|rate)\s*[:\-]?\s*(AED|USD|EUR|GBP|SAR|QAR)?\s*([\d,]+(?:\.\d+)?)/i);
        if (explicit) {
          rowCurrency = (explicit[1] ?? currency ?? "").toUpperCase() || null;
          unitPrice = parsePrice(explicit[2]);
        }
      }
      const quantity = parseNumber(combined.match(/\b(?:qty|quantity|available|availability|stock)\s*[:\-]?\s*([\d,]+(?:\.\d+)?)/i)?.[1] ?? null)
        ?? parseNumber(firstLine.match(/(\d+(?:\.\d+)?)\s*(?:pcs|pieces?|units?|nos|m|kg|sets?)\b/i)?.[1] ?? null);
      const availability = parseNumber(combined.match(/\b(?:available|availability|stock)\s*[:\-]?\s*([\d,]+(?:\.\d+)?)/i)?.[1] ?? null) ?? quantity;
      const lead = withoutExpressTerms(combined).match(/\b(?:lead\s*time|delivery)\s*[:\-]?\s*([^\n;|.]+)/i)?.[1] ?? null;
      const validity = combined.match(/\b(?:valid(?:ity)?(?:\s+until)?|expires?)\s*[:\-]?\s*([^\n;|.]+)/i)?.[1] ?? null;
      const validityDate = parseIsoOrDaysDate(validity, now);
      const validityIssue = !validityDate && isoCalendarDate.test(validity ?? "") ? invalidValidityReason : undefined;
      const material = combined.match(/\b(?:material\s*[:\-]?\s*)?(SS\s*\d{3,4}L?|Carbon Steel|Ductile Iron|Brass|Bronze|PVC|CPVC|HDPE)\b/i)?.[1] ?? null;
      const grade = combined.match(/\b(?:grade\s*[:\-]?\s*)([A-Z0-9-]+)/i)?.[1] ?? null;
      // A supplier's pack size is a purchase multiple, never a valve diameter or product dimension.
      const size = combined.replace(/\b(?:pack(?:ing)?|package)\s+size\b/gi, "pack count").match(/\b(?:size\s*[:\-]?\s*)([0-9./]+\s*(?:inch|in|mm|DN)?)\b/i)?.[1] ?? null;
      const unitMatch = combined.match(/(\d+(?:\.\d+)?)\s*(pcs|pieces?|nos|units?|m|kg|sets?|boxes?)\b/i);
      const row: SupplierReplyRow = {
        lineNo: entry.lineNo,
        quoteBasisEvidence: textQuoteBasis(blockText),
        sku,
        description,
        quantity,
        unit: normalizeUnit(unitMatch?.[2]) ?? "pcs",
        unitPrice: declined ? null : unitPrice,
        currency: rowCurrency,
        availability,
        leadTimeDays: lead ? weekdayLeadDays(lead, now) : null,
        expressLeadTimeDays: null,
        expressSurcharge: null,
        expressFee: readExpressFee(combined, `${sourceRef} line ${entry.lineIndex + 1}`, (day) => weekdayLeadDays(day, now)),
        freightPerShipment: readFreightPerShipment(combined),
        standardCharges: readStandardChargeEvidence(combined,sourceRef+" line "+(entry.lineIndex+1)),
        validityDate,
        validityIssue,
        moq: parseNumber(combined.match(/\bMOQ\s*[:\-]?\s*([\d,]+(?:\.\d+)?)/i)?.[1] ?? null),
        packSize: parseNumber(combined.match(/\bpack(?:ing)?\s*(?:size|of)?\s*[:\-]?\s*([\d,]+(?:\.\d+)?)/i)?.[1] ?? null),
        material,
        grade,
        size,
        standard: combined.match(/\b(?:standard|spec)\s*[:\-]?\s*([^\n;|]+)/i)?.[1]?.trim() ?? null,
        priceBasis: statedPriceBasis(combined) ?? replyBasis ?? "UNKNOWN",
        declined,
        ambiguous: !declined && (unitPrice == null || Boolean(validityIssue)),
        notes: rest || null,
        sourceRef: `${sourceRef} line ${entry.lineIndex + 1}`,
      };
      pushRow(row);
    }

    // Add explicit decline rows for ranges not already present.
    for (const range of declineRanges) {
      for (let n = range.start; n <= range.end; n += 1) {
        if (!rows.some((row) => row.lineNo === n)) {
          pushRow(makeDeclineRow(n, `${sourceRef} decline range ${range.start}-${range.end}`));
        }
      }
    }
  }

  // Apply reply-level defaults.
  const normalized = rows.map((row) => {
    const expressFee = combineExpressFees([row.expressFee,expressFromText]);
    const validityIssue = row.validityIssue ??
      (!row.declined && !row.validityDate && invalidHeaderDate ? invalidValidityReason : undefined);
    return {
      ...row,
      currency: row.currency ?? currency,
      validityDate: validityIssue ? null : row.validityDate ?? validityFromText,
      validityIssue,
      ambiguous: row.ambiguous || Boolean(validityIssue && !row.declined),
      leadTimeDays: row.leadTimeDays ?? leadFromText,
      expressFee,
      expressLeadTimeDays: expressFee?.lead ?? null,
      expressSurcharge: expressFee?.amount ?? null,
      freightPerShipment: row.freightPerShipment ?? freightFromText ?? null,
      standardCharges: combineStandardChargeEvidence(row.standardCharges, standardCharges),
      quoteWideExw: row.priceBasis==="EX_WORKS"?quoteWideExw:null,
      quoteWideSingleShipment:row.priceBasis==="EX_WORKS"?quoteWideSingleShipment:null,
    };
  });
  return {
    rows: normalized,
    currency,
    validityDate: validityFromText,
    leadTimeDays: leadFromText,
    expressLeadTimeDays: expressFromText?.lead ?? null,
    expressFee: expressFromText,
    expressSurcharge: expressFromText?.amount ?? null,
    freightPerShipment: freightFromText ?? null,
    standardCharges,
    replaceAll,
    declaredLineCount,
    source: "TEXT",
  };
}

function makeDeclineRow(lineNo: number, sourceRef: string): SupplierReplyRow {
  return {
    lineNo,
    sku: null,
    description: null,
    quantity: null,
    unit: null,
    unitPrice: null,
    currency: null,
    availability: null,
    leadTimeDays: null,
    expressLeadTimeDays: null,
    expressSurcharge: null,
    freightPerShipment: null,
    validityDate: null,
    moq: null,
    packSize: null,
    material: null,
    grade: null,
    size: null,
    standard: null,
    priceBasis: "UNKNOWN",
    declined: true,
    ambiguous: false,
    notes: "Declined or no bid",
    sourceRef,
  };
}

export async function parseSupplierAttachment(
  file: { filename: string; buffer: Buffer },
  options: { now: Date },
): Promise<SupplierReplyParsed | null> {
  const now = options.now;
  const name = file.filename.toLowerCase();
  if (name.endsWith(".xlsx") || name.endsWith(".xlsm")) {
    const ExcelJS = await loadExcelJs();
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(file.buffer as unknown as import("exceljs").Buffer);
    const tables: Array<{ header?: string[]; rows?: Array<{ cells?: string[] }> }> = [];
    for (const worksheet of workbook.worksheets) {
      if (worksheet.state === "hidden" || worksheet.state === "veryHidden") continue;
      const grid: string[][] = [];
      const maxCol = Math.min(worksheet.columnCount || 30, 40);
      const maxRow = Math.min(worksheet.rowCount || 0, 1000);
      for (let rowNumber = 1; rowNumber <= maxRow; rowNumber += 1) {
        const row = worksheet.getRow(rowNumber);
        const cells: string[] = [];
        for (let col = 1; col <= maxCol; col += 1) cells.push(cellText(row.getCell(col).value));
        if (cells.some((cell) => cell.length > 0)) grid.push(cells);
      }
      if (grid.length < 2) continue;
      // Find header row.
      let headerIndex = 0;
      for (let index = 0; index < Math.min(grid.length, 8); index += 1) {
        if (grid[index].some((cell) => /price|rate/i.test(cell)) && grid[index].some((cell) => /line|item|description|sku/i.test(cell))) {
          headerIndex = index;
          break;
        }
      }
      tables.push({
        header: grid[headerIndex],
        rows: grid.slice(headerIndex + 1).map((cells) => ({ cells })),
      });
    }
    const joined = tables.flatMap((table) => table.rows?.map((row) => (row.cells ?? []).join(" | ")) ?? []).join("\n");
    const parsed = parseSupplierReplyText(joined, { now, sourceRef: `Attachment ${file.filename}`, bodyTables: tables });
    if (parsed.rows.length > 0) return { ...parsed, source: "DOCUMENT" };
    return null;
  }
  if (name.endsWith(".csv") || name.endsWith(".tsv")) {
    const delimiter = name.endsWith(".tsv") ? "\t" : ",";
    const rows = splitCsv(file.buffer.toString("utf8"), delimiter);
    if (rows.length < 2) return null;
    const parsed = parseSupplierReplyText(rows.map((row) => row.join(" | ")).join("\n"), {
      now,
      sourceRef: `Attachment ${file.filename}`,
      bodyTables: [{ header: rows[0], rows: rows.slice(1).map((cells) => ({ cells })) }],
    });
    return parsed.rows.length > 0 ? { ...parsed, source: "DOCUMENT" } : null;
  }
  if (name.endsWith(".pdf")) {
    try {
      const pdfParse = (await import("pdf-parse")).default as unknown as (buffer: Buffer) => Promise<{ text: string }>;
      const parsed = await pdfParse(file.buffer);
      const result = parseSupplierReplyText(parsed.text, { now, sourceRef: `Attachment ${file.filename}` });
      return result.rows.length > 0 ? { ...result, source: "DOCUMENT" } : null;
    } catch {
      return null;
    }
  }
  return null;
}

export async function parseSupplierReply(input: {
  body: string;
  bodyHtml?: string | null;
  attachments?: Array<{ filename: string; buffer: Buffer }>;
  now: Date;
}): Promise<SupplierReplyParsed> {
  const inbound = await parseInboundBody({ plain: input.body, html: input.bodyHtml ?? null, authoredReplyOnly: true });
  const parts: SupplierReplyParsed[] = [];
  const textParsed = parseSupplierReplyText(inbound.text, {
    now: input.now,
    bodyTables: inbound.tables.length > 0 ? inbound.tables : undefined,
  });
  if (textParsed.rows.length > 0) parts.push(textParsed);
  for (const file of input.attachments ?? []) {
    const doc = await parseSupplierAttachment(file, { now: input.now }).catch(() => null);
    if (doc && doc.rows.length > 0) parts.push(doc);
  }
  if (parts.length === 0) {
    return {
      rows: [],
      currency: textParsed.currency,
      validityDate: textParsed.validityDate,
      leadTimeDays: textParsed.leadTimeDays,
      expressLeadTimeDays: textParsed.expressLeadTimeDays,
      expressFee: textParsed.expressFee ?? null,
      expressSurcharge: textParsed.expressSurcharge,
      freightPerShipment: textParsed.freightPerShipment,
      standardCharges: textParsed.standardCharges,
      replaceAll: textParsed.replaceAll,
      declaredLineCount: textParsed.declaredLineCount,
      source: "TEXT",
    };
  }
  // Merge rows: attachment rows add detail; if both body and attachment quote the
  // same line, prefer the attachment only when the body row is ambiguous.
  const byLine = new Map<number, SupplierReplyRow>();
  const chargeEvidenceByLine = new Map<number, StandardChargeEvidence[]>();
  const withoutLine: SupplierReplyRow[] = [];
  for (const part of parts) {
    for (const row of part.rows) {
      if (row.lineNo == null) {
        withoutLine.push(row);
        continue;
      }
      chargeEvidenceByLine.set(row.lineNo,combineStandardChargeEvidence(chargeEvidenceByLine.get(row.lineNo),row.standardCharges));
      const existing = byLine.get(row.lineNo);
      if (!existing || (existing.ambiguous && !row.ambiguous) || (!existing.declined && row.declined && existing.ambiguous)) {
        byLine.set(row.lineNo, row);
      } else if (existing.unitPrice != null && row.unitPrice != null && Math.abs(existing.unitPrice - row.unitPrice) <= 1e-9 && existing.quoteBasisEvidence && row.quoteBasisEvidence &&
        (row.quoteBasisEvidence.contradictory || (existing.quoteBasisEvidence.capacity && row.quoteBasisEvidence.capacity &&
          (existing.quoteBasisEvidence.capacity.quantity !== row.quoteBasisEvidence.capacity.quantity ||
           existing.quoteBasisEvidence.capacity.unit !== row.quoteBasisEvidence.capacity.unit)) || new Set([...existing.quoteBasisEvidence.stated,...row.quoteBasisEvidence.stated].map(q=>JSON.stringify([q.quantity,q.unit]))).size > 1)) {
        existing.quoteBasisEvidence.contradictory = true;
      } else if (existing.unitPrice != null && row.unitPrice != null && Math.abs(existing.unitPrice - row.unitPrice) > 1e-9) {
        // Contradictory attachment/body: keep unresolved for that row.
        byLine.set(row.lineNo, {
          ...existing,
          ambiguous: true,
          notes: `Body/attachment price conflict: ${existing.unitPrice} vs ${row.unitPrice}.`,
        });
      }
    }
  }
  const first = parts.find((part) => part.rows.length > 0) ?? textParsed;
  const expressFee = combineExpressFees([textParsed.expressFee,...parts.map(part=>part.expressFee)]);
  return {
    rows: [...byLine.values(), ...withoutLine].map(row=>{
      const fee=combineExpressFees([row.expressFee,expressFee]);
      return {...row,expressFee:fee,expressSurcharge:fee?.amount??null,expressLeadTimeDays:fee?.lead??null,
        standardCharges:combineStandardChargeEvidence(textParsed.standardCharges,row.standardCharges,row.lineNo==null?undefined:chargeEvidenceByLine.get(row.lineNo))};
    }).sort((a, b) => (a.lineNo ?? 9999) - (b.lineNo ?? 9999)),
    currency: first.currency ?? textParsed.currency,
    validityDate: first.validityDate ?? textParsed.validityDate,
    leadTimeDays: first.leadTimeDays ?? textParsed.leadTimeDays,
    expressFee,
    expressLeadTimeDays: expressFee?.lead ?? null,
    expressSurcharge: expressFee?.amount ?? null,
    freightPerShipment: first.freightPerShipment ?? textParsed.freightPerShipment,
    standardCharges: textParsed.standardCharges,
    replaceAll: parts.some((part) => part.replaceAll),
    declaredLineCount: parts.find((part) => part.declaredLineCount != null)?.declaredLineCount ?? null,
    source: parts.length > 1 || parts[0].source === "DOCUMENT" ? "MIXED" : parts[0].source,
  };
}
