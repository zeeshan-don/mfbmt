import { createHash, randomUUID } from "node:crypto";
import { sendEmail, type OutgoingAttachment } from "../email/send";
import type { ProviderOutcome } from "../outbound/messages";
import { resolveSendMailbox, type MailboxRole } from "../email/mailboxes";

/**
 * Transport boundary for unattended sourcing.
 *
 * In recording mode no external network call is made. Every attempt is still
 * written to the durable OutboundMessage ledger and to SourcingMessage by the
 * caller, and the full payload (including binary attachments) is captured in
 * the in-process recording ledger so acceptance tests can inspect the exact
 * bytes that would have been transmitted.
 */
export type RecordingTransportMode = "record" | "fail" | "uncertain" | "throw";

type RecordingConfig = {
  mode: RecordingTransportMode;
  /** Fail only after N recorded deliveries (for crash-after-accept tests). */
  failAfter?: number;
};

export type RecordedTransportAttachment = {
  filename: string;
  contentType: string;
  size: number;
  sha256: string;
  contentBase64: string;
};

export type RecordedTransportMessage = {
  seq: number;
  recordedAt: string;
  from: string;
  mailboxRole: MailboxRole | null;
  to: string;
  subject: string;
  text: string;
  threadId: string | null;
  inReplyTo: string | null;
  references: string | null;
  kind: string;
  outcome: ProviderOutcome["outcome"];
  simulated: boolean;
  providerMessageId: string | null;
  providerThreadId: string | null;
  attachments: RecordedTransportAttachment[];
  headers: Record<string, string>;
};

let recordingConfig: RecordingConfig = { mode: "record" };
let deliveredCount = 0;
let recordedMessages: RecordedTransportMessage[] = [];
let recordedSeq = 0;

// The simulated receiver observes its acceptance independently of what the
// sending worker gets back. This is fixture evidence, never a mailbox API or
// a source of automatic reconciliation in the application.
type RecordedProviderReceipt = Readonly<{
  attemptSequence: number;
  mailboxRole: MailboxRole | null;
  from: string;
  to: string;
  subject: string;
  bodyDigest: string;
  providerMessageId: string;
  providerThreadId: string;
}>;
let recordedProviderReceipts: RecordedProviderReceipt[] = [];

export function getRecordingProviderReceipts(mailboxRole: MailboxRole): RecordedProviderReceipt[] {
  if (process.env.NODE_ENV !== "test") return [];
  return recordedProviderReceipts.filter(receipt => receipt.mailboxRole === mailboxRole).map(receipt => ({ ...receipt }));
}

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

export function resetRecordedTransportMessages(): void {
  recordedMessages = [];
  recordedProviderReceipts = [];
  recordedSeq = 0;
}

export function getRecordedTransportMessages(): RecordedTransportMessage[] {
  return recordedMessages.map((message) => ({ ...message, attachments: message.attachments.map((file) => ({ ...file })) }));
}

export type TransportAttachment = {
  filename: string;
  content: Buffer;
  contentType: string;
};

export type TransportInput = {
  responsesGrant?:{id:string;org:string;enquiryId:string;operation:string};
  nativeRfqOperation?:import("../procurement/nativeSupplierOperationGate").NativeRfqProviderScope;
  nativeBuyerClarificationOperation?:import("../procurement/nativeBuyerClarification").BuyerClarificationProviderScope;
  to: string;
  subject: string;
  text: string;
  attachments?: TransportAttachment[];
  threadId?: string | null;
  inReplyTo?: string | null;
  references?: string | null;
  kind: string;
  /** Optional HTML view for readable supplier tables. */
  html?: string | null;
  /** Mailbox role used for the send while split mailboxes are enabled. */
  mailboxRole?: MailboxRole | null;
  /** Resolved sender address (recorded even in legacy mode). */
  from?: string | null;
};

function recordMessage(input: TransportInput, outcome: ProviderOutcome): void {
  recordedSeq += 1;
  recordedMessages.push({
    seq: recordedSeq,
    recordedAt: new Date().toISOString(),
    from: input.from ?? "",
    mailboxRole: input.mailboxRole ?? null,
    to: input.to,
    subject: input.subject,
    text: input.text,
    threadId: input.threadId ?? null,
    inReplyTo: input.inReplyTo ?? null,
    references: input.references ?? null,
    kind: input.kind,
    outcome: outcome.outcome,
    simulated: true,
    providerMessageId: outcome.outcome === "SENT" ? outcome.providerMessageId ?? null : null,
    providerThreadId: outcome.outcome === "SENT" ? outcome.providerThreadId ?? null : null,
    attachments: (input.attachments ?? []).map((file) => ({
      filename: file.filename,
      contentType: file.contentType,
      size: file.content.length,
      sha256: createHash("sha256").update(file.content).digest("hex"),
      contentBase64: file.content.toString("base64"),
    })),
    headers: {
      "X-Argus-Outbound": "true",
      ...(input.inReplyTo ? { "In-Reply-To": input.inReplyTo } : {}),
      ...(input.references ? { References: input.references } : {}),
    },
  });
}

