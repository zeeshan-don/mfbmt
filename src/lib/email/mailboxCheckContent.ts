export const MAILBOX_CHECK_SUBJECT = "[ARGUS MAIL CHECK]";
export const MAILBOX_CHECK_BODY = "Argus mailbox delivery check. No action needed.";
export const MAILBOX_CHECK_HEADER = "X-Argus-Mail-Check";
export const MAILBOX_CHECK_KIND = "MAILBOX_DELIVERY_CHECK";
export function isMailboxCheckId(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
}

export function singleMailboxCheckAddress(value: string | null | undefined): string | null {
  const raw = value?.trim() ?? "";
  const part = raw.match(/^[^<>,\r\n]*<([^<>,\s]+)>$/)?.[1] ?? raw;
  return /^[^\s<>,@]+@[^\s<>,@]+\.[^\s<>,@]+$/.test(part) ? part.toLowerCase() : null;
}
