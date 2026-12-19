
import type { ExtractionOutput, ItemDraft, SourceDocument } from "../ai/extract";
import { procurementUnit } from "../catalog/procurementUnits";

const rowRef = (item: ItemDraft) => item.sourceEvidence?.rowRef ?? item.sourceRef ?? "";
const wording = (value: string) => value.normalize("NFC").replace(/[ \t\u00a0]+/g, " ").trim();

export function completeVisualReadForDocuments(result: ExtractionOutput, documents: readonly SourceDocument[]): boolean {
  const reads = result.vision?.sourceReads;
  if (result.source !== "ai" || !result.vision?.succeeded || !reads?.length ||
      result.extraction.unreadableParts.length || result.extraction.catalogEntries?.length) return false;
  // Prove all the designated images, not just one successful page in a packet.
  if (!documents.length || new Set(documents.map((d) => d.filename)).size !== documents.length) return false;
  const expected = documents.flatMap((doc) =>
    (doc.images ?? []).map((image, index) => ({ filename: doc.filename, page: doc.imagePages?.[index] ?? null, image })),
  );
  if (expected.length !== reads.length || expected.some(({image}) => !image)) return false;
  return expected.every(({filename,page}) => {
    const matching = reads.filter(read=>read.filename===filename && read.page===page);
    return matching.length === 1 && matching[0].complete && (matching[0].demandRowNumbers.length > 0 || matching[0].explicitlyNonDemand === true);
  });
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
        a.quantity < 0 || a.quantity !== b.quantity) return null;
    // Preserve only the mutually confirmed original wording. Do not copy model-only
    // structured specs; the caller normalizes from these values again.
    accepted.push({ description:desc, quantity:a.quantity, unit, sourceRef:ref, evidence:"independent_models", originalText:exactRow });
  }
  return accepted;
}

