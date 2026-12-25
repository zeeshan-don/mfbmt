import { JOB_TYPES } from "../constants";
const uncertain = "Delivery not confirmed. Reconcile the outbound record before attempting a new send.";
const sends = new Set<string>([JOB_TYPES.OPS_DIGEST, JOB_TYPES.OPS_CHECK, JOB_TYPES.SEND_SUPPLIER_RFQ, JOB_TYPES.SUPPLIER_REMINDER, JOB_TYPES.WHATSAPP_PRICE_REPLY, JOB_TYPES.COUNTEROFFER_FOLLOWUP, JOB_TYPES.PROCESS_COUNTEROFFER, JOB_TYPES.PROCESS_SUPPLIER_COUNTEROFFER, JOB_TYPES.SUPPLIER_COUNTEROFFER, JOB_TYPES.INITIATE_COUNTEROFFER, JOB_TYPES.COUNTEROFFER]);
const approvedRetryJobs = new Set<string>([
  JOB_TYPES.INGEST_MESSAGE, JOB_TYPES.EXTRACT_ENQUIRY, JOB_TYPES.REPROCESS_DOCUMENTS,
  JOB_TYPES.CHECK_INVENTORY, JOB_TYPES.CHECK_INVENTORY_BATCH, JOB_TYPES.RUN_SOURCING, JOB_TYPES.RUN_DEEP_RESEARCH,
  JOB_TYPES.REVIEW_WHATSAPP_PRICE_HISTORY, JOB_TYPES.BUILD_QUOTATION, JOB_TYPES.SYNC_EMAIL, JOB_TYPES.RENEW_EMAIL_WATCH,
  JOB_TYPES.PURGE_EXPIRED, JOB_TYPES.EXTRACT_SUPPLIER_REPLY, JOB_TYPES.DRAIN_LEARNING,
  JOB_TYPES.REVIEW_PROCUREMENT, JOB_TYPES.SOURCING_ENQUIRY, JOB_TYPES.SOURCING_TICK,
]);
const unsupported = "This job type has no approved retry rule. Review the workflow before running it again.";
export type ApplicationFailure = { kind: "MODEL_OUTCOME_UNCERTAIN" | "DELIVERY_UNCERTAIN" | "POLICY_BLOCKED" | "CONFIGURATION" | "INVALID_DATA" | "TEMPORARY" | "UNCLASSIFIED" | "UNSUPPORTED_JOB"; retry: boolean; message: string; retryAfterMs?: number };
export function isApplicationDeliveryHold(value: string | null | undefined): boolean { return value === uncertain; }
export function applicationJobRetryBlock(value: string | null | undefined): string | null {
  if (isApplicationDeliveryHold(value)) return uncertain;
  return value === unsupported ? unsupported : null;
}
export class InvalidJobPayloadError extends Error {}

// Never return a raw provider message, send mail or increase the retry budget.
export function governApplicationFailure(type: string, input: unknown): ApplicationFailure {
  const error = (input instanceof Error ? input.message : typeof input === "string" ? input : "").slice(0,3000);
  const hold = (): ApplicationFailure => ({kind:"DELIVERY_UNCERTAIN",retry:false,message:uncertain});
  if (isApplicationDeliveryHold(error) || /\b(delivery|send(?:ing)? outcome|provider outcome|outbound)\b/i.test(error) && /\b(unknown|uncertain|not confirmed|reconcil\w+)\b/i.test(error)) return hold();
  if (!approvedRetryJobs.has(type) && !sends.has(type)) return {kind:"UNSUPPORTED_JOB",retry:false,message:unsupported};
  if (/\b(401|403|invalid.grant|invalid (?:api key|access token|credentials)|unauthorized|permission denied|mailbox authori[sz]ation expired|mailbox not connected|reconnect the mailbox)\b/i.test(error)) return {kind:"CONFIGURATION",retry:false,message:"The connection or access needs attention. Check the affected integration before retrying."};
  if (input instanceof InvalidJobPayloadError || /\b(validation failed|unsupported file (?:type|format)|invalid file format|malformed payload|required fields? missing|enquiry not found)\b/i.test(error)) return {kind:"INVALID_DATA",retry:false,message:"The job needs valid input. Check the source record or file before retrying."};
  if (sends.has(type) && !/\b(rejected before transport|provider rejected before acceptance|failed before sending|not sent; safe to retry)\b/i.test(error)) return hold();
  if (/\b(429|502|503|504|ECONNRESET|ETIMEDOUT|timeout|timed out|temporar(?:y|ily)|too many requests|rate limit(?:ed)?|deadlock|serialization failure|email sync already in progress)\b/i.test(error)) return {kind:"TEMPORARY",retry:true,message:"A temporary service or connection issue interrupted the job. Existing retry limits apply."};
  return {kind:"UNCLASSIFIED",retry:true,message:"The job stopped unexpectedly. If retries are exhausted, review the source and workflow before retrying."};
}
