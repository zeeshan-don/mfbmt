import type { SourceDocument } from "../ai/extract";

/** Whole-source coverage, not merely "every render supplied to the model". */
export function visualCoverageIssue(doc: SourceDocument): string | null {
  if (doc.recoveredFromSaved || !doc.images?.length || !doc.images.every(Boolean)) return "Original image pixels are missing.";
  if (doc.kind === "image") {
    if (doc.pageCount !== 1 || doc.metadata?.frameCount !== 1 || doc.images.length !== 1 ||
        (doc.imagePages !== undefined && (doc.imagePages.length !== 1 || doc.imagePages[0] !== null))) {
      return "The original image frame count could not be verified as one.";
    }
    return null;
  }
  if (doc.kind !== "pdf") return "No whole-source visual coverage check is available for this document type.";
  const count = doc.pageCount;
  const meta = doc.metadata;
  if (!count || !Number.isSafeInteger(count) || meta?.declaredPageCount !== count || meta.skippedPages !== 0 ||
      doc.images.length !== count || doc.imagePages?.length !== count) return "Not every original PDF page has a distinct render.";
  const pages = new Set(doc.imagePages);
  for (let page = 1; page <= count; page++) if (!pages.has(page)) return "An original PDF page is missing from the renders.";
  return null;
}
