type RfqLineSpec = { description: string; brand?: string | null; size?: string | null; schedule?: string | null; extractedJson?: string | null; industrialSpecJson?: string | null };
function object(value: unknown): Record<string, unknown> { return value && typeof value === "object" ? value as Record<string, unknown> : {}; }
function parse(raw?: string | null): Record<string, unknown> { try { return object(JSON.parse(raw ?? "{}")); } catch { return {}; } }
function written(value: unknown): string | null { return typeof value === "string" && value.trim() && !/^(?:unknown|not stated|n\/?a|missing|-+)$/i.test(value.trim()) ? value.trim() : null; }
const alnum = (value: string) => value.toUpperCase().replace(/[^A-Z0-9.\/]+/g, " ").trim();
const sizeToken = /(?:^|\b(?:NPS|DN|size)\s*[:=]?\s*)(\d+(?:[ .\/-]\d+)*)(?![\d.])/gi;
const unitsSize = /(^|[^\d.])(\d+(?:[ .\/-]\d+)*)\s*(?:"|″|in(?:ch(?:es)?)?\b)/gi;
const paired = /(^|[^\d.])(\d+(?:[ .\/-]\d+)*)\s*(?:"|″|in(?:ch(?:es)?)?)?\s*[x×]\s*(\d+(?:[ .\/-]\d+)*)(?![\d.])/gi;
const sch = /\b(?:schedule|sch|s)[\s-]*(\d+[a-z]?)(?=\W|$)/gi;
export function rfqLineDescription(item: RfqLineSpec): string {
  const attrs = object(parse(item.industrialSpecJson).attributes);
  const extra = object(parse(item.extractedJson).otherSpecs);
  const primary = written(attrs.size) ?? written(item.size);
  const secondary = written(attrs.secondarySize) ?? written(extra.secondarySize);
  const schedule = written(attrs.schedule) ?? written(item.schedule);
  const manufacturer = written(attrs.manufacturer) ?? written(item.brand);
  const partNumber = written(attrs.partNumber);
  const model = written(attrs.model);
  const description = item.description;
  const details: string[] = [];
  if (primary && secondary) {
    if (![...description.matchAll(paired)].some(m => alnum(m[2]) === alnum(primary) && alnum(m[3]) === alnum(secondary)))
      details.push("Size " + primary + " × " + secondary + " (end 1 × end 2)");
  } else if (primary) {
    const number = alnum(primary);
    const present = /^[\d .\/-]+$/.test(primary) ? [...description.matchAll(sizeToken)].some(m => alnum(m[1]) === number) || [...description.matchAll(unitsSize)].some(m => alnum(m[2]) === number) : (" " + alnum(description) + " ").includes(" " + number + " ");
    if (!present) details.push("Size " + primary);
  } else if (secondary) details.push("End 2 size " + secondary);
  if (schedule) {
    const parsed = [...schedule.matchAll(sch)][0]?.[1] ?? (/^\d+[a-z]?$/i.test(schedule) ? schedule : null);
    const present = parsed ? [...description.matchAll(sch)].some(m => m[1].toLowerCase() === parsed.toLowerCase()) : (" " + alnum(description) + " ").includes(" " + alnum(schedule) + " ");
    if (!present) details.push(/^\d/.test(schedule) ? "Schedule " + schedule : schedule);
  }
  if (manufacturer) {
    const present = (" " + alnum(description) + " ").includes(" " + alnum(manufacturer) + " ");
    if (!present) details.push("Manufacturer " + manufacturer);
  }
  if (partNumber) {
    const present = (" " + alnum(description) + " ").includes(" " + alnum(partNumber) + " ");
    if (!present) details.push("P/N " + partNumber);
  }
  if (model) {
    const present = (" " + alnum(description) + " ").includes(" " + alnum(model) + " ");
    if (!present) details.push("Model " + model);
  }
  return details.length ? description + " (" + details.join("; ") + ")" : description;
}


/** Rendering only: the plan, supplier thread, and workbook values stay unchanged. */
const dimensioned = /\b(?:o\.?\s*d\.?|i\.?\s*d\.?|outside\s+diameter|inside\s+diameter)\b|\b(?:dn|nps|nb)\s*\d|\d\s*(?:mm|cm|in(?:ch(?:es)?)?)\b|\d\s*["″]/i;
const pipingFamilies: ReadonlyArray<readonly [RegExp, RegExp]> = [
  [/\b(?:flanges?|flg|blrf|wnrf|swrf)\b/i, /\bB\s*16\s*\.\s*(?:5|47)\b/i],
  [/\b(?:tees?|elbows?|EL[ -]?(?:45|90)|reducers?|caps?|couplings?|unions?|nipples?|fittings?|return[ -]bends?|crosses?|plugs?|swages?)\b/i, /\bB\s*16\s*\.\s*(?:9|11|28)\b/i],
  [/\b(?:weldolets?|sockolets?|threadolets?|latrolets?|elbolets?|nipolets?|(?:(?:butt|socket)[ -]weld|threaded|branch)[ -]outlets?)\b/i, /\b(?:MSS\s*)?SP[ -]*97\b/i],
  [/\bpipes?\b/i, /\bB\s*36\s*\.\s*(?:10|19)M?\b/i],
  [/\b(?:VLV|valves?)\b/i, /\b(?:API\s*(?:600|602|603|608|609|6D)|B\s*16\s*\.\s*34)\b/i],
];

export function hasUnambiguousRfqNominalContext(description: string): boolean {
  return !dimensioned.test(description) && pipingFamilies.some(([family, standard]) => family.test(description) && standard.test(description));
}

// Common nominal piping designations expressed as numbers for validation only;
// the supplied text (e.g. 1.5 or 1-1/2) is always kept in the rendered message.
const nominalValues = new Set([0.125, 0.25, 0.375, 0.5, 0.75, 1, 1.25, 1.5, 2, 2.5, 3, 3.5, 4, 5, 6, 8, 10,
  12, 14, 16, 18, 20, 22, 24, 26, 28, 30, 32, 34, 36, 38, 40, 42, 44, 46, 48, 50, 52, 54, 56, 58, 60]);
export function isBareRfqNominalSize(value: string): boolean {
  const raw = value.trim();
  const fraction = raw.match(/^(?:(\d+)[ -])?(\d+)\s*\/\s*([1-9]\d*)$/);
  const number = fraction ? Number(fraction[1] ?? 0) + Number(fraction[2]) / Number(fraction[3])
    : /^\d+(?:\.\d+)?$/.test(raw) ? Number(raw) : NaN;
  return nominalValues.has(number);
}

/** Only interpret size fields added from item metadata, not free-standing
 * numbers or pair-shaped strings in the original line description. */
export function labelRfqNominalSizes(description: string): string {
  if (!hasUnambiguousRfqNominalContext(description)) return description;
  return description
    .replace(/\(Size\s+([^();]+?)\s+([x×])\s+([^();]+?)(\s+\(end 1\s+[x×]\s+end 2\))(?=\s*[;)])/i,
      (source, end1: string, separator: string, end2: string, order: string) =>
        isBareRfqNominalSize(end1) && isBareRfqNominalSize(end2) ? `(NPS ${end1} ${separator} NPS ${end2}${order}` : source)
    .replace(/\(Size\s+([^();]+?)(?=\s*[;)])/i,
      (source, size: string) => isBareRfqNominalSize(size) ? `(NPS ${size}` : source)
    .replace(/\(End 2 size\s+([^();]+?)(?=\s*[;)])/i,
      (source, size: string) => isBareRfqNominalSize(size) ? `(End 2: NPS ${size}` : source);
}

function withinQuantityNoise(value: number, exact: number): boolean {
  return Number.isFinite(exact) && exact > 0 && Math.abs(value - exact) <= Math.abs(value) * Number.EPSILON * 12;
}

/** Remove long binary floating-point tails, not ordinary decimal precision. */
export function formatRfqQuantity(value: number, exactRequested?: number): string {
  const original = String(value);
  // When the full requested amount is being sourced and verified equal, prefer
  // the literal source value, including its meaningful precision.
  if (exactRequested !== undefined && withinQuantityNoise(value, exactRequested)) return String(exactRequested);
  if (!/^\d+\.\d*?(?:0{7,}|9{7,})\d{0,3}$/.test(original)) return original;
  const rounded = Number(value.toPrecision(15));
  const candidate = String(rounded);
  return original.length - candidate.length >= 6 && withinQuantityNoise(value, rounded) ? candidate : original;
}
