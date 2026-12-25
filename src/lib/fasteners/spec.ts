import { z } from "zod";
import { normalizeGrade, normalizeMaterial } from "../catalog/normalize";

/**
 * Structured fastener specification.
 *
 * Fasteners are safety-relevant: a different diameter, pitch, length, property
 * class, material, finish or standard is a different part. This module keeps a
 * validated, versioned shape and a deterministic comparison. Missing data is
 * never replaced by a default; similarity never overrides a hard mismatch.
 *
 * Version 1 — stored in `EnquiryItem.fastenerSpecJson`, `Product.fastenerSpecJson`
 * and `SupplierOffer.offeredSpecJson`.
 */
export const FASTENER_SPEC_VERSION = 1;

export const FASTENER_TYPES = [
  "HEX_BOLT",
  "U_BOLT",
  "SOCKET_HEAD_CAP_SCREW",
  "MACHINE_SCREW",
  "STUD",
  "THREADED_ROD",
  "HEX_NUT",
  "LOCK_NUT",
  "FLAT_WASHER",
  "SPRING_WASHER",
  "ANCHOR",
  "STUD_ANCHOR",
  "DESIGNATED_ANCHOR_BOLT",
  "OTHER",
] as const;
export type FastenerType = (typeof FASTENER_TYPES)[number];

export const THREAD_SERIES = ["METRIC_COARSE", "METRIC_FINE", "UNC", "UNF", "BSP", "NPT", "UNKNOWN"] as const;
export type ThreadSeries = (typeof THREAD_SERIES)[number];

export const FINISHES = [
  "ZINC_PLATED",
  "HOT_DIP_GALVANIZED",
  "BLACK_OXIDE",
  "PLAIN",
  "PASSIVATED",
  "DACROMET",
  "OTHER",
] as const;
export type FastenerFinish = (typeof FINISHES)[number];

export const FASTENER_TYPE_LABELS: Record<FastenerType, string> = {  HEX_BOLT: "Hex bolt",
  U_BOLT: "U-bolt",
  SOCKET_HEAD_CAP_SCREW: "Socket head cap screw",
  MACHINE_SCREW: "Machine screw",
  STUD: "Stud",
  THREADED_ROD: "Threaded rod",
  HEX_NUT: "Hex nut",
  LOCK_NUT: "Lock nut",
  FLAT_WASHER: "Flat washer",
  SPRING_WASHER: "Spring washer",
  ANCHOR: "Anchor",
  STUD_ANCHOR: "Stud anchor bolt",
  DESIGNATED_ANCHOR_BOLT: "Anchor bolt (as specified)",
  OTHER: "Other fastener",
};

/** Wording that establishes each family in a customer's own description. */
const FASTENER_TYPE_WORDING: Partial<Record<FastenerType, string>> = {
  HEX_BOLT: "bolt",
  U_BOLT: "u-bolt",
  SOCKET_HEAD_CAP_SCREW: "socket",
  MACHINE_SCREW: "machine screw",
  STUD: "stud",
  THREADED_ROD: "threaded rod",
  HEX_NUT: "nut",
  LOCK_NUT: "lock nut",
  FLAT_WASHER: "washer",
  SPRING_WASHER: "spring washer",
  ANCHOR: "anchor",
  STUD_ANCHOR: "stud anchor bolt",
  DESIGNATED_ANCHOR_BOLT: "anchor bolt",
};

export const THREAD_LABELS: Record<ThreadSeries, string> = {
  METRIC_COARSE: "Metric coarse",
  METRIC_FINE: "Metric fine",
  UNC: "UNC (inch coarse)",
  UNF: "UNF (inch fine)",
  BSP: "BSP",
  NPT: "NPT",
  UNKNOWN: "Unknown",
};

export const FINISH_LABELS: Record<FastenerFinish, string> = {
  ZINC_PLATED: "Zinc plated",
  HOT_DIP_GALVANIZED: "Hot-dip galvanized",
  BLACK_OXIDE: "Black oxide",
  PLAIN: "Plain",
  PASSIVATED: "Passivated",
  DACROMET: "Dacromet",
  OTHER: "Other",
};

export type SpecProvenanceStatus = "EXTRACTED" | "SUGGESTED" | "CONFIRMED";

/** Who confirmed a field, when, and from which source. */
export type SpecFieldProvenance = {
  status: SpecProvenanceStatus;
  /** The value read from the customer's original request, never overwritten. */
  originalValue: string | null;
  suggestedValue: string | null;
  suggestedBy: string | null;
  suggestedAt: string | null;
  confirmedBy: string | null;
  confirmedById: string | null;
  confirmedAt: string | null;
  source: "CUSTOMER" | "OWNER" | "SUPPLIER" | "RULE" | "AI" | null;
  note: string | null;
};

/** Append-only record of what changed, by whom, when and from where. */
export type SpecHistoryEntry = {
  at: string;
  actor: string;
  actorId: string | null;
  action: "CONFIRMED" | "CORRECTED" | "SUGGESTION_ACCEPTED";
  field: string;
  value: string | null;
  previousValue: string | null;
  note: string | null;
};

export type FastenerSpec = {
  version: number;
  type: FastenerType | null;
  diameter: string | null;
  diameterSystem: "METRIC" | "IMPERIAL" | null;
  threadSeries: ThreadSeries | null;
  pitchMm: number | null;
  lengthMm: number | null;
  /** Source wording before the family plus its explicitly labelled catalogue reference. */
  studAnchorIdentity?: string | null;
  /** Verbatim-anchor comparison bound to the source designation, never inferred from a brand lookup. */
  anchorDesignation?: string | null;
  headType: string | null;
  driveType: string | null;
  material: string | null;
  propertyClass: string | null;
  finish: FastenerFinish | null;
  standard: string | null;
  certification: string | null;
  packMultiple: number | null;
  packagingUnit: string | null;
  rawText: string | null;
  /** Finish wording the source used that is not a supported canonical finish. */
  rawFinishToken: string | null;
  /** Ambiguities found while reading, for the reviewer. Never a value. */
  reviewNotes?: string[];
  /** Per-field provenance. Suggestions never satisfy a requirement. */
  provenance?: Record<string, SpecFieldProvenance>;
  /** Confirmation and correction history, oldest first. */
  history?: SpecHistoryEntry[];
};

const numberOrNull = z.number().finite().positive().nullable();

export const FastenerSpecSchema = z.object({
  version: z.number().int().default(FASTENER_SPEC_VERSION),
  type: z.enum(FASTENER_TYPES).nullable().default(null),
  diameter: z.string().max(40).nullable().default(null),
  diameterSystem: z.enum(["METRIC", "IMPERIAL"]).nullable().default(null),
  threadSeries: z.enum(THREAD_SERIES).nullable().default(null),
  pitchMm: numberOrNull.default(null),
  lengthMm: numberOrNull.default(null),
  studAnchorIdentity: z.string().max(140).nullable().optional(),
  anchorDesignation: z.string().max(140).nullable().optional(),
  headType: z.string().max(40).nullable().default(null),
  driveType: z.string().max(40).nullable().default(null),
  material: z.string().max(80).nullable().default(null),
  propertyClass: z.string().max(40).nullable().default(null),
  finish: z.enum(FINISHES).nullable().default(null),
  standard: z.string().max(80).nullable().default(null),
  certification: z.string().max(160).nullable().default(null),
  packMultiple: numberOrNull.default(null),
  packagingUnit: z.string().max(40).nullable().default(null),
  rawText: z.string().max(1000).nullable().default(null),
  /**
   * A finish word read from the row that is not a supported canonical finish
   * ("MS Black", "EG"). Kept verbatim so a reviewer can interpret it instead of
   * the parser quietly equating it with a different coating.
   */
  rawFinishToken: z.string().max(60).nullable().default(null),
  /** Ambiguities found while reading, shown to a reviewer. Never a value. */
  reviewNotes: z.array(z.string().max(200)).max(10).optional(),
  provenance: z
    .record(
      z.string(),
      z.object({
        status: z.enum(["EXTRACTED", "SUGGESTED", "CONFIRMED"]),
        originalValue: z.string().max(400).nullable().default(null),
        suggestedValue: z.string().max(400).nullable().default(null),
        suggestedBy: z.string().max(120).nullable().default(null),
        suggestedAt: z.string().max(40).nullable().default(null),
        confirmedBy: z.string().max(160).nullable().default(null),
        confirmedById: z.string().max(80).nullable().default(null),
        confirmedAt: z.string().max(40).nullable().default(null),
        source: z.enum(["CUSTOMER", "OWNER", "SUPPLIER", "RULE", "AI"]).nullable().default(null),
        note: z.string().max(400).nullable().default(null),
      }),
    )
    .optional(),
  history: z
    .array(
      z.object({
        at: z.string().max(40),
        actor: z.string().max(160),
        actorId: z.string().max(80).nullable().default(null),
        action: z.enum(["CONFIRMED", "CORRECTED", "SUGGESTION_ACCEPTED"]),
        field: z.string().max(60),
        value: z.string().max(400).nullable().default(null),
        previousValue: z.string().max(400).nullable().default(null),
        note: z.string().max(400).nullable().default(null),
      }),
    )
    .optional(),
});

