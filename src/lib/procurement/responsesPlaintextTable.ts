import { procurementUnit, procurementQuantity } from "../catalog/procurementUnits";
import {parseVerticalDemandTable,parseVerifiedTabularDemandTable} from "./responsesVerticalTable";
import {ambiguousTextOrderQuantityCell} from "../intake/orderQuantityNotation";
import {authoredBoltDescriptionConflict,indexedBodyNoteConflicts} from "../intake/indexedBodyNoteConflicts";

/** A literal current-source table candidate. This is not an extraction or an authorization.
 * The caller must independently bind a model proposal to every exact field and source version. */
export type PlaintextTableRow = {
  sourceLine: number;
  headerLine: number;
  unitSpan: { sourceLine: number; from: number; to: number };
  quantitySpan: { sourceLine: number; from: number; to: number };
  description: string;
  quantityText: string;
  unitText: string;
  sourceLines: number[];
  rawText: string;
  /** Only explicit vertical identity columns; full original description remains authoritative. */
  identityFields?: {label:"manufacturer"|"partNumber"|"item";sourceLine:number;from:number;to:number;text:string}[];
  literalCoreAlternatives?: string[];
  /** Separate written short description and exact physical Item Text must survive the combined native display. */
  orderDescription?:string; technicalNote?:string; technicalConflicts?:Array<{field:string;reason:string}>; quantityAmbiguous?:true;
  originalColumns?:Array<{label:string;text:string;sourceLines:number[]}>;
  /** Exact dedicated UOM cell was present, but not a recognized procurement unit. No normalized unit or firm offer is inferred. */
  unitUnresolved?:true;
};
export type PlaintextDemandTable = {
  scope: "none" | "recognized" | "ambiguous";
  rows: PlaintextTableRow[];
  claimedLines: number[];
  unresolved: number[];
  ownerByLine: Array<{ sourceLine: number; owner: number }>;
};
const normalize = (s: string) => s.trim().replace(/\s+/g, " ");
const empty = (): PlaintextDemandTable => ({ scope: "none", rows: [], claimedLines: [], unresolved: [], ownerByLine: [] });
// The explicit source header must give all ordered roles, including the trailing note field.
// An arbitrary numbered list or a repeated marker by itself never grants table authority.
const header = /^(?:number|no\.?|pos\.?|position|line(?:\s+(?:number|no\.?))?)\s+description\s+(?:unit\s+of\s+measure|uom|unit)\s+(?:quantity|qty)\s+(?:external\s*note|item\s*text|long\s*text)$/i;
const headerLike = /^(?:number|no\.?|pos\.?|position|line(?:\s+(?:number|no\.?))?)\s+description\s+.*(?:\b(?:unit|uom|qty|quantity)\b)/i;
const marker = /;\s*item\s+text\s*:/gi;
const markerLike = /\bitem\s+text\s*:/i;
const requestCue = /\b(?:please|kindly)\b[^\r\n]{0,110}\b(?:quote|quotation|price|offer|provide|submit|send|supply)\b|\b(?:request\s+for\s+quotation|request\s+to\s+quote|rfq)\b/i;
const historical = /^(?:\s*>|\s*(?:from|sent|to|cc|subject)\s*:|\s*[-_]{2,}\s*(?:original|forwarded)\s+message|\s*(?:original|forwarded|previous)\s+message\s*:|\s*on\s+.+\s+wrote:)/i;
const signature = /^(?:kind\s+|best\s+|warm\s+)?(?:regards|sincerely|thanks(?:\s+and\s+regards)?|yours\s+sincerely|cordially)[,.!]?$/i;
const administrative = /\b(?:payment|invoice|bank\s+account|bank\s+details|shipping\s+address|delivery\s+address|terms\s+and\s+conditions|price|pricing|discount|vat|tax|total\s+amount|quotation\s+ref(?:erence)?|rfq\s+ref(?:erence)?|purchase\s+order\s+no|recipient|contact\s+details)\b/i;
const untrusted = /@|https?:\/\/|www\.|\b(?:ignore|override|password|credentials|payment\s+instructions|send\s+to|change\s+recipient|do\s+not\s+quote|not\s+required|cancel(?:led|ed)?|instead\s+of|replace\s+with|previous\s+quote)\b|\b(?:ordered?|requested|total)\s+(?:qty|quantity)\s*:/i;
const quantityPattern = /\s+((?:[1-9]\d{0,8}|[1-9]\d{0,2}(?:,\d{3}){1,2}|0)(?:\.\d{1,4})?)$/;
type Span = { sourceLine: number; from: number; to: number };
type Anchor = { ordinal: number; sourceLine: number; product: string; quantityText: string; unitText: string; unitSpan: Span; quantitySpan: Span; note: string };
function parseAnchor(line: string, sourceLine: number): Anchor | null {
  const markers = [...line.matchAll(marker)];
  if (markers.length !== 1 || markers[0].index === undefined) return null;
  const at = markers[0].index;
  const prefix = line.slice(0, at).trimEnd();
  const start = /^\s*(\d{1,3})\s+(.+)$/.exec(prefix);
  if (!start || !Number.isSafeInteger(Number(start[1])) || Number(start[1]) < 1 || String(Number(start[1])) !== start[1]) return null;
  const body = start[2], bodyOffset = prefix.length - body.length, amount = quantityPattern.exec(body);
  if (!amount || amount.index === undefined) return null;
  const quantityText = amount[1];
  const quantity = procurementQuantity(quantityText);
  if (quantity.quantity === null || quantity.unit !== null || quantity.quantity > 1e9) return null;
  const beforeAmount = body.slice(0, amount.index).trimEnd();
  const splits: Array<{ product: string; unitText: string; unitSpan: Span }> = [];
  for (const sep of beforeAmount.matchAll(/\s+/g)) {
    const at = sep.index ?? 0;
    const unitText = beforeAmount.slice(at + sep[0].length);
    const product = beforeAmount.slice(0, at).trim();
    if (unitText.length > 24 || product.length < 2 || !/[\p{L}]/u.test(product) || !procurementUnit(unitText)) continue;
    const from=bodyOffset+at+sep[0].length;
    splits.push({ product, unitText, unitSpan:{sourceLine,from,to:from+unitText.length} });
  }
  // Multiple valid suffix interpretations are ambiguous, even when they normalize to the same unit.
  if (splits.length !== 1) return null;
  const product=splits[0].product, finalUnit=procurementUnit(splits[0].unitText);
  // The short-description column cannot contain a second possible ordered field.
  // Discrete count/pack units (or the same exact normalized order unit) paired with
  // another number are ambiguous there. Technical measurements in the declared
  // Item Text column remain literal, not alternate order quantities.
  if(/\b(?:qty|quantity|uom|unit\s+of\s+measure)\s*:/i.test(product))return null;
  const discrete=new Set(["pcs","set","box","pack","kit","roll","pair","bundle","bag","lot","dozen"]);
  const productTokens=product.split(/\s+/);
  for(let i=0;i+1<productTokens.length;i++){
    const a=productTokens[i].replace(/[,;:]$/,""),b=productTokens[i+1].replace(/[,;:]$/,"");
    for(const [u,q] of [[a,b],[b,a]]){
      const unit=procurementUnit(u),quantity=procurementQuantity(q);
      if(unit&&(unit===finalUnit||discrete.has(unit))&&quantity.quantity!==null&&quantity.unit===null)return null;
    }
  }
  const note = line.slice(at + markers[0][0].length).trim();
  const quantityFrom=bodyOffset+amount.index+amount[0].length-quantityText.length;
  return { ordinal: Number(start[1]), sourceLine, ...splits[0], quantityText, quantitySpan:{sourceLine,from:quantityFrom,to:quantityFrom+quantityText.length}, note };
}
function invalidText(s: string): boolean {
  return s.length > 600 || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(s) || historical.test(s) || untrusted.test(s) || administrative.test(s);
}
function competingUnmarkedRow(s: string, outside=false): boolean {
  // A candidate independent order row missing the explicitly declared note marker
  // cannot be silently consumed as another row's technical continuation.
  const prefix = /^\d{1,3}[.)]?\s+(.+)$/.exec(s);
  const text = prefix?.[1] ?? (outside || /\s[-|]\s*|\t/.test(s) ? s : "");
  if (!text) return false;
  const qtyAtEnd = quantityPattern.exec(text);
  if (qtyAtEnd?.index !== undefined) {
    const before = text.slice(0, qtyAtEnd.index);
    for (const sep of before.matchAll(/\s+/g)) {
      const suffix = before.slice((sep.index ?? 0) + sep[0].length).trim();
      if (suffix.length <= 24 && procurementUnit(suffix) && /[\p{L}]/u.test(before.slice(0,sep.index))) return true;
    }
  }
  for (const sep of text.matchAll(/\s+/g)) {
    const at = sep.index ?? 0, suffix = text.slice(at + sep[0].length).trim(), before = text.slice(0, at);
    const q=quantityPattern.exec(before);
    if (suffix.length <= 24 && procurementUnit(suffix) && q?.index!==undefined && /[\p{L}]/u.test(before.slice(0,q.index))) return true;
  }
  return false;
}
export function parsePlaintextDemandTable(body: string, options?: { hasQuotedHistory?: boolean;nativeBodyTableVerified?:boolean }): PlaintextDemandTable {
  if (typeof body !== "string" || !body.length) return empty();
  const tabular=parseVerifiedTabularDemandTable(body,options);if(tabular.scope!=="none")return tabular;
  const lines = body.split(/\r?\n/), clean = lines.map(normalize);
  const headers = clean.flatMap((s, i) => header.test(s) ? [i] : []);
  const halfHeaders = clean.flatMap((s, i) => headerLike.test(s) && !header.test(s) ? [i] : []);
  const markerLines = clean.flatMap((s, i) => markerLike.test(s) ? [i] : []);
  if (!headers.length && !halfHeaders.length && !markerLines.length) return parseVerticalDemandTable(body, options);
  const claimedLines = lines.map((_, i) => i + 1);
  const ambiguous = (): PlaintextDemandTable => ({
    scope: "ambiguous", rows: [], claimedLines,
    unresolved: [...new Set([...markerLines, ...headers, ...halfHeaders, ...clean.flatMap((s,i)=>competingUnmarkedRow(s,true)?[i]:[])].map(i => i + 1))].sort((a,b) => a-b),
    ownerByLine: [],
  });
  if (body.length > 120000 || lines.length > 2000 || options?.hasQuotedHistory || headers.length !== 1 || halfHeaders.length || !markerLines.length) return ambiguous();
  const headerIndex = headers[0];
  if (markerLines.some(i => i <= headerIndex) || clean.some(s => historical.test(s))) return ambiguous();
  // A column header defines the roles, not the role of the message. Require an explicit
  // request in contemporaneous authored preamble; never infer buyer demand from a table.
  const preamble = clean.slice(0, headerIndex);
  if (!preamble.some(s => requestCue.test(s)) || preamble.some(s => historical.test(s) || untrusted.test(s) || competingUnmarkedRow(s,true))) return ambiguous();
  const rows: PlaintextTableRow[] = [], ownerByLine: PlaintextDemandTable["ownerByLine"] = [];
  let current: { anchor: Anchor; notes: string[]; sourceLines: number[] } | null = null;
  let ended = false, explicitFooter = false;
  const finish = (): boolean => {
    if (!current) return false;
    const note = normalize(current.notes.join(" "));
    if (!note || !/[\p{L}\p{N}]/u.test(note)) return false;
    const description = normalize(current.anchor.product + " " + note);
    if (description.length > 600 || invalidText(description) || current.sourceLines.length > 20) return false;
    const technicalNote=current.sourceLines.map((n,i)=>i===0?lines[n-1].slice(lines[n-1].search(/;\s*item\s+text\s*:/i)).trim():lines[n-1].trim()).join("\n");
    const conflicts=indexedBodyNoteConflicts(current.anchor.product,technicalNote);
    for(const c of authoredBoltDescriptionConflict(current.anchor.product))if(!conflicts.some(x=>x.field===c.field))conflicts.push(c);
    rows.push({sourceLine:current.anchor.sourceLine,headerLine:headerIndex+1,unitSpan:current.anchor.unitSpan,quantitySpan:current.anchor.quantitySpan,description,quantityText:current.anchor.quantityText,unitText:current.anchor.unitText,sourceLines:[...current.sourceLines],rawText:current.sourceLines.map(n=>lines[n-1]).join("\n"),orderDescription:current.anchor.product,technicalNote,...(conflicts.length?{technicalConflicts:conflicts}:{}),...(ambiguousTextOrderQuantityCell(current.anchor.quantityText)?{quantityAmbiguous:true as const}:{})});
    for (const sourceLine of current.sourceLines) ownerByLine.push({sourceLine,owner:current.anchor.sourceLine});
    current = null;
    return true;
  };
  for (let index=headerIndex+1; index<lines.length; index++) {
    const text=clean[index], sourceLine=index+1;
    if (!text) {
      // A blank before more table rows would otherwise let text drift across a boundary.
      if (current && clean.slice(index+1).some(s=>markerLike.test(s))) return ambiguous();
      if (current) {if(!finish())return ambiguous();ended=true;}
      continue;
    }
    if (signature.test(text)) {
      if (current && !finish()) return ambiguous();
      ended = true; explicitFooter = true; continue;
    }
    if (ended) {
      // A post-table footer may contain ordinary non-product identity text, but
      // must not carry another row, table header, history marker, or request.
      if (!explicitFooter || markerLike.test(text)||headerLike.test(text)||historical.test(text)||competingUnmarkedRow(text,true)||requestCue.test(text))return ambiguous();
      continue;
    }
    if (markerLike.test(text)) {
      const a=parseAnchor(lines[index],sourceLine);
      if (!a || invalidText(a.product) || invalidText(a.note)) return ambiguous();
      if (current && !finish()) return ambiguous();
      if (a.ordinal!==rows.length+1 || rows.length>=80) return ambiguous();
      current={anchor:a,notes:a.note?[a.note]:[],sourceLines:[sourceLine]};
      continue;
    }
    if (!current || invalidText(text) || headerLike.test(text) || competingUnmarkedRow(text) || current.sourceLines.length>=20) return ambiguous();
    current.notes.push(text);current.sourceLines.push(sourceLine);
  }
  if (current && !finish()) return ambiguous();
  if (!rows.length || rows.length!==markerLines.length) return ambiguous();
  return {scope:"recognized",rows,claimedLines:claimedLines.filter(n=>n>=headerIndex+1),unresolved:[],ownerByLine};
}
