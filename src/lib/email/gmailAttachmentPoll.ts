// This helper is only for the original attachment GET in a verified split
// Gmail poll. It does not retry ingestion, refresh credentials, or read any
// off-origin redirect, and cannot be used to send or change mailbox state.
const ROOT = "https://gmail.googleapis.com/gmail/v1/users/me/messages/";
const ATTACHMENT_WINDOW_MS = 12_000;
const RETRY_BACKOFF_MS = 200;
const MAX_RETRY_WAIT_MS = 750;
const MAX_RETRY_REQUEST_MS = 2_000;
const MIN_RETRY_REQUEST_MS = 150;
const retryable = (status: number) => status === 502 || status === 503 || status === 504;
export type GmailAttachmentPollRetry = { remaining: 0 | 1 };

function retryDelay(header: string | null, now: number): number | null {
  if (header === null) return RETRY_BACKOFF_MS;
  const value = header.trim();
  // Treat an unrecognised or excessively long hint as no permission to
  // retry now. Never clamp it down and call the provider earlier.
  const delay = /^\d{1,8}$/.test(value) ? Number(value) * 1_000 :
    /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} [A-Z][a-z]{2} \d{4} \d\d:\d\d:\d\d GMT$/.test(value)
      ? Date.parse(value) - now : NaN;
  return Number.isFinite(delay) && delay <= MAX_RETRY_WAIT_MS ? Math.max(RETRY_BACKOFF_MS, delay) : null;
}

export async function fetchPolledGmailAttachment(input: {
  messageId: string;
  attachmentId: string;
  token: string;
  retry: GmailAttachmentPollRetry;
}): Promise<Response> {
  const { messageId, attachmentId, token, retry } = input;
  const url = ROOT + encodeURIComponent(messageId) + "/attachments/" + encodeURIComponent(attachmentId);
  const request = (timeoutMs: number) => fetch(url, {
    method: "GET", headers: { Authorization: "Bearer " + token },
    cache: "no-store", redirect: "error", signal: AbortSignal.timeout(timeoutMs),
  });
  const deadline = performance.now() + ATTACHMENT_WINDOW_MS;
  // Only an actual eligible HTTP response enters the retry path. Initial
  // transport failures and timeouts retain the existing poll failure path.
  const first = await request(ATTACHMENT_WINDOW_MS);
  if (!retry.remaining || !retryable(first.status)) return first;
  const delay = retryDelay(first.headers.get("Retry-After"), Date.now());
  if (delay === null || deadline - performance.now() < delay + MIN_RETRY_REQUEST_MS) return first;
  // Budget is per verified mailbox poll, not per message or attachment.
  retry.remaining = 0;
  await new Promise<void>(resolve => setTimeout(resolve, delay));
  const left = Math.min(MAX_RETRY_REQUEST_MS, Math.floor(deadline - performance.now()));
  if (left < MIN_RETRY_REQUEST_MS) return first;

  // The caller only needs the first status when the retry itself throws.
  // Cancel its unused error body without blocking on that stream.
  void first.body?.cancel().catch(() => undefined);
  try {
    return await request(left);
  } catch {
    return first;
  }
}