export const FastenerSpecEnvelopeSchema = z.object({
  version: z.number().int().default(FASTENER_SPEC_VERSION),
  spec: FastenerSpecSchema,
});

export const EMPTY_FASTENER_SPEC: FastenerSpec = {
  version: FASTENER_SPEC_VERSION,
  type: null,
  diameter: null,
  diameterSystem: null,
  threadSeries: null,
  pitchMm: null,
  lengthMm: null,
  headType: null,
  driveType: null,
  material: null,
  propertyClass: null,
  finish: null,
  standard: null,
  certification: null,
  packMultiple: null,
  packagingUnit: null,
  rawText: null,
  rawFinishToken: null,
  reviewNotes: [],
};

/** Coarse metric pitch table (ISO 261). Used only to label an explicitly stated pitch. */
export const COARSE_PITCH: Record<number, number> = {
  3: 0.5, 4: 0.7, 5: 0.8, 6: 1, 8: 1.25, 10: 1.5, 12: 1.75, 14: 2, 16: 2, 18: 2.5, 20: 2.5, 22: 2.5, 24: 3,
  27: 3, 30: 3.5, 33: 3.5, 36: 4, 42: 4.5, 48: 5,
};

export function parseMetricDiameter(raw: string | null | undefined): number | null {
  if (!raw) return null;
  const match = raw.match(/\bM\s*(\d+(?:\.\d+)?)\b/i);
  return match ? Number(match[1]) : null;
}

/**
 * Canonical diameter token: M10 stays M10, 3/8" becomes 3/8, and an explicit
 * metric millimetre diameter ("8 MM", "10mm") becomes M8/M10.
 *
 * A bare millimetre value is only treated as a diameter when it is a plausible
 * fastener diameter. A 3000 mm rod length must never become "M3000".
 */
