import {
  FastenerSpec,
  COARSE_PITCH,
  FINISH_LABELS,
  FINISHES,
  THREAD_LABELS,
  THREAD_SERIES,
  normalizeFinishValue,
  normalizeThreadSeriesValue,
  type FastenerFinish,
  type FastenerType,
  type SpecFieldProvenance,
  type SpecHistoryEntry,
  type ThreadSeries,
} from "./spec";

/**
 * Product-specific fastener requirements.
 *
 * A pipe pressure rating or schedule is never relevant to a fastener. Each
 * fastener family has its own fields. A missing field is not equal to any other
 * missing field:
 *
 * - QUOTE: without it a supplier cannot even give a meaningful provisional
 *   price (type, nominal size, thread family, length where the part has one).
 * - CLARIFY: a supplier can quote provisionally, but the RFQ must state that
 *   the field is unresolved and ask for clarification (material, property class,
 *   finish).
 * - PURCHASE: the field must be confirmed by the customer or a supplier before
 *   an order commitment, because it can change compatibility or performance.
 *
 * A suggestion never satisfies a requirement. Only an explicit confirmation
 * (customer, owner on the customer's behalf, or supplier) does.
 */
export type SpecFieldKey =
  | "type"
  | "diameter"
  | "threadSeries"
  | "pitchMm"
  | "lengthMm"
  | "material"
  | "propertyClass"
  | "finish"
  | "standard"
  | "headType"
  | "driveType"
  | "certification";

export type SpecRequirement = {
  key: SpecFieldKey;
  label: string;
  /** Plain-language reason shown to the customer or buyer. */
  why: string;
};

export type FastenerProfile = {
  label: string;
  /** Without these a meaningful provisional supplier quote is not possible. */
  quoteRequired: SpecRequirement[];
  /** A provisional quote is possible, but these must be asked about in the RFQ. */
  quoteClarify: SpecRequirement[];
  /** These must be confirmed before a purchase commitment. */
  purchaseRequired: SpecRequirement[];
  /** Relevant for completeness, never a blocker. */
  optional: SpecRequirement[];
};

const REQ = {
  type: {
    key: "type",
    label: "Fastener type",
    why: "A nut, washer and threaded rod are different products.",
  },
  diameter: {
    key: "diameter",
    label: "Diameter",
    why: "The nominal thread size decides what the part fits.",
  },
  threadSeries: {
    key: "threadSeries",
    label: "Thread system",
    why: "Metric, UNC, UNF, BSP and NPT threads are not interchangeable.",
  },
  pitch: {
    key: "pitchMm",
    label: "Thread pitch",
    why: "A different pitch is a different thread.",
  },
  length: {
    key: "lengthMm",
    label: "Length",
    why: "Length decides whether the part reaches through the joint.",
  },
  material: {
    key: "material",
    label: "Material",
    why: "Material decides strength, corrosion resistance and price.",
  },
  propertyClass: {
    key: "propertyClass",
    label: "Property class",
    why: "Strength grade decides the load the part can carry safely.",
  },
  finish: {
    key: "finish",
    label: "Finish",
    why: "Coating decides corrosion protection and thread fit.",
  },
  standard: {
    key: "standard",
    label: "Standard",
    why: "The product standard fixes dimensions and tolerances.",
  },
  headType: {
    key: "headType",
    label: "Head type",
    why: "The head shape decides the tool and the clearance it needs.",
  },
  driveType: {
    key: "driveType",
    label: "Drive",
    why: "The drive decides the tool needed to tighten it.",
  },
  certification: {
    key: "certification",
    label: "Certification",
    why: "An inspection certificate may be required for the application.",
  },
} as const;

const LENGTH_WHY = "Length is needed before a supplier can quote the right part.";

