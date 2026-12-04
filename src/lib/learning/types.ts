"Business learning: knowledge kinds, trust statuses, preference/rule scope, decision actions."

// ─── Learning event types ────────────────────────────────────────────────────
export type LearningEventType =
  | "ENQUIRY_RECEIVED"
  | "PRODUCT_EXTRACTED"
  | "PRODUCT_CORRECTED"
  | "PRODUCT_MATCH_APPROVED"
  | "SUPPLIER_DISCOVERED"
  // Supplier *contact* only; not a quotation and not a capability claim.
  | "SUPPLIER_QUERIED"
  // A supplier sent a quotation back to MFBMT for this enquiry.
  | "SUPPLIER_QUOTED"
  | "SUPPLIER_SELECTED"
  | "SUPPLIER_REJECTED"
  | "QUOTATION_SENT_TO_CUSTOMER"
  | "CUSTOMER_QUOTATION_ACCEPTED"
  | "CUSTOMER_QUOTATION_REJECTED"
  | "ORDER_CREATED"
  // Backed by a recorded delivery proof, not by a quotation alone.
  | "ORDER_FULFILLED"
  | "DELIVERY_PROVED"
  | "BUSINESS_PREFERENCE_UPDATED"
  | "WORKFLOW_RULE_APPROVED"
  | "MANAGER_OVERRIDE";

// ─── Knowledge trust status ──────────────────────────────────────────────────
// Order is the evidence hierarchy used by retrieval and decision policy.
export const KNOWLEDGE_STATUS_WITH_RANK: readonly [
  "RAW_SOURCE",
  "INFERRED",
  "DISCOVERED",
  "VERIFIED",
  "HUMAN_CORRECTED",
  "CONFIRMED_OUTCOME",
  "DISPUTED",
  "STALE",
  "REJECTED",
] = [
  "RAW_SOURCE",
  "INFERRED",
  "DISCOVERED",
  "VERIFIED",
  "HUMAN_CORRECTED",
  "CONFIRMED_OUTCOME",
  "DISPUTED",
  "STALE",
  "REJECTED",
] as const;

export type KnowledgeStatus = (typeof KNOWLEDGE_STATUS_WITH_RANK)[number];

// Highest-trust statuses that a deterministic lookup may treat as authoritative
// without further interpretation. INFERRED is deliberately excluded: an AI
// guess is not an independent verification and never becomes a verified fact
// by repetition alone.
export const AUTHORITATIVE_KNOWLEDGE_STATUSES: readonly KnowledgeStatus[] = [
  "RAW_SOURCE",
  "VERIFIED",
  "HUMAN_CORRECTED",
  "CONFIRMED_OUTCOME",
] as const;

// ─── Knowledge kinds ─────────────────────────────────────────────────────────
export type KnowledgeKind =
  | "PRODUCT_ALIAS"
  | "PRODUCT_SPEC"
  | "PRODUCT_EQUIVALENCE"
  | "PRODUCT_CATEGORY_HINT"
  | "SUPPLIER_CAPABILITY"
  | "SUPPLIER_OBSERVATION"
  | "SUPPLIER_EXCLUDED"
  | "BUSINESS_PREFERENCE"
  | "WORKFLOW_RULE"
  | "CUSTOMER_MAPPING";

// ─── Knowledge scope ─────────────────────────────────────────────────────────
// Where the fact applies. Defaults to the whole tenant, but most learning is
// narrower until enough evidence widens it.
export const KNOWLEDGE_SCOPE: readonly [
  "ENQUIRY",
  "PRODUCT",
  "CATEGORY",
  "CUSTOMER",
  "SUPPLIER",
  "TENANT",
] = ["ENQUIRY", "PRODUCT", "CATEGORY", "CUSTOMER", "SUPPLIER", "TENANT"] as const;

export type KnowledgeScope = (typeof KNOWLEDGE_SCOPE)[number];

// ─── Business preference scope ───────────────────────────────────────────────
export type PreferenceScope =
  | "ENQUIRY"
  | "PRODUCT"
  | "CATEGORY"
  | "SUPPLIER_REGION"
  | "SUPPLIER"
  | "TENANT";

// ─── Workflow rule lifecycle ─────────────────────────────────────────────────
export const WORKFLOW_RULE_STATE: readonly [
  "PROPOSED",
  "PENDING_APPROVAL",
  "APPROVED",
  "ACTIVE",
  "DISABLED",
  "REJECTED",
] = ["PROPOSED", "PENDING_APPROVAL", "APPROVED", "ACTIVE", "DISABLED", "REJECTED"] as const;

export type WorkflowRuleState = (typeof WORKFLOW_RULE_STATE)[number];

// A workflow rule's lifecycle state lives in the same column as the trust status
// because both describe "how far this record may be trusted to drive an action".
// The two vocabularies are kept separate so the evidence hierarchy stays clean.
export type KnowledgeOrRuleStatus = KnowledgeStatus | WorkflowRuleState;

// ─── Automation decision actions ─────────────────────────────────────────────
export type AutomationAction =
  | "AUTO_EXECUTE"
  | "AUTO_SUGGEST"
  | "REQUIRE_REVIEW"
  | "REQUIRE_APPROVAL"
  | "BLOCK";

// ─── Supplier observation claims ─────────────────────────────────────────────
// Each powerhouse observation is a single, traceable claim with an explicit
// status — for example, a quotation proves an offer existed, a delivery record
// proves a transfer happened. One status does not imply another.
export type SupplierObservationClaim =
  | "DISCOVERED"
  | "QUOTED"
  | "SELECTED"
  | "EXCLUDED"
  | "DELIVERED"
  | "DISPUTE";
