/**
 * Category knowledge base. Required attributes are what MFBMT needs before a
 * product can be priced or sourced. Nothing here is inferred at search time:
 * missing required attributes force a clarification question instead.
 */
export type AttributeKey =
  | "size"
  | "material"
  | "grade"
  | "pressureRating"
  | "schedule"
  | "standard"
  | "typeVariant"
  | "brand";

export type CategoryRule = {
  name: string;
  synonyms: string[];
  required: AttributeKey[];
  optional: AttributeKey[];
  /** When true, a bare generic description (e.g. "hammer") needs clarification. */
  variantRequired: boolean;
  searchHints: string[];
};

export const CATEGORIES: CategoryRule[] = [
  {
    name: "Industrial Fasteners",
    synonyms: [
      "fastener",
      "bolt",
      "nut",
      "washer",
      "screw",
      "stud",
      "anchor",
      "threaded rod",
      "thread rod",
      "all thread rod",
      "hex nut",
      "flat washer",
      "spring washer",
      "drop-in anchor",
    ],
    required: ["size", "material", "grade"],
    optional: ["standard", "brand"],
    variantRequired: false,
    searchHints: ["bolt", "nut", "washer", "stud bolt", "fastener"],
  },
  {
    name: "Pipe Fittings",
    synonyms: ["elbow", "tee", "reducer", "coupling", "union", "nipple", "cap", "bend", "fitting", "el-90", "el-45", "eq-tee", "red-tee", "sockolet", "threadolet", "weldolet", "olet", "plug", "pipe plug", "threaded plug", "hex plug", "round head plug"],
    required: ["size", "material"],
    optional: ["pressureRating", "schedule", "standard", "brand"],
    variantRequired: false,
    searchHints: ["pipe fitting", "elbow", "tee", "coupling"],
  },
  {
    name: "Valves",
    synonyms: ["valve", "gate valve", "ball valve", "globe valve", "check valve", "butterfly", "vlv", "gate"],
    required: ["size", "material", "pressureRating", "typeVariant"],
    optional: ["standard", "brand"],
    variantRequired: true,
    searchHints: ["industrial valve", "gate valve", "ball valve"],
  },
  {
    name: "Flanges",
    synonyms: ["flange", "weld neck", "slip on", "blind flange", "flg", "wn flg", "sw flg", "blind flg", "plan blind", "plan-blnd", "spacer ring", "spcr-rng", "spcr", "line blank", "blank flange"],
    required: ["size", "pressureRating", "material"],
    optional: ["standard", "schedule"],
    variantRequired: false,
    searchHints: ["flange", "weld neck flange", "slip on flange"],
  },
  {
    name: "Gaskets",
    synonyms: ["gasket", "spiral wound", "ring joint", "sheet gasket"],
    required: ["size", "material", "pressureRating"],
    optional: ["standard", "brand"],
    variantRequired: true,
    searchHints: ["gasket", "spiral wound gasket"],
  },
  {
    name: "Insulation Kits",
    synonyms: ["insulation kit", "insulation set", "flange insulation", "valve insulation", "pipe insulation"],
    required: ["size", "material"],
    optional: ["pressureRating", "standard"],
    variantRequired: false,
    searchHints: ["insulation kit", "flange insulation kit"],
  },
  {
    name: "Hoses & Couplings",
    synonyms: ["hose", "coupling", "camlock", "clamp", "hose fitting"],
    required: ["size", "material"],
    optional: ["pressureRating", "brand"],
    variantRequired: false,
    searchHints: ["hose", "camlock coupling", "hose coupling"],
  },
  {
    name: "Stainless Steel Fittings",
    synonyms: ["ss fitting", "ss316", "ss304", "stainless fitting"],
    required: ["size", "material"],
    optional: ["pressureRating", "schedule", "standard"],
    variantRequired: false,
    searchHints: ["stainless steel fitting", "SS316 fitting"],
  },
  {
    name: "Mild Steel Fittings",
    synonyms: ["ms fitting", "mild steel", "carbon steel fitting"],
    required: ["size", "material"],
    optional: ["schedule", "standard"],
    variantRequired: false,
    searchHints: ["mild steel fitting", "carbon steel fitting"],
  },
  {
    name: "PVC / PPR / HDPE",
    synonyms: ["pvc", "ppr", "hdpe", "upvc", "plastic pipe"],
    required: ["size", "material"],
    optional: ["pressureRating", "standard"],
    variantRequired: false,
    searchHints: ["PVC fitting", "PPR pipe", "HDPE pipe"],
  },
  {
    name: "Tools & General Supplies",
    synonyms: ["hammer", "drill", "tool", "safety", "consumable", "gloves", "helmet"],
    required: ["typeVariant"],
    optional: ["size", "brand", "material"],
    variantRequired: true,
    searchHints: ["industrial tool", "hand tool"],
  },
  {
    name: "Industrial Spares",
    synonyms: ["spare part", "spares", "bearing", "mechanical seal", "seal kit", "impeller"],
    required: ["typeVariant"],
    optional: ["brand", "material"],
    variantRequired: true,
    searchHints: ["industrial spare part", "mechanical seal"],
  },
  {
    name: "Industrial Services",
    synonyms: ["machining", "hydrotest", "hydro test", "plating", "galvanizing", "hot dip galvanizing", "electro galvanizing", "ptfe coating", "ceramic coating", "coating service", "pwht", "post weld heat treatment", "heat treatment", "impact testing", "tensile testing", "ndt", "pmi", "passivation", "welding service"],
    required: ["typeVariant"],
    optional: ["standard"],
    variantRequired: true,
    searchHints: [],
  },
  {
    name: "Pipes & Tubing",
    synonyms: ["pipe", "pipes", "piping", "tube", "tubing", "tubular", "pipework"],
    required: ["size", "material"],
    optional: ["schedule", "pressureRating", "standard", "grade"],
    variantRequired: false,
    searchHints: ["pipe", "tubing", "carbon steel pipe"],
  },
  {
    name: "Other Industrial Supplies",
    synonyms: [],
    required: ["typeVariant"],
    optional: ["size", "material", "brand"],
    variantRequired: true,
    searchHints: ["industrial supply"],
  },
];