export const FASTENER_PROFILES: Record<FastenerType, FastenerProfile> = {
  THREADED_ROD: {
    label: "Threaded rod",
    quoteRequired: [REQ.type, REQ.diameter, REQ.threadSeries, { ...REQ.length, why: LENGTH_WHY }],
    quoteClarify: [REQ.material, REQ.propertyClass],
    purchaseRequired: [REQ.material, REQ.propertyClass],
    optional: [REQ.pitch, REQ.standard, REQ.certification],
  },
  HEX_BOLT: {
    label: "Hex bolt",
    quoteRequired: [REQ.type, REQ.diameter, REQ.threadSeries, { ...REQ.length, why: LENGTH_WHY }],
    quoteClarify: [REQ.material, REQ.propertyClass],
    purchaseRequired: [REQ.material, REQ.propertyClass],
    optional: [REQ.pitch, REQ.standard, REQ.certification],
  },
  U_BOLT: {
    label: "U-bolt",
    quoteRequired: [REQ.type, REQ.diameter, REQ.threadSeries, { ...REQ.length, why: LENGTH_WHY }],
    quoteClarify: [REQ.material, REQ.propertyClass],
    purchaseRequired: [REQ.material, REQ.propertyClass],
    optional: [REQ.pitch, REQ.standard, REQ.certification],
  },
  SOCKET_HEAD_CAP_SCREW: {
    label: "Socket head cap screw",
    quoteRequired: [REQ.type, REQ.diameter, REQ.threadSeries, { ...REQ.length, why: LENGTH_WHY }],
    quoteClarify: [REQ.material, REQ.propertyClass],
    purchaseRequired: [REQ.material, REQ.propertyClass],
    optional: [REQ.pitch, REQ.standard, REQ.driveType, REQ.certification],
  },
  MACHINE_SCREW: {
    label: "Machine screw",
    quoteRequired: [REQ.type, REQ.diameter, REQ.threadSeries, { ...REQ.length, why: LENGTH_WHY }],
    quoteClarify: [REQ.material, REQ.propertyClass],
    purchaseRequired: [REQ.material, REQ.propertyClass],
    optional: [REQ.pitch, REQ.standard, REQ.headType, REQ.driveType, REQ.certification],
  },
  STUD: {
    label: "Stud",
    quoteRequired: [REQ.type, REQ.diameter, REQ.threadSeries, { ...REQ.length, why: LENGTH_WHY }],
    quoteClarify: [REQ.material, REQ.propertyClass],
    purchaseRequired: [REQ.material, REQ.propertyClass],
    optional: [REQ.pitch, REQ.standard, REQ.certification],
  },
  HEX_NUT: {
    label: "Hex nut",
    quoteRequired: [REQ.type, REQ.diameter, REQ.threadSeries],
    quoteClarify: [REQ.material, REQ.propertyClass],
    purchaseRequired: [REQ.material, REQ.propertyClass],
    optional: [REQ.pitch, REQ.standard, REQ.certification],
  },
  LOCK_NUT: {
    label: "Lock nut",
    quoteRequired: [REQ.type, REQ.diameter, REQ.threadSeries],
    quoteClarify: [REQ.material, REQ.propertyClass],
    purchaseRequired: [REQ.material, REQ.propertyClass],
    optional: [REQ.pitch, REQ.standard, REQ.certification],
  },
  FLAT_WASHER: {
    label: "Flat washer",
    quoteRequired: [REQ.type, REQ.diameter],
    quoteClarify: [REQ.material, REQ.standard],
    purchaseRequired: [REQ.material],
    optional: [REQ.propertyClass, REQ.certification],
  },
  SPRING_WASHER: {
    label: "Spring washer",
    quoteRequired: [REQ.type, REQ.diameter],
    quoteClarify: [REQ.material, REQ.standard],
    purchaseRequired: [REQ.material],
    optional: [REQ.propertyClass, REQ.certification],
  },
  DESIGNATED_ANCHOR_BOLT: {
    label: "Anchor bolt (as specified)",
    quoteRequired: [REQ.type, REQ.diameter, { ...REQ.length, why: LENGTH_WHY }],
    quoteClarify: [REQ.material, REQ.propertyClass],
    purchaseRequired: [REQ.material, REQ.propertyClass],
    optional: [REQ.standard, REQ.certification],
  },
  STUD_ANCHOR: {
    label: "Stud anchor bolt",
    quoteRequired: [REQ.type, REQ.diameter, { ...REQ.length, why: LENGTH_WHY }],
    quoteClarify: [REQ.material, REQ.propertyClass],
    purchaseRequired: [REQ.material],
    optional: [REQ.standard, REQ.certification],
  },
  ANCHOR: {
    label: "Drop-in anchor",
    quoteRequired: [REQ.type, REQ.diameter, { ...REQ.length, why: LENGTH_WHY }],
    quoteClarify: [REQ.material, REQ.propertyClass],
    // Load capacity, base material and installation conditions cannot be
    // inferred from the nominal size; they must be confirmed before purchase.
    purchaseRequired: [REQ.material],
    optional: [REQ.standard, REQ.certification],
  },
  OTHER: {
    label: "Other fastener",
    quoteRequired: [REQ.type, REQ.diameter],
    quoteClarify: [REQ.material, REQ.propertyClass],
    purchaseRequired: [REQ.material, REQ.propertyClass],
    optional: [REQ.pitch, REQ.length, REQ.standard, REQ.certification],
  },
};

