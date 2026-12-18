import { expandWorkbookValvePrefix } from "../catalog/valveIntake";
import { expandAbbreviations, sizeToMm } from "../catalog/normalize";
import {
  FINISH_LABELS,
  THREAD_LABELS,
  type FastenerSpec,
} from "../fasteners/spec";

export type QueryInput = {
  description: string;
  size?: string | null;
  secondarySize?: string | null;
  material?: string | null;
  grade?: string | null;
  pressureRating?: string | null;
  schedule?: string | null;
  standard?: string | null;
  brand?: string | null;
  category?: string | null;
  location?: string | null;
  /** Structured fastener specification, when the line is a fastener. */
  fastenerSpec?: FastenerSpec | null;
};

/**
 * Product-family synonyms. They make a search specific enough to reach real
 * suppliers without dropping the size, material, grade, schedule, pressure
 * class or standard the customer actually requested.
 *
 * Order matters: the first match wins, so the narrower fastener families come
 * before the generic nut/washer entries.
 */
const FAMILY_SYNONYMS: Array<{ match: RegExp; terms: string[] }> = [
  {
    match: /\b(?:threaded|thread|all[\s-]*thread)\s*(?:rods?|bars?)\b/i,
    terms: ["threaded rod", "thread rod", "all thread rod"],
  },
  {
    match: /\bdrop[\s-]*in\s*anchors?\b/i,
    terms: ["drop-in anchor", "drop in anchor", "concrete anchor"],
  },
  {
    match: /\bspring\s*washers?\b/i,
    terms: ["spring washer", "disc spring washer"],
  },
  {
    match: /\bflat\s*washers?\b|\bplain\s*washers?\b/i,
    terms: ["flat washer", "plain washer"],
  },
  { match: /\bhex\s*nuts?\b/i, terms: ["hex nut", "hexagon nut"] },
  { match: /\belbows?\b/i, terms: ["elbow", "long radius elbow", "butt weld elbow"] },
  { match: /\btees?\b/i, terms: ["tee", "equal tee", "butt weld tee"] },
  { match: /\breducers?\b/i, terms: ["reducer", "concentric reducer"] },
  { match: /\bcouplings?\b/i, terms: ["coupling", "socket weld coupling"] },
  { match: /\bflanges?\b/i, terms: ["flange", "weld neck flange", "raised face flange"] },
  { match: /\bvalves?\b/i, terms: ["valve", "industrial valve"] },
  { match: /\bpipes?\b/i, terms: ["pipe", "seamless pipe"] },
  { match: /\bgaskets?\b/i, terms: ["gasket", "spiral wound gasket"] },
  { match: /\bbolts?\b/i, terms: ["bolt", "hex bolt"] },
  { match: /\bnuts?\b/i, terms: ["nut", "hex nut"] },
  { match: /\bwashers?\b/i, terms: ["washer", "flat washer"] },
  { match: /\bbearings?\b/i, terms: ["bearing", "industrial bearing"] },
  { match: /\bseals?\b/i, terms: ["mechanical seal", "seal kit"] },
  { match: /\bpumps?\b/i, terms: ["pump", "industrial pump"] },
  { match: /\bchemicals?\b/i, terms: ["chemical", "industrial chemical"] },
  { match: /\bcaustic\b/i, terms: ["caustic soda"] },
];

function dedupeWords(value: string): string {
  const seen = new Set<string>();
  const words: string[] = [];
  for (const word of value.replace(/\s+/g, " ").trim().split(" ")) {
    const key = word.toLowerCase();
    if (!word) continue;
    if (seen.has(key)) continue;
    seen.add(key);
    words.push(word);
  }
  return words.join(" ");
}

/**
 * The structured fastener attributes are part of the requirement, so they stay
 * in every query. They are only added when the extraction actually recorded
 * them: a missing pitch or finish is never invented for the search.
 */
function fastenerWords(spec: FastenerSpec | null | undefined): string[] {
  if (!spec) return [];
  return [
    spec.diameter,
    spec.lengthMm != null ? `${spec.lengthMm}mm` : null,
    spec.threadSeries ? THREAD_LABELS[spec.threadSeries] : null,
    spec.pitchMm != null ? `${spec.pitchMm}mm pitch` : null,
    spec.propertyClass,
    spec.finish ? FINISH_LABELS[spec.finish] : null,
  ].filter((value): value is string => Boolean(value && value.trim()));
}

function specWords(item: QueryInput): string {
  return [
    item.size,
    ...fastenerWords(item.fastenerSpec),
    item.material,
    item.material ? null : item.fastenerSpec?.material,
    item.grade,
    item.grade ? null : item.fastenerSpec?.propertyClass,
    item.schedule,
    item.pressureRating,
    item.standard,
    item.standard ? null : item.fastenerSpec?.standard,
    item.brand,
  ]
    .filter((value): value is string => Boolean(value && value.trim()))
    .join(" ");
}

