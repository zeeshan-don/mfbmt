/**
 * Deterministic, dependency-free search helpers used by the inventory page and
 * by WhatsApp price-reply product resolution. Historical/price rules are not
 * affected by this module: it only normalises wording so that a customer's
 * description can be matched to a stored product name.
 */

const SYNONYMS: Array<[RegExp, string]> = [
  [/\bfully\s*threaded\b/g, " ft "],
  [/\bfull\s*thread(?:ed)?\b/g, " ft "],
  [/\bhalf\s*thread(?:ed)?\b/g, " ht "],
];

export function searchTokens(text: string | null | undefined): string[] {
  if (!text) return [];
  let value = String(text).toLowerCase();
  for (const [pattern, replacement] of SYNONYMS) {
    value = value.replace(pattern, replacement);
  }
  value = value.replace(/[()]/g, " ");
  return value
    .split(/[^a-z0-9.]+/)
    .map((token) => token.trim())
    .filter((token) => token.length > 0);
}

export function tokenOverlap(queryTokens: string[], textTokens: string[]): number {
  const query = new Set(queryTokens);
  const text = new Set(textTokens);
  let count = 0;
  for (const token of query) {
    if (text.has(token)) count += 1;
  }
  return count;
}

export function requiredSearchTokens(queryTokens: string[]): string[] {
  return [...new Set(queryTokens)].filter(
    (token) => token === "ft" || token === "ht" || /^\d+x\d+$/.test(token),
  );
}

export function searchThreshold(queryTokens: string[]): number {
  const unique = new Set(queryTokens).size;
  if (unique <= 1) return 1;
  if (unique === 2) return 2;
  return Math.max(2, Math.ceil(unique * 0.4));
}

export function productSearchText(product: {
  name?: string | null;
  sku?: string | null;
  category?: string | null;
  standard?: string | null;
  material?: string | null;
  grade?: string | null;
  size?: string | null;
  notes?: string | null;
}): string {
  return [
    product.name,
    product.sku,
    product.category,
    product.standard,
    product.material,
    product.grade,
    product.size,
    product.notes,
  ]
    .filter(Boolean)
    .join(" ");
}