const FALLBACK_PROFILE: FastenerProfile = {
  label: "Product",
  quoteRequired: [REQ.type, REQ.diameter],
  quoteClarify: [REQ.material, REQ.propertyClass],
  purchaseRequired: [REQ.material, REQ.propertyClass],
  optional: [REQ.pitch, REQ.length, REQ.standard, REQ.certification],
};

export function fastenerProfile(type: FastenerType | null): FastenerProfile {
  return type ? FASTENER_PROFILES[type] ?? FALLBACK_PROFILE : FALLBACK_PROFILE;
}

/** Fields that are relevant for this product, in a stable display order. */
export function relevantSpecFields(type: FastenerType | null): SpecRequirement[] {
  const profile = fastenerProfile(type);
  const ordered: SpecRequirement[] = [
    REQ.type,
    REQ.diameter,
    REQ.threadSeries,
    REQ.length,
    REQ.pitch,
    REQ.material,
    REQ.propertyClass,
    REQ.finish,
    REQ.standard,
    REQ.headType,
    REQ.driveType,
    REQ.certification,
  ];
  const included = new Set(
    [...profile.quoteRequired, ...profile.quoteClarify, ...profile.purchaseRequired, ...profile.optional].map(
      (field) => field.key,
    ),
  );
  // Finish is never a blocker, but it is still shown as "Not specified" when absent.
  included.add("finish");
  return ordered.filter((field) => included.has(field.key));
}

function textValue(value: unknown): string | null {
  if (value == null) return null;
  const text = String(value).trim();
  return text.length > 0 ? text : null;
}

/** Value as a stable display string, or null when it is genuinely absent. */
export function specFieldValue(spec: FastenerSpec, key: SpecFieldKey): string | null {
  if (key === "type") return spec.type ?? null;
  if (key === "finish") return spec.finish ?? null;
  if (key === "threadSeries") return spec.threadSeries ?? null;
  if (key === "pitchMm") return spec.pitchMm != null ? String(spec.pitchMm) : null;
  if (key === "lengthMm") return spec.lengthMm != null ? String(spec.lengthMm) : null;
  return textValue((spec as Record<string, unknown>)[key]);
}

export function specFieldFilled(spec: FastenerSpec, key: SpecFieldKey): boolean {
  return specFieldValue(spec, key) != null;
}

function missing(profile: SpecRequirement[], spec: FastenerSpec): SpecRequirement[] {
  return profile.filter((field) => !specFieldFilled(spec, field.key));
}

export type ReadinessLevel = "READY_FOR_RFQ" | "RFQ_WITH_CLARIFICATION" | "CONFIRMATION_REQUIRED";

export type FastenerReadiness = {
  level: ReadinessLevel;
  /** A provisional supplier quotation can be requested. */
  canQuote: boolean;
  /** A purchase/order commitment must wait for confirmation. */
  purchaseBlocked: boolean;
  /** Details that even prevent a meaningful provisional quote. */
  quoteMissing: SpecRequirement[];
  /** Details the RFQ can ask the supplier to clarify. */
  clarifications: SpecRequirement[];
  /** Details that must be confirmed before a purchase commitment. */
  purchaseMissing: SpecRequirement[];
  plainLanguage: string;
};

