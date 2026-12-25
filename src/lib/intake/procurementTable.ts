import type { ExtractedTable } from "./documents-core";
import type { WorkbookCell, WorkbookRow } from "./workbookEvidence";
import { procurementQuantity, procurementUnit } from "../catalog/procurementUnits";
import { ambiguousTextOrderQuantityCell } from "./orderQuantityNotation";

type Column = {
  field: string;
  index: number;
  header: string;
  headerCells: WorkbookCell[];
  unit?: string;
};

export type DemandRow = {
  sheet: string | null;
  page: number | null;
  rowNumber: number;
  description: string;
  fields: Record<string, WorkbookCell>;
  /** Non-standard/project columns are retained verbatim instead of being discarded. */
  otherFields?: Record<string, WorkbookCell>;
  headers: Column[];
  quantity: number | null;
  quantityMethod: "numeric" | "delimited_quantity" | "formula_cache" | "calculated" | "unresolved";
  components: Array<{ header: string; address: string; cell: WorkbookCell | null }>;
  unit: string | null;
  issues: string[];
};

const fieldNames: Record<string, RegExp> = {
  description: /^(?:description(?: of (?:goods|materials?))?|(?:material|item|product|part)(?: description| name)|particulars?|scope of supply|product|item details)$/,
  itemNumber: /^(?:sr|sl|s|serial|line|item)(?: no| number| #)?$/,
  scheduleReference: /^(?:schedule|drawing|datasheet|document) (?:ref|reference|no|number)$/,
  tag: /^(?:tag|equipment tag|valve tag)(?: no| number| #)?$/,
  partNumber: /^(?:part|material)(?: no| number| code)|^sku$/,
  // End1Size / End2Size are common MTO headers. Keep their values separate:
  // End1Size is the primary size; End2Size is the secondary/reducing size.
  size: /^(?:nps|dn|nb|size|diameter|nominal (?:pipe )?size|dimension|end ?1 ?size|primary size|size ?1)$/,
  secondarySize: /^(?:end ?2 ?size|secondary size|size ?2)$/,
  missingDrawing: /^(?:missing drawing|drawing missing)$/,
  unit: /^(?:unit|units|uom|u m|unit of measure)$/,
  certification: /^(?:(?:mtc|material test) )?(?:certification|certificate|cert)|^mtc$/,
  material: /^(?:body )?material$|^moc$/,
  grade: /^(?:material )?grade$/,
  pressureRating: /^(?:pressure(?: rating| class)?|rating|class|pn)$/,
  schedule: /^(?:sch|schedule)$/,
  standard: /^(?:applicable |design )?(?:standard|specification|std)$/,
  endConnection: /^(?:end )?connections?$/,
};

const qty = /^(?:(final|total|required|order|requested|req)\s+)?(?:qty|quantity)(?:\s+(required|requested|final|total))?$/;
const summaryRow = /^(?:(?:grand\s+)?(?:sub\s*)?total\b|notes?\b|remarks?\b|continued\b|page\s+\d+\b|end of\b)/i;
const text = (cell?: WorkbookCell) => cell?.value == null ? "" : String(cell.value);
const headerText = (value: string) => value.toLowerCase().replace(/[._/]/g, " ").replace(/\s+/g, " ").trim();

/** A row of order data often has a unit in one column. That value is not a
 * second header row. Only an entire explicitly unit-only/merged continuation
 * may contribute a following cell to the physical header evidence. */
const unitHeaderRow = (row?: WorkbookRow) => !!row && Object.values(row.cells).every(cell =>
  !text(cell).trim() || cell.mergedFrom || procurementUnit(text(cell).replace(/^\((.*)\)$/, "$1")));
function mapColumns(row: WorkbookRow, next?: WorkbookRow): Column[] {
  const nextHeader = unitHeaderRow(next) ? next : undefined;
  return Object.entries(row.cells).flatMap(([key, cell]) => {
    const index = Number(key);
    const header = text(cell).trim();
    if (!header || cell.mergedFrom && cell.mergedFrom.replace(/\d+/g, "") === cell.address.replace(/\d+/g, "")) return [];
    const nextCell = nextHeader?.cells[index];
    const explicit = header.match(/\s*[(\[]([^()\[\]]+)[)\]]\s*$/);
    const base = headerText(explicit ? header.slice(0, explicit.index).trim() : header);
    const quantity = base.match(qty);
    const suffix = quantity ? null : base.match(/^((?:final |total |required |order )?(?:qty|quantity))\s+(.+)$/);
    const unit = procurementUnit(explicit?.[1] ?? suffix?.[2] ?? text(nextCell).replace(/^\((.*)\)$/, "$1"));
    const dimension = explicit?.[1] ?? text(nextCell).replace(/^\((.*)\)$/, "$1");
    const field = quantity || (suffix && unit)
      ? /^(?:final|total)$/.test(quantity?.[1] ?? quantity?.[2] ?? "") || /^(?:final|total) /.test(base) ? "finalQuantity" : "quantity"
      : Object.entries(fieldNames).find(([, pattern]) => pattern.test(base))?.[0] ?? "other";
    const useNext = !explicit && !suffix && Boolean(unit);
    return [{ field, index, header, headerCells: useNext && nextCell ? [cell, nextCell] : [cell],
      unit: field === "size" && /^(?:nps|nominal pipe size)$/.test(base) ? "in"
        : field === "size" && base === "dn" ? "DN"
        : field === "size" && /^(?:in|inch|mm)$/i.test(dimension) ? procurementUnit(dimension) ?? undefined
        : unit ?? undefined }];
  });
}

function isHeader(columns: Column[]): boolean {
  return columns.some((col) => col.field === "description")
    && columns.some((col) => col.field === "quantity" || col.field === "finalQuantity");
}

function columnIndex(letters: string) {
  return [...letters].reduce((index, letter) => index * 26 + letter.charCodeAt(0) - 64, 0);
}

function formulaInputs(formula: string, rowNumber: number): number[] | null {
  const source = formula.toUpperCase().replace(/[=$\s]/g, "");
  const sum = source.match(/^SUM\((.*)\)$/);
  const terms = sum ? sum[1].split(/[,;]/) : source.split("+");
  const columns: number[] = [];
  for (const term of terms) {
    const match = term.match(/^([A-Z]{1,3})(\d+)(?::([A-Z]{1,3})(\d+))?$/);
    if (!match || (!sum && match[3]) || Number(match[2]) !== rowNumber || (match[4] && Number(match[4]) !== rowNumber)) return null;
    const first = columnIndex(match[1]);
    const last = match[3] ? columnIndex(match[3]) : first;
    if (last < first || last - first > 100) return null;
    for (let index = first; index <= last; index += 1) columns.push(index);
  }
  return columns.length === new Set(columns).size ? columns : null;
}

function readQuantity(row: WorkbookRow, columns: Column[], target: Column | undefined, delimited: boolean): Pick<DemandRow, "quantity" | "quantityMethod" | "components"> & { inlineUnit: string | null; issue?: string } {
  const cell = target && row.cells[target.index];
  const result: Pick<DemandRow, "quantity" | "quantityMethod" | "components"> & { inlineUnit: string | null; issue?: string } = {
    quantity: null, quantityMethod: "unresolved", components: [], inlineUnit: null,
  };
  if (!cell || !target) return result;
  if (cell.formula) {
    const refs = formulaInputs(cell.formula, row.rowNumber);
    const allowed = refs?.every((index) => {
      const column = columns.find((entry) => entry.index === index);
      return column && index !== target.index &&
        (column.field === "quantity" || column.field === "missingDrawing" ||
          (column.field === "other" && /^(?:(?:qty|quantity)\b.*|\d+-[a-z]+-\d+[a-z0-9-]*)$/i.test(column.header.trim())));
    });
    result.components = (refs ?? []).flatMap((index) => {
      const column = columns.find((entry) => entry.index === index);
      const input = row.cells[index];
      const address = column?.headerCells[0].address.replace(/\d+$/, String(row.rowNumber));
      return column && address ? [{ header: column.header, address, cell: input ?? null }] : [];
    });
    const invalidInput = result.components.some(({ cell: input }) => input && (input.formula != null && input.value == null || input.value != null &&
      (typeof input.value !== "number" || !Number.isFinite(input.value) || input.value < 0)));
    const numericInputs = result.components.flatMap(({ cell: input }) =>
      typeof input?.value === "number" ? [input.value] : []);
    const sum = Number(numericInputs.reduce((total, value) => total + value, 0).toFixed(10));
    if (typeof cell.value === "number" && Number.isFinite(cell.value) && cell.value > 0) {
      return { ...result, quantity: cell.value, quantityMethod: "formula_cache",
        ...(invalidInput || (allowed && numericInputs.length > 0 && Math.abs(cell.value - sum) > 1e-9 * Math.max(1, cell.value))
          ? { issue: "quantity_formula_conflict" } : {}) };
    }
    if (cell.value == null && allowed && !invalidInput && numericInputs.length && sum > 0) {
      return { ...result, quantity: sum, quantityMethod: "calculated" };
    }
    return { ...result, issue: "quantity_formula_unresolved" };
  }
  if (typeof cell.value === "number" && Number.isFinite(cell.value) && cell.value > 0) {
    return { ...result, quantity: cell.value, quantityMethod: "numeric" };
  }
  if (delimited) {
    const raw = text(cell);
    if (ambiguousTextOrderQuantityCell(raw)) {
      const statedUnit = procurementUnit(raw.trim().replace(/^\d{1,3},\d{3}\s*/, ""));
      return { ...result, inlineUnit: statedUnit, issue: "quantity_notation_ambiguous" };
    }
    const parsed = procurementQuantity(raw);
    return { ...result, quantity: parsed.quantity, inlineUnit: parsed.unit, quantityMethod: parsed.quantity == null ? "unresolved" : "delimited_quantity" };
  }
  return result;
}

function asDelimited(table: ExtractedTable): WorkbookRow[] {
  const rows = [
    { rowNumber: (table.rows[0]?.rowNumber ?? 2) - 1, cells: table.header },
    ...table.rows,
  ];
  return rows.map((row) => ({
    rowNumber: row.rowNumber,
    cells: Object.fromEntries(row.cells.map((value, index) => [index + 1, { address: `column ${index + 1}, row ${row.rowNumber}`, value }])),
  }));
}

export function readDemandTable(table: ExtractedTable, delimited = false): { rows: DemandRow[]; recognized: boolean; issues: string[] } {
  const rows = table.workbook?.rows ?? asDelimited(table);
  const demand: DemandRow[] = [];
  const issues = new Set<string>();
  let columns: Column[] = [];
  let mappedIndices = new Set<number>();
  for (let offset = 0; offset < rows.length; offset += 1) {
    const row = rows[offset];
    const next = rows[offset + 1]?.rowNumber === row.rowNumber + 1 ? rows[offset + 1] : undefined;
    const mapped = mapColumns(row, next);
    if (isHeader(mapped)) {
      columns = mapped;
      mappedIndices = new Set(columns.map((column) => column.index));
      if (next && mapped.some((column) => column.headerCells.length > 1) &&
        unitHeaderRow(next)) offset += 1;
      continue;
    }
    if (!columns.length) continue;
    const descriptions = columns.filter((column) => column.field === "description");
    const descCell = row.cells[descriptions[0].index];
    const description = text(descCell);
    const serial = columns.find((column) => column.field === "itemNumber" || column.field === "tag" || column.field === "partNumber");
    const identity = serial && text(row.cells[serial.index]).trim();
    const totals = columns.filter((column) => column.field === "finalQuantity");
    const qtyColumns = totals.length ? totals : columns.filter((column) => column.field === "quantity");
    const target = qtyColumns.length === 1 ? qtyColumns[0] : undefined;
    if (!description.trim() && !identity && Object.values(row.cells).some((cell) => summaryRow.test(text(cell).trim()))) continue;
    if ((!description.trim() || summaryRow.test(description.trim())) && !identity && !(target && row.cells[target.index]?.value != null)) continue;
    if (summaryRow.test(description.trim())) continue;
    const reading = readQuantity(row, columns, target, delimited);
    const rowIssues = new Set<string>();
    if (descriptions.length !== 1 || qtyColumns.length !== 1) rowIssues.add("ambiguous_column_mapping");
    if (!description.trim()) rowIssues.add("description_missing");
    if (row.hidden || table.workbook?.hidden) rowIssues.add("hidden_source_row");
    if (descCell?.mergedFrom) rowIssues.add("merged_product_description");
    if (reading.issue) rowIssues.add(reading.issue);
    if (reading.quantity == null) rowIssues.add("quantity_missing_or_invalid");
    const fields: Record<string, WorkbookCell> = {};
    const otherFields: Record<string, WorkbookCell> = Object.create(null);
    const preserve = (header: string, cell: WorkbookCell) => {
      let key = header;
      while (Object.hasOwn(otherFields, key)) key += ` [${cell.address}]`;
      otherFields[key] = cell;
    };
    for (const col of columns) {
      const name = col === target ? "quantity" : col.field;
      const headerCell = col.headerCells[0];
      const sourceCell = row.cells[col.index] ?? {
        address: headerCell.address.replace(/\d+$/, String(row.rowNumber)), value: null,
        ...(headerCell.hidden ? { hidden: true } : {}),
      };
      if (name === "other" || (col !== target && ["quantity", "finalQuantity"].includes(col.field)) || fields[name]) {
        preserve(col.header, sourceCell);
      } else fields[name] = sourceCell;
    }
    for (const [index, cell] of Object.entries(row.cells)) {
      if (!mappedIndices.has(Number(index)) && (cell.value != null || cell.formula)) preserve(`Column ${index}`, cell);
    }
    const statedUnit = procurementUnit(text(fields.unit));
    const candidates = [...new Set([statedUnit, reading.inlineUnit, target?.unit].filter(Boolean))];
    const invalidUnit = Boolean(text(fields.unit).trim() && !statedUnit);
    const unit = !invalidUnit && candidates.length === 1 ? candidates[0]! : null;
    if (!unit) rowIssues.add(candidates.length > 1 ? "unit_conflict" : "unit_missing_or_invalid");
    if (rowIssues.has("ambiguous_column_mapping")) issues.add("ambiguous_column_mapping");
    demand.push({ sheet: table.sheet, page: table.page, rowNumber: row.rowNumber, description, fields,
      otherFields, headers: columns, quantity: reading.quantity, quantityMethod: reading.quantityMethod, components: reading.components,
      unit, issues: [...rowIssues] });
  }
  return { rows: demand, recognized: Boolean(columns.length), issues: [...issues] };
}