function synonymQueries(item: QueryInput): string[] {
  const text = `${item.description} ${item.category ?? ""}`;
  const family = FAMILY_SYNONYMS.find((entry) => entry.match.test(text));
  if (!family) return [];
  return family.terms
    .slice(0, 2)
    .map((term) => dedupeWords([term, specWords(item)].join(" ")));
}

/**
 * Builds focused search phrases from the required specification. Synonyms are
 * added, but no required attribute is ever dropped from the stored requirement
 * — the match engine re-checks every candidate against the original spec.
 */
export function buildSearchQueries(item: QueryInput, limit = 4): string[] {
  const core = dedupeWords(`${item.description} ${specWords(item)}`);
  const queries: string[] = [core];
  const location = (item.location ?? "").trim();
  if (location) queries.push(dedupeWords(`${core} supplier ${location}`));
  // Find official stockist category pages that do not publish every size.
  // This query only discovers a site; downstream matching keeps all original
  // dimensions and specifications mandatory for an exact product result.
  if (location && /\bhex(?:agon(?:al)?)?(?:[\s-]*head)?\s+bolts?\b/i.test(item.description)) {
    const material = item.material || item.fastenerSpec?.material || (/\bstainless steel\b/i.test(item.description) ? "stainless steel" : null);
    if (material) queries.push(dedupeWords(`${material} hex bolt supplier stockist ${location}`));
  }

  const expanded = expandAbbreviations(core);
  if (expanded !== core) queries.push(dedupeWords(expanded));

  queries.push(...synonymQueries(item));

  // A unit conversion gives suppliers that list either inch or metric sizes a
  // chance to match, while the deterministic matcher still compares the value.
  const mm = sizeToMm(item.size ?? null);
  if (mm != null && item.size) {
    const converted = dedupeWords(core.replace(item.size, `${mm}mm`));
    if (converted !== core) queries.push(converted);
  }

  // Critical technical detail stays in every focused variant.
  if (item.standard && !core.toUpperCase().includes(item.standard.toUpperCase())) {
    queries.push(dedupeWords(`${core} ${item.standard}`));
  }

  if (!location) queries.push(dedupeWords(`${core} supplier`));

  // Supplier-channel discovery. A product-first query reaches product pages;
  // these reach the businesses that stock the product but describe themselves
  // by role. Each keeps the critical specification, so a channel query can
  // never widen into an unrelated product.
  const family = FAMILY_SYNONYMS.find((entry) =>
    entry.match.test(`${item.description} ${item.category ?? ""}`),
  );
  const familyTerm = family?.terms[0] ?? item.description;
  const channelBase = dedupeWords(`${familyTerm} ${specWords(item)}`);
  queries.push(dedupeWords(`${channelBase} manufacturer`));
  queries.push(dedupeWords(`${channelBase} distributor stockist${location ? ` ${location}` : ""}`));
  queries.push(dedupeWords(`${channelBase} wholesaler importer exporter`));
  queries.push(dedupeWords(`${channelBase} catalogue PDF datasheet`));

  // Directory and marketplace storefronts host many independent sellers. They
  // are deliberately searched by product, then expanded into individual
  // businesses during research; the platform domain is never a supplier.
  for (const host of ["alibaba.com", "indiamart.com", "made-in-china.com"]) {
    queries.push(dedupeWords(`site:${host} ${core}`));
  }

  const unique: string[] = [];
  const seen = new Set<string>();
  for (const query of queries) {
    const cleaned = query.replace(/\s+/g, " ").trim();
    const key = cleaned.toLowerCase();
    if (cleaned.length <= 2 || seen.has(key)) continue;
    seen.add(key);
    unique.push(cleaned);
  }
  return unique.slice(0, Math.max(1, limit));
}


/** Search phrases for unattended discovery. The broader catalogue query is
 * only for finding leads; the original request still governs qualification. */
