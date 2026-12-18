type RfqLineSpec = { description: string; size?: string | null; schedule?: string | null; extractedJson?: string | null; industrialSpecJson?: string | null };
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
  return details.length ? description + " (" + details.join("; ") + ")" : description;
}
