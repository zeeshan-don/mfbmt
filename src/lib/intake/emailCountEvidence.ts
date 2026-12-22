type CountEvidence = { field: string; value: string; sourceRef?: string | null; quote?: string | null };

type Candidate = {
  sourceRef?: string | null;
  description: string;
  quantity: number | null;
  unit?: string | null;
  evidence?: readonly CountEvidence[];
};

const fold = (value: string) => value.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();

export const EMAIL_COUNT_EVIDENCE = "countUnit";
export const EMAIL_COUNT_PROMPT =
  "For a plain-text email explicitly counting individual products (for example '20 stainless steel washers'), omit unit unless a unit is separately stated; add evidence field 'countUnit', value 'pcs', sourceRef 'Email body', with one exact quote starting with the ordered integer and followed immediately by the exact product description including its stated specs. Keep that product description verbatim in description, without the initial quantity or trailing delivery instructions. Never emit this evidence for tables, attachments, alternatives, dimension/weight/length/time/price, packages, sets, or ambiguous quantities. Preserve explicitly stated units as written. ";

function atWordBoundary(text: string, index: number) {
  return index === 0 || !/[\p{L}\p{N}.,/+−-]/u.test(text[index - 1]!);
}

/** Verifies the model's unit interpretation against a unique plain-text demand span, not a unit default. */
export function emailCountProof(item: Candidate, emailBody: string): CountEvidence | null {
  if (item.sourceRef !== "Email body" || !Number.isSafeInteger(item.quantity) || !item.quantity || item.quantity < 1) return null;
  if (item.unit != null && item.unit !== "pcs") return null;
  const evidence = item.evidence?.filter((entry) => entry.field === EMAIL_COUNT_EVIDENCE) ?? [];
  if (evidence.length !== 1) return null;
  const proof = evidence[0]!;
  if (proof.value !== "pcs" || proof.sourceRef !== "Email body" || !proof.quote) return null;

  const description = fold(item.description);
  const quote = fold(proof.quote);
  const count = /^(\d{1,3}(?:,\d{3})+|\d+)\s+(.+)$/u.exec(quote);
  if (description.length < 5 || !count || Number(count[1]!.replace(/,/g, "")) !== item.quantity || count[2] !== description) return null;

  const lines = emailBody.split(/\r?\n/).map(fold);
  const locations = lines.flatMap((line) => {
    if (line.startsWith(">")) return [];
    const index = line.indexOf(quote);
    if (index < 0 || !atWordBoundary(line, index)) return [];
    const end = index + quote.length;
    if (line.indexOf(quote, end) >= 0) return [line, line];
    if (/[\p{L}\p{N}]/u.test(line[end] ?? "")) return [];
    return [line];
  });
  if (locations.length !== 1) return null;
  // Conservatively leave unit unresolved where the same request line mentions
  // packaging, dimensions as order units, alternatives, or negotiated quantities.
  if (/\b(?:or|either|about|approximately|between|assorted|dozens?|sets?|pairs?|packs?|packets?|packages?|boxes|box|cartons?|cases?|bundles?|kits?|pallets?|rolls?|coils?|bags?|lots?|kg|kilograms?|tonnes?|tons?|met(?:er|re)s?|lit(?:er|re)s?)\b/i.test(locations[0]!)) return null;
  return { ...proof, quote: proof.quote };
}

export function normalizeEmailCount<T extends Candidate>(item: T, emailBody: string): T {
  if (item.unit?.trim() || !emailCountProof(item, emailBody)) return item;
  return { ...item, unit: "pcs" };
}