const FASTENER_FAMILY_TOKEN =
  /\b(bolts?|nuts?|washers?|screws?|studs?|anchors?|fasteners?)\b|\b(?:threaded|thread|all[\s-]*thread)\s*(?:rods?|bars?)\b|\bdrop[\s-]*in\s*anchors?\b/i;

export function findCategory(raw: string | null | undefined): CategoryRule | null {
  if (!raw) return null;
  const text = raw.toLowerCase();
  if (FASTENER_FAMILY_TOKEN.test(text)) {
    const fastener = CATEGORIES.find((rule) => rule.name === "Industrial Fasteners");
    if (fastener) return fastener;
  }
  for (const category of CATEGORIES) {
    if (category.name.toLowerCase() === text) return category;
    if (category.synonyms.some((syn) => text.includes(syn))) return category;
  }
  return null;
}

// Valve types lead a catalogue line: "GATE FLG", "BALL FLG", "DUAL CHK WAF".
// The end connection follows the type, so the word "flg" describes the valve's
// connection, not a flange product. Without this rule, abbreviated lines were
// classified as flanges or fasteners ("BOLTED BONNET" contains "bolt").
const VALVE_TYPE_PREFIX =
  /^(?:[A-Z]{1,4}\d*\s+)?(?:GATE|GLOBE|BALL|CHECK|BUTTERFLY|VLV|LIFT\s*CHK|DUAL\s*CHK|SWING\s*CHK|CHK)\b/i;
const VALVE_CONTEXT =
  /\b(?:valve|vlv|flg|waf|rf|sw|nptf?|api\s*6\d{2}|iso\s*15761|asme\s*b16\.(?:5|34))\b/i;

export function hasValveTypePrefix(description: string): boolean {
  return VALVE_TYPE_PREFIX.test(description) && VALVE_CONTEXT.test(description);
}

export function inferCategoryFromDescription(description: string): CategoryRule | null {
  const text = description.toLowerCase();
  if (hasValveTypePrefix(description)) {
    const valves = CATEGORIES.find((rule) => rule.name === "Valves");
    if (valves) return valves;
  }
  // Fasteners are a distinct, safety-critical category. A stainless-steel
  // token such as SS304 must never turn a bolt, nut, threaded rod or anchor into
  // a generic fitting.
  if (FASTENER_FAMILY_TOKEN.test(text)) {
    const fastener = CATEGORIES.find((rule) => rule.name === "Industrial Fasteners");
    if (fastener) return fastener;
  }
  let best: { rule: CategoryRule; score: number } | null = null;
  for (const rule of CATEGORIES) {
    let score = 0;
    for (const syn of rule.synonyms) {
      if (text.includes(syn)) score += syn.length;
    }
    if (score > 0 && (!best || score > best.score)) best = { rule, score };
  }
  return best?.rule ?? null;
}

export const ATTRIBUTE_LABELS: Record<AttributeKey, string> = {
  size: "Size",
  material: "Material",
  grade: "Grade",
  pressureRating: "Pressure rating",
  schedule: "Schedule",
  standard: "Standard",
  typeVariant: "Product type",
  brand: "Brand",
};
