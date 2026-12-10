export type StandardNormalizedFormat = {
  raw: string;
  normalized: string;
  family: "ASME" | "ANSI" | "ASTM" | "API" | "EN" | "DIN" | "BS" | "ISO" | "MSS" | "NACE" | "AWWA" | "OTHER";
};

/**
 * Ordered from most specific compound designations to general family codes.
 * Designed NOT to truncate suffixes like "M" (ASME B36.10M / B36.19M),
 * grade qualifiers (ASTM A234 WPB, ASTM A106 GR.B, API 5L X65),
 * multi-part numbers (MSS SP-75, DIN 2605-1, EN 10204 3.1),
 * or slash compounds (NACE MR0175 / ISO 15156).
 * Guarded by negative lookahead on trailing alphanumeric/dot/hyphen/slash fragments
 * only where appropriate so adjacent unrelated text is not swallowed.
 */
const STANDARD_PATTERNS: Array<{
  family: StandardNormalizedFormat["family"];
  regex: RegExp;
}> = [
  // NACE / ISO sour service compound or standalone
  {
    family: "NACE",
    regex: /\bNACE\s*(?:MR[-\s]?\d{4}(?:\s*\/\s*ISO\s*\d{4,5}(?:[-:]\d+)?)?|TM[-\s]?\d{4}|RP[-\s]?\d{4})\b/gi,
  },
  // ASME / ANSI B16.5, B16.9, B36.10M, B36.19M, B18.2.1, Section VIII Div 1, etc.
  {
    family: "ASME",
    regex: /\b(?:ASME\s*\/\s*ANSI|ASME)\s*(?:B\d+(?:\.\d+){1,2}[A-Z]?|B\d+[A-Z]?|[A-Z]{1,3}\d+(?:\.\d+)*[A-Z]?|SA[-\s]?\d+[A-Z]?(?:\s*(?:GR\.?|GRADE)\s*[A-Z0-9.-]+)?|SEC(?:TION)?\s*(?:VIII|IX|II|V|I)(?:\s*DIV\.?\s*[123])?)\b/gi,
  },
  {
    family: "ANSI",
    regex: /\bANSI\s*(?:\/ASME\s*)?(?:B\d+(?:\.\d+){1,2}[A-Z]?|B\d+[A-Z]?|[A-Z]{1,3}\d+(?:\.\d+)*[A-Z]?)\b/gi,
  },
  // ASTM A106 GR.B, ASTM A234 WPB, ASTM A312 TP316L, ASTM A182 F316/F316L, ASTM A193 B7
  {
    family: "ASTM",
    regex: /\bASTM\s*[A-Z]\d+(?:M)?(?:\/\s*[A-Z]?\d+M?)?(?:\s+(?:(?:GR\.?|GRADE|CL\.?|CLASS|TP|TYPE)\s*[A-Z0-9]+(?:[/-][A-Z0-9]+)?|WP[A-Z0-9]+(?:-[A-Z])?|WPL\d+|WPHY\d+|F\d+[A-Z]*(?:\/F?\d+[A-Z]*)?|B\d+[A-Z]?|L\d+|[2478][A-Z]*))?(?=\s|$|[,;)\]])/gi,
  },
  // API 5L X65, API 5L PSL2, API 600, API 6D, API 598, API 609
  {
    family: "API",
    regex: /\bAPI\s*(?:SPEC\s*|STD\s*)?\d+[A-Z]?(?:\s+(?:PSL\s*[12]|X\d{2,3}|GR\.?\s*[A-Z0-9]+))?(?:\s+(?:PSL\s*[12]))?\b/gi,
  },
  // MSS SP-43, MSS SP-75, MSS SP-97, etc.
  {
    family: "MSS",
    regex: /\bMSS\s*SP[-\s]?\d+(?:[.-]\d+)?\b/gi,
  },
  // EN 10204 3.1, EN 1092-1, EN 10216-2, EN 10253-2
  {
    family: "EN",
    regex: /\bEN\s*\d{3,5}(?:[-:]\d+)?(?:\s+(?:3\.[12]|2\.[12]|TYPE\s*[A-Z0-9]+|PN\s*\d+))?\b/gi,
  },
  // DIN 2605-1, DIN 2576, DIN EN 1092-1
  {
    family: "DIN",
    regex: /\bDIN\s*(?:EN\s*(?:ISO\s*)?)?\d{3,5}(?:[-:]\d+)?\b/gi,
  },
  // BS EN 1092-1, BS 1560, BS 3799
  {
    family: "BS",
    regex: /\bBS\s*(?:EN\s*(?:ISO\s*)?)?\d{3,5}(?:[-:]\d+)?\b/gi,
  },
  // ISO 15156, ISO 9001, ISO 5208, ISO 17292
  {
    family: "ISO",
    regex: /\bISO\s*\d{3,5}(?:[-:]\d+)?\b/gi,
  },
  // AWWA C207, AWWA C500
  {
    family: "AWWA",
    regex: /\bAWWA\s*[A-Z]\d+(?:-\d+)?\b/gi,
  },
];

function cleanDesignation(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

export function normalizeStandardKey(value: string): string {
  return value
    .toUpperCase()
    .replace(/\bGRADE\b/g, "GR")
    .replace(/\bGR\.\s*/g, "GR")
    .replace(/[\s\-/.]+/g, "")
    .trim();
}

/**
 * Extracts all recognizable technical standard designations in appearance order,
 * preserving complete suffixes (e.g. ASME B36.10M, ASTM A234 WPB, ASTM A106 GR.B, API 5L X65).
 */
export function extractAllStandards(text: string | null | undefined): StandardNormalizedFormat[] {
  if (!text) return [];
  const candidates: Array<{ index: number; end: number; raw: string; family: StandardNormalizedFormat["family"] }> = [];

  for (const { family, regex } of STANDARD_PATTERNS) {
    regex.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = regex.exec(text)) !== null) {
      const raw = cleanDesignation(match[0]);
      if (!raw) continue;
      candidates.push({
        index: match.index,
        end: match.index + match[0].length,
        raw,
        family,
      });
    }
  }

  // Sort by earliest start, then longest span (prefer full compound designations over sub-matches)
  candidates.sort((a, b) => a.index - b.index || b.end - a.end);

  const selected: typeof candidates = [];
  for (const c of candidates) {
    const overlaps = selected.some((s) => !(c.end <= s.index || c.index >= s.end));
    if (!overlaps) {
      selected.push(c);
    }
  }

  const seen = new Set<string>();
  const results: StandardNormalizedFormat[] = [];
  for (const s of selected) {
    const normalized = normalizeStandardKey(s.raw);
    if (!seen.has(normalized)) {
      seen.add(normalized);
      results.push({ raw: s.raw, normalized, family: s.family });
    }
  }
  return results;
}

/**
 * Extracts the primary (first non-NACE if a dimensional/material standard exists, else first)
 * complete technical standard designation from free text.
 */
export function extractTechnicalStandard(text: string | null | undefined): string | null {
  const all = extractAllStandards(text);
  if (all.length === 0) return null;
  const primary = all.find((s) => s.family !== "NACE") ?? all[0];
  return primary?.raw ?? null;
}
