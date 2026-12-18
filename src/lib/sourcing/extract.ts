import { SupplierEvidenceSchema, type SupplierEvidence } from "../validation/extraction";

const CURRENCY_SYMBOLS: Record<string, string> = {
  "د.إ": "AED", "AED": "AED", "$": "USD", "US$": "USD", "USD": "USD", "€": "EUR", "EUR": "EUR",
  "£": "GBP", "GBP": "GBP", "₹": "INR", "INR": "INR", "SAR": "SAR", "SR": "SAR",
  "CNY": "CNY", "RMB": "CNY", "¥": "CNY", "KRW": "KRW", "₩": "KRW",
};

const PRICE_PATTERNS = [
  /(?:AED|USD|EUR|GBP|INR|SAR|CNY|RMB|KRW|US\$)\s*([0-9][0-9.,]*)/i,
  /([0-9][0-9.,]*)\s*(?:AED|USD|EUR|GBP|INR|SAR|CNY|KRW)\b/i,
  /(?:price|rate|unit price)\s*(?:of|:)?\s*(?:AED|USD|EUR|GBP|INR|SAR|CNY|KRW)?\s*([0-9][0-9.,]*)/i,
  /([0-9][0-9.,]*)\s*(?:\/|per)\s*(?:pc|pcs|piece|unit|nos?)/i,
];

function parseNumber(raw: string): number | null {
  const cleaned = raw.replace(/,/g, "");
  const value = Number(cleaned);
  return Number.isFinite(value) && value > 0 ? value : null;
}

export function detectCurrency(text: string): string | null {
  const upper = text.toUpperCase();
  for (const [symbol, code] of Object.entries(CURRENCY_SYMBOLS)) {
    if (upper.includes(symbol.toUpperCase())) return code;
  }
  return null;
}

/**
 * Reads only what the page visibly states. Missing prices stay missing: the
 * system never guesses a cost from a snippet or from model knowledge.
 */
export function extractPriceFromText(text: string): {
  unitPrice: number | null;
  currency: string | null;
  priceText: string | null;
} {
  for (const pattern of PRICE_PATTERNS) {
    const match = text.match(pattern);
    if (!match) continue;
    const currency = detectCurrency(match[0]) ?? detectCurrency(text);
    const value = parseNumber(match[1]);
    if (value != null) {
      return { unitPrice: value, currency, priceText: match[0].trim().slice(0, 80) };
    }
  }
  return { unitPrice: null, currency: null, priceText: null };
}

function numericPrice(raw: unknown): number | null {
  if (typeof raw === "number") return Number.isFinite(raw) && raw > 0 ? raw : null;
  if (typeof raw !== "string") return null;
  return parseNumber(raw.replace(/[^0-9.,]/g, ""));
}

/**
 * Reads a published price from structured data (schema.org JSON-LD, Open Graph
 * or product microdata) on the supplier's own page. It only reads what the page
 * publishes; a page without structured price data returns null.
 */
