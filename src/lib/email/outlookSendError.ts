/**
 * Recognized definitive Outlook daily quota errors. Use the same expression
 * in the outbound ledger and overview so a held row isn't shown as a retry.
 * PostgreSQL ARE and JavaScript both accept the syntax below.
 */
export const OUTLOOK_DAILY_QUOTA_ERROR_PATTERN =
  String.raw`(daily\s+message\s*/\s*recipient\s+limit\s+exceeded|(^|[^A-Za-z0-9_])refusequota([^A-Za-z0-9_]|$))`;

const outlookDailyQuota = new RegExp(OUTLOOK_DAILY_QUOTA_ERROR_PATTERN, "i");

export function isOutlookDailyQuotaRejection(message: string | null | undefined): boolean {
  return Boolean(message && outlookDailyQuota.test(message));
}
