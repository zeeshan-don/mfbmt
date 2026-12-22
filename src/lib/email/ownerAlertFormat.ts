export const OWNER_ALERT_SUBJECT_PREFIX = "[Procurement] ";
export const OWNER_ALERT_FOOTER = "This is an automated notification. No customer or supplier message was sent by this alert.";

/** A complete, unforwarded Argus notification, not a customer reply quoting one. */
export function isStandaloneOwnerAlert(input: {
  channel: string; hasAttachments?: boolean; subject?: string | null; text: string;
}, appUrl: string): boolean {
  if (input.channel !== "EMAIL" || input.hasAttachments ||
      !input.subject?.trim().startsWith(OWNER_ALERT_SUBJECT_PREFIX)) return false;
  const lines = input.text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  // Limit this fast path to the actual short template. Leave multisection,
  // forwarded, or modified messages to normal classification and review.
  if (lines.length !== 4 || !/^Hello [^<>]{1,120},$/.test(lines[0]!) ||
      !lines[1] || !lines[2]!.startsWith("Open: ") || lines[3] !== OWNER_ALERT_FOOTER) return false;
  try {
    const link = new URL(lines[2]!.slice(6));
    return link.origin === new URL(appUrl).origin && ["https:", "http:"].includes(link.protocol) &&
      !link.username && !link.password;
  } catch { return false; }
}
