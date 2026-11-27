import { getIntegrationDiagnostics, type IntegrationDiagnostic } from "./diagnostics";

/**
 * The single integration-health vocabulary used by Settings, Integrations and
 * Observability.
 *
 * Before this existed, Observability read the stored `integration` rows directly
 * (so a provider that was configured from the environment but never checked
 * showed "NOT_CONFIGURED"), while Integrations derived its state from the
 * environment (so the same provider showed "Not verified yet"). Two pages gave
 * the owner different answers about the same provider.
 *
 * States:
 *   NOT_CONFIGURED — app-level credentials are missing; nothing can be checked.
 *   CONFIGURED     — credentials exist but no successful check has been recorded.
 *   VERIFIED       — the most recent check succeeded and nothing has failed since.
 *   FAILED         — the most recent check failed for a non-authorisation reason.
 *   EXPIRED        — the provider refused us because authorisation lapsed.
 */
export type IntegrationHealthState = "NOT_CONFIGURED" | "CONFIGURED" | "VERIFIED" | "FAILED" | "EXPIRED";

export type IntegrationHealthTone = "ok" | "warn" | "danger" | "neutral";

export type IntegrationHealth = {
  key: string;
  label: string;
  state: IntegrationHealthState;
  labelText: string;
  tone: IntegrationHealthTone;
  configured: boolean;
  /** Null until a real provider check has recorded an outcome. */
  authenticated: boolean | null;
  detail: string;
  remediation: string | null;
  lastCheckedAt: string | null;
  lastSuccessAt: string | null;
  lastSyncAt: string | null;
};

export const INTEGRATION_HEALTH_LABELS: Record<IntegrationHealthState, string> = {
  NOT_CONFIGURED: "Not configured",
  CONFIGURED: "Configured — not verified",
  VERIFIED: "Verified",
  FAILED: "Last check failed",
  EXPIRED: "Authorisation expired",
};

const TONES: Record<IntegrationHealthState, IntegrationHealthTone> = {
  NOT_CONFIGURED: "neutral",
  CONFIGURED: "warn",
  VERIFIED: "ok",
  FAILED: "danger",
  EXPIRED: "warn",
};

/**
 * A provider that rejects our credentials is a different problem from a provider
 * that had a bad response: the owner has to reconnect, not retry.
 */
const EXPIRY_PATTERN =
  /expir|reconnect|re-?author|authori[sz]ation (lapsed|expired)|unauthori[sz]ed|invalid_grant|AADSTS|token (?:has )?(?:been )?(?:revoked|invalid)/i;

export function integrationHealthState(item: IntegrationDiagnostic): IntegrationHealthState {
  if (!item.configured) return "NOT_CONFIGURED";
  const error = (item.lastError ?? "").trim();
  if (item.status === "CONNECTED" && item.authenticated && !error) return "VERIFIED";
  if (error && EXPIRY_PATTERN.test(error)) return "EXPIRED";
  if (error || item.status === "NEEDS_ATTENTION") return "FAILED";
  return "CONFIGURED";
}

function toHealth(item: IntegrationDiagnostic): IntegrationHealth {
  const state = integrationHealthState(item);
  return {
    key: item.key,
    label: item.label,
    state,
    labelText: INTEGRATION_HEALTH_LABELS[state],
    tone: TONES[state],
    configured: item.configured,
    authenticated: item.authenticated,
    detail: item.detail,
    remediation: item.remediation,
    lastCheckedAt: item.lastCheckedAt,
    lastSuccessAt: item.lastSuccessAt,
    lastSyncAt: item.lastSyncAt,
  };
}

/** Read-only. Makes no provider request. */
export async function getIntegrationHealth(): Promise<IntegrationHealth[]> {
  const diagnostics = await getIntegrationDiagnostics();
  return diagnostics.map(toHealth);
}

/** Convenience lookup for pages that render per-key rows. */
export async function getIntegrationHealthByKey(): Promise<Map<string, IntegrationHealth>> {
  return new Map((await getIntegrationHealth()).map((item) => [item.key, item]));
}
