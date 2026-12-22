import { procurementQuantity, procurementUnit } from "../catalog/procurementUnits";
import type { ExtractedTable } from "../intake/documents-core";
import type { CustomerPurchaseOrder } from "../ai/customerPo";

const normalized = (text: string) => text.normalize("NFKC").trim().replace(/\s+/g," ").toLowerCase();
type Row = { description: string; quantity: number; unit: string; price: number };

function priceCell(raw: string, currency: string): number | null {
  const m = /^(?:([A-Z]{3})\s+)?(\d+(?:\.\d{1,4})?)\s*$/i.exec(raw.trim());
  if (!m || (m[1] ?? currency).toUpperCase() !== currency) return null;
  const price = Number(m[2]);
  return price > 0 && Number.isFinite(price) ? price : null;
}

/** No draft if one current source cannot independently ground every row in the PO reading. */
export function exactConfirmationSourceRows(
  body: string, tables: readonly ExtractedTable[], lines: CustomerPurchaseOrder["lines"], currency: string,
): boolean {
  if (!/^[A-Z]{3}$/.test(currency) || lines.length === 0 || lines.length > 50) return false;
  const rows: Row[] = [];
  if (tables.length) {
    if (tables.length !== 1 || tables[0].confidence === "LOW" || tables[0].rows.length !== lines.length) return false;
    const table = tables[0];
    const headers = table.header.map(normalized);
    const indexes = [
      /^(?:item )?description$/, /^(?:quantity|qty)$/, /^(?:unit|uom|unit of measure)$/,
      /^unit price(?: \(?[a-z]{3}\)?)?$/,
    ].map(regex => headers.flatMap((value, i) => regex.test(value) ? [i] : []));
    if (indexes.some(group => group.length !== 1)) return false;
    const [desc, qty, unit, price] = indexes.map(group => group[0]);
    const headerCurrency = headers[price].match(/\b([a-z]{3})\)?$/)?.[1];
    if (headerCurrency && headerCurrency.toUpperCase() !== currency) return false;
    for (const row of table.rows) {
      if (row.merged || row.cells.length !== headers.length) return false;
      const order = procurementQuantity(row.cells[qty]);
      const u = procurementUnit(row.cells[unit]);
      const p = priceCell(row.cells[price], currency);
      if (!order.quantity || !u || (order.unit && order.unit !== u) || !p || !row.cells[desc]?.trim()) return false;
      if (!headerCurrency && !/^[A-Z]{3}\s/i.test(row.cells[price].trim())) return false;
      rows.push({ description: row.cells[desc], quantity: order.quantity, unit: u, price: p });
    }
  } else {
    const source = body.split(/\r?\n/);
    const names = source.flatMap((line, i) => {
      const match = /^\s*(?:item(?:\s+\d+)?|description|product)\s*:\s*(\S.*)$/i.exec(line);
      return match ? [{description:match[1],index:i}] : [];
    });
    if (names.length !== lines.length) return false;
    for (const [i, name] of names.entries()) {
      const block = source.slice(name.index + 1,names[i+1]?.index ?? source.length);
      const qty = block.flatMap(l => { const m = /^\s*(?:quantity|qty)\s*:\s*(.+)$/i.exec(l); return m ? [procurementQuantity(m[1])] : []; });
      const prices = block.flatMap(l => {
        const m = /^\s*unit price(?: delivered)?\s*:\s*([A-Z]{3}\s+.+)$/i.exec(l);
        return m ? [priceCell(m[1],currency)] : [];
      });
      if (qty.length !== 1 || prices.length !== 1 || !qty[0].quantity || !qty[0].unit || !prices[0]) return false;
      rows.push({ description:name.description,quantity:qty[0].quantity,unit:qty[0].unit,price:prices[0] });
    }
  }
  return new Set(lines.map(line => normalized(line.description))).size === lines.length &&
    rows.every(row => lines.filter(line => normalized(row.description) === normalized(line.description) &&
      row.quantity === line.quantity && row.unit === procurementUnit(line.unit) && row.price === line.unit_price).length === 1) &&
    new Set(rows.map(row=>normalized(row.description))).size === rows.length;
}