/**
 * A plain-language explanation of exactly what prevents a comparable quotation.
 *
 * The message names the fields that are genuinely missing, so a line whose only
 * quote-blocking gap is the length is told that the length is missing rather
 * than an unrelated sentence about nominal size and thread.
 */
export function quoteBlockingMessage(spec: FastenerSpec): string {
  const profile = fastenerProfile(spec.type);
  const missingFields = missing(profile.quoteRequired, spec);
  if (missingFields.length === 0) return "";
  const product = profile.label.toLowerCase();
  const labels = missingFields.map((field) => field.label.toLowerCase());
  if (labels.length === 1) {
    const label = labels[0];
    return `${product.charAt(0).toUpperCase()}${product.slice(1)} ${label} is missing. Please confirm the required ${label} before requesting a comparable quotation.`;
  }
  const last = labels[labels.length - 1];
  const head = labels.slice(0, -1).join(", ");
  return `${product.charAt(0).toUpperCase()}${product.slice(1)} ${head} and ${last} are missing. Please confirm them before requesting a comparable quotation.`;
}

/** The fields that genuinely block a comparable quotation for this product. */
export function quoteBlockingFields(spec: FastenerSpec): SpecRequirement[] {
  return missing(fastenerProfile(spec.type).quoteRequired, spec);
}

/**
 * Risk-based readiness. Irrelevant fields (such as a pipe pressure rating or
 * schedule) are never part of a fastener profile, so they can never block it.
 */
export function evaluateFastenerReadiness(spec: FastenerSpec): FastenerReadiness {
  const profile = fastenerProfile(spec.type);
  const quoteMissing = missing(profile.quoteRequired, spec);
  const purchaseMissing = missing(profile.purchaseRequired, spec);

  if (quoteMissing.length > 0) {
    return {
      level: "CONFIRMATION_REQUIRED",
      canQuote: false,
      purchaseBlocked: true,
      quoteMissing,
      clarifications: purchaseMissing.filter(
        (field) => !quoteMissing.some((missingField) => missingField.key === field.key),
      ),
      purchaseMissing,
      plainLanguage: quoteBlockingMessage(spec),
    };
  }

  if (purchaseMissing.length > 0) {
    return {
      level: "RFQ_WITH_CLARIFICATION",
      canQuote: true,
      purchaseBlocked: true,
      quoteMissing: [],
      clarifications: purchaseMissing,
      purchaseMissing,
      plainLanguage:
        "A provisional supplier quotation can be requested now. The RFQ will ask for the unresolved details, and no order will be placed until they are confirmed.",
    };
  }

  return {
    level: "READY_FOR_RFQ",
    canQuote: true,
    purchaseBlocked: false,
    quoteMissing: [],
    clarifications: [],
    purchaseMissing: [],
    plainLanguage: "The specification is complete enough to quote and to order.",
  };
}

export const READINESS_LABELS: Record<ReadinessLevel, string> = {
  READY_FOR_RFQ: "Ready for RFQ",
  RFQ_WITH_CLARIFICATION: "Quote with clarification",
  CONFIRMATION_REQUIRED: "Confirm before quoting",
};

export const READINESS_TONE: Record<ReadinessLevel, "ok" | "warn" | "danger"> = {
  READY_FOR_RFQ: "ok",
  RFQ_WITH_CLARIFICATION: "warn",
  CONFIRMATION_REQUIRED: "danger",
};

export type SpecSuggestion = {
  field: SpecFieldKey;
  label: string;
  value: string;
  reason: string;
};

/**
 * Suggestions are MFBMT's proposals, never customer-confirmed values. They are
 * derived from the product family and a published standard (ISO 261 coarse
 * pitch), not from a guessed specification.
 */
