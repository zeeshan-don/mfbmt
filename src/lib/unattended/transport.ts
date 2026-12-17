import { sendEmail, type OutgoingAttachment } from "../email/send";
import type { ProviderOutcome } from "../outbound/messages";
import { randomUUID } from "node:crypto";

/**
 * Transport boundary for unattended sourcing.
 *
 * In recording mode no external network call is made. Every attempt is still
 * written to the durable OutboundMessage ledger and to SourcingMessage by the
 * caller, so recorded traffic is real database evidence. Non-recording mode
 * delegates to the existing sendEmail adapter (which honours demo mode and the
 * E2E outbound allowlist).
 */
export type RecordingTransportMode = "record" | "fail" | "uncertain" | "throw";

type RecordingConfig = {
  mode: RecordingTransportMode;
  /** Fail only after N recorded deliveries (for crash-after-accept tests). */
  failAfter?: number;
};

let recordingConfig: RecordingConfig = { mode: "record" };
let deliveredCount = 0;

export function isRecordingTransport(): boolean {
  return process.env.ARGUS_TRANSPORT === "recording" || process.env.NODE_ENV === "test";
}

export function configureRecordingTransport(config: Partial<RecordingConfig> | null): void {
  if (!config) {
    recordingConfig = { mode: "record" };
    deliveredCount = 0;
    return;
  }
  recordingConfig = {
    mode: config.mode ?? "record",
    failAfter: config.failAfter,
  };
  deliveredCount = 0;
}

export function resetRecordingTransportCount(): void {
  deliveredCount = 0;
}

export type TransportAttachment = {
  filename: string;
  content: Buffer;
  contentType: string;
};

export type TransportInput = {
  to: string;
  subject: string;
  text: string;
  attachments?: TransportAttachment[];
  threadId?: string | null;
  inReplyTo?: string | null;
  references?: string | null;
  kind: string;
};

export async function deliverThroughTransport(input: TransportInput): Promise<ProviderOutcome> {
  if (isRecordingTransport()) {
    const mode = recordingConfig.mode;
    if (mode === "throw") {
      throw new Error("Simulated transport crash before recording.");
    }
    if (mode === "uncertain") {
      return { outcome: "UNKNOWN", error: "Simulated uncertain provider outcome." };
    }
    if (mode === "fail") {
      return { outcome: "FAILED_SAFE", error: "Simulated provider rejection." };
    }
    deliveredCount += 1;
    if (recordingConfig.failAfter != null && deliveredCount > recordingConfig.failAfter) {
      // Provider accepted the message, then the response was lost. This is the
      // uncertain case, never a safe failure.
      return { outcome: "UNKNOWN", error: "Simulated response loss after provider acceptance." };
    }
    return {
      outcome: "SENT",
      simulated: true,
      providerMessageId: `rec-${randomUUID()}`,
      providerThreadId: input.threadId ?? `rec-thread-${randomUUID()}`,
      detail: "Recorded by the local recording transport. No external delivery was attempted.",
    };
  }

  const attachments: OutgoingAttachment[] = (input.attachments ?? []).map((attachment) => ({
    filename: attachment.filename,
    content: attachment.content,
    contentType: attachment.contentType,
  }));
  const sent = await sendEmail({
    to: input.to,
    subject: input.subject,
    text: input.text,
    attachments: attachments.length > 0 ? attachments : undefined,
    threadId: input.threadId ?? undefined,
    inReplyTo: input.inReplyTo ?? undefined,
    references: input.references ?? undefined,
  });
  if (sent.ok) {
    return {
      outcome: "SENT",
      simulated: sent.simulated === true,
      providerMessageId: sent.providerIds?.messageId ?? null,
      providerThreadId: sent.providerIds?.threadId ?? null,
      detail: sent.simulated
        ? "Simulated delivery in demo mode. No external message was transmitted."
        : "Sent through the connected mailbox.",
    };
  }
  return sent.uncertain
    ? { outcome: "UNKNOWN", error: sent.error }
    : { outcome: "FAILED_SAFE", error: sent.error };
}
