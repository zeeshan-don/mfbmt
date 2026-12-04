import type { KnowledgeKind, KnowledgeStatus } from "@/lib/learning/types";

const KIND_LABELS: Record<KnowledgeKind, string> = {
  PRODUCT_ALIAS: "Alias",
  PRODUCT_SPEC: "Spec",
  PRODUCT_EQUIVALENCE: "Equivalence",
  PRODUCT_CATEGORY_HINT: "Category hint",
  SUPPLIER_CAPABILITY: "Supplier capability",
  SUPPLIER_OBSERVATION: "Supplier observation",
  SUPPLIER_EXCLUDED: "Supplier excluded",
  BUSINESS_PREFERENCE: "Preference",
  WORKFLOW_RULE: "Workflow rule",
  CUSTOMER_MAPPING: "Customer mapping",
};

const KIND_CLASSES: Record<KnowledgeKind, string> = {
  PRODUCT_ALIAS: "bg-indigo-100 text-indigo-800",
  PRODUCT_SPEC: "bg-violet-100 text-violet-800",
  PRODUCT_EQUIVALENCE: "bg-fuchsia-100 text-fuchsia-800",
  PRODUCT_CATEGORY_HINT: "bg-sky-100 text-sky-800",
  SUPPLIER_CAPABILITY: "bg-teal-100 text-teal-800",
  SUPPLIER_OBSERVATION: "bg-emerald-100 text-emerald-800",
  SUPPLIER_EXCLUDED: "bg-rose-100 text-rose-800",
  BUSINESS_PREFERENCE: "bg-amber-100 text-amber-800",
  WORKFLOW_RULE: "bg-orange-100 text-orange-800",
  CUSTOMER_MAPPING: "bg-cyan-100 text-cyan-800",
};

const STATUS_CLASSES: Record<KnowledgeStatus, string> = {
  RAW_SOURCE: "bg-blue-100 text-blue-800",
  INFERRED: "bg-yellow-100 text-yellow-800",
  DISCOVERED: "bg-yellow-100 text-yellow-800",
  VERIFIED: "bg-green-100 text-green-800",
  HUMAN_CORRECTED: "bg-green-100 text-green-800",
  CONFIRMED_OUTCOME: "bg-green-100 text-green-800",
  DISPUTED: "bg-orange-100 text-orange-800",
  STALE: "bg-purple-100 text-purple-800",
  REJECTED: "bg-red-100 text-red-800",
};

const PILL = "inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium";

export function KnowledgeKindBadge({ kind }: { kind: string }) {
  const label = KIND_LABELS[kind as KnowledgeKind] ?? kind;
  return <span className={`${PILL} ${KIND_CLASSES[kind as KnowledgeKind] ?? "bg-gray-100 text-gray-700"}`}>{label}</span>;
}

/** Event pipeline states. SKIPPED is a success (valid, no rule); QUARANTINED is
 * a permanent failure and is shown in red, never as success. */
const EVENT_STATUS_CLASSES: Record<string, string> = {
  RECORDED: "bg-blue-100 text-blue-800",
  PROCESSED: "bg-green-100 text-green-800",
  SKIPPED: "bg-gray-100 text-gray-600",
  FAILED: "bg-amber-100 text-amber-800",
  QUARANTINED: "bg-red-100 text-red-800",
};

export function EventStatusBadge({ status }: { status: string }) {
  return (
    <span
      className={`${PILL} ${EVENT_STATUS_CLASSES[status] ?? "bg-gray-100 text-gray-600"}`}
      title={status}
    >
      {status.toLowerCase()}
    </span>
  );
}

export function KnowledgeStatusBadge({ status }: { status: string }) {
  return (
    <span
      className={`${PILL} ${STATUS_CLASSES[status as KnowledgeStatus] ?? "bg-gray-100 text-gray-600"}`}
      title={status}
    >
      {status.replace(/_/g, " ").toLowerCase()}
    </span>
  );
}
