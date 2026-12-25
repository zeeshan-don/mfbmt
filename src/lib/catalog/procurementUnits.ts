import { isKnownUnit } from "./units";
import { normalizeUnit } from "./normalize";

export function procurementUnit(raw: string | null | undefined): string | null {
  if (!raw?.trim() || /^qty\.?$/i.test(raw.trim())) return null;
  const value = raw.trim().toLowerCase().replace(/[²³]/g, (exponent) => exponent === "²" ? "2" : "3");
  // Keep the existing general procurement/legacy gate: an exact opaque code needs an explicit native table cell.
  const unit = /^(?:tons?|tonnes?|metric tons?)$/.test(value) ? "t" : value === "number" ? "pcs" : normalizeUnit(value);
  if (/^(?:rol|pac)$/.test(unit)) return null;
  return /^[a-z0-9 .]+$/.test(value) && isKnownUnit(unit) ? unit : null;
}

/** Exact native table unit field only: retain packaging code with no implied factor or alias. */
export function procurementTableUnit(raw: string | null | undefined): string | null {
  const token=raw?.trim().toLowerCase();
  return token && /^(?:rol|pac)$/.test(token) && isKnownUnit(token) ? token : procurementUnit(raw);
}
/** A quantity field must contain a number or a number followed by a separated unit. */
export function procurementQuantity(raw: string | null | undefined): { quantity: number | null; unit: string | null } {
  const match = raw?.trim().match(/^(\d{1,3}(?:[, ]\d{3})+(?:\.\d+)?|\d+\/\d+|\d+(?:[.,]\d+)?)(?:\s+([a-z][a-z0-9²³ .]*))?$/i);
  if (!match) return { quantity: null, unit: null };
  const unit = procurementUnit(match[2]);
  if (match[2] && !unit) return { quantity: null, unit: null };
  const [numerator, denominator] = match[1].split("/");
  const numeric = /^\d{1,3}(?:[, ]\d{3})+(?:\.\d+)?$/.test(numerator)
    ? Number(numerator.replace(/[, ]/g, ""))
    : Number(numerator.replace(",", "."));
  const quantity = denominator === undefined ? numeric : numeric / Number(denominator);
  const cleaned = Number.isFinite(quantity) ? Number(quantity.toFixed(10)) : quantity;
  return { quantity: Number.isFinite(cleaned) && cleaned > 0 ? cleaned : null, unit };
}