export function extractStructuredPriceFromHtml(html: string): {
  unitPrice: number | null;
  currency: string | null;
  priceText: string | null;
} {
  const found: Array<{ price: number | null; currency: string | null; label: string }> = [];
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const entry of value) walk(entry);
      return;
    }
    if (!value || typeof value !== "object") return;
    const record = value as Record<string, unknown>;
    if (record.price != null) {
      const price = numericPrice(record.price);
      const currency = typeof record.priceCurrency === "string" ? record.priceCurrency.toUpperCase() : null;
      if (price != null) found.push({ price, currency, label: "Published structured price" });
    }
    if (record.lowPrice != null) {
      const price = numericPrice(record.lowPrice);
      const currency = typeof record.priceCurrency === "string" ? record.priceCurrency.toUpperCase() : null;
      if (price != null) found.push({ price, currency, label: "Published starting price" });
    }
    for (const entry of Object.values(record)) walk(entry);
  };

  for (const match of html.matchAll(/<script[^>]+application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)) {
    const payload = match[1]?.trim();
    if (!payload) continue;
    try {
      walk(JSON.parse(payload));
    } catch {
      // A broken JSON-LD block is ignored; the visible page text is still read.
    }
    if (found.length > 0) {
      const first = found[0];
      return {
        unitPrice: first.price,
        currency: first.currency ?? detectCurrency(html),
        priceText: `${first.label}: ${first.currency ?? ""} ${first.price}`.trim(),
      };
    }
  }

  const meta = (names: string[]): string | null => {
    for (const name of names) {
      const pattern = new RegExp(
        `<meta[^>]+(?:property|name|itemprop)=["']${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}["'][^>]+content=["']([^"']+)["']`,
        "i",
      );
      const match = html.match(pattern);
      if (match?.[1]) return match[1];
    }
    return null;
  };
  const metaPrice = meta(["product:price:amount", "og:price:amount"]);
  const metaCurrency = meta(["product:price:currency", "og:price:currency"]);
  const microPrice = html.match(/itemprop=["']price["'][^>]*(?:content|value)=["']([0-9][0-9.,]*)["']/i)?.[1] ?? null;
  const value = numericPrice(metaPrice ?? microPrice);
  if (value != null) {
    const currency = metaCurrency?.toUpperCase() ?? detectCurrency(html);
    return {
      unitPrice: value,
      currency,
      priceText: `Published price: ${currency ?? ""} ${value}`.trim(),
    };
  }
  return { unitPrice: null, currency: null, priceText: null };
}

export function extractMoq(text: string): number | null {
  const match =
    text.match(/(?:moq|minimum(?:\s*order)?(?:\s*quantity)?)\s*(?:of|:)?\s*([0-9][0-9,]*)/i) ??
    text.match(/([0-9][0-9,]*)\s*(?:pcs|pieces|units)\s*(?:minimum|min\b)/i);
  if (!match) return null;
  const value = parseNumber(match[1]);
  return value;
}

export function extractLeadTimeDays(text: string): number | null {
  const days = text.match(/(?:lead\s*time|delivery|dispatch)[^.\n]{0,40}?(\d{1,3})\s*(?:-|to)?\s*(\d{1,3})?\s*(?:working\s*)?days?/i);
  if (days) return Number(days[2] ?? days[1]);
  if (/\bin\s*stock\b|\bready\s*stock\b/i.test(text)) return 0;
  if (/\b(\d{1,2})\s*weeks?\b/i.test(text)) {
    const weeks = text.match(/\b(\d{1,2})\s*weeks?\b/i);
    return weeks ? Number(weeks[1]) * 7 : null;
  }
  return null;
}

export function extractAvailability(text: string): string | null {
  if (/\bin\s*stock\b/i.test(text)) return "In stock (as stated on page)";
  if (/\bout\s*of\s*stock\b/i.test(text)) return "Out of stock (as stated on page)";
  if (/on\s*request|to\s*order/i.test(text)) return "Available on request";
  return null;
}


/**
 * Read a stated product size, not a random number in a catalogue. Explicit
 * labels outrank title/SKU size notation; conflicting values in the same
 * context are intentionally left unset for downstream review.
 */
export function extractListingSize(text: string): string | null {
  const rows = new Map<number, string>();
  const dimension = /(?:\d{1,3}[ -]+\d{1,2}\/\d{1,2}|\d{1,2}\/\d{1,2}|\d{1,4}(?:\.\d+)?)/.source;
  const unit = /(?:inch(?:es)?\b|in\b|mm\b|[″”"])/.source;
  const pattern = new RegExp("(?<![\\w./])(?:(DN|NPS|(?:nominal(?:\\s+(?:pipe|bore))?\\s+)?size(?:\\s*\\(NPS\\))?)\\s*(?:[:=]\\s*)?)?(" + dimension + ")(?:\\s*(" + unit + "))?(?![\\w./])", "gi");
  const family = /\b(?:flg|flanges?|fittings?|tees?|elbows?|reducers?|pipes?|valves?|sockolets?|threadolets?|weldolets?|bolts?|washers?|gaskets?|couplings?|nipples?|anchors?|nuts?|studs?|rods?|hex)\b/i;
  const normalizedGroup = (v: string) => v.toLowerCase().replace(/inch(?:es)?|\bin\.?\b|[″”"]/gi, "in").replace(/\s+/g, "");
  for (const m of text.matchAll(pattern)) {
    const label = m[1]?.toUpperCase(), value = m[2], units = m[3];
    const index = m.index ?? 0;
    const before = text.slice(Math.max(0, index - 85), index).split(/[\n;|]/).at(-1) ?? "";
    const after = text.slice(index + m[0].length, index + m[0].length + 65).split(/[\n;|]/)[0] ?? "";
    if (/\b(?:EN\s*)?10204(?:\s*[:/-])?\s*$|\b(?:certificate|report|directive|revision|drawing|ref(?:erence)?|iso|date|dated|document|certificate no\.?)(?:\s+no\.?)?\s*[:#-]?\s*$/i.test(before)) continue;
    // Size labels are not necessarily nominal: bolt hole size, page size and
    // wall thickness may be stated in the same product catalogue.
    if (/\b(?:hole|bolt\s+circle|pcd|outside\s+diameter|od|wall(?:\s+thickness)?|length|height|width|weight|page|drawing)\s*(?:dia(?:meter)?\s*)?[:=\s-]*$/i.test(before)) continue;
    if (!label && (/^\s*(?:bolt\s+holes?|holes?|bolt\s+circle|wall\s+thickness|outside\s+diameter|overall\s+(?:height|width|length))\b/i.test(after) ||
      units?.toLowerCase() === "in" && /^\s*(?:stock|the|a|an|uae|saudi|dubai|202\d)\b/i.test(after))) continue;
    if (value.includes("/")) {
      const fraction = value.match(/(\d+)\/(\d+)$/);
      const top = Number(fraction?.[1]), bottom = Number(fraction?.[2]);
      if (!fraction || top <= 0 || top >= bottom || ![2, 4, 8, 16, 32, 64].includes(bottom)) continue;
      if (!label && !units && bottom > 8) continue;
    }
    const adjacentFamily = family.test(before.slice(-34)) || family.test(after.slice(0, 34));
    const skuSize = /(?:^|[^a-z0-9])(?:NPS|DN|SIZE)[-_]\s*$/i.test(before);
    if (!label && !skuSize && !(units && adjacentFamily) &&
      !(value.includes("/") && adjacentFamily && /^\s*(?:[a-z0-9-]+\s+){0,2}(?:flg|flanges?|tees?|elbows?|pipes?|valves?|sockolets?|threadolets?|weldolets?|couplings?)\b/i.test(after))) continue;
    const size = label === "DN" ? "DN " + value : units ? value + " " + units : value;
    const score = label === "NPS" || label === "DN" ? 4 : label || skuSize ? 3 : units && adjacentFamily ? 2 : 1;
    const prior = rows.get(score);
    if (prior === undefined) rows.set(score, size);
    else if (normalizedGroup(prior) !== normalizedGroup(size)) rows.set(score, "");
  }
  const strongest = Math.max(...rows.keys());
  return rows.get(strongest) || null;
}

/** Deterministic specification scraping from a listing title/snippet. */
export function extractSpecsFromText(text: string): SupplierEvidence {
  const candidate = {
    productTitle: text.slice(0, 240),
    material: text.match(/\b(?:ss\s*-?\s*(?:316l?|304l?)|stainless\s*steel\s*(?:316l?|304l?)|mild\s*steel|carbon\s*steel|pvc|upvc|ppr|hdpe|brass|cast\s*iron|ductile\s*iron)\b/i)?.[0] ?? null,
    grade: text.match(/\b(?:gr\.?\s*[0-9.]+|8\.8|10\.9|a2-70|a4-70)\b/i)?.[0] ?? null,
    size: extractListingSize(text),
    pressureRating: text.match(/\b(?:class\s*\d+|pn\s*\d+|\d+\s*(?:bar|psi))\b/i)?.[0] ?? null,
    standard: text.match(/\b(?:asme\s*b16\.\d+|ansi\s*b16\.\d+|astm\s*a\d+|din\s*\d+|bs\s*\d+)\b/i)?.[0] ?? null,
    availability: extractAvailability(text),
  };
  const parsed = SupplierEvidenceSchema.safeParse(candidate);
  return parsed.success ? parsed.data : {};
}
