import { procurementUnit } from "../catalog/procurementUnits";

const inlineQuantity = /(?<![\p{L}\d.,/])(\d+(?:[.,]\d+)+)[ \t]*([a-z]+)\b/giu;
const oneComma = /^\d{1,3},\d{3}$/;
const commaGrouping = /^(?:\d{1,3}(?:,\d{3}){2,}(?:\.\d+)?|\d{1,3}(?:,\d{3})+\.\d+)$/;
const dotGrouping = /^(?:\d{1,3}(?:\.\d{3}){2,}(?:,\d+)?|\d{1,3}(?:\.\d{3})+,\d+|\d+,\d{1,2})$/;

export const ambiguousOrderQuantityReason="The original order quantity uses a comma that may mean a decimal or a thousands separator. Ask for the quantity in unambiguous notation before sourcing.";

/** A mapped *text* quantity cell has a role, but not necessarily a locale.
 * Typed numeric workbook values use their actual value instead of this check. */
export function ambiguousTextOrderQuantityCell(raw: string): boolean {
  const match = raw.trim().match(/^(\d{1,3},\d{3})(?:\s+([a-z][a-z0-9²³ .]*))?$/i);
  return Boolean(match && (!match[2] || procurementUnit(match[2])));
}

/** Read only quantity tokens bound to explicit units in the current request.
 * One comma plus exactly three places can be a grouping or decimal separator.
 * A second truly explicit grouping example in the same request can establish
 * a consistent convention; sender country, price and size never authorize one.
 */
export function ambiguousInlineOrderQuantities(authoredBody:string) {
  const tokens=[...authoredBody.matchAll(inlineQuantity)].flatMap(m=>{
    const u=procurementUnit(m[2]);
    // Dimension syntax may describe the product, so don't lend it locale
    // authority to resolve a piece/weight order elsewhere in the message.
    return u ? [{raw:m[1], unit:u, linear:/^(?:m|mm|cm|km|in|inch|ft|yd)$/.test(u)}] : [];
  });
  const relevant=tokens.filter(t=>!t.linear);
  const clearlyGrouped=relevant.some(t=>commaGrouping.test(t.raw));
  const conflicting=relevant.some(t=>dotGrouping.test(t.raw));
  // A length can be ordered, but if it is ambiguous no dimension context
  // or conversion can be assumed merely to avoid a review.
  return clearlyGrouped && !conflicting ? [] : tokens.filter(({raw})=>oneComma.test(raw));
}


/** Both possible readings of an ambiguous quantity in an independently bound
 * source excerpt. Neither value is safe to publish as an order quantity. */
export function ambiguousInlineAmountInterpretations(excerpt: string, unit: string | null | undefined): number[] {
  const explicitUnit = procurementUnit(unit);
  if (!explicitUnit) return [];
  return [...new Set(ambiguousInlineOrderQuantities(excerpt).filter(token => token.unit === explicitUnit)
    .flatMap(token => [Number(token.raw.replace(",", "")), Number(token.raw.replace(",", "."))]))];
}
