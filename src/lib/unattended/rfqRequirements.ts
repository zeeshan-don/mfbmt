export const rfqRequirementWording = {
  exw: "Requested quote basis: EXW (Ex Works). Please identify your named collection point and say whether loading is included.",
  datasheet: "Required from supplier: Manufacturer datasheets for the offered items.",
  packaging: "Required from supplier: Packaging details for the offered items.",
  grossWeight: "Required from supplier: Gross weight, including packaging, with the unit of measure.",
} as const;

export type RfqRequirement = keyof typeof rfqRequirementWording;
const requirementOrder = Object.keys(rfqRequirementWording) as RfqRequirement[];
export const rfqRequirementLines = (requirements: readonly RfqRequirement[] = []) =>
  requirements.map(key => rfqRequirementWording[key]);

const exw = /\b(?:EXW|ex[\s\u2010-\u2015-]+works)\b/i;
const otherBasis = /\b(?:FCA|CPT|CIP|DAP|DPU|DDP|FAS|FOB|CFR|CIF)\b|\b(?:delivered\s+(?:price|basis)|freight\s+included)\b/i;
const requestWords = /\b(?:please|kindly|must|required|mandatory|provide|include|submit|send|attach)\b/i;
const uncertain = /\b(?:no|not|never|instead|alternativ(?:e|ely)|optional|if|unless|where available|either|or|omit|old|previous)\b/i;
const fields = {
  datasheet: /\b(?:technical\s+)?data[\s-]*sheets?\b/i,
  packaging: /\b(?:packaging|packing)\s+details\b/i,
  grossWeight: /\bgross\s+weight\b/i,
} as const;

function clauses(text: string) {
  return text.replace(/\r\n?/g, "\n")
    .split(/[\n;]+|(?<=[.!?])\s+(?=[A-Z])/).map(value => value.trim()).filter(Boolean);
}
/** A missing proof means do not send if the unverified text suggests a
 * commercial requirement. A bare product/datasheet reference is not a request. */
export function mentionsRfqRequirements(text: string): boolean {
  return clauses(text).some(clause => exw.test(clause) || (requestWords.test(clause) &&
    Object.values(fields).some(pattern => pattern.test(clause))));
}

/** Read only a previously verified current authored turn. Unknown/mixed terms
 * are held, not relaxed to the default quote or rewritten as a different basis. */
export function authoredRfqRequirements(text: string): RfqRequirement[] | null {
  const sections = clauses(text);
  const requirements = new Set<RfqRequirement>();
  if (sections.some(clause => exw.test(clause))) {
    const basis = sections.filter(clause => exw.test(clause));
    // "Appreciate it if you could provide a quote" is polite solicitation,
    // not a conditional price basis. Actual conditions remain a hold.
    const substantive = basis[0].replace(/\bappreciate\s+it\s+if\s+you\s+(?:could|can|would)\b/i, "");
    if (basis.length !== 1 || uncertain.test(substantive) || sections.some(clause =>
      (otherBasis.test(clause) && (/\b(?:quote|quotation|price|incoterms?|terms|basis|alternative|instead)\b/i.test(clause) || exw.test(clause))) ||
      /\b(?:pick[\s-]*up|collection)\s*(?:point|place|location)?\s*(?:from|at|:)\s+\S/i.test(clause))) return null;
    if (!/\b(?:quote|quotation|quoting|price|offer|bid)\b.{0,100}\b(?:EXW|ex[\s\u2010-\u2015-]+works)\b|\b(?:incoterms?|quote basis|quote terms)\s*[:=]\s*(?:EXW|ex[\s\u2010-\u2015-]+works)\b/i.test(basis[0])) return null;
    const token = basis[0].match(exw)!;
    const tail = basis[0].slice((token.index ?? 0) + token[0].length).trim();
    // A separately named EXW location or edition is a different deal. Don't
    // drop it or substitute a location without its own source proof.
    if (!/^(?:terms?\b)?(?:\s*(?:for\s+(?:the\s+)?(?:following|below|listed)\s+(?:items?|products?|materials?)))?\s*(?:at\s+(?:your\s+)?earliest\s+convenience\s*)?[,.:!?]*$/i.test(tail)) return null;
    requirements.add("exw");
  }
  for (const [key, pattern] of Object.entries(fields) as [Exclude<RfqRequirement, "exw">, RegExp][]) {
    const related = sections.filter(clause => requestWords.test(clause) && pattern.test(clause));
    if (!related.length) continue;
    if (related.some(clause => uncertain.test(clause))) return null;
    // A request for named deliverables, not a technical source appendix or a
    // sentence noting that the buyer has already provided these documents.
    if (!related.some(clause => /\b(?:please|kindly)\b.{0,35}\b(?:provide|include|submit|send|attach)\b|\b(?:must|shall)\s+(?:provide|include|submit|send|attach)\b|\b(?:is|are)\s+(?:required|mandatory)\b/i.test(clause))) return null;
    requirements.add(key);
  }
  return requirementOrder.filter(key => requirements.has(key));
}

export function readFrozenRfqRequirements(value: unknown): RfqRequirement[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some(key => typeof key !== "string" || !Object.hasOwn(rfqRequirementWording, key))) return null;
  const normalized = requirementOrder.filter(key => value.includes(key));
  return normalized.length === value.length && normalized.every((key, index) => key === value[index]) ? normalized : null;
}

function declaredLines(text: string): string[] {
  return text.split(/\r?\n/).map(value => value.trim().replace(/^-\s+/, ""))
    .filter(value => /^(?:Requested quote basis|Required from supplier)\s*:/i.test(value));
}

export function queuedRfqRequirementsMatch(body: string, html: string | null, requirements: readonly RfqRequirement[] | null): boolean {
  if (requirements === null) return false;
  const expected = rfqRequirementLines(requirements);
  const match = (lines: string[]) =>
    lines.length === expected.length && expected.every(line => lines.filter(candidate => candidate === line).length === 1);
  // HTML is optional for plain-text amendments, but it must not diverge when
  // supplied: some providers deliver the HTML alternative on its own.
  const htmlText = html?.replace(/<\/(?:p|li|div|tr|td)>|<br\s*\/?>/gi, "\n").replace(/<[^>]+>/g, "");
  const contradictsExw = (text: string) => /\b(?:delivery destination|delivered unit price|required delivery date)\s*[:.]?|\bfreight\s+listed\s+separately\b/i.test(text);
  return match(declaredLines(body)) && (htmlText === undefined || match(declaredLines(htmlText))) &&
    (!requirements.includes("exw") || (!contradictsExw(body) && (htmlText === undefined || !contradictsExw(htmlText))));
}
