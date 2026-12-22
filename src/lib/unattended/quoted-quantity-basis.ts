import { ambiguousTextOrderQuantityCell } from "../intake/orderQuantityNotation";
import { procurementQuantity, procurementUnit } from "../catalog/procurementUnits";

export type QuotedQuantityBasis = { quantity: number; unit: string };
export type QuoteBasisEvidence = { quoted: QuotedQuantityBasis | null; contradictory: boolean; stated: QuotedQuantityBasis[]; capacity: QuotedQuantityBasis | null; priceDenominators?: {count:number;unit:string|null}[] };
const label = /^(?:(?:amended|revised|quoted|pricing|priced)\s+(?:qty\.?|quantity)|(?:qty\.?|quantity)\s+(?:quoted|priced)|(?:we\s+)?(?:quote|quoted|price|pricing|priced)\s+for)(?=\s|[:=\-]|$)\s*[:=\-]?\s*/i;
const explicitHeader = /^(?:(?:amended|revised|quoted|pricing|priced) (?:qty|quantity)|(?:qty|quantity) (?:quoted|priced))\.?$/i;
const stockField = /^(?:(?:quantity|qty)\s+available|available(?:\s+(?:qty|quantity))?|availability|(?:in\s+)?stock(?:\s+(?:qty|quantity))?)(?=\s|[:=\-]|$)\s*[:=\-]?\s*/i;
const stockHeader = /^(?:(?:qty|quantity) available|available(?: (?:qty|quantity))?|availability|(?:in )?stock(?: (?:qty|quantity))?)$/i;
const unitHeader = /^(?:unit|uom|unit of measure)$/i;
function bound(raw: string, unit?: string): QuotedQuantityBasis | null {
  if (ambiguousTextOrderQuantityCell(raw)) return null;
  const field = procurementQuantity(raw);
  const separate = unit?.trim() ? procurementUnit(unit) : null;
  if (!field.quantity || (!field.unit && !separate) || (unit?.trim() && !separate) || (field.unit && separate && field.unit !== separate)) return null;
  return { quantity: field.quantity, unit: (field.unit ?? separate)! };
}
const identity = (q: QuotedQuantityBasis) => JSON.stringify([q.quantity,q.unit]);
export function explicitPriceDenominators(texts: string[]): {count:number;unit:string|null}[] {
  const found:{count:number;unit:string|null}[]=[];
  for(const text of texts){
    // Restrict to the unit-price cell, never shipping cost, packing, lead time or an item description.
    const m=text.trim().match(/(?:\b(?:AED|USD|EUR|GBP|SAR|QAR)\s*[\d,.]+|[\d,.]+\s*(?:AED|USD|EUR|GBP|SAR|QAR)|\b(?:unit\s+price|price|rate)(?:\s*[:=]?\s*[\d,.]+)?|^[\d,.]+)\s*(?:per\s+|\/\s*)(?:(\d+(?:\.\d+)?)\s*)?([a-z]+)/i);
    if(m)found.push({count:m[1]?Number(m[1]):1,unit:procurementUnit(m[2])});
  }
  return found;
}

export function textQuoteBasis(block: string): QuoteBasisEvidence {
  const quoted: QuotedQuantityBasis[] = [], stated: QuotedQuantityBasis[] = [];
  const stocks: (QuotedQuantityBasis | null)[] = [];
  let invalid = false;
  for (const part of block.split(/[|;\n]/).map(x => x.trim())) {
    if (stockField.test(part)) { stocks.push(bound(part.replace(stockField, ""))); continue; }
    if (label.test(part)) {
      const parsed = bound(part.replace(label, ""));
      if (parsed) { quoted.push(parsed); stated.push(parsed); } else invalid = true;
    } else {
      // A bare supply quantity can contradict an amendment; it never proves price scope on its own.
      if (ambiguousTextOrderQuantityCell(part)) invalid = true;
      const bare = bound(part);
      if (bare) stated.push(bare);
    }
  }
  const capacity = stocks.length === 1 ? stocks[0] : stocks.length === 0 ? quoted[0] ?? null : null;
  return { capacity, priceDenominators:explicitPriceDenominators(block.split(/[|;\n]/)), quoted: quoted[0] ?? null, contradictory: invalid || new Set(stated.map(identity)).size > 1, stated };
}
export function tableQuoteBasis(headers: string[], cells: string[]): QuoteBasisEvidence {
  const strip = (s: string) => s.trim().replace(/\s+/g," ");
  const q = headers.flatMap((s,i) => explicitHeader.test(strip(s)) ? [i] : []);
  const otherQty = headers.flatMap((s,i) => /^(?:quantity|qty)\.?$/i.test(strip(s)) ? [i] : []);
  const units = headers.flatMap((s,i) => unitHeader.test(strip(s)) ? [i] : []);
  const separate = units.length === 1 ? cells[units[0]] : undefined;
  const stated = [...q, ...otherQty].map(i => bound(cells[i] ?? "",separate)).filter((x): x is QuotedQuantityBasis => !!x);
  const stock = headers.flatMap((s,i) => stockHeader.test(strip(s)) ? [i] : []);
  const capacity = units.length > 1 ? null : stock.length === 1 ? bound(cells[stock[0]] ?? "", separate)
    : stock.length === 0 ? stated[0] ?? null : null;
  const priceFields=headers.flatMap((s,i)=>/\b(?:price|rate)\b/i.test(s)&&!/freight|shipping|basis|terms/i.test(s)?[s,cells[i]??""]:[]);
  return { capacity, priceDenominators:explicitPriceDenominators(priceFields), quoted: q.length === 1 && units.length <= 1 ? bound(cells[q[0]] ?? "", separate) : null,
    contradictory: [...q, ...otherQty].some(i => ambiguousTextOrderQuantityCell(cells[i] ?? "")) || q.length > 1 || units.length > 1 || (q.length > 0 && stated.length !== q.length + otherQty.length) ||
      new Set(stated.map(identity)).size > 1, stated };
}