export function suggestFastenerValues(spec: FastenerSpec): SpecSuggestion[] {
  if (!spec.type) return [];
  const suggestions: SpecSuggestion[] = [];
  const missingField = (key: SpecFieldKey) => !specFieldFilled(spec, key);

  if (missingField("material")) {
    suggestions.push({
      field: "material",
      label: "Material",
      value: "Carbon steel",
      reason: "Most zinc or electro-galvanized stock fasteners are carbon steel. Confirm the grade before purchase.",
    });
  }
  if (missingField("propertyClass")) {
    const suggestedClass: Partial<Record<FastenerType, string>> = {
      THREADED_ROD: "4.8",
      HEX_BOLT: "8.8",
      U_BOLT: "8.8",
      SOCKET_HEAD_CAP_SCREW: "12.9",
      MACHINE_SCREW: "4.8",
      STUD: "8.8",
      HEX_NUT: "8",
      LOCK_NUT: "8",
      ANCHOR: "4.8",
    };
    const value = suggestedClass[spec.type];
    if (value) {
      suggestions.push({
        field: "propertyClass",
        label: "Property class",
        value,
        reason: `Class ${value} is the common stock grade for a ${fastenerProfile(spec.type).label.toLowerCase()}. Confirm it before purchase.`,
      });
    }
  }
  if (
    missingField("pitchMm") &&
    spec.threadSeries === "METRIC_COARSE" &&
    spec.diameter?.startsWith("M")
  ) {
    const size = Number(spec.diameter.slice(1));
    const pitch = COARSE_PITCH[size];
    if (pitch != null) {
      suggestions.push({
        field: "pitchMm",
        label: "Thread pitch",
        value: `${pitch} mm`,
        reason: `ISO 261 defines ${pitch} mm as the coarse pitch for ${spec.diameter}. Confirm it before purchase.`,
      });
    }
  }
  return suggestions;
}

/** Supplier-facing clarifications for the RFQ draft. */
export function rfqClarifications(spec: FastenerSpec): string[] {
  const readiness = evaluateFastenerReadiness(spec);
  return readiness.clarifications.map((field) => `Please confirm the ${field.label.toLowerCase()}.`);
}

export type { SpecFieldProvenance, SpecHistoryEntry };

export type SpecProvenanceStatus = "EXTRACTED" | "SUGGESTED" | "CONFIRMED";

const FIELD_VALUES: SpecFieldKey[] = [
  "type",
  "diameter",
  "threadSeries",
  "pitchMm",
  "lengthMm",
  "material",
  "propertyClass",
  "finish",
  "standard",
  "headType",
  "driveType",
  "certification",
];

function isSpecFieldKey(value: string): value is SpecFieldKey {
  return (FIELD_VALUES as string[]).includes(value);
}

function fieldString(spec: FastenerSpec, key: SpecFieldKey): string | null {
  return specFieldValue(spec, key);
}

/** Only stated, non-empty values are ever written to the specification. */
export function confirmedFieldsFromInput(
  raw: Record<string, unknown>,
  type: FastenerType | null,
): Partial<FastenerSpec> {
  const profile = fastenerProfile(type);
  const keys = new Set(
    [...profile.quoteRequired, ...profile.quoteClarify, ...profile.purchaseRequired, ...profile.optional].map(
      (field) => field.key,
    ),
  );
  const values: Partial<FastenerSpec> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!isSpecFieldKey(key) || !keys.has(key)) continue;
    const text = textValue(value);
    if (text == null) continue;
    if (key === "type") {
      if (!isFastenerType(text)) continue;
      values.type = text;
    } else if (key === "finish") {
      const finish = normalizeFinishValue(text);
      if (finish) values.finish = finish;
    } else if (key === "threadSeries") {
      const series = normalizeThreadSeriesValue(text);
      if (series) values.threadSeries = series;
    } else if (key === "pitchMm" || key === "lengthMm") {
      const parsed = Number(text.replace(/,/g, ""));
      if (Number.isFinite(parsed) && parsed > 0) values[key] = parsed;
    } else {
      (values as Record<string, unknown>)[key] = text;
    }
  }
  return values;
}

