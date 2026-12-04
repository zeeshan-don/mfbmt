import type { LearningEventType } from "./types";

/**
 * Event validation and failure classification.
 *
 * The consumer must never report success for a payload it could not interpret.
 * Everything here is deterministic and cheap: structural validation first, then
 * the rule runs, and only then is an event declared processed.
 */

/** Payload schema version accepted by these rules. */
export const LEARNING_PAYLOAD_SCHEMA_VERSION = 1;

/**
 * A permanent failure: retrying the same payload cannot succeed. These events
 * are quarantined immediately instead of burning five attempts.
 */
export class PermanentEventError extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super(reason);
    this.name = "PermanentEventError";
    this.reason = reason;
  }
}

export function isPermanentEventError(error: unknown): error is PermanentEventError {
  return error instanceof PermanentEventError;
}

/** Event types the deterministic rules can materialise knowledge from. */
export const MATERIALISING_EVENT_TYPES: ReadonlySet<string> = new Set<LearningEventType>([
  "PRODUCT_CORRECTED",
  "SUPPLIER_DISCOVERED",
  "SUPPLIER_QUOTED",
  "SUPPLIER_SELECTED",
  "SUPPLIER_REJECTED",
  "DELIVERY_PROVED",
  "BUSINESS_PREFERENCE_UPDATED",
]);

/** Event types recorded for the audit trail, intentionally without a rule. */
export const EVENT_ONLY_TYPES: ReadonlySet<string> = new Set<LearningEventType>([
  "ENQUIRY_RECEIVED",
  "PRODUCT_EXTRACTED",
  "PRODUCT_MATCH_APPROVED",
  "SUPPLIER_QUERIED",
  "QUOTATION_SENT_TO_CUSTOMER",
  "CUSTOMER_QUOTATION_ACCEPTED",
  "CUSTOMER_QUOTATION_REJECTED",
  "ORDER_CREATED",
  "ORDER_FULFILLED",
  "WORKFLOW_RULE_APPROVED",
  "MANAGER_OVERRIDE",
]);

export interface ValidatedEvent {
  /** Parsed payload. Always an object for a valid event. */
  payload: Record<string, unknown>;
  /** Explicit no-op: a valid event with no learning rule. */
  eventOnly: boolean;
}

type Requirement = {
  /** Required top-level event columns. */
  columns?: Array<"supplierId" | "enquiryItemId" | "enquiryId">;
};

/**
 * Required provenance per event type.
 *
 * Only the references the rule actually needs are required. `SUPPLIER_*` events
 * must identify a supplier; a product correction must identify the corrected
 * line; delivery must identify a supplier because the producer only records the
 * event when the approved offer linkage is known.
 */
const REQUIREMENTS: Record<string, Requirement> = {
  PRODUCT_CORRECTED: { columns: ["enquiryItemId"] },
  SUPPLIER_DISCOVERED: { columns: ["supplierId"] },
  SUPPLIER_QUOTED: { columns: ["supplierId"] },
  SUPPLIER_SELECTED: { columns: ["supplierId"] },
  SUPPLIER_REJECTED: { columns: ["supplierId"] },
  DELIVERY_PROVED: { columns: ["supplierId"] },
};

const COLUMN_LABELS: Record<string, string> = {
  supplierId: "supplier reference",
  enquiryItemId: "enquiry item reference",
  enquiryId: "enquiry reference",
};

/**
 * Validate one stored event.
 *
 * Returns the parsed payload for a valid event, or throws `PermanentEventError`
 * with an operator-readable reason. Validation never mutates the row, so the
 * original payload stays available for inspection.
 */
export function validateLearningEvent(event: {
  type: string;
  supplierId: string | null;
  enquiryItemId: string | null;
  enquiryId: string | null;
  payloadJson: string;
}): ValidatedEvent {
  const type = event.type;

  if (!MATERIALISING_EVENT_TYPES.has(type) && !EVENT_ONLY_TYPES.has(type)) {
    throw new PermanentEventError(`Unsupported event type: ${type}`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(event.payloadJson || "{}");
  } catch {
    throw new PermanentEventError("Malformed payload: not valid JSON");
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new PermanentEventError("Malformed payload: expected a JSON object");
  }
  const payload = parsed as Record<string, unknown>;

  const version = payload.schemaVersion;
  if (version !== undefined) {
    if (typeof version !== "number" || !Number.isInteger(version)) {
      throw new PermanentEventError("Unsupported event schema version: not an integer");
    }
    if (version !== LEARNING_PAYLOAD_SCHEMA_VERSION) {
      throw new PermanentEventError(
        `Unsupported event schema version: ${version} (supported: ${LEARNING_PAYLOAD_SCHEMA_VERSION})`,
      );
    }
  }

  const requirement = REQUIREMENTS[type];
  for (const column of requirement?.columns ?? []) {
    const value = event[column];
    if (typeof value !== "string" || value.trim() === "") {
      throw new PermanentEventError(
        `Missing required ${COLUMN_LABELS[column] ?? column} for ${type}`,
      );
    }
  }

  return { payload, eventOnly: EVENT_ONLY_TYPES.has(type) };
}
