import {
  processLearningEvent as processLearningEventInternal,
  type LearningOutcome,
} from "./rules";

// ─── Event processing ─────────────────────────────────────────────────────────

export type ProcessResult = LearningOutcome;

export async function processLearningEvent(
  eventId: string,
  opts: { organizationId: string; tenantId: string },
): Promise<ProcessResult> {
  return processLearningEventInternal(eventId, opts);
}

// ─── Retrieval ────────────────────────────────────────────────────────────────

export { retrieveBusinessContext, type EnquiryContext, type RetrievedContext } from "./retrieval";
export type {
  RetrievedProductKnowledge,
  SupplierKnowledgeSets as RetrievedSupplierKnowledge,
  RetrievedWorkflowRule,
} from "./retrieval";

// ─── Decision policy ──────────────────────────────────────────────────────────

export { decideAutomation, strongestSupplierEvidence, type DecisionInput } from "./policy";

// ─── Event recording ──────────────────────────────────────────────────────────

export {
  recordLearningEvent,
  markLearningEventProcessed,
  markLearningEventSkipped,
  markLearningEventFailed,
  listLearningEvents,
  type RecordLearningEventInput,
} from "./events";

// ─── Knowledge management ──────────────────────────────────────────────────────

export {
  approveKnowledgeRecord,
  rejectKnowledgeRecord,
  deactivateKnowledgeRecord,
  revalidateKnowledgeRecord,
  listActiveKnowledge,
  knowledgeCounts,
  knowledgeRecordCountByStatus,
  findActiveKnowledge,
  upsertKnowledgeRecord,
  type UpsertKnowledgeInput,
} from "./knowledge";

// ─── Constants ────────────────────────────────────────────────────────────────

export { KNOWLEDGE_STATUS_WITH_RANK, type KnowledgeStatus, type KnowledgeKind, type AutomationAction, type SupplierObservationClaim } from "./types";

// ─── Construct a PRODUCT_CORRECTED learning event from an item correction ────

/** Called by the item-edit integration path. Keeps provenance and the original
 *  extracted fields for evidence without overwriting the extraction itself. */
export type CorrectionFields = {
  description?: string | null;
  material?: string | null;
  grade?: string | null;
  standard?: string | null;
  size?: string | null;
  brand?: string | null;
};

export function productCorrectionEventPayload(oldValues: CorrectionFields, newValues: CorrectionFields) {
  // The payload carries both sides of the correction: what the extraction said
  // and what the owner replaced it with. The original is never overwritten.
  return {
    oldDescription: oldValues.description ?? null,
    description: newValues.description ?? null,
    material: newValues.material ?? null,
    oldMaterial: oldValues.material ?? null,
    grade: newValues.grade ?? null,
    oldGrade: oldValues.grade ?? null,
    standard: newValues.standard ?? null,
    oldStandard: oldValues.standard ?? null,
    size: newValues.size ?? null,
    oldSize: oldValues.size ?? null,
    brand: newValues.brand ?? null,
    oldBrand: oldValues.brand ?? null,
  };
}
