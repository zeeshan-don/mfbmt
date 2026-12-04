import {
  KNOWLEDGE_STATUS_WITH_RANK,
  type AutomationAction,
  type KnowledgeStatus,
  type SupplierObservationClaim,
  type WorkflowRuleState,
} from "./types";

/** Evidence strength by supplier claim, weakest to strongest. */
const SUPPLIER_CLAIM_RANK: Record<SupplierObservationClaim, number> = {
  DISPUTE: -1,
  EXCLUDED: 0,
  DISCOVERED: 1,
  QUOTED: 2,
  SELECTED: 3,
  DELIVERED: 4,
};

export interface DecisionInput {
  /** What is being decided. */
  decisionType:
    | "recognise_product"
    | "match_known_product"
    | "apply_alias"
    | "use_known_spec"
    | "prioritise_supplier"
    | "use_workflow_rule"
    | "apply_preference"
    | "skip_discovery";
  knowledgeStatus: KnowledgeStatus | "NONE";
  /** Evidence references backing the knowledge. */
  evidenceCount: number;
  /** Has there ever been a successful outcome for this knowledge in this scope? */
  hasOutcome: boolean;
  /** Supplier-specific context. */
  supplierClaim?: SupplierObservationClaim | null;
  /** Business risk of the decision. */
  risk: "low" | "medium" | "high";
  /** Has something gone wrong before with this kind of thing? */
  hasKnownConflict: boolean;
  /** Supplier-specific delivery record? */
  hasDeliveryProof?: boolean;
  /** Lifecycle state of the workflow rule being considered. */
  workflowRuleState?: WorkflowRuleState | null;
}

/**
 * Deterministic decision policy. No machine-learned confidence. Every output is
 * explainable from the input evidence.
 *
 * The mapping is intentionally conservative: it is better to require review than
 * to silently automate a wrong commercial decision.
 */
export function decideAutomation(input: DecisionInput): AutomationAction {
  const status = input.knowledgeStatus;
  const rank = status === "NONE" ? -1 : KNOWLEDGE_STATUS_WITH_RANK.indexOf(status as KnowledgeStatus);

  switch (input.decisionType) {
    case "apply_alias":
      // A human-corrected alias is safe to apply automatically when unambiguous.
      if (status === "HUMAN_CORRECTED" && rank >= 0) {
        return input.risk === "high" ? "REQUIRE_REVIEW" : "AUTO_SUGGEST";
      }
      if (status === "RAW_SOURCE" && rank >= 0) {
        return "AUTO_SUGGEST";
      }
      return "REQUIRE_REVIEW";

    case "match_known_product":
      // Known verified product mappings are strong, but a high-risk category
      // (e.g. a safety-critical specification) still needs review.
      if (status === "VERIFIED" && rank >= 0) {
        return input.risk === "high" ? "REQUIRE_REVIEW" : "AUTO_EXECUTE";
      }
      if (status === "HUMAN_CORRECTED" && rank >= 0) {
        return input.risk === "high" ? "REQUIRE_REVIEW" : "AUTO_SUGGEST";
      }
      // Anything less is a candidate only.
      if (rank >= 0) {
        return "REQUIRE_REVIEW";
      }
      return "REQUIRE_REVIEW";

    case "recognise_product":
      // A raw extraction is never automatic recognition — it is a description
      // that still needs verification against the enquiry.
      if (status === "RAW_SOURCE" && rank >= 0) {
        return input.risk === "high" ? "REQUIRE_REVIEW" : "AUTO_SUGGEST";
      }
      return "REQUIRE_REVIEW";

    case "use_known_spec":
      // A corrected or confirmed spec is usable; preference/hinted spec is
      // advisory only.
      if (status === "HUMAN_CORRECTED" || status === "VERIFIED" || status === "CONFIRMED_OUTCOME") {
        return input.risk === "high" ? "REQUIRE_REVIEW" : "AUTO_EXECUTE";
      }
      if (status === "RAW_SOURCE") {
        return "AUTO_SUGGEST";
      }
      return "REQUIRE_REVIEW";

    case "prioritise_supplier":
      // Discovery is not enough to prioritise. A quoted supplier is worth
      // surfacing, a confirmed delivery supplier is worth prioritising within
      // its own category — but never universally.
      if (input.supplierClaim === "DELIVERED" && input.hasDeliveryProof) {
        return "AUTO_SUGGEST";
      }
      if (input.supplierClaim === "QUOTED" && rank >= 0) {
        return "AUTO_SUGGEST";
      }
      if (input.supplierClaim === "SELECTED" && rank >= 0) {
        return "AUTO_SUGGEST";
      }
      if (input.supplierClaim === "EXCLUDED") {
        return "BLOCK"; // an excluded supplier should not be surfaced.
      }
      return "REQUIRE_REVIEW";

    case "use_workflow_rule":
      // Only an approved, active rule is automatically usable. Anything still
      // pending authorisation is a suggestion at best.
      if (input.workflowRuleState === "APPROVED" || input.workflowRuleState === "ACTIVE") {
        return input.risk === "high" ? "REQUIRE_REVIEW" : "AUTO_EXECUTE";
      }
      if (status === "VERIFIED" || status === "HUMAN_CORRECTED") {
        return "AUTO_SUGGEST";
      }
      return "REQUIRE_REVIEW";

    case "apply_preference":
      // Explicit preferences are authoritative within scope.
      if (status === "VERIFIED" || status === "HUMAN_CORRECTED" || status === "RAW_SOURCE") {
        return input.risk === "high" ? "REQUIRE_REVIEW" : "AUTO_EXECUTE";
      }
      return "REQUIRE_REVIEW";

    case "skip_discovery":
      // Skipping discovery is safe when there is a confirmed delivery from a
      // supplier, but a single quotation or selection is not enough to stop
      // sourcing.
      if (input.supplierClaim === "DELIVERED" && input.hasDeliveryProof) {
        return "AUTO_EXECUTE";
      }
      return "REQUIRE_REVIEW";

    default:
      return "REQUIRE_REVIEW";
  }
}

/** A helper that summarises the strongest evidence rank for a supplier. */
export function strongestSupplierEvidence(
  claims: SupplierObservationClaim[],
): { rank: number; claim: SupplierObservationClaim | null } {
  let best: { rank: number; claim: SupplierObservationClaim | null } = { rank: -1, claim: null };
  for (const claim of claims) {
    const rank = SUPPLIER_CLAIM_RANK[claim];
    // A dispute is never treated as evidence in favour of the supplier.
    if (claim === "DISPUTE") continue;
    if (rank > best.rank) best = { rank, claim };
  }
  return best;
}
