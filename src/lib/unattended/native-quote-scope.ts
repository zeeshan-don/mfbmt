import type { SupplierReplyRow } from "./extract";

const scopeText = (value: string | null | undefined) =>
  (value ?? "").normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();

/** This does not infer technical equivalence or accept an unstated option. */
export function directlyRestatedQuoteScope(
  currentDescription: string,
  frozenDescription: string,
  row: SupplierReplyRow,
  authoredBody: string | null | undefined,
): boolean {
  const basis = scopeText(currentDescription);
  return Boolean(basis && basis === scopeText(frozenDescription) && basis === scopeText(row.description) &&
    !/\b(?:options? only|only options?|alternate|alternative|substitute|subject to confirmation)\b/i.test([row.notes, authoredBody].filter(Boolean).join(" ")));
}