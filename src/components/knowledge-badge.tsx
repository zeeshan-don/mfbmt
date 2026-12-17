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
  BUSINESS_PREFERENCE: "border-warn/30 bg-warn/10 text-warn",
  WORKFLOW_RULE: "border-warn/30 bg-warn/10 text-warn",
  CUSTOMER_MAPPING: "bg-cyan-100 text-cyan-800",
};

const STATUS_CLASSES: Record<KnowledgeStatus, string> = {
  RAW_SOURCE: "border-accent/30 bg-accent/10 text-accent",
  INFERRED: "bg-yellow-100 text-yellow-800",
  DISCOVERED: "bg-yellow-100 text-yellow-800",
  VERIFIED: "border-ok/30 bg-ok/10 text-ok",
  HUMAN_CORRECTED: "border-ok/30 bg-ok/10 text-ok",
  CONFIRMED_OUTCOME: "border-ok/30 bg-ok/10 text-ok",
  DISPUTED: "border-warn/30 bg-warn/10 text-warn",
  STALE: "border-accent/30 bg-accent/10 text-accent",
  REJECTED: "border-danger/30 bg-danger/10 text-danger",
};

const PILL = "inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium";

export function KnowledgeKindBadge({ kind }: { kind: string }) {
  const label = KIND_LABELS[kind as KnowledgeKind] ?? kind;
  return <span className={`${PILL} ${KIND_CLASSES[kind as KnowledgeKind] ?? "border-line bg-elevated text-soft"}`}>{label}</span>;
}

/** Event pipeline states. SKIPPED is a success (valid, no rule); QUARANTINED is
 * a permanent failure and is shown in red, never as success. */
const EVENT_STATUS_CLASSES: Record<string, string> = {
  RECORDED: "border-accent/30 bg-accent/10 text-accent",
  PROCESSED: "border-ok/30 bg-ok/10 text-ok",
  SKIPPED: "border-line bg-elevated text-soft",
  FAILED: "border-warn/30 bg-warn/10 text-warn",
  QUARANTINED: "border-danger/30 bg-danger/10 text-danger",
};

export function EventStatusBadge({ status }: { status: string }) {
  return (
    <span
      className={`${PILL} ${EVENT_STATUS_CLASSES[status] ?? "border-line bg-elevated text-soft"}`}
      title={status}
    >
      {status.toLowerCase()}
    </span>
  );
}

export function KnowledgeStatusBadge({ status }: { status: string }) {
  return (
    <span
      className={`${PILL} ${STATUS_CLASSES[status as KnowledgeStatus] ?? "border-line bg-elevated text-soft"}`}
      title={status}
    >
      {status.replace(/_/g, " ").toLowerCase()}
    </span>
  );
}
