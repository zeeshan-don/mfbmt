/** Parse metadata from the provider's native envelope, not RFC Date/header text. */
export function verifiedMailboxReceiptTime(provider: "GMAIL" | "MICROSOFT365", raw: unknown, observedAt = new Date()): Date | undefined {
  if (typeof raw !== "string" || !Number.isFinite(observedAt.getTime())) return undefined;
  let ms: number;
  if (provider === "GMAIL") {
    if (!/^[1-9]\d{11,12}$/.test(raw)) return undefined;
    ms = Number(raw);
  } else {
    const match = /^(\d{4})-(\d{2})-(\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,7})?(?:Z|\+00:00)$/i.exec(raw);
    if (!match) return undefined;
    ms = Date.parse(raw);
    const date = new Date(ms);
    if (date.getUTCFullYear() !== +match[1] || date.getUTCMonth() + 1 !== +match[2] || date.getUTCDate() !== +match[3]) return undefined;
  }
  return Number.isSafeInteger(ms) && ms > 0 && ms <= observedAt.getTime() ? new Date(ms) : undefined;
}
