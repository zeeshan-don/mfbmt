/**
 * Business time zones the workspace can display times in. The server runs in
 * UTC, so every human-facing time is converted to one of these zones.
 */
export const TIMEZONE_OPTIONS = [
  { value: "Asia/Dubai", label: "UAE — Dubai (UTC+4)" },
  { value: "Asia/Kolkata", label: "India — Kolkata (UTC+5:30)" },
] as const;

export type SupportedTimezone = (typeof TIMEZONE_OPTIONS)[number]["value"];

export const DEFAULT_TIMEZONE: SupportedTimezone = "Asia/Dubai";

export function isSupportedTimezone(value: string | null | undefined): value is SupportedTimezone {
  return TIMEZONE_OPTIONS.some((option) => option.value === value);
}

/** Keeps an unknown or legacy stored value from breaking date formatting. */
export function resolveTimezone(value: string | null | undefined): SupportedTimezone {
  return isSupportedTimezone(value) ? value : DEFAULT_TIMEZONE;
}
