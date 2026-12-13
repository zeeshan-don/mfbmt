/**
 * Plain owner-facing language for background work and outbound delivery.
 *
 * The raw machine states stay in the database and in the operations screens.
 * These helpers only explain what the owner should expect next.
 */

const JOB_SUBJECT: Record<string, string> = {
  REVIEW_PROCUREMENT: "price check",
  SEND_SUPPLIER_RFQ: "supplier message",
  EXTRACT_ENQUIRY: "purchase reading",
  RUN_SOURCING: "supplier search",
  RUN_DEEP_RESEARCH: "supplier research",
  CHECK_INVENTORY: "stock check",
  BUILD_QUOTATION: "quotation",
  INGEST_MESSAGE: "message reading",
};

export function ownerJobStatusText(input: {
  status: string;
  type: string;
  attempts: number;
  maxAttempts: number;
}): string | null {
  const subject = JOB_SUBJECT[input.type] ?? "background step";
  if (input.status === "PROCESSING") return `I am working on the ${subject} now.`;
  if (input.status === "QUEUED" && input.attempts > 0) return `I am retrying the ${subject}.`;
  if (input.status === "FAILED") {
    return input.attempts < input.maxAttempts
      ? `I am retrying the ${subject}.`
      : `The ${subject} stopped. Check the reason, then retry it.`;
  }
  if (input.status === "DEAD_LETTER") {
    return `The ${subject} stopped after several attempts. Check the reason, then retry it.`;
  }
  return null;
}

export function ownerOutboundStatusText(status: string): string | null {
  switch (status) {
    case "UNKNOWN":
      return "Delivery needs checking before I can send again.";
    case "FAILED_SAFE":
      return "The last attempt did not send. It is safe to check and retry.";
    case "SENDING":
      return "I am sending this now.";
    case "SENT":
      return "The supplier message was accepted.";
    case "PENDING":
      return "This message is waiting to send.";
    case "CANCELLED":
      return "This message was cancelled.";
    default:
      return null;
  }
}