function isFastenerType(value: string): value is FastenerType {
  return Object.prototype.hasOwnProperty.call(FASTENER_PROFILES, value);
}

export function provenanceOf(
  spec: FastenerSpec,
  key: SpecFieldKey,
): SpecFieldProvenance | null {
  return spec.provenance?.[key] ?? null;
}

/**
 * Applies confirmed values and records who confirmed what, when, and from which
 * source. The original extracted value is preserved. Suggestions never reach this
 * function unless a person explicitly accepted them.
 */
export function withConfirmedFields(input: {
  spec: FastenerSpec;
  fields: Partial<FastenerSpec>;
  actor: { id: string; name: string };
  source: "CUSTOMER" | "OWNER" | "SUPPLIER";
  acceptedSuggestions?: SpecFieldKey[];
  note?: string | null;
  now?: Date;
}): FastenerSpec {
  const now = (input.now ?? new Date()).toISOString();
  const accepted = new Set(input.acceptedSuggestions ?? []);
  const next: FastenerSpec = { ...input.spec };
  const provenance: Record<string, SpecFieldProvenance> = { ...(input.spec.provenance ?? {}) };
  const history: SpecHistoryEntry[] = [...(input.spec.history ?? [])];

  for (const key of FIELD_VALUES) {
    const value = input.fields[key];
    if (value == null || String(value).trim() === "") continue;
    const displayValue = key === "pitchMm" || key === "lengthMm" ? String(Number(value)) : String(value);
    const previousValue = fieldString(input.spec, key);
    const existing = provenance[key];
    const wasAccepted = accepted.has(key);
    if (previousValue === displayValue && existing?.status === "CONFIRMED" && !wasAccepted) continue;

    (next as Record<string, unknown>)[key] = value;
    provenance[key] = {
      status: "CONFIRMED",
      // Once a field has provenance, the original extracted value is frozen —
      // including an originally empty value — across later corrections.
      originalValue: existing ? existing.originalValue : previousValue,
      suggestedValue: existing?.suggestedValue ?? null,
      suggestedBy: existing?.suggestedBy ?? null,
      suggestedAt: existing?.suggestedAt ?? null,
      confirmedBy: input.actor.name,
      confirmedById: input.actor.id,
      confirmedAt: now,
      source: input.source,
      note: wasAccepted ? input.note ?? "Accepted an MFBMT suggestion." : input.note ?? null,
    };
    history.push({
      at: now,
      actor: input.actor.name,
      actorId: input.actor.id,
      action: wasAccepted ? "SUGGESTION_ACCEPTED" : previousValue ? "CORRECTED" : "CONFIRMED",
      field: key as string,
      value: displayValue,
      previousValue,
      note: provenance[key]?.note ?? null,
    });
  }

  return { ...next, provenance, history };
}

/** Labels used by the supplier-facing RFQ for missing quote details. */
export function clarificationLabels(spec: FastenerSpec): string[] {
  return evaluateFastenerReadiness(spec).clarifications.map((field) => field.label);
}

/** True when no quote-blocking field is absent (used by sourcing gates). */
export function canQuoteFastener(spec: FastenerSpec | null | undefined): boolean {
  return Boolean(spec && evaluateFastenerReadiness(spec).canQuote);
}

/** True when a purchase commitment is allowed for this specification. */
export function canPurchaseFastener(spec: FastenerSpec | null | undefined): boolean {
  return Boolean(spec && !evaluateFastenerReadiness(spec).purchaseBlocked);
}

/** Human labels for confirmation history in the UI. */
export function finishLabel(finish: FastenerFinish | null): string | null {
  return finish ? FINISH_LABELS[finish] : null;
}

export function threadSeriesLabel(series: ThreadSeries | null): string | null {
  return series ? THREAD_LABELS[series] : null;
}

export function isKnownFinish(value: string): boolean {
  return (FINISHES as readonly string[]).includes(value);
}

export function isKnownThreadSeries(value: string): boolean {
  return (THREAD_SERIES as readonly string[]).includes(value);
}
