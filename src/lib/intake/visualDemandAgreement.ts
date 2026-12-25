import { visualCoverageIssue } from "./visualSourceCoverage";

import type { ExtractionOutput, ItemDraft, SourceDocument } from "../ai/extract";
import { procurementUnit } from "../catalog/procurementUnits";

const rowRef = (item: ItemDraft) => item.sourceEvidence?.rowRef ?? item.sourceRef ?? "";
const wording = (value: string) => value.normalize("NFC").replace(/[ \t\u00a0]+/g, " ").trim();

export function completeVisualReadForDocuments(result: ExtractionOutput, documents: readonly SourceDocument[]): boolean {
  const reads = result.vision?.sourceReads;
  if (result.source !== "ai" || !result.vision?.succeeded || !reads?.length ||
      result.extraction.unreadableParts.length || result.extraction.catalogEntries?.length) return false;
  // Prove all the designated images, not just one successful page in a packet.
  if (!documents.length || documents.some(doc => visualCoverageIssue(doc) !== null) ||
      new Set(documents.map(d => d.filename.normalize("NFC").trim().toLowerCase())).size !== documents.length) return false;
  const expected = documents.flatMap((doc) =>
    (doc.images ?? []).map((image, index) => ({ filename: doc.filename, page: doc.imagePages?.[index] ?? null, image })),
  );
  if (expected.length !== reads.length || expected.some(({image}) => !image)) return false;
  return expected.every(({filename,page}) => {
    const matching = reads.filter(read=>read.filename===filename && read.page===page);
    return matching.length === 1 && matching[0].complete && matching[0].blind === true && (matching[0].demandRowNumbers.length > 0 || matching[0].explicitlyNonDemand === true);
  });
}

/** A shared model transcript is not proof of unrelated model fields. Bind
 * every non-index token to the preserved description or to a literal quantity/unit. */
function rowBindsDemand(text: string, description: string, quantity: number, unit: string, ref: string): boolean {
  if (text.length >= 300 || !description || !Number.isFinite(quantity) || quantity <= 0) return false;
  const offset = text.indexOf(description);
  if (offset < 0 || text.indexOf(description, offset + description.length) >= 0) return false;
  const index = ref.match(/ row ([1-9]\d*)$/)?.[1];
  if (!index) return false;
  const trimColumns = (s: string) => s.replace(/^[\s|]+|[\s|]+$/g, "");
  let prefix = trimColumns(text.slice(0, offset));
  const suffix = trimColumns(text.slice(offset + description.length));
  if (offset && !/[\s|]/.test(text[offset-1])) return false;
  const tail = text[offset+description.length]; if (tail && !/[\s|]/.test(tail)) return false;
  if (prefix === index || prefix === index + ".") prefix = "";
  // Some schedules print "No | Qty | UOM | Description". Strip the index
  // only from a separate, explicitly delimited first cell; never reinterpret a
  // leading item number inside a quantity, part code or narrative as an index.
  const indexCell = !suffix && prefix.match(/^([1-9]\d*\.?)\s*\|\s*(\d+(?:\.\d+)?(?:\s*\|\s*|\s+)[a-zA-Z][^|]*)$/);
  if (indexCell && (indexCell[1] === index || indexCell[1] === index + ".")) prefix = indexCell[2].trim();
  // Common forms: "No | Description | Qty | UOM", and "Qty UOM | Description".
  if ((prefix && suffix) || (!prefix && !suffix)) return false;
  const literal = (prefix || suffix).replace(/[\s|]+/g, " ").trim();
  const demand = /^([1-9]\d{0,8}|0\.\d+|[1-9]\d{0,8}\.\d+) ([a-z][a-z0-9 .]{0,25})$/i.exec(literal);
  return !!demand && Number(demand[1]) === quantity && procurementUnit(demand[2]) === unit;
}

export type ConfirmedImageLine = {
  description: string;
  quantity: number;
  unit: string;
  sourceRef: string;
  evidence: "independent_models";
  originalText: string;
};

/** Compare two independent blind reads of every eligible pixel source, without any guessed attributes. */
export function agreeOnVisualDemand(
  primary: ExtractionOutput,
  verifier: ExtractionOutput,
  documents: readonly SourceDocument[],
): ConfirmedImageLine[] | null {
  const firstModel = primary.vision?.model?.trim().toLowerCase();
  const secondModel = verifier.vision?.model?.trim().toLowerCase();
  if (!firstModel || !secondModel || firstModel === secondModel || verifier.vision?.includedOcrText ||
      !completeVisualReadForDocuments(primary, documents) || !completeVisualReadForDocuments(verifier, documents)) return null;
  // Compare the model reported by each successful page call, not merely
  // configured aliases or the last model active in a fallback batch.
  for (const a of primary.vision!.sourceReads!) {
    const b = verifier.vision!.sourceReads!.find(r => r.filename === a.filename && r.page === a.page);
    const first = a.providerModel?.trim().toLowerCase(), second = b?.providerModel?.trim().toLowerCase();
    if (!a.provider?.trim() || !b?.provider?.trim() || !first || !second || first === second) return null;
  }
  const expected = new Set(primary.vision!.sourceReads!.flatMap((read) =>
    read.demandRowNumbers.map(n=> read.filename + (read.page === null ? " image" : " page " + read.page) + " row " + n),
  ));
  const reported = new Set(verifier.vision!.sourceReads!.flatMap((read) =>
    read.demandRowNumbers.map(n=> read.filename + (read.page === null ? " image" : " page " + read.page) + " row " + n),
  ));
  if (!expected.size || expected.size !== reported.size || [...expected].some(ref=>!reported.has(ref)) ||
      expected.size !== primary.items.length || expected.size !== verifier.items.length || expected.size > 100) return null;
  const first = new Map(primary.items.map(item=>[rowRef(item),item]));
  const second = new Map(verifier.items.map(item=>[rowRef(item),item]));
  if (first.size !== expected.size || second.size !== expected.size) return null;
  const accepted: ConfirmedImageLine[] = [];
  for (const ref of expected) {
    const a = first.get(ref);
    const b = second.get(ref);
    if (!a || !b || a.rowReview?.flags.length || b.rowReview?.flags.length ||
        a.rowReview?.unsure || b.rowReview?.unsure || a.sourceEvidence?.finish?.disagreement ||
        b.sourceEvidence?.finish?.disagreement || a.sourceEvidence?.productType?.ambiguous ||
        b.sourceEvidence?.productType?.ambiguous) return null;
    const desc = wording(a.description);
    const unit = procurementUnit(a.unit);
    const original = (line: ItemDraft) => wording(line.evidence?.find(entry=>entry.field==="description" && entry.sourceRef===ref)?.quote ?? "");
    const exactRow = original(a);
    if (!exactRow || exactRow !== original(b)) return null;
    const evidenceDescription = (line: ItemDraft) => wording(line.sourceEvidence?.originalDescription ?? line.description);
    if (!desc || desc !== wording(b.description) || desc !== evidenceDescription(a) || desc !== evidenceDescription(b) ||
        !unit || unit !== procurementUnit(b.unit) || !a.quantity || !Number.isFinite(a.quantity) ||
        a.quantity < 0 || a.quantity !== b.quantity || !rowBindsDemand(exactRow, desc, a.quantity, unit, ref)) return null;
    // Preserve only the mutually confirmed original wording. Do not copy model-only
    // structured specs; the caller normalizes from these values again.
    accepted.push({ description:desc, quantity:a.quantity, unit, sourceRef:ref, evidence:"independent_models", originalText:exactRow });
  }
  return accepted;
}