export function buildUnattendedSearchQueries(item: QueryInput, limit = 2): string[] {
  const text = expandWorkbookValvePrefix(item.description.trim());
  const families: Array<[RegExp, string]> = [
    [/\b(?:BLD|BLIND)\s+(?:FLG|FLANGE)\b/i, "blind flange"],
    [/\b(?:FLG\s+WN|WN\s+(?:FLG|FLANGE)|WELD\s+NECK\s+FLANGE)\b/i, "weld neck flange"],
    [/\b(?:EL[\s-]?90|90\s*DEG(?:REE)?\s+ELBOW)\b/i, "90 degree elbow"],
    [/\b(?:EL[\s-]?45|45\s*DEG(?:REE)?\s+ELBOW)\b/i, "45 degree elbow"],
    [/\b(?:sock[\s-]*olet|socket[\s-]*weld[\s-]+outlet)\b/i, "sockolet"],
    [/\b(?:thread[\s-]*olet|threaded[\s-]+outlet)\b/i, "threadolet"],
    [/\b(?:weld[\s-]*olet|butt[\s-]*weld[\s-]+outlet)\b/i, "weldolet"],
    [/\b(?:RED|REDUCING|REDUCED)[\s-]+TEE\b/i, "reducing tee"],
    [/\bdual plate wafer check valve\b/i, "dual plate wafer check valve"],
    [/\blift flanged check valve\b/i, "lift flanged check valve"],
    [/\b(?:GATE[\s,-]+(?:VLV|VALVE)|(?:VLV|VALVE)[\s,-]+GATE)\b/i, "gate valve"],
    [/\bglobe valve\b/i, "globe valve"],
    [/\bball valve\b/i, "ball valve"],
    [/\bcheck valve\b/i, "check valve"],
    [/\bEQ[\s-]+TEE\b/i, "equal tee"],
    [/\b(?:FLG|FLANGE)\b/i, "flange"],
    [/\b(?:seamless\s+pipe|pipe.*\bSMLS)\b/i, "seamless pipe"],
  ];
  const family = families.find(([pattern]) => pattern.test(text))?.[1];
  if (!family) return buildSearchQueries(item.secondarySize && item.size ? { ...item, size: item.size + " x " + item.secondarySize } : item, limit);
  const grade = (normalizeA352Grade(item.grade ?? item.material) ? "A352 " + normalizeA352Grade(item.grade ?? item.material) : item.grade)?.replace(/[.-]+/g, " ").replace(/\bGR\s+/i, "").replace(/(\d)\s*CL\s*(\d+)\b/i, "$1 Class $2").replace(/\bCL\s*(\d+)\b/i, "Class $1");
  const rating = (item.pressureRating ?? text.match(/\bCL\s*\d{2,4}\b/i)?.[0])?.replace(/^CL(?:ASS)?\s*/i, "Class ");
  const size = item.size && /^\d+(?:\.\d+)?$/.test(item.size.trim()) ? item.size.trim() + " inch" : item.size;
  const dimensions = size && item.secondarySize ? size + " x " + item.secondarySize : size;
  const standard = item.standard ?? text.match(/\bASME\s+B\d+(?:\.\d+)+/i)?.[0];
  const face = /\bRF\b/i.test(text) ? "raised face" : /\bRTJ\b/i.test(text) ? "RTJ" : null;
  const location = item.location?.trim();
  const focused = [dimensions, grade ?? item.material, family, rating, face, item.schedule, standard, "supplier", location].filter(Boolean).join(" ").replace(/\s+/g, " ");
  const catalogueFamily = ({
    sockolet: "socket weld outlet sockolet", threadolet: "threaded outlet threadolet",
    weldolet: "butt weld outlet weldolet", "reducing tee": "butt weld reducing tee",
    "seamless pipe": "seamless pipe stockist",
  } as Record<string, string>)[family] ?? family;
  // Use public catalogue language rather than requiring all exact dimensions or
  // engineering tokens on the landing page. Qualification still checks them.
  const catalogueStandard = /olet$|reducing tee|seamless pipe/i.test(family) ? null : standard;
  const catalogue = dedupeWords([grade ?? item.material, catalogueFamily, catalogueStandard, "supplier stockist catalogue", location].filter(Boolean).join(" "));
  return [...new Set([focused, catalogue, ...buildSearchQueries(item, limit)])].slice(0, Math.max(1, limit));
}


/** Align common customer abbreviations with the words on supplier pages. */
export function normalizeIndustrialSearchEvidence(text: string): string {
  return expandWorkbookValvePrefix(text)
    .replace(/\bBLD\s+FLG\b/gi, "blind flange")
    .replace(/\b(?:FLG\s+WN|WN\s+FLG)\b/gi, "weld neck flange")
    .replace(/\b(?:SW\s+(?:FLG|FLANGE)|(?:FLG|FLANGE)\s+SW)\b/gi, "socket weld flange")
    .replace(/\b(?:SOCKET[ -]?WELD|SOCKETWELD)\b/gi, "socket weld")
    .replace(/\bFLG\b/gi, "flange")
    .replace(/\b(?:(?:VLV|VALVE)[\s,-]+GATE|GATE[\s,-]+(?:VLV|VALVE))\b/gi, "gate valve")
    .replace(/\b(?:S?A[\s-]*352)[\s-]*(?:GR(?:ADE)?[.\s-]*)?(LCB|LCC|LC1)\b/gi, "A352 $1")
    .replace(/\bVLV\b/gi, "valve")
    .replace(/\bRED[\s-]+TEE\b/gi, "reducing tee")
    .replace(/\bEQ[\s-]+TEE\b/gi, "equal tee")
    .replace(/\bsocket[\s-]+weld[\s-]+outlet\b/gi, "sockolet")
    .replace(/\bthreaded[\s-]+outlet\b/gi, "threadolet")
    .replace(/\bbutt[\s-]+weld[\s-]+outlet\b/gi, "weldolet")
    .replace(/\bBLRF\b/gi, "blind raised face flange")
    .replace(/\bCL(?:ASS)?\s*(\d{2,4})\b/gi, "class $1")
    .replace(/\bRF\b/gi, "raised face")
    .replace(/\b(?:A|SA)[\s-]*350[\s.-]*(?:GR[\s.-]*)?LF\s*2\s*(?:CL(?:ASS)?[\s.-]*(\d))?/gi,
      (_, gradeClass: string | undefined) => `A350 LF2${gradeClass ? ` class ${gradeClass}` : ""}`);
}

