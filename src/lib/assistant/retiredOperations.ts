import { RETIRED_PROCUREMENT_REASON } from "../procurement/retiredWorkflow";

// Keep historical names recognized so persisted confirmations cannot become an
// unknown-tool retry or another model call. These shortcuts cannot establish
// native case authority or bind an exact commercial approval.
const retired = new Set([
  "enquiries.updateStatus", "enquiries.setClassification", "enquiries.processAll",
  "quotations.prepareDraft", "quotations.release", "quotations.decide", "quotations.generatePdf",
  "purchaseOrders.prepare", "purchaseOrders.approve", "purchaseOrders.send",
  "supplierRfqs.prepareReminder", "supplierRfqs.sendReminder", "suppliers.researchForProduct",
  "sourcing.queueForEnquiry", "sourcing.queueAllPending",
  "priceReplies.setMode", "priceReplies.send", "priceReplies.sendAllDrafts", "priceReplies.queueHistoryReview",
  "approvals.approveAll", "approvals.approve", "approvals.bulkApprove", "approvals.approvePending",
  "approvals.approveAllPending", "approvals.decide", "approvals.bulkDecide", "approvals.approvePermissions",
  "permissions.approveAll", "permissions.approve",
]);
export function isRetiredAssistantOperation(name: string): boolean { return retired.has(name); }
export const RETIRED_ASSISTANT_OPERATION = RETIRED_PROCUREMENT_REASON +
  " Argus handles procurement through its case workflow. Review the case in Enquiries, and use its exact quotation or purchase approval in Approvals.";

// This is a convenience preflight for explicit requests, not an authorization
// mechanism. The executable registry and confirmation path enforce retirement
// independent of language, classifier, or planner output.
export function explicitRetiredProcurementInstruction(text: string): boolean {
  const s = text.trim();
  if (/^(?:please\s+)?(?:can|could|would)\s+you\s+/i.test(s))
    return explicitRetiredProcurementInstruction(s.replace(/^(?:please\s+)?(?:can|could|would)\s+you\s+/i, ""));
  if (/^(?:please\s+)?(?:prepare|create|record)\s+(?:a\s+|the\s+)?(?:goods receipt|delivery|payment|supplier bill)\b/i.test(s)) return false;
  if (/^(?:please\s+)?(?:research|source|negotiate|send|follow[- ]?up)\b[^\n]{0,350}\bsuppliers?\b/i.test(s)) return true;
  return /^(?:please\s+)?(?:extract|re[- ]?extract|reprocess|process|classify|source|research|negotiate|prepare|generate|create|send|release|approve|reject|decide|queue|initiate|follow[- ]?up)\b[^\n]{0,350}\b(?:enquir(?:y|ies)|rfqs?|quotations?|quotes?|purchase orders?|POs?|negotiations?|approvals?|permissions?|price repl(?:y|ies)|sourcing|supplier reminders?)\b/i.test(s);
}