export function normalizeDiameter(raw: string | null | undefined): { diameter: string | null; system: "METRIC" | "IMPERIAL" | null } {
  if (!raw) return { diameter: null, system: null };
  const text = raw.trim().replace(/[“”"]/g, '"');
  const metric = text.match(/\bM\s*(\d+(?:\.\d+)?)\b/i);
  if (metric) return { diameter: `M${Number(metric[1])}`, system: "METRIC" };
  const millimetres = text.match(/\b(\d{1,3}(?:\.\d+)?)\s*mm\b/i);
  if (millimetres) {
    const value = Number(millimetres[1]);
    if (Number.isFinite(value) && value > 0 && value <= 150) {
      return { diameter: `M${Number(value)}`, system: "METRIC" };
    }
  }
  const imperial = text.match(/\b(\d+\s+\d+\/\d+|\d+\/\d+|\d+\.\d+|\d+)\s*(?:in\b|inch(?:es)?\b|")/i);
  if (imperial) return { diameter: imperial[1].replace(/\s+/g, " "), system: "IMPERIAL" };
  const bareFraction = text.match(/^\s*(\d+\/\d+)\s*$/);
  if (bareFraction) return { diameter: bareFraction[1], system: "IMPERIAL" };
  return { diameter: null, system: null };
}

/**
 * Extracts a reliable thread designation from free text, ignoring across-flats
 * sizes, wrench sizes, head dimensions, lengths, quantities, prices and part
 * numbers. Returns null when no reliable designation is present.
 */
export type ThreadDesignation = {
  diameter: string;
  system: "METRIC" | "IMPERIAL";
};

export function extractThreadDesignation(text: string | null | undefined): ThreadDesignation | null {
  if (!text) return null;
  const s = String(text);
  // Imperial thread callout: 1/4-20 UNC, 3/8-16, etc.
  const imperialDash = s.match(/\b(\d+\s+\d+\/\d+|\d+\/\d+)\s*-\s*\d+\b/);
  if (imperialDash) {
    return { diameter: imperialDash[1].replace(/\s+/g, " "), system: "IMPERIAL" };
  }
  // Metric M-prefix: M10, M10-1.5, M10x1.5, M10 x 50.
  const metricM = s.match(/\bM\s*(\d+(?:\.\d+)?)(?![\d.])/i);
  if (metricM) {
    return { diameter: `M${Number(metricM[1])}`, system: "METRIC" };
  }
  // Metric dash pitch without M prefix: "10-1.50 Hex Nut".
  const metricDash = s.match(/\b(\d{1,3})\s*-\s*(\d+\.\d+)\b/);
  if (metricDash) {
    const pitch = Number(metricDash[2]);
    if (pitch > 0 && pitch <= 4) {
      const diam = Number(metricDash[1]);
      if (diam > 0 && diam <= 150) {
        return { diameter: `M${diam}`, system: "METRIC" };
      }
    }
  }
  // Metric millimetre diameter only when explicitly labelled or "Metric" stated.
  if (/\bmetric\b/i.test(s)) {
    const mm = s.match(/\b(\d{1,3}(?:\.\d+)?)\s*mm\b/i);
    if (mm) {
      const value = Number(mm[1]);
      if (Number.isFinite(value) && value > 0 && value <= 150) {
        return { diameter: `M${Number(value)}`, system: "METRIC" };
      }
    }
  }
  const labelled = s.match(/\b(?:dia(?:meter)?|size|thread)\b[^0-9]{0,12}(\d{1,3}(?:\.\d+)?)\s*mm\b/i);
  if (labelled) {
    const value = Number(labelled[1]);
    if (Number.isFinite(value) && value > 0 && value <= 150) {
      return { diameter: `M${Number(value)}`, system: "METRIC" };
    }
  }
  return null;
}

export function normalizeFinishValue(value: string | null | undefined): FastenerFinish | null {
  if (!value) return null;
  const upper = value.trim().toUpperCase().replace(/[\s-]+/g, "_");
  if ((FINISHES as readonly string[]).includes(upper)) return upper as FastenerFinish;
  return parseFinish(value);
}

export function normalizeThreadSeriesValue(value: string | null | undefined): ThreadSeries | null {
  if (!value) return null;
  const upper = value.trim().toUpperCase().replace(/[\s-]+/g, "_");
  if ((THREAD_SERIES as readonly string[]).includes(upper)) return upper as ThreadSeries;
  if (/UNC/.test(upper)) return "UNC";
  if (/UNF/.test(upper)) return "UNF";
  if (/NPT/.test(upper)) return "NPT";
  if (/BSP/.test(upper)) return "BSP";
  if (/FINE/.test(upper)) return "METRIC_FINE";
  if (/METRIC|COARSE/.test(upper)) return "METRIC_COARSE";
  return null;
}

/** Read a single standalone catalogue line, never an accessory, alternative or adjacent row.
 * The prefix is a source designation, not an inferred manufacturer. This does not prove stock.
 */
export function cataloguedStudAnchor(description: string): string | null {
  if (/^\s*no\b|[\r\n;]|\b(?:not|no longer|omit|excluding|except|replacement|similar|reference|obsolete|like|alternative|equivalent|or|for|kit|nut|washer|sleeve|setting|removal|tool|plate|without)\b/i.test(description)) return null;
  const m = /^\s*((?:[a-z][a-z0-9-]{0,17}\s+){0,2})stud\s+anchor\s+bolts?\s*,?\s*M\s*(\d{1,2}(?:\.\d+)?)\s*[x×]\s*(\d{1,3}(?:\.\d+)?)\s*mm\s*,?\s*(?:part\s*(?:no\.?|number)|p\/n)\s*[:#]?\s*([a-z0-9][a-z0-9-]{2,39})\s*$/i.exec(description);
  if (!m || +m[2] <= 0 || +m[3] <= 0 || !/\d/.test(m[4]) || /^(?:0+|-+|tbd|unknown|n-a)$/i.test(m[4])) return null;
  return [m[1].trim().replace(/\s+/g," "),m[4]].filter(Boolean).join(" | ").toUpperCase();
}

/** A single explicit anchor-bolt noun, two metric positions, a literal designation
 * and an independently written finish; do not decode the designation into a make,
 * grade or approved equivalent. A supplier's different designation cannot match it.
 */
export function statedAnchorDesignation(title: string): string | null {
  if (/[\r\n;:/]|\b(?:no|not|omit|except|excluding|for|or|nor|suitable|compatible|replacement|alternative|equivalent|instead|similar|ref(?:erence)?|without|kit|assortment|tool|assembly|holder|extractor|sleeve|washer|nut|bolt set|pipe|bolts?)\b/i.test(title.replace(/^\s*anchor\s+bolts?\s+/i,""))) return null;
  const m=/^\s*anchor\s+bolt\s+M\s*(\d{1,2}(?:\.\d+)?)\s*[x×]\s*(\d{1,3}(?:\.\d+)?)\s*mm\s+((?:[a-z0-9][a-z0-9-]{1,15}\s+){1,4}threaded\s+(?:electro[\s-]+galvani[sz]ed|hot[\s-]+dip[\s-]+galvani[sz]ed|zinc[\s-]+plated))\s*$/i.exec(title);
  if (!m || +m[1] <= 0 || +m[2] <= 0) return null;
  return m[3].toUpperCase().replace(/\s+/g," ").trim();
}

function parseFastenerType(text: string): FastenerType | null {
  const t = text.toLowerCase();
  // Hamza Fasteners workbook abbreviations. AB is an Allen (socket head) bolt,
  // CSK is a countersunk Allen/machine screw, and FT/HT sheets are hex bolts
  // unless the row is explicitly a screw/nut/washer/rod/bar/pin.
  if (/(?<![a-z])ab\b/.test(t)) return "SOCKET_HEAD_CAP_SCREW";
  if (/(?<![a-z])csk\b/.test(t)) {
    if (/\bmc\b|\bmachine\b/.test(t)) return "MACHINE_SCREW";
    return "SOCKET_HEAD_CAP_SCREW";
  }
  if (/(?<![a-z])(?:ft|ht)\b/.test(t) && !/\bnut\b|\bwasher\b|\bscrew\b|\brod\b|\bbar\b|\bpin\b|\bcsk\b|\ballen\b/.test(t)) {
    return "HEX_BOLT";
  }
  // Compound fastener phrases are checked first, in priority order, so that a
  // supplier domain or descriptive mention ("Boltsandnuts.Com", "suitable for
  // bolts") cannot override the product type the title actually names.
  const compounds: Array<[RegExp, FastenerType]> = [
    [/\b(?:threaded|thread|all[\s-]*thread)\s*(?:rods?|bars?)\b|\ball[\s-]*thread\b/, "THREADED_ROD"],
    [/\bu[\s-]*bolts?\b/, "U_BOLT"],
    [/\bstud\s*bolts?\b|\bstuds?\b/, "STUD"],
    [/\b(?:allen\s*(?:key\s*)?(?:bolts?|screws?)|hex\s*socket\s*(?:bolts?|screws?)|socket\s*(?:head)?\s*(?:cap\s*)?screws?|socket\s*head\s*bolts?)\b/, "SOCKET_HEAD_CAP_SCREW"],
    [/\bhex\s*(?:head)?\s*bolts?\b|\bhex\s*head\s*screws?\b/, "HEX_BOLT"],
    [/\bmachine\s*screws?\b/, "MACHINE_SCREW"],
    [/\block\s*nuts?\b|\bnyloc\b|\bnylon\s*insert\s*nuts?\b/, "LOCK_NUT"],
    [/\bhex\s*nuts?\b/, "HEX_NUT"],
    [/\bspring\s*washers?\b|\bwave\s*washers?\b/, "SPRING_WASHER"],
    [/\bflat\s*washers?\b|\bplain\s*washers?\b/, "FLAT_WASHER"],
    [/\banchors?\b/, "ANCHOR"],
  ];
  for (const [re, type] of compounds) {
    if (re.test(t)) return type;
  }
  // Generic single-word fallbacks, only when no compound phrase matched.
  // A bare "NUT"/"BOLT" word is not a reliable product type on its own, so
  // only an explicit bolt wording falls back to a hex bolt; a bare nut stays
  // ambiguous and is reported as a missing type instead of being guessed.
  if (/\bbolts?\b/.test(t)) return "HEX_BOLT";
  if (/\bscrews?\b/.test(t)) return "OTHER";
  if (/\bnuts?\b/.test(t) && !/\bpart\s*no\b|\bp\/n\b/i.test(t)) return "HEX_NUT";
  if (/\bwashers?\b/.test(t)) return "FLAT_WASHER";
  if (/\brods?\b|\bbars?\b/.test(t)) return "THREADED_ROD";
  if (/\bfasteners?\b/.test(t)) return "OTHER";
  return null;
}

function parseFinish(text: string): FastenerFinish | null {
  const t = text.toLowerCase();
  if (/hot[\s-]*dip\s*galv|\bhdg\b/.test(t)) return "HOT_DIP_GALVANIZED";
  if (/zinc\s*plat|electro[\s-]*zinc|electro[\s-]*galv|galvani[sz]ed(?!.*hot)|white\s*zinc|\bzn\b|\beg\b/.test(t)) return "ZINC_PLATED";
  if (/black\s*oxide|blackened/.test(t)) return "BLACK_OXIDE";
  if (/dacromet|geomet/.test(t)) return "DACROMET";
  if (/passivat/.test(t)) return "PASSIVATED";
  if (/\bplain\b|\buncoated\b|\bbare\b/.test(t)) return "PLAIN";
  return null;
}

function parsePropertyClass(text: string): string | null {
  const t = text.toUpperCase();
  const stainless = t.match(/\b(A[24])\s*[- ]?\s*(50|70|80)\b/);
  if (stainless) return `${stainless[1]}-${stainless[2]}`;
  const metric = t.match(/(?<!\d)(4\.[68]|5\.6|5\.8|8\.8|10\.9|12\.9)(?!\d)/);
  if (metric) return metric[1];
  const astm = t.match(/\b(?:ASTM\s*)?A(193|194|320|325|490)\s*(?:GR(?:ADE)?\.?\s*)?(B\dM?|L\dM?|2HM?|8M?|7|4)\b/);
  if (astm) return `A${astm[1]} ${astm[2]}`;
  const grade = t.match(/\b(?:GR(?:ADE)?\.?|CLASS)\s*[- ]?\s*(\d+(?:\.\d+)?)\b/);
  if (grade) return grade[1];
  return null;
}

function parseMaterial(text: string): string | null {
  const t = text.toLowerCase();
  if (/\ba4\b|316/.test(t)) return "SS316";
  if (/\ba2\b|304/.test(t)) return "SS304";
  if (/alloy\s*steel/.test(t)) return "Alloy Steel";
  if (/carbon\s*steel|mild\s*steel|\bms\b/.test(t)) return "MS";
  if (/\bgi\b/.test(t)) return "GI";
  if (/brass/.test(t)) return "Brass";
  // Never turn an arbitrary description into a material value.
  return null;
}

function parseStandard(text: string): string | null {
  const match = text.match(/\b(DIN|ISO|ASTM|BS|ANSI|EN)\s*[- ]?([A-Z]?\s?\d+(?:[\w.-]*\d)?)\b/i);
  if (!match) return null;
  return `${match[1].toUpperCase()} ${match[2].replace(/\s+/g, "").toUpperCase()}`;
}

function parseCertification(text: string): string | null {
  const t = text.toLowerCase();
  const en = text.match(/\bEN\s*10204\s*[- ]?\s*(3\.1|3\.2|2\.2)\b/i);
  if (en) return `EN 10204 ${en[1]}`;
  if (/mill\s*cert|material\s*cert/.test(t)) return "Mill certificate";
  if (/test\s*cert|\bMTC\b|\b3\.1\b/.test(t)) return "Test certificate";
  if (/traceab/.test(t)) return "Traceability";
  if (/inspection/.test(t)) return "Inspection certificate";
  return null;
}

type DiameterResolution = {
  diameter: string | null;
  system: "METRIC" | "IMPERIAL" | null;
  token: string | null;
  notes: string[];
};

/**
 * Resolves the nominal diameter from an explicit size field and from wording.
 *
 * A bare millimetre or inch number is the hard case. For a part with no length
 * (a nut, a washer) it is the size. For a bolt, screw or rod it is usually the
 * length, so it only becomes the diameter when it is explicitly labelled or
 * stated as an M-size / inch thread callout. A number alone is never inflated
 * into a size ("Hex Bolt 30 mm" must not become M30).
 */
export function resolveDiameter(
  size: string | null | undefined,
  text: string,
  hasLength: boolean,
): DiameterResolution {
  const notes: string[] = [];
  const fromField = normalizeDiameter(size ?? "");
  // A size field is only trusted when it carries a reliable thread designation.
  // A bare millimetre value ("17 mm") is frequently an across-flats or head
  // dimension, not a thread size, so it stays untrusted unless explicitly
  // labelled as a diameter/thread/metric size.
  const rawSize = (size ?? "").trim();
  const sizeReliable =
    !!fromField.diameter &&
    (/\bM\s*\d/i.test(rawSize) ||
      /\d+\s*\/\s*\d/.test(rawSize) ||
      /\b(?:in|inch(?:es)?|")\b/i.test(rawSize) ||
      /\b(?:metric|dia(?:meter)?|size|thread)\b/i.test(rawSize));
  if (sizeReliable) {
    return { diameter: fromField.diameter, system: fromField.system, token: rawSize || null, notes };
  }
  const sizeBareMm = rawSize.match(/(\d{1,3}(?:\.\d+)?)\s*mm/i)?.[1] ?? null;
  const sizeBareUnreliable = !!sizeBareMm && !sizeReliable && !!fromField.diameter;
  const metric = text.match(/\bM\s*(\d+(?:\.\d+)?)\b/i);
  const inchThread = text.match(/\b(\d+\s+\d+\/\d+|\d+\/\d+)\s*-\s*\d+\s*(?:UNC|UNF|UN|BSW|BSF)\b/i);
  const inchTokens = [...text.matchAll(/\b(\d+\s+\d+\/\d+|\d+\/\d+|\d+(?:\.\d+)?)\s*(?:in\b|inch(?:es)?\b|")/gi)];
  const metricBare = text.match(/\b(\d{1,3}(?:\.\d+)?)\s*mm\b/i);

  if (metric) {
    if (inchTokens.length > 0) {
      notes.push(
        `The description states both a metric size (${metric[0].trim()}) and an imperial size (${inchTokens[0][0].trim()}); the metric size was used. Confirm which is the thread size.`,
      );
    }
    return { diameter: `M${Number(metric[1])}`, system: "METRIC", token: metric[0].trim(), notes };
  }
  if (inchThread) {
    return {
      diameter: inchThread[1].replace(/\s+/g, " "),
      system: "IMPERIAL",
      token: inchThread[0].trim(),
      notes,
    };
  }
  // An imperial size is only the diameter when it is the first of several inch
  // tokens or the part has no length: a lone "2 in" on a bolt is its length.
  if (inchTokens.length > 0 && (!hasLength || inchTokens.length > 1)) {
    const token = inchTokens[0];
    return {
      diameter: token[1].replace(/\s+/g, " "),
      system: "IMPERIAL",
      token: token[0].trim(),
      notes,
    };
  }
  if (metricBare) {
    const value = Number(metricBare[1]);
    const labelled = new RegExp(
      `\\b(?:dia|diameter|size|thread|bore|metric)\\b[^0-9]{0,12}${metricBare[1].replace(".", "\\.")}\\s*mm`,
      "i",
    ).test(text) || /\bmetric\b/i.test(text);
    const fromUnreliableSize =
      sizeBareUnreliable && String(value) === String(sizeBareMm) && !labelled;
    if (
      Number.isFinite(value) &&
      value > 0 &&
      value <= 150 &&
      (!hasLength || labelled) &&
      !fromUnreliableSize
    ) {
      return { diameter: `M${Number(value)}`, system: "METRIC", token: metricBare[0].trim(), notes };
    }
  }
  return { diameter: null, system: null, token: null, notes };
}

/** "3/8" or "1 1/2" inches, as millimetres rounded to two decimals. */
export function imperialToMm(value: string): number | null {
  const text = value.trim().replace(/\s+/g, " ");
  const whole = text.match(/^(\d+)\s+(\d+)\/(\d+)$/);
  if (whole) {
    const denominator = Number(whole[3]);
    if (!denominator) return null;
    return Math.round((Number(whole[1]) + Number(whole[2]) / denominator) * 25.4 * 100) / 100;
  }
  if (text.includes("/")) {
    const [numerator, denominator] = text.split("/").map(Number);
    if (!denominator) return null;
    return Math.round((numerator / denominator) * 25.4 * 100) / 100;
  }
  const numeric = Number(text);
  return Number.isFinite(numeric) ? Math.round(numeric * 25.4 * 100) / 100 : null;
}

/**
 * Rewrite bare Hamza Fasteners size shorthands ("33x150", "1/4X1-1/2",
 * "10x1.25x25") into the forms the deterministic parser already understands.
 * Standard "M10 x 1.5 x 30" callouts are left untouched.
 */
function normalizeHamzaSizeText(text: string): string {
  // Hamza sometimes writes a metric size with a lowercase m ("m30x3").
  text = text.replace(/\bm(\d+(?:\.\d+)?)\s*([xX×])/gi, "M$1 $2");
  return text.replace(
    /(\s*)([\d./-]+)\s*[xX×]\s*([\d./-]+)(?:\s*[xX×]\s*([\d./-]+))?/g,
    (m, pre, a, b, c, offset, string) => {
      const before = string.slice(0, offset).trimEnd();
      // Do not promote the back half of a decimal or fraction to a second metric occurrence.
      if (/\d[.,/]$/.test(before)) return m;
      if (/[xX×Mm]$/.test(before)) return m;
      if (/\bM\d/i.test(m) || /mm|in\b/i.test(m)) return m;
      if (!/^[\d./-]+$/.test(a) || !/^[\d./-]+$/.test(b)) return m;
      if (c && !/^[\d./-]+$/.test(c)) return m;
      const imperial = /[\/]/.test(a + b + (c || "")) || /-/.test(a + b + (c || ""));
      if (imperial) {
        const da = a.replace(/-/g, " ");
        const db = b.replace(/-/g, " ");
        if (c) {
          const dc = c.replace(/-/g, " ");
          return `${pre}${da} in x ${db} in x ${dc} in`;
        }
        return `${pre}${da} in x ${db} in`;
      }
      if (c) return `${pre}M${a} x ${b} x ${c} mm`;
      return `${pre}M${a} x ${b} mm`;
    },
  );
}

function currentFastenerDimensionText(value: string) {
  return normalizeHamzaSizeText(value).split(
    /\b(?:previous|prior\s+quote|original\s+quote|reference|sample\s+only|replacement\s+for|for\s+(?:the\s+)?(?:nut|washer)|(?:nut|washer)(?:'s)?\s+(?:pitch|thread|dimensions?))\b|\bref\.(?=\s|$)/iu,
    1,
  )[0].trim();
}

/** A same-row number followed by "MTR LONG" is a length, not the pitch or ordered
 * quantity. Only bind the abbreviation when the description identifies a
 * threaded rod and states one non-conflicting length. */
function explicitThreadedRodMetres(description:string) {
  if (!/\b(?:threaded|thread|all[ -]*thread)\s+(?:rods?|bars?)\b/i.test(description) ||
      parseFastenerType(description)!=="THREADED_ROD" ||
      /[\r\n]|\b(?:or|not|alternative|approximately|approx|reference only)\b/i.test(description)) return null;
  const marks=[...description.matchAll(/(?<![\w.,/+\-])(\d{1,2}(?:\.\d{1,4})?)\s*mtrs?\.?\s+long\b/gi)];
  if (marks.length!==1) return null;
  const match=marks[0], at=match.index!, rest=description.slice(0,at)+" "+description.slice(at+match[0].length);
  if (/\d(?:\.\d+)?\s*(?:to|[-–—])\s*$/i.test(description.slice(0,at)) ||
      /\b(?:length|len|long)\b|\b\d+(?:\.\d+)?\s*(?:metres?|meters?|mtrs?|m)\b/i.test(rest)) return null;
  const mm=Math.round(Number(match[1])*1000*100)/100;
  return mm>0&&mm<=12000 ? { token:match[0],mm,at } : null;
}

/**
 * Deterministic extraction from a description plus optional structured fields.
 * It only records what the text states; nothing is defaulted.
 */
export function parseFastenerSpec(input: {
  description: string;
  size?: string | null;
  material?: string | null;
  grade?: string | null;
  standard?: string | null;
  rawText?: string | null;
  /** Additional stated wording (e.g. otherSpecs.length) used only for parsing. */
  extraText?: string | null;
  packMultiple?: number | null;
  packagingUnit?: string | null;
}): FastenerSpec {
  const description = input.description ?? "";
  const rodMetreLength = /\b(?:length|len|long)\b|\b\d+(?:\.\d+)?\s*(?:metres?|meters?|mtrs?|m)\b/i.test(input.extraText??"")
    ? null : explicitThreadedRodMetres(description);
  // Normalize the explicit length before pitch parsing so "M18 x 2 MTR LONG"
  // never makes the length numeral look like a 2 mm thread pitch.
  const descriptionForParsing = rodMetreLength
    ? description.slice(0,rodMetreLength.at) + `length ${rodMetreLength.mm} mm` + description.slice(rodMetreLength.at+rodMetreLength.token.length)
    : description;
  const combined = [descriptionForParsing, input.extraText, input.size, input.material, input.grade, input.standard]
    .filter(Boolean)
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
  // Hamza Fasteners' stock workbook stores dimensions as bare shorthands such as
  // "33x150", "1/4X1-1/2" or "10x1.25x25". Rewrite them into the forms the
  // deterministic parser already understands so the workbook stays the source
  // of truth for product attributes and terminology.
  const text = normalizeHamzaSizeText(combined);

  const studAnchorIdentity = cataloguedStudAnchor(description);
  const anchorDesignation = statedAnchorDesignation(description);
  const type = studAnchorIdentity ? "STUD_ANCHOR" : anchorDesignation ? "DESIGNATED_ANCHOR_BOLT" : parseFastenerType(text);

  const reviewNotes: string[] = [];
  // Diameter: an explicit size label, an M-size, or an inch thread callout. A
  // bare millimetre number on a length-bearing part is its length, never a size.
  const resolved = resolveDiameter(input.size, text, lengthApplies(type));
  const diameter = resolved.diameter;
  const system = resolved.system;
  reviewNotes.push(...resolved.notes);

  // Thread series. An explicit series word is customer-stated; the coarse metric
  // family inferred from an "M" size is only a convention and stays SUGGESTED.
  let threadSeries: ThreadSeries | null = null;
  let statedThreadToken: string | null = null;
  if (/\bUNC\b/i.test(text)) {
    threadSeries = "UNC";
    statedThreadToken = "UNC";
  } else if (/\bUNF\b/i.test(text)) {
    threadSeries = "UNF";
    statedThreadToken = "UNF";
  } else if (/\bBSP(?:T|P)?\b/i.test(text)) {
    threadSeries = "BSP";
    statedThreadToken = text.match(/\bBSP(?:T|P)?\b/i)?.[0] ?? "BSP";
  } else if (/\bNPT\b/i.test(text)) {
    threadSeries = "NPT";
    statedThreadToken = "NPT";
  } else if (/\bmetric\s*fine\b|\bfine\s*(?:thread|pitch)\b/i.test(text)) {
    threadSeries = "METRIC_FINE";
    statedThreadToken = text.match(/\bmetric\s*fine\b|\bfine\s*(?:thread|pitch)\b/i)?.[0] ?? "fine";
  } else if (/\b(?:metric\s*)?coarse\b/i.test(text)) {
    threadSeries = "METRIC_COARSE";
    statedThreadToken = text.match(/\b(?:metric\s*)?coarse\b/i)?.[0] ?? "coarse";
  } else if (system === "METRIC" || /\bmetric\b/i.test(text)) {
    threadSeries = "METRIC_COARSE";
  }

  // Use the first metric occurrence from the product wording, or from the
  // dedicated size field if the product wording has none. Never borrow a
  // later tuple, even when its nominal diameter is identical.
  const metricMarker = /\bM\s*(\d+(?:\.\d+)?)(?=$|[\s×x.,;:()/\-])/iu;
  let dimensionDescription = currentFastenerDimensionText(descriptionForParsing);
  const primaryMetric = metricMarker.exec(dimensionDescription);
  const dimensionSize = primaryMetric ? "" : currentFastenerDimensionText(input.size ?? "");
  const firstMetric = primaryMetric ?? metricMarker.exec(dimensionSize);
  const dimensionAnchor = primaryMetric ? dimensionDescription : dimensionSize;
  const nextMetric = firstMetric
    ? metricMarker.exec(dimensionAnchor.slice(firstMetric.index + firstMetric[0].length))
    : null;
  const stop = firstMetric && nextMetric ? firstMetric.index + firstMetric[0].length + nextMetric.index : undefined;
  const currentDimensions = dimensionAnchor.slice(0, stop);
  if (primaryMetric) dimensionDescription = currentDimensions;
  const metricCallout = firstMetric && diameter === "M" + Number(firstMetric[1])
    ? currentDimensions.slice(firstMetric.index) : "";
  const dimensionExtra = currentFastenerDimensionText(input.extraText ?? "");
  const dimensionText = [
    dimensionDescription, primaryMetric ? "" : currentDimensions,
    metricMarker.test(dimensionExtra) ? "" : dimensionExtra,
  ].filter(Boolean).join(" ");

  // Complete metric tuples are source evidence. A kit suffix such as
  // "-1N+2W" is not the third dimension of a diameter/pitch/length tuple.
  const tripleMatch = metricCallout.match(
    /^M\s*(\d+(?:\.\d+)?)\s*[x×-]\s*(\d+(?:\.\d+)?)\s*([x×-])\s*(\d+(?:\.\d+)?)(?![\d/]|[.,]\d)(?:\s*mm\b|(?![\p{L}\p{N}_]|\s*(?:N(?:UTS?)?|W(?:ASHERS?)?)\b))/iu,
  );
  const tripleDiameter = Number(tripleMatch?.[1]);
  const triplePitch = Number(tripleMatch?.[2]);
  const tripleLength = Number(tripleMatch?.[4]);
  const metricTriple = tripleMatch && triplePitch > 0 && triplePitch < tripleDiameter &&
    tripleLength > 0 && (tripleMatch[3] !== "-" || tripleLength > triplePitch)
    ? { pitch: triplePitch, length: tripleLength } : null;

  // A two-dimension callout followed by an N/W kit count gives the
  // fastener's length, even when that length is within the pitch range.
  const kitMatch = lengthApplies(type) ? metricCallout.match(
    /^M\s*\d+(?:\.\d+)?\s*[x×]\s*(\d+(?:\.\d+)?)(?![\d/]|[.,]\d)(?:\s*mm)?\s*[-x×]\s*\d+\s*(?:N(?:UTS?)?|W(?:ASHERS?)?)\b(?=\s*(?:[+.,;()/-]|$))/iu,
  ) : null;
  const kitLength = kitMatch ? Number(kitMatch[1]) : null;
  const incompleteMetricCallout = !tripleMatch && kitLength == null &&
    /^M\s*\d+(?:\.\d+)?\s*[x×-]\s*\d+(?:\.\d+)?(?!\d|\.\d)(?:[,/](?=\d)|(?:\s*mm)?\s*[x×-]\s*\d)/iu.test(metricCallout);

  // A separately labelled same-row pitch takes precedence over shorthand.
  let pitchMm: number | null = null;
  const explicitPitch = dimensionText.match(/\bpitch\s*(?:of\s*)?[:=]?\s*(\d+(?:\.\d+)?)\s*mm\b/i);
  if (explicitPitch) pitchMm = Number(explicitPitch[1]);
  if (pitchMm == null) {
    const pitchBeforeWord = dimensionText.match(/(\d+(?:\.\d+)?)\s*mm\s*pitch\b/i);
    if (pitchBeforeWord) pitchMm = Number(pitchBeforeWord[1]);
  }
  if (pitchMm == null) {
    const pitchBeforeLoose = dimensionText.match(/(\d+(?:\.\d+)?)\s*pitch\b/i);
    if (pitchBeforeLoose) pitchMm = Number(pitchBeforeLoose[1]);
  }
  if (pitchMm == null && metricTriple) pitchMm = metricTriple.pitch;
  if (pitchMm == null && kitLength == null && !incompleteMetricCallout) {
    // Preserve the existing convention for two-part shorthand only.
    const metricPair = metricCallout.match(/^M\s*\d+(?:\.\d+)?\s*[x×-]\s*(\d+(?:\.\d+)?)(?![\d/]|[.,]\d)\b/u);
    const candidate = Number(metricPair?.[1]);
    if (candidate > 0 && candidate <= 4) pitchMm = candidate;
  }

  // Length: "x 30", "30 mm", "1 1/2 in", "1 m". Never use the diameter or pitch token.
  let lengthMm: number | null = null;
  // An explicit metre length (threaded rod is commonly sold in 1 m lengths).
  // `m(?!m)` avoids matching the "mm" in a millimetre callout.
  // "m"/"meter" means metres, but "MS" is mild steel and must never be
  // read as a length in metres.
  const metreLength = dimensionText.match(/\b(\d+(?:\.\d+)?)\s*(?:meters?|metres?|m)\b/i);
  if (metreLength) lengthMm = Math.round(Number(metreLength[1]) * 1000 * 100) / 100;
  const xLength = metricCallout.match(
    /^M\s*\d+(?:\.\d+)?\s*[x×]\s*(\d+(?:\.\d+)?)(?![\d/]|[.,]\d)(?:\s*mm\b|(?![\p{L}\p{N}_]))/iu,
  );
  if (lengthMm == null && metricTriple) lengthMm = metricTriple.length;
  if (lengthMm == null && kitLength != null) lengthMm = kitLength;
  if (lengthMm == null && !incompleteMetricCallout && xLength) lengthMm = Number(xLength[1]);
  const hasThirdDimension = metricTriple != null;
  if (
    lengthMm != null &&
    pitchMm != null &&
    Math.abs(lengthMm - pitchMm) < 0.001 && kitLength == null &&
    !hasThirdDimension
  ) {
    lengthMm = null;
  }
  // "Hex Bolt M8 30 mm" and "Threaded Rod M10 1000 mm" state the size and
  // length with a space, not an x. A second number after the diameter is a
  // length when it is a plausible length (>= 5 mm); anything smaller is a
  // pitch and must not be repurposed as length.
  if (lengthMm == null) {
    const spaceLength = metricCallout.match(/^M\s*(\d+(?:\.\d+)?)\s+(\d+(?:\.\d+)?)\s*mm\b/i);
    if (spaceLength && Number(spaceLength[2]) >= 5) {
      lengthMm = Number(spaceLength[2]);
      // Disambiguate against a pitch stated between diameter and length.
      if (
        pitchMm != null &&
        spaceLength[1] &&
        Math.abs(Number(spaceLength[1]) - pitchMm) < 0.001 &&
        !hasThirdDimension
      ) {
        lengthMm = null;
      }
    }
  }
  if (lengthMm == null) {
    const mmLength = dimensionText.match(/\b(?:length|len|l)\s*[:=]?\s*(\d+(?:\.\d+)?)\s*mm\b/i);
    if (mmLength) lengthMm = Number(mmLength[1]);
  }
  if (lengthMm == null && system === "IMPERIAL") {
    const inchLength = dimensionText.match(/\bx\s*(\d+(?:\s+\d+\/\d+|\/\d+)?)\s*(?:in\b|inch(?:es)?\b|")/i);
    if (inchLength) {
      const value = inchLength[1].trim();
      const whole = value.match(/^(\d+)\s+(\d+\/\d+)$/);
      if (whole) {
        const [num, den] = whole[2].split("/").map(Number);
        lengthMm = Math.round((Number(whole[1]) + num / den) * 25.4 * 100) / 100;
      } else if (value.includes("/")) {
        const [num, den] = value.split("/").map(Number);
        if (den) lengthMm = Math.round((num / den) * 25.4 * 100) / 100;
      } else {
        lengthMm = Math.round(Number(value) * 25.4 * 100) / 100;
      }
    }
  }
  if (lengthMm == null) {
    const plainX = dimensionText.match(/\bx\s*(\d+(?:\.\d+)?)\s*mm\b/i);
    if (!incompleteMetricCallout && !firstMetric && plainX) lengthMm = Number(plainX[1]);
  }
  // A length written without any "x": "Hex Bolt 30 mm", "Socket Screw 40 mm".
  // The diameter and pitch readings are excluded, so no dimension is counted
  // twice, and the token must be a plausible length for a fastener.
  // An unlabelled leading dimension (e.g. "18 mm fixing bolt") does not say
  // length or diameter. The ordinary trailing-dimension convention applies only
  // to a named part family or when a separate nominal diameter was established.
  const bareBoltFamily = type === "HEX_BOLT" && !/\bhex(?:agon(?:al)?)?[\s-]+(?:head[\s-]+)?bolts?\b|\bbolts?[\s,;-]+hex(?:agon(?:al)?)?\b/i.test(description);
  const ambiguousMm = !diameter && (bareBoltFamily || /^\s*\d+(?:\.\d+)?\s*mm\b/i.test(description)) &&
    !/\b\d+(?:\.\d+)?\s*mm\s*(?:long|length)\b/i.test(description);
  if (lengthMm == null && lengthApplies(type) && !ambiguousMm && !incompleteMetricCallout) {
    const diameterNumber = diameter?.match(/(\d+(?:\.\d+)?)/)?.[1];
    const tokens = [...dimensionText.matchAll(/\b(\d{1,4}(?:\.\d+)?)\s*mm\b/gi)]
      .map((token) => ({ value: Number(token[1]), raw: token[0].trim() }))
      .filter((entry) => Number.isFinite(entry.value) && entry.value >= 5 && entry.value <= 6000)
      .filter((entry) => diameterNumber == null || entry.value !== Number(diameterNumber))
      .filter((entry) => pitchMm == null || Math.abs(entry.value - pitchMm) > 0.001)
      .filter((entry) => !/\b(?:din|iso|astm|en|bs|ansi)\s*$/i.test(dimensionText.slice(0, Math.max(0, dimensionText.indexOf(entry.raw)))));
    const last = tokens.at(-1);
    if (last) lengthMm = last.value;
  }
  // Imperial lengths without an "x": "1/2-13 UNC Hex Bolt 2 in".
  if (lengthMm == null && lengthApplies(type) && system === "IMPERIAL") {
    const tokens = [...dimensionText.matchAll(/\b(\d+(?:\s+\d+\/\d+)?|\d+\/\d+)\s*(?:in\b|inch(?:es)?\b|")/gi)]
      .map((token) => ({ value: token[1], raw: token[0].trim() }))
      .filter((entry) => entry.value.replace(/\s+/g, " ") !== (diameter ?? "").replace(/\s+/g, " "));
    const last = tokens.at(-1);
    const converted = last ? imperialToMm(last.value) : null;
    if (converted != null && converted >= 5) lengthMm = converted;
  }

  // A stated pitch that equals the coarse pitch for the diameter keeps the coarse label.
  if (threadSeries === "METRIC_COARSE" && pitchMm != null && diameter) {
    const size = Number(diameter.replace(/^M/, ""));
    if (COARSE_PITCH[size] != null && Math.abs(COARSE_PITCH[size] - pitchMm) > 0.001) {
      threadSeries = "METRIC_FINE";
    }
  }

  const headType = /\bsocket\s*head\b/i.test(text)
    ? "Socket head"
    : /\bhex\s*(?:head|bolt)\b/i.test(text)
      ? "Hex head"
      : /\bpan\s*head\b/i.test(text)
        ? "Pan head"
        : /\bcountersunk|flat\s*head\b/i.test(text)
          ? "Countersunk"
          : /\bbutton\s*head\b/i.test(text)
            ? "Button head"
            : /\bflange\s*head\b/i.test(text)
              ? "Flange head"
              : null;
  const driveType = /\bhex\s*socket\b|\ballen\b/i.test(text)
    ? "Hex socket"
    : /\bphillips\b/i.test(text)
      ? "Phillips"
      : /\bpozi\b/i.test(text)
        ? "Pozi"
        : /\btorx\b/i.test(text)
          ? "Torx"
          : /\bslotted\b/i.test(text)
            ? "Slotted"
            : null;

  // Nuts, washers and similar parts have no length. A trailing number after the
  // diameter is the thread pitch, so never present it as a length.
  if (!lengthApplies(type)) lengthMm = null;
  if (!threadApplies(type)) pitchMm = null;

  const material = parseMaterial(`${input.material ?? ""} ${input.grade ?? ""} ${text}`);
  const propertyClass = parsePropertyClass(`${input.grade ?? ""} ${text}`) ?? parsePropertyClass(text);
  const finish = parseFinish(text);
  const standard = input.standard
    ? parseStandard(input.standard) ?? input.standard.toUpperCase()
    : parseStandard(text);
  const certification = parseCertification(text);
  // A finish word MFBMT cannot map to a supported coating is preserved exactly as
  // written ("MS Black", "EG") so a reviewer interprets it. It is never equated
  // with a different finish.
  const rawFinishToken = finish
    ? null
    : text.match(/\b(?:black|white|yellow|blue|bright|self[\s-]*colou?r|eg|fg|zp|zn|hdg|plain|uncoated)\b/i)?.[0] ?? null;

  const tokenFor = (value: string | null): string | null => {
    if (!value) return null;
    const escaped = value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s*");
    try {
      return text.match(new RegExp(escaped, "i"))?.[0] ?? null;
    } catch {
      return null;
    }
  };
  const lengthToken =
    lengthMm != null && lengthMm === rodMetreLength?.mm ? rodMetreLength.token :
    lengthMm != null
      ? text.match(new RegExp(`\\b${String(lengthMm).replace(".", "\\.")}\\s*(?:mm|m(?:eter|etre)?s?)\\b`, "i"))?.[0] ??
        `${lengthMm} mm`
      : null;

  const provenance: Record<string, SpecFieldProvenance> = {};
  const mark = (
    key: string,
    value: string | number | null,
    original: string | null,
    status: SpecProvenanceStatus,
    note: string | null,
  ) => {
    if (value == null || String(value).trim() === "") return;
    provenance[key] = {
      status,
      originalValue: original ?? String(value),
      suggestedValue: status === "SUGGESTED" ? String(value) : null,
      suggestedBy: status === "SUGGESTED" ? "MFBMT reading rule" : null,
      suggestedAt: null,
      confirmedBy: null,
      confirmedById: null,
      confirmedAt: null,
      source: status === "SUGGESTED" ? "RULE" : "CUSTOMER",
      note,
    };
  };
  mark("type", type, tokenFor(type ? FASTENER_TYPE_WORDING[type] ?? null : null), "EXTRACTED", null);
  mark("diameter", diameter, resolved.token, "EXTRACTED", null);
  mark(
    "threadSeries",
    threadSeries,
    statedThreadToken ?? (diameter ? `${diameter} (metric)` : null),
    statedThreadToken ? "EXTRACTED" : "SUGGESTED",
    statedThreadToken
      ? null
      : "The metric thread family was inferred from the nominal size, not stated as coarse or fine. Confirm it before purchase.",
  );
  mark("pitchMm", pitchMm, pitchMm != null ? tokenFor(String(pitchMm)) : null, "EXTRACTED", null);
  mark("lengthMm", lengthMm, lengthToken, "EXTRACTED", null);
  mark("material", material, tokenFor(material), "EXTRACTED", null);
  mark("propertyClass", propertyClass, tokenFor(propertyClass), "EXTRACTED", null);
  mark("finish", finish, rawFinishToken ?? (finish ? tokenFor(finish) : null), "EXTRACTED", null);
  mark("standard", standard, tokenFor(standard), "EXTRACTED", null);
  mark("certification", certification, tokenFor(certification), "EXTRACTED", null);

  return {
    version: FASTENER_SPEC_VERSION,
    type,
    diameter,
    diameterSystem: system,
    threadSeries,
    pitchMm,
    lengthMm,
    headType,
    driveType,
    material,
    propertyClass,
    finish,
    standard,
    certification,
    ...(studAnchorIdentity ? { studAnchorIdentity } : {}),
    ...(anchorDesignation ? { anchorDesignation } : {}),
    packMultiple: input.packMultiple ?? null,
    packagingUnit: input.packagingUnit ?? null,
    rawText: input.rawText ?? null,
    rawFinishToken,
    reviewNotes,
    provenance,
  };
}

export function parseFastenerSpecJson(json: string | null | undefined): FastenerSpec | null {
  if (!json) return null;
  try {
    const parsed = FastenerSpecSchema.safeParse(JSON.parse(json));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export function isFastenerCategory(category: string | null | undefined): boolean {
  return (category ?? "").toLowerCase().includes("fastener");
}

const THREADED_TYPES: FastenerType[] = [
  "HEX_BOLT",
  "U_BOLT",
  "SOCKET_HEAD_CAP_SCREW",
  "MACHINE_SCREW",
  "STUD",
  "THREADED_ROD",
  "HEX_NUT",
  "LOCK_NUT",
  "ANCHOR",
  "STUD_ANCHOR",
  "DESIGNATED_ANCHOR_BOLT",
];
const LENGTH_TYPES: FastenerType[] = [
  "HEX_BOLT",
  "U_BOLT",
  "SOCKET_HEAD_CAP_SCREW",
  "MACHINE_SCREW",
  "STUD",
  "THREADED_ROD",
  "ANCHOR",
  "STUD_ANCHOR",
  "DESIGNATED_ANCHOR_BOLT",
];

export function threadApplies(type: FastenerType | null): boolean {
  return type != null && THREADED_TYPES.includes(type);
}
export function lengthApplies(type: FastenerType | null): boolean {
  return type != null && LENGTH_TYPES.includes(type);
}

/** Fields required before a fastener line can be priced or sourced. */
export function missingFastenerFields(spec: FastenerSpec): string[] {
  const missing: string[] = [];
  if (!spec.type) missing.push("Fastener type");
  if (!spec.diameter) missing.push("Diameter");
  if (threadApplies(spec.type)) {
    if (!spec.threadSeries) missing.push("Thread system");
    // The pitch is deliberately NOT required here. A metric thread callout is
    // defined by its nominal size plus the coarse/fine family, and every
    // product profile treats an explicit pitch as optional. Requiring it here
    // made `missingFastenerFields()` disagree with `evaluateFastenerReadiness()`
    // and blocked ordinary "M10 x 30" bolts from being quoted.
  }
  if (lengthApplies(spec.type) && spec.lengthMm == null) missing.push("Length");
  // Material and property class are CLARIFY attributes, not quote-blocking ones:
  // a supplier can give a provisional price without them, and they are asked
  // about separately. Treating them as missing made exact catalogue matches
  // look incomplete and blocked stock from being counted.
  // Finish is often absent from imported stock and from terse customer requests.
  // A missing finish is recorded as "Not specified"/null instead of blocking.
  return missing;
}

export function fastenerSpecSummary(spec: FastenerSpec | null | undefined): string {
  if (!spec) return "";
  const parts: string[] = [];
  if (spec.type) parts.push(FASTENER_TYPE_LABELS[spec.type]);
  if (spec.diameter) parts.push(spec.diameter);
  if (spec.threadSeries) parts.push(THREAD_LABELS[spec.threadSeries]);
  if (spec.pitchMm != null) parts.push(`pitch ${spec.pitchMm} mm`);
  if (spec.lengthMm != null && lengthApplies(spec.type)) parts.push(`${spec.lengthMm} mm long`);
  if (spec.headType) parts.push(spec.headType.toLowerCase());
  if (spec.material) parts.push(spec.material);
  if (spec.propertyClass) parts.push(`class ${spec.propertyClass}`);
  if (spec.finish) parts.push(FINISH_LABELS[spec.finish]);
  if (spec.standard) parts.push(spec.standard);
  if (spec.certification) parts.push(spec.certification);
  return parts.join(" · ");
}

export type FastenerComparison = {
  status: "EXACT" | "EQUIVALENT" | "POSSIBLE" | "INSUFFICIENT" | "NO_MATCH";
  reasons: string[];
  mismatches: string[];
  missing: string[];
  /** True only when an owner-approved material equivalence was applied. */
  usedEquivalence: boolean;
  fieldResults: Array<{ field: string; requested: string | null; offered: string | null; result: "MATCH" | "MISSING" | "MISMATCH" }>;
};

export type FastenerEquivalenceRule = {
  requestedMaterial: string;
  offeredMaterial: string;
  requestedGrade?: string | null;
  offeredGrade?: string | null;
  reason?: string | null;
};

function approvedMaterialEquivalence(
  requestedMaterial: string,
  offeredMaterial: string,
  requestedGrade: string | null,
  offeredGrade: string | null,
  rules: FastenerEquivalenceRule[],
): FastenerEquivalenceRule | null {
  const a = normalizeMaterial(requestedMaterial);
  const b = normalizeMaterial(offeredMaterial);
  const gradeA = normalizeGrade(requestedGrade) ?? "";
  const gradeB = normalizeGrade(offeredGrade) ?? "";
  const candidates = rules.filter(
    (rule) =>
      normalizeMaterial(rule.requestedMaterial) === a && normalizeMaterial(rule.offeredMaterial) === b,
  );
  return (
    candidates.find(
      (rule) =>
        (normalizeGrade(rule.requestedGrade ?? null) ?? "") === gradeA &&
        (normalizeGrade(rule.offeredGrade ?? null) ?? "") === gradeB,
    ) ??
    candidates.find((rule) => !rule.requestedGrade && !rule.offeredGrade) ??
    null
  );
}

function fieldResult(
  field: string,
  requested: string | null,
  offered: string | null,
  equal: boolean,
  out: FastenerComparison,
) {
  if (!requested) {
    out.fieldResults.push({ field, requested: null, offered, result: offered ? "MATCH" : "MISSING" });
    return;
  }
  if (!offered) {
    out.missing.push(field);
    out.fieldResults.push({ field, requested, offered: null, result: "MISSING" });
    return;
  }
  if (equal) {
    out.reasons.push(`${field} matches (${offered}).`);
    out.fieldResults.push({ field, requested, offered, result: "MATCH" });
  } else {
    out.mismatches.push(`${field} differs: requested ${requested}, offered ${offered}.`);
    out.fieldResults.push({ field, requested, offered, result: "MISMATCH" });
  }
}

function sameStandard(a: string | null, b: string | null): boolean {
  const norm = (v: string | null) => (v ?? "").toUpperCase().replace(/[\s_-]+/g, "");
  return norm(a) === norm(b);
}

/**
 * Deterministic comparison of two fastener specifications.
 *
 * - a conflict in any requested critical attribute → NO_MATCH (never eligible)
 * - a requested attribute absent from the offer → INSUFFICIENT (needs confirmation)
 * - no requested attribute absent and no conflict → EXACT
 *
 * Substitutions are never accepted here; an owner-approved equivalence is applied
 * by the caller, not by this function.
 */
export function compareFastenerSpecs(
  requested: FastenerSpec,
  offered: FastenerSpec,
  options: { equivalences?: FastenerEquivalenceRule[] } = {},
): FastenerComparison {
  const out: FastenerComparison = {
    status: "EXACT",
    reasons: [],
    mismatches: [],
    missing: [],
    usedEquivalence: false,
    fieldResults: [],
  };

  fieldResult(
    "Fastener type",
    requested.type ? FASTENER_TYPE_LABELS[requested.type] : null,
    offered.type ? FASTENER_TYPE_LABELS[offered.type] : null,
    requested.type === offered.type,
    out,
  );

  if (requested.type === "STUD_ANCHOR") {
    // Never equate a customer-identified anchor to a different catalogue ID, series or generic bolt.
    if (!requested.studAnchorIdentity) out.missing.push("Stud anchor catalogue identity");
    else fieldResult("Stud anchor catalogue identity", requested.studAnchorIdentity,
      offered.studAnchorIdentity ?? null, requested.studAnchorIdentity === offered.studAnchorIdentity, out);
  }
  if (requested.type === "DESIGNATED_ANCHOR_BOLT") {
    if (!requested.anchorDesignation) out.missing.push("Anchor bolt designation");
    else fieldResult("Anchor bolt designation",requested.anchorDesignation,offered.anchorDesignation ?? null,
      requested.anchorDesignation===offered.anchorDesignation,out);
  }
  fieldResult("Diameter", requested.diameter, offered.diameter, requested.diameter === offered.diameter, out);

  if (threadApplies(requested.type)) {
    fieldResult(
      "Thread system",
      requested.threadSeries ? THREAD_LABELS[requested.threadSeries] : null,
      offered.threadSeries ? THREAD_LABELS[offered.threadSeries] : null,
      requested.threadSeries === offered.threadSeries,
      out,
    );
    // Thread pitch is only a hard check when both sides state it. A coarse
    // metric bolt is fully defined by its diameter, and Hamza stock lines often
    // omit the pitch, so a missing pitch never blocks an otherwise exact match.
    if (requested.pitchMm != null && offered.pitchMm != null) {
      fieldResult(
        "Thread pitch",
        `${requested.pitchMm} mm`,
        `${offered.pitchMm} mm`,
        Math.abs(requested.pitchMm - offered.pitchMm) < 0.001,
        out,
      );
    }
  }

  if (lengthApplies(requested.type)) {
    fieldResult(
      "Length",
      requested.lengthMm != null ? `${requested.lengthMm} mm` : null,
      offered.lengthMm != null ? `${offered.lengthMm} mm` : null,
      requested.lengthMm != null &&
        offered.lengthMm != null &&
        Math.abs(requested.lengthMm - offered.lengthMm) < 0.001,
      out,
    );
  }

  if (!requested.material) {
    out.fieldResults.push({ field: "Material", requested: null, offered: offered.material, result: offered.material ? "MATCH" : "MISSING" });
  } else if (!offered.material) {
    out.missing.push("Material");
    out.fieldResults.push({ field: "Material", requested: requested.material, offered: null, result: "MISSING" });
  } else if (normalizeMaterial(requested.material) === normalizeMaterial(offered.material)) {
    out.reasons.push(`Material matches (${offered.material}).`);
    out.fieldResults.push({ field: "Material", requested: requested.material, offered: offered.material, result: "MATCH" });
  } else {
    const approved = approvedMaterialEquivalence(
      requested.material,
      offered.material,
      requested.propertyClass,
      offered.propertyClass,
      options.equivalences ?? [],
    );
    if (approved) {
      out.usedEquivalence = true;
      out.reasons.push(
        approved.reason
          ? `Material: approved substitution ${requested.material} → ${offered.material}: ${approved.reason}`
          : `Material: approved substitution ${requested.material} → ${offered.material}.`,
      );
      out.fieldResults.push({ field: "Material", requested: requested.material, offered: offered.material, result: "MATCH" });
    } else {
      out.mismatches.push(`Material differs: requested ${requested.material}, offered ${offered.material}.`);
      out.fieldResults.push({ field: "Material", requested: requested.material, offered: offered.material, result: "MISMATCH" });
    }
  }

  fieldResult(
    "Property class",
    requested.propertyClass ? normalizeGrade(requested.propertyClass) : null,
    offered.propertyClass ? normalizeGrade(offered.propertyClass) : null,
    Boolean(requested.propertyClass) &&
      Boolean(offered.propertyClass) &&
      normalizeGrade(requested.propertyClass) === normalizeGrade(offered.propertyClass),
    out,
  );

  // A missing finish is treated as "not specified" on either side: it never
  // blocks a match and never becomes an INSUFFICIENT data point. A finish that
  // is stated on both sides and differs is still a real mismatch.
  if (requested.finish && offered.finish) {
    fieldResult(
      "Finish",
      FINISH_LABELS[requested.finish],
      FINISH_LABELS[offered.finish],
      requested.finish === offered.finish,
      out,
    );
  }

  // A standard is only a hard check when both sides state it. Hamza stock lines
  // often omit it from the product name even though the workbook title carries
  // it, so a missing standard never blocks an otherwise exact match.
  if (requested.standard && offered.standard) {
    fieldResult(
      "Standard",
      requested.standard,
      offered.standard,
      sameStandard(requested.standard, offered.standard),
      out,
    );
  }
  // Head type is only a hard check when both sides state it.
  if (requested.headType && offered.headType) {
    fieldResult("Head type", requested.headType, offered.headType, sameStandard(requested.headType, offered.headType), out);
  }
  if (requested.driveType && offered.driveType) {
    fieldResult("Drive", requested.driveType, offered.driveType, sameStandard(requested.driveType, offered.driveType), out);
  }
  if (requested.certification && offered.certification) {
    fieldResult(
      "Certification",
      requested.certification,
      offered.certification,
      requested.certification.toLowerCase() === offered.certification.toLowerCase(),
      out,
    );
  }

  // A hard conflict always wins: no equivalence may hide a wrong pitch, grade,
  // finish, length, thread or standard. Missing data on the offer for an
  // attribute the request did state is still INSUFFICIENT, but a request that
  // simply did not state an optional attribute is not incomplete for matching.
  if (out.mismatches.length > 0) {
    out.status = "NO_MATCH";
  } else if (out.missing.length > 0) {
    out.status = "INSUFFICIENT";
  } else {
    out.status = out.usedEquivalence ? "EQUIVALENT" : "EXACT";
  }

  return out;
}

/** True when every critical requested attribute is present on the request. */
export function isFastenerSpecComplete(spec: FastenerSpec | null | undefined): boolean {
  return Boolean(spec && missingFastenerFields(spec).length === 0);
}