function recordTransport(sendInput:TransportInput):ProviderOutcome {
  const mode = recordingConfig.mode;
  if (mode === "throw") {
    throw new Error("Simulated transport crash before recording.");
  }
  if (mode === "uncertain") {
    const outcome: ProviderOutcome = { outcome: "UNKNOWN", error: "Simulated uncertain provider outcome." };
    recordMessage(sendInput, outcome);
    return outcome;
  }
  if (mode === "fail") {
    const outcome: ProviderOutcome = { outcome: "FAILED_SAFE", error: "Simulated provider rejection." };
    recordMessage(sendInput, outcome);
    return outcome;
  }
  deliveredCount += 1;
  const providerMessageId = `rec-${randomUUID()}`;
  const providerThreadId = sendInput.threadId ?? `rec-thread-${randomUUID()}`;
  if (process.env.NODE_ENV === "test") {
    recordedProviderReceipts.push({
      attemptSequence: recordedSeq + 1,
      mailboxRole: sendInput.mailboxRole ?? null,
      from: sendInput.from ?? "",
      to: sendInput.to,
      subject: sendInput.subject,
      bodyDigest: createHash("sha256").update(sendInput.text, "utf8").digest("hex"),
      providerMessageId,
      providerThreadId,
    });
  }
  if (recordingConfig.failAfter != null && deliveredCount > recordingConfig.failAfter) {
    // Provider accepted the message, then the response was lost. This is the
    // uncertain case, never a safe failure.
    const outcome: ProviderOutcome = { outcome: "UNKNOWN", error: "Simulated response loss after provider acceptance." };
    recordMessage(sendInput, outcome);
    return outcome;
  }
  const outcome: ProviderOutcome = {
    outcome: "SENT",
    simulated: true,
    providerMessageId,
    providerThreadId,
    detail: "Recorded by the local recording transport. No external delivery was attempted.",
  };
  recordMessage(sendInput, outcome);
  return outcome;
}

/** Lets a rehearsal use the same recorder without passing through mailbox
 * token refresh or any real transport. The caller separately validates current
 * scope, database, policy, synthetic identity and durable claim. */
export function recordWithNoProvider(input:TransportInput):ProviderOutcome {
  if(process.env.NODE_ENV!=="test" || process.env.ARGUS_TRANSPORT!=="recording" ||
    process.env.ARGUS_RECORD_SOURCE_OPTIONS!=="1" || !["SUPPLIER_OPTIONS_REHEARSAL","SUPPLIER_OPTIONS_NEGOTIATION_REHEARSAL"].includes(input.kind) ||
    input.mailboxRole!=="PROCUREMENT" ||
    ![input.from,input.to].every(value=>typeof value==="string"&&/^[a-z0-9._+-]+@[a-z0-9.-]+\.test$/i.test(value))) {
    return {outcome:"FAILED_SAFE",error:"Recording-only supplier options are not enabled."};
  }
  return recordTransport(input);
}

