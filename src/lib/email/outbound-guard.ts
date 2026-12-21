/**
 * Staging / E2E outbound safety.
 *
 * Automated tests must never email a real commercial supplier or customer. When
 * `E2E_OUTBOUND_MODE` is switched on, only explicitly allowlisted recipients may
 * receive mail and an empty allowlist denies everything.
 *
 * The guard is pure so it can be tested without a provider, and it is inert
 * unless switched on. `productionConfigProblems()` refuses to start a production
 * deployment with the guard enabled, so test configuration can never change how
 * a real deployment sends.
 */

export type OutboundMode = "off" | "deny" | "allowlist";

export type OutboundDecision = { allowed: true } | { allowed: false; reason: string };

export function parseOutboundMode(raw: string | undefined): OutboundMode | "invalid" {
  const value = (raw ?? "").trim().toLowerCase();
  if (value === "" || value === "off") return "off";
  if (value === "deny" || value === "allowlist") return value;
  return "invalid";
}

/** Splits the allowlist into exact addresses and `@domain` suffix entries. */
export function parseAllowlist(raw: string | undefined): string[] {
  return (raw ?? "")
    .split(",")
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
}

export function outboundRecipientDecision(
  to: string,
  mode: string | undefined,
  allowlist: string | undefined,
): OutboundDecision {
  const parsedMode = parseOutboundMode(mode);
  if (parsedMode === "off") return { allowed: true };

  // Deny is an independent kill switch: retained allowlist entries are inert.
  if (parsedMode === "deny") {
    return { allowed: false, reason: "Outbound email is disabled in this test environment." };
  }

  const address = to.trim().toLowerCase();
  if (parsedMode === "invalid") {
    // An unreadable setting must fail closed: a typo should never silently
    // disable the restriction the operator asked for.
    return {
      allowed: false,
      reason: `E2E_OUTBOUND_MODE "${mode}" is not a recognised value, so outbound email is blocked.`,
    };
  }

  const entries = parseAllowlist(allowlist);
  const allowed = entries.some((entry) => (entry.startsWith("@") ? address.endsWith(entry) : address === entry));
  if (allowed) return { allowed: true };

  return {
    allowed: false,
    reason: `Outbound email is restricted in this test environment and ${to} is not on the allowlist.`,
  };
}