/** Reject explicit conflicting flange evidence without treating a catalogue's
 * broader range or an unstated attribute as proof of an exact match. */
export function conflictingFlangeEvidence(request: string, offer: string): string | null {
  const a = normalizeIndustrialSearchEvidence(request).toLowerCase();
  const b = normalizeIndustrialSearchEvidence(offer).toLowerCase();
  if (!/\bflanges?\b/.test(a)) return null;
  const checks: Array<[string, RegExp]> = [
    ["type", /\b(blind|weld neck|slip[ -]on|socket weld|lap joint|threaded)\s+(?:(?:raised|flat) face\s+)?flanges?\b/g],
    ["facing", /\b(raised face|flat face|rtj)\b/g],
    ["pressure class", /\bclass\s+(\d{2,4})\b/g],
  ];
  for (const [label, pattern] of checks) {
    const required = new Set([...a.matchAll(pattern)].map((x) => x[1].replace("-", " ")));
    const offered = new Set([...b.matchAll(pattern)].map((x) => x[1].replace("-", " ")));
    if (required.size === 1 && offered.size === 1 && [...required].every((x) => !offered.has(x))) {
      return `Offered flange ${label} conflicts with the request.`;
    }
  }
  return null;
}


/** A catalogue range supports review, not proof of an exact SKU or stock. */
export function flangeNominalSizeEvidence(description: string, requested: string, offered: string, catalogue: string): "EXACT" | "RANGE" | "MISMATCH" | null {
  if (!/\bflanges?\b/i.test(normalizeIndustrialSearchEvidence(description))) return null;
  const nominal = (value: string) => {
    const t = value.trim().replace(/^NPS\s*/i, "").replace(/\s*(?:inch(?:es)?|in\.?|[″"])$/i, "");
    const f = t.match(/^(?:(\d+)[- ])?(\d+)\/(\d+)$/);
    const n = f ? Number(f[1] ?? 0) + Number(f[2]) / Number(f[3]) : /^\d+(?:\.\d+)?$/.test(t) ? Number(t) : NaN;
    return Number.isFinite(n) && n > 0 ? n : null;
  };
  const wanted = nominal(requested);
  if (wanted === null) return null;
  const ranges = /\b(?:NPS\s*)?(\d+(?:\.\d+)?(?:\/\d+)?)(?:\s*(?:inches|inch|in\b|[″"]))?\s*(?:to|through|[–—-])\s*(\d+(?:\.\d+)?(?:\/\d+)?)\s*(?:inches|inch|in\b|[″"])/gi;
  for (const match of catalogue.matchAll(ranges)) {
    const a = nominal(match[1]), b = nominal(match[2]);
    if (a !== null && b !== null && a < b && wanted >= a && wanted <= b) return "RANGE";
  }
  const single = nominal(offered);
  return single === null ? null : single === wanted ? "EXACT" : "MISMATCH";
}

/** Require an ordered size pair. Incomplete catalogue evidence is review-only. */
export function compoundDimensionEvidence(run: string | null, branch: string | null, offer: string): "MATCH" | "MISMATCH" | "UNCONFIRMED" {
  if (!run || !branch) return "UNCONFIRMED";
  const mm = (v: string) => {
    const val = v.replace(/[“”″]/g, '"').replace(/^NPS\s*/i, "").trim();
    return sizeToMm(/^\d+(?:\.\d+|\/\d+|[ -]+\d\/\d+)?$/.test(val) ? val + "in" : val);
  };
  const wantedRun = mm(run), wantedBranch = mm(branch);
  if (wantedRun == null || wantedBranch == null) return "UNCONFIRMED";
  const d = /(?:DN\s*|NPS\s*)?\d+(?:[ -]+\d\/\d+|\/\d+|\.\d+)?\s*(?:inch(?:es)?\b|in\b|mm\b|["“”″])?/.source;
  const pairs = new RegExp("(?<![\\w./])(" + d + ")\\s*[x×]\\s*(" + d + ")(?![\\w./])", "gi");
  let found = false;
  for (const m of offer.matchAll(pairs)) {
    const actualRun = mm(m[1]), actualBranch = mm(m[2]);
    if (actualRun == null || actualBranch == null) continue;
    found = true;
    if (Math.abs(wantedRun - actualRun) <= 0.15 && Math.abs(wantedBranch - actualBranch) <= 0.15) return "MATCH";
  }
  return found ? "MISMATCH" : "UNCONFIRMED";
}

/** Named fittings with different branch connections are not substitutes. */
export function compoundFittingFamilyEvidence(request: string, offer: string): "MATCH" | "MISMATCH" | "UNCONFIRMED" {
  const families = (s: string) => new Set(normalizeIndustrialSearchEvidence(s).toLowerCase().match(/\b(sockolet|threadolet|weldolet|reducing tee|equal tee)\b/g) ?? []);
  const required = [...families(request)];
  if (required.length !== 1) return "MATCH";
  const offered = families(offer);
  if (!offered.size) return "UNCONFIRMED";
  return offered.has(required[0]) ? "MATCH" : "MISMATCH";
}


const DIMENSIONAL_STANDARD = /\b(?:(?:ASME|ANSI)\s*(B\d+(?:\.\d+)+[A-Z]?|B\d+\s*\.\s*\d+(?:\.\d+)*[A-Z]?)|MSS\s*SP[\s-]*(\d+)|API\s*(\d+[A-Z]*))\b/gi;
const MATERIAL_STANDARD = /\b(?:ASTM|ASME)?\s*(?:SA[\s-]*|A[\s-]*)(105|106|182|193|194|234|312|333|350|351|352|420|516|694|860)\b/gi;
const CARBON_STEEL_CODES = new Set(["A105", "A106", "A234", "A333", "A350", "A352", "A420", "A516", "A694", "A860"]);
const genericCarbonSteel = (v: string) => /^(?:carbon\s*steel|cs)$/i.test(v.trim());
const VALVE_DESIGN = /\b(?:API[\s-]*(600|602|594|608|609|6D)|ISO[\s-]*(17292|15761))\b/gi;
export const valveDesignCodes = (text: string) => [...new Set([...text.matchAll(VALVE_DESIGN)].map((m) =>
  m[1] ? "API " + m[1].toUpperCase() : "ISO " + m[2]))];
const dimensionalCodes = (text: string) => [...new Set([...text.matchAll(DIMENSIONAL_STANDARD)].map((m) =>
  m[1] ? "ASME " + m[1].replace(/\s+/g, "").toUpperCase() : m[2] ? "MSS SP-" + m[2] : "API " + m[3].toUpperCase())
  .filter((code) => !/^API (?:600|602|594|608|609|6D)$/.test(code)))];
const materialCodes = (text: string) => [...new Set([...normalizeIndustrialSearchEvidence(text)
  .replace(/\bS?A\s*351(?=CF[38]M\b)/gi, "A351 ").matchAll(MATERIAL_STANDARD)].map((m) => "A" + m[1]))];

export function a351CastGrade(value: string | null | undefined, allowBareGrade = false): "CF3M" | "CF8M" | null {
  const text = value?.trim() ?? "";
  const anchored = text.match(/^(?:(?:ASTM|ASME)\s+)?S?A\s*351[\s.-]*(?:GR(?:ADE)?[.\s-]*)?(CF[\s-]*[38]\s*M)$/i);
  const bare = allowBareGrade ? text.match(/^(?:GR(?:ADE)?[.\s-]*)?(CF[\s-]*[38]\s*M)$/i) : null;
  const grade = (anchored ?? bare)?.[1]?.toUpperCase().replace(/[\s-]+/g, "");
  return grade === "CF3M" || grade === "CF8M" ? grade : null;
}

export function a351CastGradeEvidence(expected: "CF3M" | "CF8M", material: string | null | undefined, grade: string | null | undefined, standard: string | null | undefined, text: string): "MATCH" | "MISMATCH" | "UNCONFIRMED" {
  const anchored = materialCodes([material, grade, standard, text].join(" ")).includes("A351");
  const stated = [a351CastGrade(material), a351CastGrade(grade, anchored)].filter(Boolean);
  const catalogueText = text.replace(/\bS?A\s*351(?=CF[38]M\b)/gi, "A351 ");
  const catalogue = materialCodes(catalogueText).includes("A351")
    ? [...new Set([...catalogueText.matchAll(/\b(CF[\s-]*[38]\s*M)\b/gi)].map((m) =>
      m[1].toUpperCase().replace(/[\s-]+/g, "")))]
    : [];
  if (stated.some((value) => value !== expected)) return catalogue.includes(expected) ? "UNCONFIRMED" : "MISMATCH";
  if (catalogue.length > 1) return "UNCONFIRMED";
  if (stated.includes(expected)) return catalogue.length === 0 || catalogue.includes(expected) ? "MATCH" : "UNCONFIRMED";
  return catalogue.length === 1 ? (catalogue.includes(expected) ? "MATCH" : "MISMATCH") : "UNCONFIRMED";
}

/** Separate engineering dimensions from material specifications. Provider
 * extractors may store either under standard; context identifies their role. */
export function compareSupplierSpecificationRoles(
  requested: { standard?: string | null; material?: string | null; grade?: string | null },
  offered: { standard?: string | null; material?: string | null; grade?: string | null },
  capability = "",
): { standardMismatch: boolean; dimensionUnconfirmed: boolean; materialMismatch: boolean; materialUnconfirmed: boolean; compatibleMaterialFamily: boolean; materialEvidenceConfirmed: boolean } {
  const expectedDesign = valveDesignCodes(requested.standard ?? "");
  const parsedDesign = valveDesignCodes(offered.standard ?? "");
  const allDesign = new Set([...parsedDesign, ...valveDesignCodes(capability)]);
  const designConfirmed = expectedDesign.length > 0 && expectedDesign.every((code) => allDesign.has(code));
  const parsedDesignConflict = parsedDesign.some((code) => !expectedDesign.includes(code));
  const wrongValveDesign = expectedDesign.length > 0 && !designConfirmed && allDesign.size === 1 &&
    [...allDesign].every((code) => !expectedDesign.includes(code));
  const designUnconfirmed = expectedDesign.length > 0 && !wrongValveDesign &&
    (!designConfirmed || parsedDesignConflict || [...allDesign].some((code) => !expectedDesign.includes(code)));

  const expectedDims = dimensionalCodes(requested.standard ?? "");
  const parsedDims = dimensionalCodes(offered.standard ?? "");
  const catalogueDims = dimensionalCodes(capability);
  const allDims = new Set([...parsedDims, ...catalogueDims]);
  const requiredConfirmed = expectedDims.length > 0 && expectedDims.every((v) => allDims.has(v));
  const hasCrossRoleExtraction = (materialCodes(offered.standard ?? "").length > 0 || parsedDesign.length > 0) && parsedDims.length === 0;
  const parsedDimensionConflict = parsedDims.length > 0 && !parsedDims.some((v) => expectedDims.includes(v));
  const dimensionsMissingOrMixed = expectedDims.length > 0 && (
    !requiredConfirmed && ((hasCrossRoleExtraction || expectedDesign.length > 0) && allDims.size === 0 || allDims.size > 1) ||
    requiredConfirmed && parsedDimensionConflict && allDims.size > expectedDims.length
  );
  const dimensionUnconfirmed = dimensionsMissingOrMixed || designUnconfirmed;
  const standardMismatch = wrongValveDesign || (expectedDims.length > 0 ? !requiredConfirmed && allDims.size > 0 && !dimensionsMissingOrMixed :
    Boolean(!expectedDesign.length && !parsedDesign.length && requested.standard && offered.standard && !materialCodes(requested.standard).length &&
      !materialCodes(offered.standard).length && requested.standard.toUpperCase().replace(/[^A-Z0-9]+/g,"") !== offered.standard.toUpperCase().replace(/[^A-Z0-9]+/g,"")));
  const reqMaterial = materialCodes([requested.material, requested.grade, requested.standard].filter(Boolean).join(" "));
  const directMaterial = materialCodes([offered.material, offered.grade, offered.standard].filter(Boolean).join(" "));
  const catalogueMaterial = materialCodes(capability);
  const materialEvidenceConfirmed = reqMaterial.length > 0 && reqMaterial.some((code) => directMaterial.includes(code) || catalogueMaterial.includes(code));
  const parsedMaterialConflict = reqMaterial.length > 0 && directMaterial.length > 0 &&
    !directMaterial.some((code) => reqMaterial.includes(code));
  const expectedA351Grade = a351CastGrade(requested.grade) ?? a351CastGrade(requested.material) ??
    a351CastGrade(requested.grade, reqMaterial.includes("A351"));
  const a351GradeCheck = expectedA351Grade ? a351CastGradeEvidence(expectedA351Grade, offered.material, offered.grade, offered.standard, capability) : null;
  const materialMismatch = a351GradeCheck === "MISMATCH" || (parsedMaterialConflict && !materialEvidenceConfirmed);
  const materialUnconfirmed = a351GradeCheck === "UNCONFIRMED" || (parsedMaterialConflict && materialEvidenceConfirmed) ||
    (materialCodes(requested.standard ?? "").length > 0 && parsedDims.length > 0 && !materialEvidenceConfirmed && !materialMismatch);
  const compatibleMaterialFamily = Boolean(offered.material && genericCarbonSteel(offered.material) && reqMaterial.length &&
    reqMaterial.every((code) => CARBON_STEEL_CODES.has(code)));
  return { standardMismatch, dimensionUnconfirmed, materialMismatch, materialUnconfirmed, compatibleMaterialFamily, materialEvidenceConfirmed };
}


/** Rank only public catalogue leads for review; this is not send eligibility. */
export function supplierCatalogueSupportsReview(
  item: { description: string; material?: string | null; grade?: string | null; standard?: string | null },
  evidence: string,
): boolean {
  const normalize = (v: string) => normalizeIndustrialSearchEvidence(v).toLowerCase();
  const wanted = normalize(item.description), offered = normalize(evidence);
  const familyPatterns = [
    /\bsockolets?\b/, /\bthreadolets?\b/, /\bweldolets?\b/, /\breducing tees?\b/, /\bequal tees?\b/,
    /\bgate valves?\b/, /\b(?:seamless pipes?|pipes?.{0,60}\bsmls)\b/,
    /\bblind(?: raised face)? flanges?\b/, /\bweld neck flanges?\b/, /\bsocket weld flanges?\b/,
  ];
  const wantedFamily = familyPatterns.find((pattern) => pattern.test(wanted));
  if (!wantedFamily || !wantedFamily.test(offered)) return false;
  // Require a technical anchor, not merely a common product word.
  const role = compareSupplierSpecificationRoles(item, {}, offered);
  const grade = normalize(item.grade ?? "").replace(/[^a-z0-9]+/g, "");
  const compactOffered = offered.replace(/[^a-z0-9]+/g, "");
  const materialCode = materialCodes([item.material, item.grade].filter(Boolean).join(" "));
  const offeredCodes = materialCodes(offered);
  const hasGrade = grade.length >= 4 && compactOffered.includes(grade);
  const hasMaterialCode = materialCode.some((code) => offeredCodes.includes(code));
  const hasDimensionalStandard = dimensionalCodes(item.standard ?? "").some((code) => dimensionalCodes(offered).includes(code));
  return !role.standardMismatch && !role.materialMismatch && (hasGrade || hasMaterialCode || hasDimensionalStandard);
}


/** The ASTM A352 grades remain distinct even when exported as glued tokens. */
export function normalizeA352Grade(value?: string | null): string | null {
  return value?.trim().match(/^(?:(?:ASTM|ASME)\s+)?(?:S?A[\s-]*352[\s-]*)?(?:GR(?:ADE)?[.\s-]*)?(LCB|LCC|LC1)$/i)?.[1]?.toUpperCase() ?? null;
}

export function compareA352GradeEvidence(request: string, material?: string | null, grade?: string | null, text = ""): "MATCH" | "MISMATCH" | "UNCONFIRMED" {
  const stated = [normalizeA352Grade(material), normalizeA352Grade(grade)].filter((v): v is string => Boolean(v));
  const listed = [...new Set([...normalizeIndustrialSearchEvidence(text).matchAll(/\bA352\s+(LCB|LCC|LC1)\b/gi)].map((m) => m[1].toUpperCase()))];
  if (stated.some((v) => v !== request)) return listed.includes(request) ? "UNCONFIRMED" : "MISMATCH";
  if (stated.length) return "MATCH";
  if (listed.length === 1) return listed[0] === request ? "MATCH" : "MISMATCH";
  return "UNCONFIRMED";
}

/** Bare nominal numbers in gate-valve specs are inches, not unknown units. */
export function gateValveNominalSizeMatches(description: string, requested: string, offered: string): boolean {
  if (!/\bgate valves?\b/i.test(normalizeIndustrialSearchEvidence(description))) return false;
  const inches = (v: string) => {
    const clean = v.trim().replace(/^NPS\s*/i, "");
    return sizeToMm(/^\d+(?:\.\d+|\/\d+|[ -]+\d\/\d+)?$/.test(clean) ? clean + " in" : clean);
  };
  const a = inches(requested), b = inches(offered);
  return a != null && b != null && Math.abs(a - b) <= 0.1;
}


/** Match ASTM A333 grade numbers only when the material standard is anchored. */
export function a333Grade(value: string | null | undefined, allowBareGrade = false): number | null {
  const body = value?.trim() ?? "";
  const match = body.match(/^(?:(?:ASTM|ASME)\s+)?S?A\s*333[\s.-]*(?:GR(?:ADE)?[.\s-]*)?(\d{1,2})$/i) ??
    (allowBareGrade ? body.match(/^GR(?:ADE)?[.\s-]*(\d{1,2})$/i) : null);
  return match ? Number(match[1]) : null;
}

export function a333GradeEvidence(expected: number, material: string | null | undefined, grade: string | null | undefined, standard: string | null | undefined, description: string): "MATCH" | "MISMATCH" | "UNCONFIRMED" {
  const hasA333 = /\b(?:S?A[\s-]*333)(?=\b|GR)/i.test([material, standard, description].join(" "));
  const explicit = a333Grade(grade, hasA333) ?? a333Grade(material) ?? a333Grade(standard);
  if (explicit != null) return explicit === expected ? "MATCH" : "MISMATCH";
  const grades = new Set([...description.matchAll(/\bS?A\s*333[\s.-]*(?:GR(?:ADE)?[.\s-]*|-\s*)(\d{1,2})\b/gi)].map((m) => Number(m[1])));
  return grades.size === 1 ? (grades.has(expected) ? "MATCH" : "MISMATCH") : "UNCONFIRMED";
}

/** Bare sizes are nominal inches only in explicitly ASTM A333 pipe context. */
export function a333PipeNominalSizeMatches(description: string, material: string | null | undefined, expected: string, offered: string, standard?: string | null): boolean {
  if (!/\b(?:pipe|smls)\b/i.test(description) || !/\bS?A[\s-]*333(?=\b|GR)/i.test([material, description].join(" ")) ||
    !/\bB36\s*\.\s*10M?\b/i.test([standard, description].join(" ")) ||
    /\b(?:OD|outside diameter)\b|\d\s*mm\b/i.test(expected + " " + offered)) return false;
  const size = (v: string) => {
    const clean = v.trim().replace(/^NPS\s*/i, "");
    return sizeToMm(/^\d+(?:\.\d+|\/\d+|[ -]+\d\/\d+)?$/.test(clean) ? clean + " in" : clean);
  };
  const a = size(expected), b = size(offered);
  return a != null && b != null && Math.abs(a - b) <= 0.1;
}


/** A350 suffixes are comparable only when the ASTM material family is anchored. */
export function a350Grade(value: string | null | undefined, allowBareGrade = false): string | null {
  const text = value?.trim() ?? "";
  const anchored = text.match(/^(?:(?:ASTM|ASME)\s+)?S?A\s*350[\s.-]*(?:GR(?:ADE)?[.\s-]*)?LF\s*([123])\s*(?:CL(?:ASS)?[.\s-]*([12]))?$/i);
  const bare = allowBareGrade ? text.match(/^(?:GR(?:ADE)?[.\s-]*)?LF\s*([123])\s*(?:CL(?:ASS)?[.\s-]*([12]))?$/i) : null;
  const m = anchored ?? bare;
  return m ? "LF" + m[1] + (m[2] ? " CL" + m[2] : "") : null;
}

export function a350GradeEvidence(expected: string, material: string | null | undefined, grade: string | null | undefined, standard: string | null | undefined, description: string): "MATCH" | "MISMATCH" | "UNCONFIRMED" {
  const anchor = /\bS?A\s*350(?=\b|LF|GR)/i.test([material, standard, description].join(" "));
  const explicit = a350Grade(grade, anchor) ?? a350Grade(material) ?? a350Grade(standard);
  const grades = new Set([...description.matchAll(/\bS?A\s*350[\s.-]*(?:GR(?:ADE)?[.\s-]*)?LF\s*([123])\s*(?:CL(?:ASS)?[.\s-]*([12]))?(?!\d)/gi)]
    .map((m) => "LF" + m[1] + (m[2] ? " CL" + m[2] : "")));
  const compare = (value: string) => value === expected ? "MATCH" :
    expected.startsWith(value + " ") ? "UNCONFIRMED" : "MISMATCH";
  if (explicit && compare(explicit) === "MISMATCH") return grades.has(expected) ? "UNCONFIRMED" : "MISMATCH";
  if (grades.size > 1) return "UNCONFIRMED";
  if (explicit && compare(explicit) === "MATCH") {
    return grades.size && compare([...grades][0]) === "MISMATCH" ? "UNCONFIRMED" : "MATCH";
  }
  return grades.size === 1 ? compare([...grades][0]) : "UNCONFIRMED";
}


/** JS is an explicit project modifier, not a synonym for ordinary weld neck. */
export function jsFlangeModifierNeedsConfirmation(request: string, offered: string): boolean {
  const flange = /\b(?:FLG|FLANGES?)\b/i;
  const variant = /\bJS[\s/-]+(?:(?:WN|WELD[\s-]+NECK)[\s/-]+)?(?:FLG|FLANGES?)\b|\b(?:FLG|FLANGES?)(?:[\s/-]+(?:WN|WELD[\s-]+NECK))?[\s/-]+JS\b/i;
  const explicitRequirement = flange.test(request) && (variant.test(request) || /\/JS(?=$|[\s,;.)])/i.test(request));
  if (!explicitRequirement) return false;
  const technicalSuffix = /\b(?:B16\.\d+|SAMSS[\s-]*\d+)\s*\/\s*JS(?=$|[\s,;.)])/i;
  return !(variant.test(offered) || (flange.test(offered) && technicalSuffix.test(offered)));
}