export async function deliverThroughTransport(input: TransportInput): Promise<ProviderOutcome> {
  // Split mode blocks sends for a disconnected role before any provider or
  // recording side effect. The sender address comes from the role's own row.
  const resolvedMailbox = await resolveSendMailbox(input.mailboxRole ?? null);
  if (resolvedMailbox.mode === "SPLIT") {
    if (!resolvedMailbox.ok) {
      return { outcome: "FAILED_SAFE", error: resolvedMailbox.reason };
    }
    // A commercial approval binds the sender as well as the document. Never
    // substitute a newly connected mailbox for the already approved address.
    if (input.from != null && input.from.trim().toLowerCase() !== resolvedMailbox.address.trim().toLowerCase()) {
      return {
        outcome: "FAILED_SAFE",
        error: "The configured sender changed. Review and approve the message with the current mailbox before sending.",
      };
    }
  }
  const fromAddress =
    resolvedMailbox.mode === "SPLIT" && resolvedMailbox.ok ? resolvedMailbox.address : input.from ?? null;
  const sendInput: TransportInput = {
    ...input,
    from: fromAddress,
    mailboxRole: resolvedMailbox.mode === "SPLIT" && resolvedMailbox.ok ? resolvedMailbox.role : input.mailboxRole ?? null,
  };
  if(input.responsesGrant){const g=input.responsesGrant,client=(await import("../db")).db;
    const durable=await import("../procurement/durableOutreachGrant"),preliminary=(await import("../procurement/nativePreliminaryOptions")).isPreliminaryGrantId(g.id),recordedReminder=input.kind==="REMINDER"&&(await import("../procurement/nativeSupplierReminder")).isRecordedReminderGrant(g.id);
    if(isRecordingTransport()&&!((preliminary||recordedReminder)&&durable.preliminaryRecordingEnvironment())||resolvedMailbox.mode!=="SPLIT"||!resolvedMailbox.ok||resolvedMailbox.role!=="PROCUREMENT"||!input.from||g.id!==await (await import("../procurement/outreachGrant")).currentOutreachGrant(client,g.org,g.enquiryId,input.kind,input.to,input.from))return {outcome:"FAILED_SAFE",error:"The pinned outreach permission or split Procurement mailbox changed."};
    if((preliminary||recordedReminder||durable.isDurableOutreachGrant(g.id))&&!await durable.claimDurableOutreachSend(client,{org:g.org,enquiryId:g.enquiryId,grantId:g.id,kind:input.kind,recipient:input.to,sender:input.from,operation:g.operation,subject:input.subject,body:input.text,providerThreadId:input.threadId,inReplyTo:input.inReplyTo,references:input.references}))return {outcome:"FAILED_SAFE",error:"The durable outreach quota, operation or verified recipient changed; no delivery attempted."};
  }
  if(input.nativeRfqOperation&&(!await(await import("../procurement/nativeSupplierOperationGate")).verifyNativeRfqProviderScope(input.nativeRfqOperation,input.to,fromAddress,input.subject,input.text)))return {outcome:"FAILED_SAFE",error:"The exact native RFQ recipient or source evidence changed; no delivery attempted."};
  if(input.nativeBuyerClarificationOperation&&(resolvedMailbox.mode!=="SPLIT"||!resolvedMailbox.ok||resolvedMailbox.role!=="SALES"||!await(await import("../procurement/nativeBuyerClarification")).verifyNativeBuyerClarificationProviderScope(input.nativeBuyerClarificationOperation,input.to,fromAddress,input.subject,input.text)))return {outcome:"FAILED_SAFE",error:"Buyer clarification scope changed"};
  if (isRecordingTransport()) return recordTransport(sendInput);

  const attachments: OutgoingAttachment[] = (sendInput.attachments ?? []).map((attachment) => ({
    filename: attachment.filename,
    content: attachment.content,
    contentType: attachment.contentType,
  }));
  const sent = await sendEmail({
    ...(input.responsesGrant?{controlledSupplierOperation:input.responsesGrant.operation}:{}),
    ...(input.nativeRfqOperation?{nativeRfqOperation:input.nativeRfqOperation}:{}),
    ...(input.nativeBuyerClarificationOperation?{nativeBuyerClarificationOperation:input.nativeBuyerClarificationOperation}:{}),
    to: sendInput.to,
    subject: sendInput.subject,
    text: sendInput.text,
    attachments: attachments.length > 0 ? attachments : undefined,
    threadId: sendInput.threadId ?? undefined,
    inReplyTo: sendInput.inReplyTo ?? undefined,
    references: sendInput.references ?? undefined,
    mailboxRole: sendInput.mailboxRole ?? null,
    ...(resolvedMailbox.mode === "SPLIT" && resolvedMailbox.ok
      ? { expectedSplitSender: resolvedMailbox.address }
      : {}),
  });
  if (sent.ok) {
    if(input.responsesGrant&&(sent.simulated===true||!sent.providerIds?.messageId||((input.responsesGrant.id.startsWith("durable:")||input.responsesGrant.id.startsWith("durable-options:"))&&!sent.providerIds?.threadId)))return {outcome:"UNKNOWN",error:"Controlled delivery has no confirmed native provider identifiers. Do not resend automatically."};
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
    : { outcome: "FAILED_SAFE", error: sent.error, ...(sent.retryAfterMs == null ? {} : { retryAfterMs: sent.retryAfterMs }) };
}
